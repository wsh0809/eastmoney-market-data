import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createResearchClient } from '../src/research.ts';
import { analyzeTechnical } from '../src/technical-analysis.ts';
import { technicalAnalysisSchema } from '../src/research-schema.ts';
import { failure, success } from '../src/result.ts';
import { isEtfSymbol } from '../src/stock.ts';
import { dashboardNow, dashboardSnapshot, historicalFixture, researchFixtureClient } from './dashboard-fixtures.ts';

const row = (date: string, close = '10') => `${date},10,${close},11,9,100,100000`;
const payload = (klines: string[], code = '600127') => ({ rc: 0, data: { code, market: 1, name: '金健米业', klines } });

describe('历史数据 API 与按需缓存', () => {
  it('should exclude today and future rows, coalesce requests, reuse ten-minute history and roll the date', async () => {
    let now = dashboardNow, calls = 0;
    const client = createResearchClient({ archive: null, now: () => now, fetcher: async () => {
      calls++;
      return Response.json(payload([row('2026-10-30'), row('2026-11-02'), row('2026-11-03')]));
    } });
    const [a, b] = await Promise.all([client.getDaily('600127', '2026-11-02'), client.getDaily('600127', '2026-11-02')]);
    assert.ok(a.success && b.success);
    assert.deepEqual(a.data.bars.map(bar => bar.date), ['2026-10-30']);
    assert.equal(calls, 1);
    now += 599999;
    await client.getDaily('600127', '2026-11-02');
    assert.equal(calls, 1);
    now++;
    await client.getDaily('600127', '2026-11-02');
    assert.equal(calls, 2);
    const next = await client.getDaily('600127', '2026-11-03');
    assert.ok(next.success);
    assert.deepEqual(next.data.bars.map(bar => bar.date), ['2026-10-30', '2026-11-02']);
  });

  it('should reject incorrect securities, bad OHLC, missing numbers, duplicate dates and invalid dates without fetching', async () => {
    for (const invalid of [payload([row('2026-10-30')], '000001'), payload([row('2026-10-30', '12')]),
      payload([row('2026-10-30', '-')]), payload([row('2026-10-30'), row('2026-10-30')])]) {
      const client = createResearchClient({ archive: null, fetcher: async () => Response.json(invalid) });
      const result = await client.getDaily('600127', '2026-11-02');
      assert.ok(!result.success);
      assert.equal(result.error.code, 'UPSTREAM_INVALID_DATA');
    }
    let calls = 0;
    const client = createResearchClient({ archive: null, fetcher: async () => { calls++; throw new Error('No fetch expected'); } });
    assert.equal((await client.getDaily('600127', 'invalid')).success, false);
    assert.equal((await client.getDaily('bad', '2026-11-02')).success, false);
    assert.equal((await client.getFundHistory('159502', '2026-11-02')).success, false);
    assert.equal(calls, 0);
  });

  it('should fall back on temporary errors, expire failed requests after 30 seconds and preserve missing flow amounts', async () => {
    let calls = 0;
    const urls: string[] = [];
    const client = createResearchClient({ archive: null, fetcher: async input => {
      urls.push(String(input)); calls++;
      return calls === 1 ? new Response('', { status: 503 }) : Response.json(payload([row('2026-10-30')]));
    } });
    assert.equal((await client.getDaily('600127', '2026-11-02')).success, true);
    assert.match(urls[1]!, /push2delay/);
    let now = dashboardNow, fail = true, attempts = 0;
    const flow = createResearchClient({ archive: null, now: () => now, fetcher: async () => {
      attempts++;
      if (fail) return new Response('denied', { status: 403 });
      return Response.json(payload(['2026-10-30,-,0,0,0,0', '2026-11-02,500,0,0,0,0']));
    } });
    assert.equal((await flow.getFundHistory('600127', '2026-11-02')).success, false);
    fail = false;
    now += 29999;
    await flow.getFundHistory('600127', '2026-11-02');
    assert.equal(attempts, 1);
    now++;
    const result = await flow.getFundHistory('600127', '2026-11-02');
    assert.ok(result.success);
    assert.deepEqual(result.data.bars, [{ date: '2026-10-30', mainNetYuan: null }]);
  });
});

describe('短线技术分析与数据缺口', () => {
  it('should compute known moving averages, Wilder RSI/ATR, aligned relative returns and complete flow sums', async () => {
    const analysis = analyzeTechnical({ date: '2026-11-02', isEtf: false, snapshot: await dashboardSnapshot(),
      daily: await researchFixtureClient.getDaily('600127'), flows: await researchFixtureClient.getFundHistory('600127'),
      benchmark: await researchFixtureClient.getBenchmark() });
    assert.ok(technicalAnalysisSchema.safeParse(analysis).success);
    const m = analysis.metrics;
    assert.equal(analysis.label, '上行结构');
    assert.equal(analysis.asOf, '2026-10-30');
    assert.equal(m.ma5, 78); assert.equal(m.ma10, 75.5); assert.equal(m.ma20, 70.5);
    assert.equal(m.rsi14, 100); assert.equal(m.lastClosedVolumeRatio5, 1);
    assert.ok(Math.abs(m.atr14! - 2) < 0.001);
    assert.ok(Math.abs(m.relative5PercentPoints! - (80 / 75 - 1) * 100) < 0.000001);
    assert.equal(m.mainNet5Yuan, 5000); assert.equal(m.mainNet10Yuan, 10000);
    assert.equal(analysis.scenarios.length, 3);
    assert.match(analysis.gaps.join(''), /主动买入量/);
  });

  it('should retain null for missing, misaligned or inapplicable inputs and ignore partial current-day bars', async () => {
    assert.equal(isEtfSymbol('600159'), false);
    assert.equal(isEtfSymbol('SZ159502'), true);
    assert.equal(isEtfSymbol('159502.SZ'), true);
    const history = historicalFixture();
    history.bars.push({ date: '2026-11-02', open: 999, close: 999, high: 999, low: 999, volumeLots: 999999, turnoverYuan: 999999 });
    const flows = { ...history, bars: history.bars.slice(0, -2).map(bar => ({ date: bar.date, mainNetYuan: 1000 })) };
    const analysis = analyzeTechnical({ date: '2026-11-02', isEtf: false, snapshot: null,
      daily: success(history), flows: success(flows), benchmark: success({ ...history, bars: history.bars.slice(0, -2) }) });
    assert.equal(analysis.metrics.ma5, 78);
    assert.equal(analysis.metrics.mainNet5Yuan, null);
    assert.equal(analysis.metrics.relative5PercentPoints, null);
    assert.equal(analysis.metrics.intradayAveragePrice, null);
    const etf = analyzeTechnical({ date: '2026-11-02', isEtf: true, snapshot: null,
      daily: success(history), flows: success(flows), benchmark: success(history) });
    assert.equal(etf.metrics.relative5PercentPoints, null);
    assert.equal(etf.metrics.mainNet5Yuan, null);
    assert.match(etf.gaps.join(''), /折溢价/);
    const failed = analyzeTechnical({ date: '2026-11-02', isEtf: false, snapshot: null,
      daily: failure('NOT_FOUND', 'No history'), flows: failure('NOT_FOUND', 'No flows'),
      benchmark: failure('NOT_FOUND', 'No index') });
    assert.equal(failed.label, '历史数据不足');
    assert.equal(failed.scenarios.length, 0);
  });

  it('should handle flat markets without dividing by zero or fabricating momentum', () => {
    const history = historicalFixture();
    history.bars = history.bars.map(bar => ({ ...bar, open: 10, close: 10, high: 10, low: 10, volumeLots: 0 }));
    const result = analyzeTechnical({ date: '2026-11-02', isEtf: false, snapshot: null,
      daily: success(history), flows: failure('NOT_FOUND', 'No flows'), benchmark: success(history) });
    assert.equal(result.metrics.rsi14, 50);
    assert.equal(result.metrics.atr14, 0);
    assert.equal(result.metrics.macd, 0);
    assert.equal(result.metrics.lastClosedVolumeRatio5, null);
  });
});

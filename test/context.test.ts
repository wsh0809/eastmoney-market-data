import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { createArchive } from '../src/archive.ts';
import { createResearchClient } from '../src/research.ts';
import { compareSameTimeVolume, createMarketContextClient } from '../src/market-context.ts';
import { marketContextSchema } from '../src/context-schema.ts';
import { historicalBars, dashboardNow, dashboardSnapshot, dashboardIntraday,
  researchFixtureClient, contextFixtureClient, readDashboardConfig } from './dashboard-fixtures.ts';
import { createDashboardService } from '../src/dashboard.ts';
import { failure } from '../src/result.ts';

const date = '2026-11-02';
const dates = historicalBars().slice(-5).map(bar => bar.date);
function clock(minute: number): string {
  const total = minute <= 120 ? 570 + minute : 660 + minute;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
function fiveMinuteRows() {
  return [...dates.flatMap(day => Array.from({ length: 48 }, (_, i) => `${day} ${clock((i + 1) * 5)},1,1,1,1,100,10000`)),
    `${date} 09:35,1,1,1,1,200,20000`, `${date} 09:40,1,1,1,1,200,20000`];
}
function fixtureFetcher(calls: string[]): typeof fetch {
  return async input => {
    const url = new URL(String(input)); calls.push(url.toString());
    if (url.pathname.includes('trends2')) throw new Error('unexpected endpoint');
    if (url.pathname.endsWith('/ann')) return Response.json({ success: 1, data: { list: [{
      art_code: 'AN20261102001', title: '<img src=x onerror=alert(1)>减持计划', notice_date: `${date} 00:00:00`,
      display_time: '2026-11-02 08:00:00:000', codes: [{ stock_code: '600127' }], columns: [{ column_name: '减持' }],
    }] } });
    if (url.pathname.endsWith('/JJGG')) return Response.json({ ErrCode: 0, Data: [
      { FUNDCODE: '159502', TITLE: '二级市场溢价风险提示', PUBLISHDATEDesc: '2026-10-30', ID: 'AN20261030001' },
    ] });
    if (url.searchParams.get('klt') === '5') return Response.json({ rc: 0, data: {
      code: url.searchParams.get('secid')!.split('.')[1], market: Number(url.searchParams.get('secid')!.split('.')[0]),
      klines: fiveMinuteRows(),
    } });
    if (url.pathname.includes('ulist')) return Response.json({ rc: 0, data: { diff: [{
      f2: 1.65, f12: '159502', f124: Math.floor(dashboardNow / 1000), f441: 1.5, f402: -10,
    }] } });
    if (url.pathname.endsWith('/lsjz')) return Response.json({ ErrCode: 0, Data: { LSJZList: [{ FSRQ: '2026-10-30', DWJZ: '1.5000' }] } });
    if (url.searchParams.get('klt') === '101') return Response.json({ rc: 0, data: { code: '159502', market: 0,
      klines: ['2026-10-30,1.6,1.62,1.7,1.5,100,10000'] } });
    if (url.pathname.includes('/chart/')) {
      const symbol = decodeURIComponent(url.pathname.split('/').at(-1)!);
      return Response.json({ chart: { error: null, result: [{ meta: { symbol, currency: symbol === '^SPSIBI' ? 'USD' : 'CNY',
        regularMarketPrice: symbol === '^SPSIBI' ? 12000 : 6.7, regularMarketTime: Date.parse('2026-10-30T20:00:00Z') / 1000,
        regularMarketChangePercent: -2, exchangeTimezoneName: symbol === '^SPSIBI' ? 'America/New_York' : 'Europe/London' } }] } });
    }
    throw new Error(`Unexpected test URL ${url.pathname}`);
  };
}

describe('可迁移 JSON 归档', () => {
  it('should survive restart and directory migration, validate records and keep atomic writes readable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'eastmoney-archive-test-'));
    try {
      const directory = join(root, 'original');
      const first = createArchive({ directory, now: () => dashboardNow });
      await Promise.all(Array.from({ length: 8 }, (_, n) => first.write('fixture', 'same-key', { n })));
      const moved = join(root, 'moved'); await cp(directory, moved, { recursive: true });
      const restarted = createArchive({ directory: moved });
      const record = await restarted.read('fixture', 'same-key', z.object({ n: z.number() }));
      assert.ok(record && record.value.n >= 0 && record.value.n < 8);
      assert.equal(record.savedAt, new Date(dashboardNow).toISOString());
      await writeFile(join(moved, 'fixture', 'same-key.json'), '{bad json');
      assert.equal(await restarted.read('fixture', 'same-key', z.object({ n: z.number() })), null);
      assert.ok(restarted.issues().length > 0);
      assert.equal(await restarted.write('fixture', '../escape', {}), false);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it('should reuse historical series across new clients without any upstream request', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'eastmoney-history-test-'));
    try {
      let calls = 0;
      const archive = createArchive({ directory, now: () => dashboardNow });
      const first = createResearchClient({ archive, now: () => dashboardNow, fetcher: async () => {
        calls++; return Response.json({ rc: 0, data: { code: '600127', market: 1, name: 'test',
          klines: ['2026-10-30,10,10,11,9,100,100000'] } });
      } });
      const result = await first.getDaily('600127', date); assert.ok(result.success);
      const restarted = createResearchClient({ archive: createArchive({ directory }), fetcher: async () => { throw new Error('Must use disk'); } });
      const restored = await restarted.getDaily('600127', date);
      assert.deepEqual(restored, result); assert.equal(calls, 1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

describe('公告、同刻成交量与跨境ETF数据', () => {
  it('should fetch and archive checked announcements and compare identical completed five-minute intervals', async () => {
    const calls: string[] = [];
    const context = await createMarketContextClient({ archive: null, now: () => dashboardNow, fetcher: fixtureFetcher(calls) }).getContext('600127', date);
    assert.ok(marketContextSchema.safeParse(context).success);
    assert.equal(context.announcements.length, 1);
    assert.deepEqual(context.announcements[0]?.tags, ['减持/增持']);
    assert.equal(context.announcements[0]?.publishedAt, '2026-11-02T00:00:00.000Z');
    const comparison = compareSameTimeVolume(context, historicalBars(), date, new Date(dashboardNow).toISOString(), dashboardNow);
    assert.equal(comparison.time, '09:40'); assert.equal(comparison.ratio, 2);
    assert.equal(comparison.currentLots, 400); assert.equal(comparison.averageLots, 200);
    assert.deepEqual(comparison.dates, dates);
    const broken = { ...context, minutes: context.minutes.filter(bar => bar.timestamp !== `${dates[0]} 09:35`) };
    assert.equal(compareSameTimeVolume(broken, historicalBars(), date, null, dashboardNow).ratio, null);
    const partial = { ...context, minutes: [...context.minutes, { timestamp: `${date} 14:00`, volumeLots: 99999 }] };
    assert.equal(compareSameTimeVolume(partial, historicalBars(), date, '2026-11-02T05:54:00Z', dashboardNow).ratio, 2);
  });

  it('should separate reference IOPV premium from NAV-matched historical premium and use the exact underlying index', async () => {
    const calls: string[] = [];
    const context = await createMarketContextClient({ archive: null, now: () => dashboardNow, fetcher: fixtureFetcher(calls) }).getContext('159502', date);
    assert.equal(context.gaps.length, 0);
    assert.equal(context.etf?.iopvTime, null);
    assert.ok(Math.abs(context.etf!.referencePremiumPercent! - 10) < 1e-8);
    assert.ok(Math.abs(context.etf!.historicalPremiumPercent! - 8) < 1e-8);
    assert.equal(context.etf?.matchedCloseDate, context.etf?.navDate);
    assert.equal(context.etf?.underlying?.symbol, '^SPSIBI');
    assert.equal(context.etf?.fx?.currency, 'CNY');
    assert.match(context.etf!.notes.join(''), /不能用今天价格除旧净值/);
    assert.equal(context.announcements[0]?.publishedAt, null);
  });

  it('should reuse fresh data after restart, retain timestamps on outage and preserve stale warnings', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'eastmoney-context-test-'));
    try {
      const calls: string[] = [];
      const first = createMarketContextClient({ archive: createArchive({ directory, now: () => dashboardNow }),
        now: () => dashboardNow, fetcher: fixtureFetcher(calls) });
      const original = await first.getContext('159502', date);
      let now = dashboardNow, failedCalls = 0;
      const second = createMarketContextClient({ archive: createArchive({ directory, now: () => now }), now: () => now,
        fetcher: async () => { failedCalls++; throw new Error('offline'); } });
      const restored = await second.getContext('159502', date);
      assert.deepEqual(restored, original); assert.equal(failedCalls, 0);
      now += 61_000;
      const stale = await second.getContext('159502', date);
      assert.ok(stale.gaps.some(gap => gap.includes('保留本地归档')));
      assert.equal(stale.etf?.priceTime, original.etf?.priceTime);
      const repeated = await second.getContext('159502', date);
      assert.ok(repeated.gaps.some(gap => gap.includes('保留本地归档')));
      const dailyFile = JSON.parse(await readFile(join(directory, 'five-minute', `159502-${dates[0]}.json`), 'utf8')) as { version: number };
      assert.equal(dailyFile.version, 1);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('should restore same-day snapshots after restart without substituting them on a different date', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'eastmoney-dashboard-test-'));
    try {
      let now = dashboardNow;
      const options = { archive: createArchive({ directory, now: () => now }), now: () => now, readConfig: readDashboardConfig,
        researchClient: researchFixtureClient, contextClient: contextFixtureClient };
      const snapshot = await dashboardSnapshot(), intraday = await dashboardIntraday();
      await createDashboardService({ ...options, snapshotClient: { getSnapshot: async () => ({ success: true, data: snapshot }) },
        intradayClient: { getIntraday: async () => ({ success: true, data: intraday }) } }).getDashboard();
      const restarted = createDashboardService({ ...options, snapshotClient: { getSnapshot: async () => failure('UPSTREAM_UNAVAILABLE', 'offline') },
        intradayClient: { getIntraday: async () => failure('UPSTREAM_UNAVAILABLE', 'offline') } });
      const restored = await restarted.getDashboard();
      assert.ok(restored.success && restored.data.items[0]?.snapshotRetained);
      assert.equal(restored.data.items[0].snapshot?.quoteTime, snapshot.quoteTime);
      now += 86400000;
      const nextDay = await restarted.getDashboard();
      assert.ok(nextDay.success); assert.equal(nextDay.data.items[0]?.snapshot, null);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});

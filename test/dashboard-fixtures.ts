import assert from 'node:assert/strict';
import { batchConfigSchema, type ConfigLoadResult } from '../src/batch-config.ts';
import { createEastmoneyClient } from '../src/eastmoney.ts';
import { createIntradayClient } from '../src/intraday.ts';
import { payloadWithRow, quoteRow } from './fixtures.ts';
import type { DailyBar, History, ResearchClient } from '../src/research.ts';
import type { MarketContextClient } from '../src/market-context.ts';

export const contextFixtureClient: MarketContextClient = {
  getContext: async () => ({ announcements: [], announcementsCheckedAt: new Date(dashboardNow).toISOString(),
    minutes: [], etf: null, sources: [], gaps: [] }),
};

export function historicalBars(): DailyBar[] {
  const dates: string[] = [];
  const day = new Date('2026-10-30T00:00:00Z');
  while (dates.length < 80) {
    if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) dates.unshift(day.toISOString().slice(0, 10));
    day.setUTCDate(day.getUTCDate() - 1);
  }
  return dates.map((date, index) => ({ date, open: index + 1, close: index + 1,
    high: index + 2, low: Math.max(0.5, index), volumeLots: 100, turnoverYuan: 10000 * (index + 1) }));
}
export function historicalFixture(): History<DailyBar> {
  return { code: '600127', name: '金健米业', sourceUrl: 'https://example.com/history',
    fetchedAt: new Date(dashboardNow).toISOString(), bars: historicalBars() };
}
export const researchFixtureClient: ResearchClient = {
  getDaily: async () => ({ success: true, data: historicalFixture() }),
  getBenchmark: async () => ({ success: true, data: { ...historicalFixture(), code: '000300', name: '沪深300',
    bars: historicalBars().map(bar => ({ ...bar, open: 100, close: 100, high: 101, low: 99 })) } }),
  getFundHistory: async () => ({ success: true, data: { ...historicalFixture(),
    bars: historicalBars().map(bar => ({ date: bar.date, mainNetYuan: 1000 })) } }),
};

export const dashboardNow = quoteRow.f124 * 1000;
export const dashboardConfig = batchConfigSchema.parse({ stocks: [{ symbol: quoteRow.f12, label: quoteRow.f14 }] });
export function readDashboardConfig(): Promise<ConfigLoadResult> {
  return Promise.resolve({ success: true, data: { path: '/test/config/stocks.json', directory: '/test/config', config: dashboardConfig } });
}
export async function dashboardSnapshot() {
  const result = await createEastmoneyClient({ fetcher: async () => Response.json(payloadWithRow()), now: () => dashboardNow })
    .getSnapshot(quoteRow.f12);
  assert.ok(result.success);
  return result.data;
}
export async function dashboardIntraday() {
  const result = await createIntradayClient({ fetcher: async () => Response.json({ rc: 0, data: {
    code: quoteRow.f12, market: 1, name: quoteRow.f14, decimal: 2, preKPrice: quoteRow.f18,
    klines: ['2026-11-02 09:31,9.58,9.20,9.59,9.15,40446,38303572.00'],
  } }), now: () => dashboardNow }).getIntraday(quoteRow.f12, '2026-11-02');
  assert.ok(result.success);
  return result.data;
}

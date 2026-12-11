import { z } from 'zod';
import type { ClientOptions } from './eastmoney.ts';
import { resolveStock } from './stock.ts';
import { failure, success } from './result.ts';
import type { Result } from './result.ts';
import { beijingDate } from './intraday.ts';
import { createArchive } from './archive.ts';
import type { Archive } from './archive.ts';

export type DailyBar = {
  date: string; open: number; close: number; high: number; low: number;
  volumeLots: number; turnoverYuan: number;
};
export type FlowBar = { date: string; mainNetYuan: number | null };
export type History<T> = {
  code: string; name: string; sourceUrl: string; fetchedAt: string; bars: T[];
};
const envelopeSchema = z.looseObject({ rc: z.number(), data: z.unknown().nullish() });
const seriesSchema = z.looseObject({
  code: z.string(), market: z.number().int(), name: z.string(), klines: z.array(z.string()).max(1000),
});
const price = z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number).pipe(z.number().finite().positive());
const amount = z.string().regex(/^\d+(?:\.\d+)?$/).transform(Number).pipe(z.number().finite().nonnegative());
const flowAmount = z.union([
  z.string().regex(/^-?\d+(?:\.\d+)?$/).transform(Number).pipe(z.number().finite()),
  z.literal('-').transform(() => null),
]);
const dailyRow = z.tuple([z.iso.date(), price, price, price, price, amount, amount]).rest(z.string());
const flowRow = z.tuple([z.iso.date(), flowAmount, flowAmount, flowAmount, flowAmount, flowAmount]).rest(z.string());
const hosts = ['https://push2his.eastmoney.com', 'https://push2delay.eastmoney.com'];

export function createResearchClient(options: ClientOptions & { archive?: Archive | null } = {}) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const archive = options.archive === undefined ? createArchive({ now }) : options.archive;
  const metadata = { code: z.string(), name: z.string(), sourceUrl: z.url().regex(/^https:\/\//), fetchedAt: z.iso.datetime() };
  const dailyHistory = z.object({ ...metadata, bars: z.array(z.object({ date: z.iso.date(), open: z.number().positive(),
    close: z.number().positive(), high: z.number().positive(), low: z.number().positive(),
    volumeLots: z.number().nonnegative(), turnoverYuan: z.number().nonnegative() })) });
  const flowHistory = z.object({ ...metadata, bars: z.array(z.object({ date: z.iso.date(), mainNetYuan: z.number().finite().nullable() })) });
  async function persisted<T>(namespace: string, key: string, schema: z.ZodType<T>, load: () => Promise<Result<T>>): Promise<Result<T>> {
    const record = await archive?.read(namespace, key, schema);
    if (record && archive?.fresh(record)) return success(record.value);
    const result = await load();
    if (result.success) await archive?.write(namespace, key, result.data);
    return result;
  }
  // Short history changes slowly; share requests across securities/pages without a background timer.
  const dailyCache = new Map<string, { until: number; value: Promise<Result<History<DailyBar>>> }>();
  const flowCache = new Map<string, { until: number; value: Promise<Result<History<FlowBar>>> }>();
  function cached<T>(cache: Map<string, { until: number; value: Promise<Result<T>> }>, key: string,
    request: () => Promise<Result<T>>): Promise<Result<T>> {
    const previous = cache.get(key);
    if (previous && previous.until > now()) return previous.value;
    // Bound memory even when configuration or the Beijing date changes.
    for (const [entry, record] of cache) if (record.until <= now()) cache.delete(entry);
    if (cache.size >= 120) { const oldest = cache.keys().next().value; if (oldest) cache.delete(oldest); }
    const record = { until: now() + 600_000, value: request() };
    cache.set(key, record);
    void record.value.then(result => { if (!result.success) record.until = now() + 30_000; });
    return record.value;
  }

  async function request<T>(secid: string, date: string, flow: boolean,
    parse: (rows: string[]) => Result<T[]>): Promise<Result<History<T>>> {
    for (const [attempt, host] of hosts.entries()) {
      const url = new URL(flow ? '/api/qt/stock/fflow/daykline/get' : '/api/qt/stock/kline/get', host);
      url.search = new URLSearchParams(flow ? {
        secid, klt: '101', lmt: '30', fields1: 'f1,f2,f3,f7',
        fields2: 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63',
      } : {
        secid, klt: '101', fqt: secid === '1.000300' ? '0' : '1', lmt: '180',
        end: date.replaceAll('-', ''), fields1: 'f1,f2,f3,f4,f5,f6',
        fields2: 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61',
      }).toString();
      let payload: unknown;
      try {
        const response = await fetcher(url, {
          headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://quote.eastmoney.com/' },
          signal: AbortSignal.timeout(options.timeoutMs ?? 3000), redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          if (attempt === 0 && (response.status === 429 || response.status >= 500)) continue;
          return failure('UPSTREAM_HTTP_ERROR', `历史数据接口返回 HTTP ${response.status}。`);
        }
        try { payload = await response.json(); }
        catch { return failure('UPSTREAM_INVALID_DATA', '历史数据接口返回非 JSON 内容。'); }
      } catch {
        if (attempt === 0) continue;
        return failure('UPSTREAM_UNAVAILABLE', '历史数据主源及备用源连接失败或超时。');
      }
      const envelope = envelopeSchema.safeParse(payload);
      if (!envelope.success) return failure('UPSTREAM_INVALID_DATA', '历史数据响应结构无效。');
      if (envelope.data.rc !== 0) return failure('UPSTREAM_REJECTED', `历史数据业务状态码为 ${envelope.data.rc}。`);
      if (!envelope.data.data) return failure('NOT_FOUND', '上游未返回历史记录。');
      const series = seriesSchema.safeParse(envelope.data.data);
      const [market, code] = secid.split('.');
      if (!series.success || series.data.code !== code || series.data.market !== Number(market)) {
        return failure('UPSTREAM_INVALID_DATA', '历史数据证券、市场或字段不匹配。');
      }
      const parsed = parse(series.data.klines);
      if (!parsed.success) return parsed;
      return success({ code: series.data.code, name: series.data.name,
        sourceUrl: url.toString(), fetchedAt: new Date(now()).toISOString(), bars: parsed.data });
    }
    return failure('UPSTREAM_UNAVAILABLE', '历史数据接口不可用。');
  }

  function daily(secid: string, date: string): Promise<Result<History<DailyBar>>> {
    return cached(dailyCache, `${secid}:${date}`, () => persisted('daily-history', `${secid.replace('.', '-')}-${date}`,
      dailyHistory.refine(value => value.code === secid.split('.')[1] && value.bars.every(bar => bar.date < date)),
      () => request(secid, date, false, rows => {
      const bars: DailyBar[] = [];
      let previous = '';
      for (const row of rows) {
        const parsed = dailyRow.safeParse(row.split(','));
        if (!parsed.success) return failure('UPSTREAM_INVALID_DATA', '日线包含无效日期、价格或成交量。');
        const [day, open, close, high, low, volumeLots, turnoverYuan] = parsed.data;
        if (day <= previous || low > Math.min(open, close) || high < Math.max(open, close) || low > high) {
          return failure('UPSTREAM_INVALID_DATA', '日线日期重复、乱序或高低价不一致。');
        }
        previous = day;
        // Always exclude today, including after the close, to keep indicator semantics consistent.
        if (day < date) bars.push({ date: day, open, close, high, low, volumeLots, turnoverYuan });
      }
      return bars.length ? success(bars) : failure('NOT_FOUND', '没有早于分析日期的完整日线。');
    })));
  }

  async function getDaily(symbol: unknown, date = beijingDate(now())): Promise<Result<History<DailyBar>>> {
    const stock = resolveStock(symbol);
    if (!stock.success) return stock;
    if (!z.iso.date().safeParse(date).success) return failure('INVALID_INPUT', '分析日期无效。');
    return daily(stock.data.secid, date);
  }
  async function getBenchmark(date = beijingDate(now())): Promise<Result<History<DailyBar>>> {
    if (!z.iso.date().safeParse(date).success) return failure('INVALID_INPUT', '分析日期无效。');
    return daily('1.000300', date);
  }
  async function getFundHistory(symbol: unknown, date = beijingDate(now())): Promise<Result<History<FlowBar>>> {
    const stock = resolveStock(symbol);
    if (!stock.success) return stock;
    if (!z.iso.date().safeParse(date).success) return failure('INVALID_INPUT', '分析日期无效。');
    if (stock.data.code.startsWith('159')) return failure('NOT_FOUND', 'ETF 历史资金口径未验证，不套用个股资金累计。');
    return cached(flowCache, `${stock.data.secid}:${date}`, () => persisted('fund-history', `${stock.data.code}-${date}`,
      flowHistory.refine(value => value.code === stock.data.code && value.bars.every(bar => bar.date < date)),
      () => request(stock.data.secid, date, true, rows => {
      const bars: FlowBar[] = [];
      let previous = '';
      for (const row of rows) {
        const parsed = flowRow.safeParse(row.split(','));
        if (!parsed.success) return failure('UPSTREAM_INVALID_DATA', '资金历史包含无效日期或金额。');
        const [day, mainNetYuan] = parsed.data;
        if (day <= previous) return failure('UPSTREAM_INVALID_DATA', '资金历史日期重复或乱序。');
        previous = day;
        if (day < date) bars.push({ date: day, mainNetYuan });
      }
      return bars.length ? success(bars) : failure('NOT_FOUND', '没有完整交易日的资金历史。');
    })));
  }
  return { getDaily, getBenchmark, getFundHistory };
}
export type ResearchClient = ReturnType<typeof createResearchClient>;

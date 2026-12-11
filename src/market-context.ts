import { z } from 'zod';
import { createArchive } from './archive.ts';
import type { Archive } from './archive.ts';
import type { ClientOptions } from './eastmoney.ts';
import { resolveStock } from './stock.ts';
import { beijingDate, sessionMinute } from './intraday.ts';
import { announcementSchema, fiveMinuteBarSchema, foreignQuoteSchema } from './context-schema.ts';
import type { EtfContext, FiveMinuteBar, ForeignQuote, MarketContext } from './context-schema.ts';
import { researchSourceSchema } from './data-source.ts';
import type { DailyBar } from './research.ts';

const positive = z.number().finite().positive();
const numeric = z.union([z.number().finite(), z.literal('-')]).nullish().transform(value => typeof value === 'number' ? value : null);
const noticesSchema = z.object({ items: z.array(announcementSchema), source: researchSourceSchema });
const minutesSchema = z.object({ bars: z.array(fiveMinuteBarSchema).max(5000), source: researchSourceSchema });
const etfQuoteSchema = z.object({ price: positive, time: z.iso.datetime(), iopv: positive.nullable(),
  discount: z.number().finite().nullable(), source: researchSourceSchema });
const navSchema = z.object({ date: z.iso.date(), nav: positive, source: researchSourceSchema });
const unadjustedSchema = z.object({ rows: z.array(z.object({ date: z.iso.date(), close: positive })), source: researchSourceSchema });
const foreignSchema = z.object({ quote: foreignQuoteSchema, source: researchSourceSchema });
const rowSchema = z.tuple([z.string(), ...Array.from({ length: 6 }, () => z.string())]).rest(z.string());

function shifted(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}
function tags(title: string): string[] {
  return [['业绩/财报', /业绩|季度报告|年度报告|中期报告|半年度/], ['减持/增持', /减持|增持/],
    ['解禁', /解禁|解除限售/], ['担保/借款', /担保|借款/], ['监管/诉讼', /监管|处罚|诉讼|立案/],
    ['折溢价风险', /溢价|折价/], ['申赎/交易安排', /暂停|恢复|申购|赎回|停牌/]]
    .filter((entry): entry is [string, RegExp] => typeof entry[0] === 'string' && entry[1] instanceof RegExp)
    .filter(([, pattern]) => pattern.test(title)).map(([label]) => label);
}

export function createMarketContextClient(options: ClientOptions & { archive?: Archive | null } = {}) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const archive = options.archive === undefined ? createArchive({ now }) : options.archive;
  const inFlight = new Map<string, Promise<unknown>>();
  const memory = new Map<string, { value: unknown; expiresAt: number; warning: string | null }>();

  async function json(url: string): Promise<unknown> {
    const response = await fetcher(url, { headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://fund.eastmoney.com/' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 5000), redirect: 'error' });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
    return response.json();
  }
  async function eastmoney(path: string, params: Record<string, string>): Promise<{ value: unknown; url: string }> {
    let last: unknown;
    for (const host of ['push2his.eastmoney.com', 'push2delay.eastmoney.com']) {
      const url = `https://${host}${path}?${new URLSearchParams(params)}`;
      try { return { value: await json(url), url }; } catch (error) { last = error; }
    }
    throw last;
  }

  async function cached<T>(namespace: string, key: string, schema: z.ZodType<T>, ttl: number,
    load: (previous: T | null) => Promise<T>): Promise<{ value: T | null; warning: string | null }> {
    const cacheKey = `${namespace}/${key}`;
    const pending = inFlight.get(cacheKey);
    if (pending) return await pending as { value: T | null; warning: string | null };
    const operation = (async () => {
      const inMemory = memory.get(cacheKey);
      if (inMemory && inMemory.expiresAt > now()) return { value: schema.parse(inMemory.value), warning: inMemory.warning };
      const record = await archive?.read(namespace, key, schema);
      if (record && archive?.fresh(record)) {
        memory.set(cacheKey, { value: record.value, expiresAt: record.expiresAt ?? Infinity, warning: null });
        return { value: record.value, warning: null };
      }
      const old = record?.value ?? (inMemory ? schema.parse(inMemory.value) : null);
      try {
        const value = schema.parse(await load(old));
        const expiresAt = ttl === Infinity ? null : now() + ttl;
        await archive?.write(namespace, key, value, expiresAt);
        memory.set(cacheKey, { value, expiresAt: expiresAt ?? Infinity, warning: null });
        if (memory.size > 120) { const first = memory.keys().next().value; if (first) memory.delete(first); }
        return { value, warning: null };
      } catch (error) {
        const reason = error instanceof z.ZodError ? '字段校验未通过' : error instanceof Error ? error.message : '连接失败';
        // Do not repeatedly hammer a failing upstream. Old data retains its original timestamps.
        const warning = `${namespace}：${reason}${old ? '，保留本地归档，截止时间见来源' : '，暂无可用归档'}`;
        if (old) memory.set(cacheKey, { value: old, expiresAt: now() + 30_000, warning });
        return { value: old, warning };
      }
    })();
    inFlight.set(cacheKey, operation);
    try { return await operation; } finally { inFlight.delete(cacheKey); }
  }
  function source(label: string, url: string, asOf: string, samples: number) {
    return { label, url, asOf, samples, fetchedAt: new Date(now()).toISOString() };
  }

  async function notices(code: string, etf: boolean, date: string) {
    return cached('announcements', `${code}-${date}`, noticesSchema, 900_000, async () => {
      const url = etf
        ? `https://api.fund.eastmoney.com/f10/JJGG?${new URLSearchParams({ fundCode: code, pageIndex: '1', pageSize: '50', type: '0' })}`
        : `https://np-anotice-stock.eastmoney.com/api/security/ann?${new URLSearchParams({ sr: '-1', page_size: '50', page_index: '1', ann_type: 'A', stock_list: code })}`;
      const raw = await json(url);
      let items: z.infer<typeof announcementSchema>[];
      if (etf) {
        const p = z.object({ ErrCode: z.literal(0), Data: z.array(z.looseObject({
          FUNDCODE: z.string(), TITLE: z.string(), PUBLISHDATEDesc: z.iso.date(), ID: z.string().regex(/^AN\d+$/),
        })) }).parse(raw);
        if (p.Data.some(row => row.FUNDCODE !== code)) throw new Error('基金公告证券不匹配');
        items = p.Data.map(row => ({ id: row.ID, title: row.TITLE, date: row.PUBLISHDATEDesc, publishedAt: null,
          category: '基金公告', tags: tags(row.TITLE), url: `https://fund.eastmoney.com/gonggao/${code},${row.ID}.html` }));
      } else {
        const p = z.object({ success: z.literal(1), data: z.object({ list: z.array(z.looseObject({
          art_code: z.string().regex(/^AN\d+$/), title: z.string(), notice_date: z.string(), display_time: z.string().optional(),
          codes: z.array(z.looseObject({ stock_code: z.string() })),
          columns: z.array(z.looseObject({ column_name: z.string() })),
        })) }) }).parse(raw);
        if (p.data.list.some(row => !row.codes.some(security => security.stock_code === code))) throw new Error('公司公告证券不匹配');
        items = p.data.list.map(row => ({ id: row.art_code, title: row.title, date: row.notice_date.slice(0, 10),
          publishedAt: row.display_time ? new Date(`${row.display_time.slice(0, 19).replace(' ', 'T')}+08:00`).toISOString() : null,
          category: row.columns.map(column => column.column_name).join(' / '), tags: tags(row.title),
          url: `https://data.eastmoney.com/notices/detail/${code}/${row.art_code}.html` }));
      }
      items = items.filter(item => item.date >= shifted(date, -30) && item.date <= date
        && (item.publishedAt === null || Date.parse(item.publishedAt) <= now()));
      return { items, source: source('近30天公告标题（最多50条，未解读全文）', url, date, items.length) };
    });
  }

  async function minutes(secid: string, code: string, date: string) {
    return cached('minute-windows', `${code}-${date}`, minutesSchema, 60_000, async previous => {
      if (!previous && archive) {
        const records = await Promise.all(Array.from({ length: 41 }, (_, i) =>
          archive.read('five-minute', `${code}-${shifted(date, -i)}`, minutesSchema)));
        const existing = records.flatMap(record => record?.value.bars ?? []).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
        const latest = records.find(record => record !== null);
        if (latest && existing.length) previous = { bars: existing.slice(-5000), source: latest.value.source };
      }
      const daySlots = new Map<string, Set<number>>();
      for (const bar of previous?.bars ?? []) {
        const day = bar.timestamp.slice(0, 10), slot = sessionMinute(bar.timestamp.slice(11));
        if (day >= date || slot === null) continue;
        const slots = daySlots.get(day) ?? new Set<number>(); slots.add(slot); daySlots.set(day, slots);
      }
      const historicalDays = new Set([...daySlots].filter(([, slots]) => slots.size === 48
        && Array.from({ length: 48 }, (_, i) => (i + 1) * 5).every(slot => slots.has(slot))).map(([day]) => day));
      const lastDate = previous?.bars.at(-1)?.timestamp.slice(0, 10);
      const beg = historicalDays.size >= 5 && lastDate && lastDate <= date ? lastDate : shifted(date, -40);
      const response = await eastmoney('/api/qt/stock/kline/get', {
        secid, klt: '5', fqt: '0', lmt: '2000', beg: beg.replaceAll('-', ''), end: date.replaceAll('-', ''),
        fields1: 'f1,f2,f3,f4,f5,f6', fields2: 'f51,f52,f53,f54,f55,f56,f57',
      });
      const p = z.object({ rc: z.literal(0), data: z.object({ code: z.literal(code),
        market: z.literal(Number(secid.split('.')[0])), klines: z.array(z.string()).max(5000) }) }).parse(response.value);
      const bars: FiveMinuteBar[] = [];
      let last = '';
      for (const value of p.data.klines) {
        const row = rowSchema.parse(value.split(','));
        const timestamp = fiveMinuteBarSchema.shape.timestamp.parse(row[0]);
        z.iso.date().parse(timestamp.slice(0, 10));
        const minute = sessionMinute(timestamp.slice(11));
        if (!row.slice(1, 7).every(value => /^\d+(?:\.\d+)?$/.test(value))) throw new Error('5分钟线包含缺失或无效数字');
        const [open, close, high, low, volume, turnover] = row.slice(1, 7).map(Number);
        if (![open, close, high, low, volume, turnover].every(v => Number.isFinite(v)) || open! <= 0 || close! <= 0
          || low! <= 0 || high! < Math.max(open!, close!) || low! > Math.min(open!, close!) || volume! < 0 || turnover! < 0
          || minute === null || minute === 0 || minute % 5 !== 0 || timestamp.slice(11) === '13:00'
          || timestamp <= last) throw new Error('5分钟线顺序、交易时段或 OHLC/成交量无效');
        last = timestamp;
        // An end-labelled bar may be returned before its interval is complete.
        if (timestamp.slice(0, 10) <= date && Date.parse(`${timestamp.replace(' ', 'T')}+08:00`) + 10_000 <= now()) {
          bars.push({ timestamp, volumeLots: volume! });
        }
      }
      const merged = new Map(previous?.bars.map(bar => [bar.timestamp, bar]));
      for (const bar of bars) merged.set(bar.timestamp, bar);
      const combined = [...merged.values()].filter(bar => bar.timestamp.slice(0, 10) <= date)
        .sort((a, b) => a.timestamp.localeCompare(b.timestamp)).slice(-5000);
      if (!combined.length) throw new Error('未返回已完成的5分钟线');
      const byDay = new Map<string, FiveMinuteBar[]>();
      const refreshedDays = new Set(bars.map(bar => bar.timestamp.slice(0, 10)));
      for (const bar of combined) {
        const day = bar.timestamp.slice(0, 10);
        const group = byDay.get(day) ?? [];
        group.push(bar); byDay.set(day, group);
      }
      for (const [day, group] of byDay) {
        if (!refreshedDays.has(day)) continue;
        // Daily records remain readable and portable after upstream history rolls out of its window.
        await archive?.write('five-minute', `${code}-${day}`, { bars: group,
          source: source('不复权5分钟成交量', response.url, group.at(-1)!.timestamp, group.length) });
      }
      return { bars: combined, source: source('不复权5分钟成交量（含归档合并）', response.url, combined.at(-1)!.timestamp, combined.length) };
    });
  }

  async function foreign(symbol: '^SPSIBI' | 'CNY=X', date: string) {
    const key = symbol === '^SPSIBI' ? 'SPSIBI' : 'USDCNY';
    return cached('overseas', `${key}-${date}`, foreignSchema, symbol === '^SPSIBI' ? 1800_000 : 300_000, async () => {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=1mo&interval=1d`;
      const p = z.object({ chart: z.object({ error: z.null(), result: z.array(z.object({ meta: z.looseObject({
        symbol: z.literal(symbol), currency: z.string(), regularMarketPrice: positive, regularMarketTime: z.number().int().positive(),
        regularMarketChangePercent: z.number().finite().optional(), exchangeTimezoneName: z.string(),
      }) })).length(1) }) }).parse(await json(url));
      const meta = p.chart.result[0]!.meta;
      if (meta.regularMarketTime * 1000 > now() + 60_000 || meta.currency !== (symbol === '^SPSIBI' ? 'USD' : 'CNY')) throw new Error('海外行情时间或币种不匹配');
      const quoteTime = new Date(meta.regularMarketTime * 1000).toISOString();
      const quote: ForeignQuote = { symbol, name: symbol === '^SPSIBI' ? '标普生物科技精选行业指数（SPSIBI）' : '美元兑人民币（每美元人民币元）',
        currency: meta.currency, price: meta.regularMarketPrice, changePercent: meta.regularMarketChangePercent ?? null,
        quoteTime, marketDate: new Intl.DateTimeFormat('sv-SE', { timeZone: meta.exchangeTimezoneName, dateStyle: 'short' }).format(new Date(quoteTime)), sourceUrl: url };
      return { quote, source: source(quote.name, url, quoteTime, 1) };
    });
  }

  async function etfContext(date: string): Promise<{ value: EtfContext; sources: MarketContext['sources']; gaps: string[] }> {
    const [quote, nav, daily, underlying, fx] = await Promise.all([
      cached('etf-reference', `159502-${date}`, etfQuoteSchema, 30_000, async () => {
        const response = await eastmoney('/api/qt/ulist.np/get', { secids: '0.159502', fltt: '2', fields: 'f2,f12,f124,f297,f402,f441' });
        const p = z.object({ rc: z.literal(0), data: z.object({ diff: z.array(z.object({
          f2: positive, f12: z.literal('159502'), f124: z.number().int().positive(), f441: numeric, f402: numeric,
        })).length(1) }) }).parse(response.value);
        const row = p.data.diff[0]!;
        if (row.f124 * 1000 > now() + 60_000) throw new Error('ETF行情时间超前');
        const time = new Date(row.f124 * 1000).toISOString();
        return { price: row.f2, time, iopv: row.f441 !== null && row.f441 > 0 ? row.f441 : null,
          discount: row.f402, source: source('ETF价格与平台IOPV（估值时间未披露）', response.url, time, 1) };
      }),
      cached('fund-nav', `159502-${date}`, navSchema, 21600_000, async () => {
        const url = 'https://api.fund.eastmoney.com/f10/lsjz?fundCode=159502&pageIndex=1&pageSize=10';
        const p = z.object({ ErrCode: z.literal(0), Data: z.object({ LSJZList: z.array(z.object({ FSRQ: z.iso.date(), DWJZ: z.string() })) }) }).parse(await json(url));
        const rows = p.Data.LSJZList.filter(row => row.FSRQ < date).sort((a, b) => b.FSRQ.localeCompare(a.FSRQ));
        if (!rows[0]) throw new Error('没有已发布历史净值');
        return { date: rows[0].FSRQ, nav: positive.parse(Number(rows[0].DWJZ)), source: source('已发布单位净值', url, rows[0].FSRQ, rows.length) };
      }),
      cached('etf-closes', `159502-${date}`, unadjustedSchema, Infinity, async () => {
        const response = await eastmoney('/api/qt/stock/kline/get', { secid: '0.159502', klt: '101', fqt: '0', lmt: '30',
          end: date.replaceAll('-', ''), fields1: 'f1,f2,f3,f4,f5,f6', fields2: 'f51,f52,f53,f54,f55,f56,f57' });
        const p = z.object({ rc: z.literal(0), data: z.object({ code: z.literal('159502'), market: z.literal(0), klines: z.array(z.string()) }) }).parse(response.value);
        const rows = p.data.klines.map(value => { const row = value.split(','); return { date: z.iso.date().parse(row[0]), close: positive.parse(Number(row[2])) }; }).filter(row => row.date < date);
        if (!rows.length) throw new Error('没有已收盘ETF价格');
        return { rows, source: source('ETF不复权收盘价', response.url, rows.at(-1)!.date, rows.length) };
      }), foreign('^SPSIBI', date), foreign('CNY=X', date),
    ]);
    const gaps: string[] = [];
    for (const result of [quote, nav, daily, underlying, fx]) if (result.warning) gaps.push(result.warning);
    const matched = nav.value ? daily.value?.rows.find(row => row.date === nav.value!.date) : undefined;
    const value: EtfContext = {
      price: quote.value?.price ?? null, priceTime: quote.value?.time ?? null, iopv: quote.value?.iopv ?? null, iopvTime: null,
      referencePremiumPercent: quote.value?.iopv ? (quote.value.price / quote.value.iopv - 1) * 100 : null,
      reportedDiscountPercent: quote.value?.discount ?? null, nav: nav.value?.nav ?? null, navDate: nav.value?.date ?? null,
      matchedClose: matched?.close ?? null, matchedCloseDate: matched?.date ?? null,
      historicalPremiumPercent: nav.value && matched ? (matched.close / nav.value.nav - 1) * 100 : null,
      underlying: underlying.value?.quote ?? null, fx: fx.value?.quote ?? null,
      notes: ['参考折溢价=(平台价格/平台IOPV−1)×100%；IOPV未单独披露估值时间，不宣称同时间可交易溢价。',
        '历史折溢价只用净值日期相同的不复权收盘价；跨境市场交易时差仍存在，不能用今天价格除旧净值冒充实时溢价。',
        'SPSIBI为目标指数，币种USD；汇率为每美元人民币元，来源更新时间不同，不据此自动估算今日基金净值。',
        '申赎状态只展示公告标题线索，未解析全文；没有确认当前申赎额度或生效安排。'],
    };
    if (!value.iopv) gaps.push('未取得有效IOPV，参考折溢价不计算。');
    if (!matched) gaps.push('净值与同日期收盘价未能匹配，历史折溢价不计算。');
    return { value, sources: [quote.value?.source, nav.value?.source, daily.value?.source, underlying.value?.source, fx.value?.source].filter(v => v !== undefined), gaps };
  }

  async function getContext(symbol: unknown, date = beijingDate(now())): Promise<MarketContext> {
    const stock = resolveStock(symbol);
    if (!stock.success || !z.iso.date().safeParse(date).success) return { announcements: [], announcementsCheckedAt: null,
      minutes: [], etf: null, sources: [], gaps: ['证券或分析日期无效。'] };
    const etf = stock.data.code === '159502';
    const [events, volume, crossBorder] = await Promise.all([
      notices(stock.data.code, stock.data.code.startsWith('159'), date), minutes(stock.data.secid, stock.data.code, date),
      etf ? etfContext(date) : Promise.resolve(null),
    ]);
    return {
      announcements: events.value?.items ?? [], announcementsCheckedAt: events.value?.source.fetchedAt ?? null,
      minutes: volume.value?.bars ?? [], etf: crossBorder?.value ?? null,
      sources: [events.value?.source, volume.value?.source, ...(crossBorder?.sources ?? [])].filter(v => v !== undefined),
      gaps: [events.warning, volume.warning, ...(crossBorder?.gaps ?? []), ...(archive?.issues() ?? [])].filter(v => v !== null),
    };
  }
  return { getContext };
}
export type MarketContextClient = ReturnType<typeof createMarketContextClient>;

export function compareSameTimeVolume(context: MarketContext, daily: DailyBar[], date: string,
  quoteTime: string | null, now = Date.now()) {
  const notes: string[] = [];
  const result = { time: null as string | null, currentLots: null as number | null, averageLots: null as number | null,
    ratio: null as number | null, dates: [] as string[], requiredDays: 5 as const, notes };
  const prior = daily.filter(bar => bar.date < date).slice(-5);
  if (prior.length !== 5) { notes.push('不足5个完整交易日作为同期样本。'); return result; }
  const latestAllowed = quoteTime ? Math.min(now, Date.parse(quoteTime)) : now;
  const today = context.minutes.filter(bar => bar.timestamp.slice(0, 10) === date
    && Date.parse(`${bar.timestamp.replace(' ', 'T')}+08:00`) + 10_000 <= latestAllowed);
  const last = today.at(-1);
  if (!last) { notes.push('今天尚无可比的已完成5分钟线。'); return result; }
  const time = last.timestamp.slice(11);
  const minute = sessionMinute(time);
  if (minute === null || minute === 0) { notes.push('同期时点不在有效交易区间。'); return result; }
  result.time = time;
  const expected = Array.from({ length: minute / 5 }, (_, i) => (i + 1) * 5);
  function cumulative(day: string): number | null {
    const values = new Map(context.minutes.filter(bar => bar.timestamp.slice(0, 10) === day)
      .map(bar => [sessionMinute(bar.timestamp.slice(11)), bar.volumeLots]));
    let sum = 0;
    for (const point of expected) { const value = values.get(point); if (value === undefined) return null; sum += value; }
    return sum;
  }
  result.currentLots = cumulative(date);
  const past = prior.map(bar => ({ date: bar.date, volume: cumulative(bar.date) }));
  result.dates = past.filter(row => row.volume !== null).map(row => row.date);
  if (past.some(row => row.volume === null) || result.currentLots === null) {
    notes.push('同一时点之前存在缺失5分钟线；不补零、不插值，也不改用更早日期凑满5天。'); return result;
  }
  result.averageLots = past.reduce((sum, row) => sum + row.volume!, 0) / 5;
  result.ratio = result.averageLots > 0 ? result.currentLots / result.averageLots : null;
  notes.push('按最近5个完整交易日、相同5分钟收盘时点累计比较；未完成区间排除，单位手，不等同于交易软件量比或主动买入量。');
  if (now - Date.parse(`${date}T${time}:00+08:00`) > 900000) notes.push('该比较时点距当前已超过15分钟，留意午休、收盘或数据延迟。');
  return result;
}

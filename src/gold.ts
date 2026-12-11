import { z } from 'zod';
import { CMB_GOLD_REFRESH_MS, GOLD_REFRESH_MS, goldQuoteSchema } from './gold-schema.ts';
import type { CmbGoldState, GoldQuote, UsdCnyRate } from './gold-schema.ts';
import { fetchCmbGold } from './gold-cmb.ts';
import { fetchUsdCny } from './gold-fx.ts';

const endpointSchema = z.object({
  symbol: z.literal('XAU/USD'),
  close: z.string(),
  low: z.string(),
  high: z.string(),
  datetime: z.string(),
  last_quote_at: z.number().int().positive().optional(),
});

const jisuSchema = z.object({
  status: z.union([z.literal('0'), z.literal(0)]),
  result: z.array(z.object({
    type: z.string(), price: z.string(), minprice: z.string(), maxprice: z.string(), updatetime: z.string(),
  })),
});

const SINA_URL = 'https://hq.sinajs.cn/list=hf_XAU,gds_AU9999';

function beijingQuoteTime(date: string, time: string | undefined): string | null {
  if (!time || !/^\d{2}:\d{2}:\d{2}$/.test(time)) return null;
  const timestamp = Date.parse(`${date}T${time}+08:00`);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function parseSina(text: string, symbol: 'hf_XAU' | 'gds_AU9999'): GoldQuote | null {
  const row = text.split('\n').find(line => line.startsWith(`var hq_str_${symbol}="`));
  if (!row) return null;
  // Both contracts use this layout in Sina's commodity quote response.
  const fields = row.split('"')[1]?.split(',') ?? [];
  const tradeDate = fields[12] ?? '';
  const quote = goldQuoteSchema.safeParse({
    price: Number(fields[0]), high: Number(fields[4]), low: Number(fields[5]), tradeDate,
    quoteTime: beijingQuoteTime(tradeDate, fields[6]),
    source: symbol === 'hf_XAU' ? '新浪财经（伦敦金 CFD）' : '新浪财经',
  });
  return quote.success ? quote.data : null;
}

async function readTwelve(key: string): Promise<GoldQuote> {
  const url = new URL('https://api.twelvedata.com/quote');
  url.search = new URLSearchParams({ symbol: 'XAU/USD', interval: '1day' }).toString();
  const response = await fetch(url, { headers: { Authorization: `apikey ${key}` }, signal: AbortSignal.timeout(4_000) });
  if (!response.ok) throw new Error('Twelve Data quote unavailable');
  const quote = endpointSchema.parse(await response.json());
  return goldQuoteSchema.parse({
    price: Number(quote.close), low: Number(quote.low), high: Number(quote.high),
    tradeDate: quote.datetime.slice(0, 10),
    quoteTime: quote.last_quote_at ? new Date(quote.last_quote_at * 1000).toISOString() : null,
    source: 'Twelve Data',
  });
}

async function readJisu(key: string): Promise<GoldQuote> {
  const url = new URL('https://api.jisuapi.com/gold/shgold');
  url.searchParams.set('appkey', key);
  const response = await fetch(url, { signal: AbortSignal.timeout(4_000) });
  if (!response.ok) throw new Error('Jisu quote unavailable');
  const { result } = jisuSchema.parse(await response.json());
  const quote = result.find(row => row.type.toUpperCase().replace('.', '') === 'AU9999');
  if (!quote) throw new Error('Au99.99 missing from Jisu quote');
  const [tradeDate = '', time] = quote.updatetime.trim().split(/[T\s]+/);
  return goldQuoteSchema.parse({
    price: Number(quote.price), low: Number(quote.minprice), high: Number(quote.maxprice), tradeDate,
    quoteTime: beijingQuoteTime(tradeDate, time), source: '极速数据',
  });
}

interface QuoteState {
  quote: GoldQuote | null;
  retained: boolean;
}
interface GoldQuotes {
  international: QuoteState;
  shanghai: QuoteState;
  cmb: CmbGoldState;
  usdCny: UsdCnyRate | null;
  usdCnyRetained: boolean;
}

function useQuote(quote: GoldQuote | null, previous: QuoteState): QuoteState {
  if (!quote || (previous.quote && (quote.tradeDate < previous.quote.tradeDate
    || (quote.quoteTime && previous.quote.quoteTime && quote.quoteTime < previous.quote.quoteTime)))) {
    return { quote: previous.quote, retained: previous.quote !== null };
  }
  return { quote, retained: false };
}

export function createGoldService() {
  const twelveKey = process.env['TWELVE_DATA_API_KEY']?.trim();
  const jisuKey = process.env['JISU_GOLD_APP_KEY']?.trim();
  let cmb: CmbGoldState = { quote: null, status: 'unavailable', marketDay: null };
  let cmbNextFetchAt = 0;
  let cmbPending: Promise<CmbGoldState> | undefined;
  let cached: Omit<GoldQuotes, 'cmb'> = {
    international: { quote: null, retained: false },
    shanghai: { quote: null, retained: false },
    usdCny: null,
    usdCnyRetained: false,
  };
  let nextFetchAt = 0;
  let pending: Promise<typeof cached> | undefined;

  async function refreshCmb(): Promise<CmbGoldState> {
    const result = await fetchCmbGold().catch(() => null);
    const previous = cmb.quote;
    cmb = result && (!result.quote || !previous || result.quote.quoteTime >= previous.quoteTime)
      ? { ...result, quote: result.quote ?? previous }
      : { quote: previous, status: 'unavailable', marketDay: null };
    return cmb;
  }

  function getCmb(): Promise<CmbGoldState> {
    if (cmbPending) return cmbPending;
    if (Date.now() < cmbNextFetchAt) return Promise.resolve(cmb);
    cmbNextFetchAt = Date.now() + CMB_GOLD_REFRESH_MS;
    cmbPending = refreshCmb().finally(() => { cmbPending = undefined; });
    return cmbPending;
  }

  async function refresh(): Promise<typeof cached> {
    const rateRequest = fetchUsdCny();
    const [international, shanghai] = await Promise.all([
      twelveKey ? readTwelve(twelveKey).catch(() => null) : null,
      jisuKey ? readJisu(jisuKey).catch(() => null) : null,
    ]);
    let fallback = '';
    if (!international || !shanghai) {
      try {
        const response = await fetch(SINA_URL, {
          headers: { Referer: 'https://finance.sina.com.cn/' }, signal: AbortSignal.timeout(4_000),
        });
        if (response.ok) fallback = await response.text();
      } catch { /* Preserve the last usable data on a network failure. */ }
    }
    const rate = await rateRequest;
    const useNewRate = rate !== null && (!cached.usdCny || rate.quoteTime >= cached.usdCny.quoteTime);
    cached = {
      international: useQuote(international ?? parseSina(fallback, 'hf_XAU'), cached.international),
      shanghai: useQuote(shanghai ?? parseSina(fallback, 'gds_AU9999'), cached.shanghai),
      usdCny: useNewRate ? rate : cached.usdCny,
      usdCnyRetained: !useNewRate && cached.usdCny !== null,
    };
    return cached;
  }

  function getMarketQuotes(): Promise<typeof cached> {
    if (pending) return pending;
    if (Date.now() < nextFetchAt) return Promise.resolve(cached);
    nextFetchAt = Date.now() + GOLD_REFRESH_MS;
    pending = refresh().finally(() => { pending = undefined; });
    return pending;
  }

  async function getQuotes(): Promise<GoldQuotes> {
    const [markets, bank] = await Promise.all([getMarketQuotes(), getCmb()]);
    return { ...markets, cmb: bank };
  }

  return { getQuotes, getCmb };
}

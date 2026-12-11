import type { ConfiguredStock } from './batch-config.ts';
import { isEtfSymbol, resolveStock } from './stock.ts';

export type WatchlistQuote = {
  symbol: string;
  name: string;
  price: number;
  open: number;
  previousClose: number;
  changePercent: number;
  quoteTime: string;
  upper: number;
  lower: number;
};

export function watchlistStockIds(stocks: ConfiguredStock[]): string[] {
  return stocks.flatMap(stock => {
    if (!stock.enabled || isEtfSymbol(stock.symbol)) return [];
    const resolved = resolveStock(stock.symbol);
    return resolved.success ? [`${resolved.data.market.toLowerCase()}${resolved.data.code}`] : [];
  });
}

function positive(field: string | undefined): number {
  const value = Number(field);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export async function readWatchlistQuotes(symbols: string[], fetcher: typeof fetch): Promise<WatchlistQuote[]> {
  if (symbols.length === 0) return [];
  const response = await fetcher(`https://qt.gtimg.cn/q=${symbols.join(',')}`, {
    headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' },
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error('Tencent quotes unavailable');
  const rows = new TextDecoder('gb18030').decode(await response.arrayBuffer()).split('\n');
  const remaining = new Set(symbols);
  const result: WatchlistQuote[] = [];
  for (const row of rows) {
    const match = /^v_((?:sh|sz|bj)\d{6})="([^"]*)";?$/.exec(row.trim());
    if (!match?.[1] || !match[2] || !remaining.has(match[1])) continue;
    const fields = match[2].split('~');
    // Tencent quote fields: code, last trade, prior close, timestamp, day change and daily price bounds.
    const [name, symbol] = [fields[1], fields[2]];
    const price = positive(fields[3]), previousClose = positive(fields[4]);
    const time = fields[30]?.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3T$4:$5:$6+08:00');
    const timestamp = time?.length === 25 ? Date.parse(time) : NaN;
    const changePercent = fields[32]?.trim() ? Number(fields[32]) : NaN;
    if (!name || !symbol || symbol !== match[1].slice(2) || !price || !previousClose || !positive(fields[6])
      || !Number.isFinite(timestamp) || !Number.isFinite(changePercent)) continue;
    remaining.delete(match[1]);
    result.push({ symbol, name, price, open: positive(fields[5]), changePercent, previousClose, quoteTime: new Date(timestamp).toISOString(),
      upper: positive(fields[47]), lower: positive(fields[48]) });
  }
  return result;
}

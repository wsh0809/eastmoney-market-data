import { alertRules, closeReviewActions, closeReviewRules, closeReviewSchema, closeReviewSummary } from './alert-schema.ts';
import type { CloseReview } from './alert-schema.ts';
import type { Archive } from './archive.ts';
import type { ConfigLoadResult } from './batch-config.ts';
import type { DesktopNotifier } from './desktop-notifier.ts';
import { readWatchlistQuotes, watchlistStockIds } from './watchlist-quotes.ts';
import type { WatchlistQuote } from './watchlist-quotes.ts';
import { tradingSession } from './trading-session.ts';

type Match = CloseReview['matches'][number];

function classify(quote: WatchlistQuote): Match['kind'] | null {
  if (quote.price === quote.upper && quote.upper > quote.previousClose) return 'limitUp';
  if (quote.price === quote.lower && quote.lower < quote.previousClose) return 'limitDown';
  if (quote.changePercent > closeReviewRules.changePercent) return 'rise';
  if (quote.changePercent < -closeReviewRules.changePercent) return 'fall';
  return null;
}

function notificationBody(review: CloseReview): string {
  const rows = review.matches.slice(0, 5).map(match => {
    const { label, advice } = closeReviewActions[match.kind];
    const change = `${match.changePercent > 0 ? '+' : ''}${match.changePercent.toFixed(2)}%`;
    return `${match.name} ${match.symbol} ${label} ${change}。${advice}`;
  });
  const more = review.matches.length > rows.length ? '完整名单见看板。' : '';
  return [closeReviewSummary(review), ...rows, more].filter(Boolean).join(' ');
}

export function createCloseReviewMonitor(options: {
  readConfig: () => Promise<ConfigLoadResult>; archive: Archive | null; notifier: DesktopNotifier;
  now: () => number; fetcher?: typeof fetch;
}) {
  const { readConfig, archive, notifier, now, fetcher = fetch } = options;
  let latest: CloseReview | null = null;
  let nextAttemptAt = 0;
  let inFlight: Promise<void> | null = null;

  async function getToday(date: string): Promise<CloseReview | null> {
    if (latest?.date === date) return latest;
    return (await archive?.read('close-reviews', date, closeReviewSchema))?.value ?? null;
  }

  async function collect(date: string, windowKey: string, end: number, isEnabled: () => boolean) {
    const saved = await getToday(date);
    if (saved) { latest = saved; return; }
    if (!isEnabled() || now() >= end) return;
    const config = await readConfig();
    const symbols = config.success ? watchlistStockIds(config.data.config.stocks) : [];
    const quotes = await readWatchlistQuotes(symbols, fetcher).catch(() => []);
    const collectedAt = now();
    if (!isEnabled() || collectedAt >= end) return;
    const valid = quotes.filter(quote => {
      const time = Date.parse(quote.quoteTime);
      return time <= collectedAt + 5000 && collectedAt - time <= alertRules.maxQuoteAgeSeconds * 1000
        && tradingSession(time).windowKey === windowKey;
    });
    if (symbols.length > 0 && valid.length === 0 && collectedAt < end - 15_000) return;
    const matches = valid.flatMap(quote => {
      const kind = classify(quote);
      const { symbol, name, price, changePercent, quoteTime } = quote;
      return kind ? [{ symbol, name, price, changePercent, quoteTime, kind }] : [];
    }).sort((a, b) => Number(b.kind.startsWith('limit')) - Number(a.kind.startsWith('limit'))
      || Math.abs(b.changePercent) - Math.abs(a.changePercent));
    const review: CloseReview = { date, createdAt: new Date(collectedAt).toISOString(),
      totalStocks: config.success ? symbols.length : null, checkedStocks: valid.length, matches, notification: 'pending' };
    latest = review;
    await archive?.write('close-reviews', date, review);
    if (!isEnabled() || now() >= end) return;
    if (notifier.supported) {
      try {
        await notifier.send('14:55 尾盘操作参考', notificationBody(review));
        review.notification = 'submitted';
      } catch { review.notification = 'failed'; }
    } else review.notification = 'unsupported';
    await archive?.write('close-reviews', date, review);
  }

  function check(isEnabled: () => boolean): Promise<void> | undefined {
    if (inFlight) return inFlight;
    const time = now();
    const { date, windowKey } = tradingSession(time);
    const start = Date.parse(`${date}T${closeReviewRules.start}:00+08:00`);
    const end = Date.parse(`${date}T${closeReviewRules.end}:00+08:00`);
    if (!windowKey || !isEnabled() || latest?.date === date || time < start || time >= end || time < nextAttemptAt) return;
    nextAttemptAt = time + 12_000;
    inFlight = collect(date, windowKey, end, isEnabled).finally(() => { inFlight = null; });
    return inFlight;
  }

  return { check, getToday, wait: () => inFlight };
}

import { openingCheckpointSchema, openingTrendAdvice, openingTrendRules } from './alert-schema.ts';
import type { OpeningCheckpoint, OpeningReview } from './alert-schema.ts';
import type { Archive } from './archive.ts';
import type { ConfigLoadResult } from './batch-config.ts';
import type { DesktopNotifier } from './desktop-notifier.ts';
import { tradingSession } from './trading-session.ts';
import { readWatchlistQuotes, watchlistStockIds } from './watchlist-quotes.ts';

type Round = OpeningReview['rounds'][number];
const minuteMs = 60_000;
const collectionWindowMs = 15_000;

function notificationBody(round: Round): string {
  const stocks = round.matches.slice(0, 5).map(stock =>
    `${stock.name} ${stock.symbol} 较今开跌 ${stock.dropPercent.toFixed(2)}%`);
  const more = round.matches.length > stocks.length ? '。完整名单见看板' : '';
  return `${stocks.join('、')}${more}。${openingTrendAdvice}`;
}

export function createOpeningTrendMonitor(options: {
  readConfig: () => Promise<ConfigLoadResult>; archive: Archive | null; notifier: DesktopNotifier;
  now: () => number; fetcher?: typeof fetch;
}) {
  const { readConfig, archive, notifier, now, fetcher = fetch } = options;
  let checkpoint: OpeningCheckpoint | null = null;
  let inFlight: Promise<void> | null = null;

  async function getCheckpoint(date: string): Promise<OpeningCheckpoint | null> {
    if (checkpoint?.date === date) return checkpoint;
    const saved = await archive?.read('opening-trends', date, openingCheckpointSchema);
    return saved?.value.date === date ? saved.value : null;
  }

  async function getToday(date: string): Promise<OpeningReview | null> {
    const current = await getCheckpoint(date);
    return current ? { date, rounds: current.rounds } : null;
  }

  async function collect(date: string, opensAt: number, minute: number, deadline: number, isEnabled: () => boolean) {
    const current: OpeningCheckpoint = await getCheckpoint(date) ?? { date, samples: {}, rounds: [] };
    checkpoint = current;
    if (current.rounds.some(round => round.minute >= minute) || !isEnabled() || now() >= deadline) return;
    const config = await readConfig();
    const symbols = config.success ? watchlistStockIds(config.data.config.stocks) : [];
    const quotes = await readWatchlistQuotes(symbols, fetcher).catch(() => []);
    const collectedAt = now();
    if (!isEnabled() || collectedAt >= deadline) return;

    const alerted = new Set(current.rounds.flatMap(round => round.matches.map(stock => stock.symbol)));
    const round: Round = { minute, checkedAt: new Date(collectedAt).toISOString(),
      checked: 0, total: config.success ? symbols.length : null, matches: [], notification: null };
    for (const { symbol, name, price, open, quoteTime } of quotes) {
      const time = Date.parse(quoteTime);
      const previous = current.samples[symbol];
      if (!open || time < opensAt || time > collectedAt + 5000 || collectedAt - time > openingTrendRules.maxQuoteAgeSeconds * 1000
        || (previous && quoteTime <= previous.quoteTime)) continue;

      round.checked++;
      current.samples[symbol] = { price, quoteTime };
      if (price >= open || (previous && price >= previous.price) || alerted.has(symbol)) continue;
      round.matches.push({ symbol, name, price, quoteTime, open, previousPrice: previous?.price ?? null,
        dropPercent: (open - price) / open * 100 });
    }
    round.matches.sort((a, b) => b.dropPercent - a.dropPercent);
    if (round.matches.length) round.notification = 'pending';
    current.rounds.push(round);
    await archive?.write('opening-trends', date, current);

    if (!round.matches.length || !isEnabled()) return;
    if (notifier.supported) {
      try {
        await notifier.send(`开盘下跌 · ${round.matches.length} 只股票`, notificationBody(round));
        round.notification = 'submitted';
      } catch { round.notification = 'failed'; }
    } else round.notification = 'unsupported';
    await archive?.write('opening-trends', date, current);
  }

  function check(isEnabled: () => boolean): Promise<void> | undefined {
    if (inFlight) return inFlight;
    if (!isEnabled()) return;
    const time = now();
    const session = tradingSession(time);
    if (!session.active) return;
    const opensAt = Date.parse(`${session.date}T${openingTrendRules.opensAt}:00+08:00`);
    const minute = Math.floor((time - opensAt) / minuteMs);
    const deadline = opensAt + minute * minuteMs + collectionWindowMs;
    if (minute < 1 || minute > openingTrendRules.minutes || time >= deadline) return;
    if (checkpoint?.date === session.date && checkpoint.rounds.some(round => round.minute >= minute)) return;
    inFlight = collect(session.date, opensAt, minute, deadline, isEnabled).finally(() => { inFlight = null; });
    return inFlight;
  }

  return { check, getToday, wait: () => inFlight };
}

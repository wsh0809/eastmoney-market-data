import type { DashboardItem } from './dashboard-schema.ts';
import { alertRules } from './alert-schema.ts';
import type { AlertCheckpoint, PriceAlert } from './alert-schema.ts';
import { tradingSession } from './trading-session.ts';
import { resolveStock } from './stock.ts';

export function emptyAlertCheckpoint(date: string): AlertCheckpoint {
  return { date, windowKey: null, symbols: {}, events: [] };
}
export function evaluatePriceAlerts(items: DashboardItem[], saved: AlertCheckpoint, now: number) {
  const session = tradingSession(now);
  const state = saved.date === session.date ? structuredClone(saved) : emptyAlertCheckpoint(session.date);
  const events: PriceAlert[] = [];
  let freshQuotes = 0;
  if (!session.active) return { state, events, freshQuotes };
  if (state.windowKey !== session.windowKey) {
    for (const symbol of Object.values(state.symbols)) symbol.samples = [];
    state.windowKey = session.windowKey;
  }
  const activeCodes = new Set(items.map(item => resolveStock(item.stock.symbol)).filter(stock => stock.success).map(stock => stock.data.code));
  // Keep daily/cooldown markers if a symbol is temporarily disabled and re-enabled that day.
  for (const [code, symbol] of Object.entries(state.symbols)) if (!activeCodes.has(code)) symbol.samples = [];
  for (const item of items) {
    const snapshot = item.snapshot;
    if (!snapshot || item.snapshotRetained || item.snapshotError) continue;
    const time = Date.parse(snapshot.quoteTime), price = snapshot.quote.latestPrice;
    const quoteSession = tradingSession(time);
    if (price === null || price <= 0 || now - time > alertRules.maxQuoteAgeSeconds * 1000 || time > now + 5000
      || quoteSession.windowKey !== session.windowKey || !quoteSession.active) continue;
    freshQuotes++;
    const code = snapshot.quote.code;
    const symbol = state.symbols[code] ??= { samples: [], lastQuoteAt: 0, lastRapidAt: null, dailyTriggered: false };
    if (time <= symbol.lastQuoteAt) continue;
    symbol.lastQuoteAt = time;
    symbol.samples = symbol.samples.filter(sample => sample.time >= time - alertRules.windowMinutes * 60_000 && sample.time < time);
    const peak = symbol.samples.reduce((highest, sample) => Math.max(highest, sample.price), price);
    function add(kind: PriceAlert['kind'], referencePrice: number) {
      events.push({ id: `${session.date}-${code}-${kind}-${time}`, symbol: code, name: snapshot!.quote.name,
        kind, price: price!, referencePrice, dropPercent: (referencePrice - price!) / referencePrice * 100,
        quoteTime: new Date(time).toISOString(), createdAt: new Date(now).toISOString(),
        notification: 'pending', notificationError: null });
    }
    // Strictly greater than the thresholds; tolerate floating-point noise at exactly 2%/5%.
    if (price < peak * (1 - alertRules.rapidDropPercent / 100) - 1e-10
      && (symbol.lastRapidAt === null || time - symbol.lastRapidAt >= alertRules.cooldownMinutes * 60_000)) {
      add('rapid', peak); symbol.lastRapidAt = time;
    }
    const previousClose = snapshot.quote.previousClose;
    if (previousClose !== null && previousClose > 0 && !symbol.dailyTriggered
      && price < previousClose * (1 - alertRules.dailyDropPercent / 100) - 1e-10) {
      add('daily', previousClose); symbol.dailyTriggered = true;
    }
    symbol.samples.push({ time, price }); symbol.samples = symbol.samples.slice(-128);
  }
  state.events = [...events, ...state.events].slice(0, 50);
  return { state, events, freshQuotes };
}

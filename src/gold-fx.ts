import { z } from 'zod';
import { usdCnySchema } from './gold-schema.ts';
import type { UsdCnyRate } from './gold-schema.ts';

const GOOGLE_URL = 'https://www.google.com/finance/quote/USD-CNY?hl=en';
const YAHOO_URL = 'https://query1.finance.yahoo.com/v8/finance/chart/CNY%3DX?range=1d&interval=1d';
const yahooSchema = z.object({ chart: z.object({
  error: z.null(),
  result: z.tuple([z.object({ meta: z.object({
    symbol: z.literal('CNY=X'), currency: z.literal('CNY'),
    regularMarketPrice: z.number().positive(), regularMarketTime: z.number().int().positive(),
  }) })]),
}) });

function makeRate(rate: number, unixTime: number, source: UsdCnyRate['source']): UsdCnyRate {
  const time = unixTime * 1000;
  if (!Number.isFinite(time) || time <= 0 || time > Date.now() + 60_000) throw new Error('Invalid FX quote time');
  return usdCnySchema.parse({ rate, quoteTime: new Date(time).toISOString(), source });
}

async function readGoogleRate(): Promise<UsdCnyRate> {
  const response = await fetch(GOOGLE_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) throw new Error('Google Finance unavailable');
  const html = await response.text();
  // Google embeds the currency pair's current quote and Unix timestamp in its page data.
  const match = html.match(/"USD-CNY","USD \/ CNY",(\d+(?:\.\d+)?),[^\[<]*\["[^"<>]+",null,"USD \/ CNY",\d+,null,\[[^\]]*\],null,[^,]+,null,null,null,\[(\d+)\]/);
  if (!match) throw new Error('Google Finance quote missing');
  return makeRate(Number(match[1]), Number(match[2]), 'Google Finance');
}

async function readYahooRate(): Promise<UsdCnyRate> {
  const response = await fetch(YAHOO_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(3_000),
  });
  if (!response.ok) throw new Error('Yahoo Finance unavailable');
  const { meta } = yahooSchema.parse(await response.json()).chart.result[0];
  return makeRate(meta.regularMarketPrice, meta.regularMarketTime, 'Yahoo Finance');
}

export async function fetchUsdCny(): Promise<UsdCnyRate | null> {
  return readGoogleRate().catch(() => readYahooRate().catch(() => null));
}

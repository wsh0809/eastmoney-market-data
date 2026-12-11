import { z } from 'zod';
export const alertRules = { windowMinutes: 5, rapidDropPercent: 2, dailyDropPercent: 5, cooldownMinutes: 10, intervalSeconds: 30, maxQuoteAgeSeconds: 120 } as const;
export const closeReviewRules = { start: '14:55', end: '14:57', changePercent: 7.5 } as const;
export const closeReviewActions = {
  limitUp: { label: '涨停', advice: '持仓可评估分批止盈。空仓先观察封单和成交。' },
  limitDown: { label: '跌停', advice: '持仓如触及原定止损线，可评估减仓并确认成交条件。空仓先观望。' },
  rise: { label: '涨超 7.5%', advice: '持仓可评估分批止盈。空仓等回踩企稳后再评估买入。' },
  fall: { label: '跌超 7.5%', advice: '持仓如跌破原定止损线可评估减仓。空仓等止跌后再评估买入。' },
} as const;
export const closeReviewSchema = z.object({
  date: z.iso.date(), createdAt: z.iso.datetime(),
  totalStocks: z.number().int().nonnegative().nullable(), checkedStocks: z.number().int().nonnegative(),
  matches: z.array(z.object({
    symbol: z.string().regex(/^\d{6}$/), name: z.string(), kind: z.enum(['limitUp', 'limitDown', 'rise', 'fall']),
    price: z.number().positive(), changePercent: z.number().finite(), quoteTime: z.iso.datetime(),
  })),
  notification: z.enum(['pending', 'submitted', 'failed', 'unsupported']),
});
export type CloseReview = z.infer<typeof closeReviewSchema>;

export const openingTrendRules = { opensAt: '09:30', minutes: 10, maxQuoteAgeSeconds: 60 } as const;
export const openingTrendAdvice = '已有持仓可评估减仓，先核对可卖数量和原定止损条件。';
const openingSampleSchema = z.object({ price: z.number().positive(), quoteTime: z.iso.datetime() });
const openingRoundSchema = z.object({
  minute: z.number().int().min(1).max(openingTrendRules.minutes),
  checkedAt: z.iso.datetime(), checked: z.number().int().nonnegative(), total: z.number().int().nonnegative().nullable(),
  matches: z.array(openingSampleSchema.extend({
    symbol: z.string().regex(/^\d{6}$/), name: z.string(), open: z.number().positive(),
    previousPrice: z.number().positive().nullable(), dropPercent: z.number().positive(),
  })),
  notification: z.enum(['pending', 'submitted', 'failed', 'unsupported']).nullable(),
});
const openingReviewSchema = z.object({ date: z.iso.date(), rounds: z.array(openingRoundSchema).max(openingTrendRules.minutes) });
export const openingCheckpointSchema = openingReviewSchema.extend({ samples: z.record(z.string(), openingSampleSchema) });
export type OpeningReview = z.infer<typeof openingReviewSchema>;
export type OpeningCheckpoint = z.infer<typeof openingCheckpointSchema>;

export function closeReviewSummary(review: CloseReview): string {
  if (review.totalStocks === null) return '股票配置暂不可用。';
  if (review.totalStocks === 0) return '没有启用的股票。';
  if (review.checkedStocks === 0) return `${review.totalStocks} 只股票暂无有效行情。`;
  return `已检查 ${review.checkedStocks}/${review.totalStocks} 只股票${review.matches.length ? `，${review.matches.length} 只符合条件。` : '，其中没有符合条件的股票。'}`;
}
export const priceAlertSchema = z.object({
  id: z.string(), symbol: z.string().regex(/^\d{6}$/), name: z.string(),
  kind: z.enum(['rapid', 'daily']), price: z.number().positive(), referencePrice: z.number().positive(),
  dropPercent: z.number().positive(), quoteTime: z.iso.datetime(), createdAt: z.iso.datetime(),
  notification: z.enum(['pending', 'submitted', 'failed', 'unsupported']), notificationError: z.string().nullable(),
});
export const alertCheckpointSchema = z.object({
  date: z.iso.date(), windowKey: z.string().nullable(),
  symbols: z.record(z.string(), z.object({
    samples: z.array(z.object({ time: z.number(), price: z.number().positive() })).max(128),
    lastQuoteAt: z.number(), lastRapidAt: z.number().nullable(), dailyTriggered: z.boolean(),
  })), events: z.array(priceAlertSchema).max(50),
});
export const alertStateSchema = z.object({
  enabled: z.boolean(), running: z.boolean(), sessionLabel: z.string(),
  desktopSupported: z.boolean(), desktopMessage: z.string(),
  lastCheckedAt: z.iso.datetime().nullable(), lastFreshQuotes: z.number().nonnegative(), error: z.string().nullable(),
  rules: z.object({ windowMinutes: z.number(), rapidDropPercent: z.number(), dailyDropPercent: z.number(),
    cooldownMinutes: z.number(), intervalSeconds: z.number(), maxQuoteAgeSeconds: z.number() }),
  events: z.array(priceAlertSchema).max(50),
  closeReview: closeReviewSchema.nullish(),
  openingReview: openingReviewSchema.nullish(),
});
export const alertResponseSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true), data: alertStateSchema }),
  z.object({ success: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);
export type PriceAlert = z.infer<typeof priceAlertSchema>;
export type AlertCheckpoint = z.infer<typeof alertCheckpointSchema>;
export type AlertState = z.infer<typeof alertStateSchema>;

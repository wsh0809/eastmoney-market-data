import { z } from 'zod';
import { researchSourceSchema } from './data-source.ts';

const numeric = z.number().finite().nullable();
export const announcementSchema = z.object({
  id: z.string(), title: z.string(), date: z.iso.date(), publishedAt: z.iso.datetime().nullable(),
  category: z.string(), url: z.url().regex(/^https:\/\//),
  tags: z.array(z.string()),
});
export const fiveMinuteBarSchema = z.object({
  timestamp: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/), volumeLots: z.number().finite().nonnegative(),
});
export const foreignQuoteSchema = z.object({
  symbol: z.string(), name: z.string(), currency: z.string(), price: z.number().finite().positive(),
  changePercent: numeric, quoteTime: z.iso.datetime(), marketDate: z.iso.date(),
  sourceUrl: z.url().regex(/^https:\/\//),
});
export const etfContextSchema = z.object({
  price: numeric, priceTime: z.iso.datetime().nullable(), iopv: numeric, iopvTime: z.string().nullable(),
  referencePremiumPercent: numeric, reportedDiscountPercent: numeric,
  nav: numeric, navDate: z.iso.date().nullable(), matchedClose: numeric, matchedCloseDate: z.iso.date().nullable(),
  historicalPremiumPercent: numeric,
  underlying: foreignQuoteSchema.nullable(), fx: foreignQuoteSchema.nullable(),
  notes: z.array(z.string()),
});
export const marketContextSchema = z.object({
  announcements: z.array(announcementSchema), announcementsCheckedAt: z.iso.datetime().nullable(),
  minutes: z.array(fiveMinuteBarSchema).max(5000),
  etf: etfContextSchema.nullable(), sources: z.array(researchSourceSchema), gaps: z.array(z.string()),
});
export const volumeComparisonSchema = z.object({
  time: z.string().nullable(), currentLots: numeric, averageLots: numeric, ratio: numeric,
  dates: z.array(z.iso.date()), requiredDays: z.literal(5), notes: z.array(z.string()),
});
export type MarketContext = z.infer<typeof marketContextSchema>;
export type EtfContext = z.infer<typeof etfContextSchema>;
export type ForeignQuote = z.infer<typeof foreignQuoteSchema>;
export type FiveMinuteBar = z.infer<typeof fiveMinuteBarSchema>;
export type VolumeComparison = z.infer<typeof volumeComparisonSchema>;

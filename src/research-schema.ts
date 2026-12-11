import { z } from 'zod';
import { researchSourceSchema } from './data-source.ts';
import { announcementSchema, etfContextSchema, volumeComparisonSchema } from './context-schema.ts';
export { researchSourceSchema } from './data-source.ts';

const nullableNumber = z.number().finite().nullable();
export const technicalAnalysisSchema = z.object({
  horizon: z.literal('1—5 个交易日'), label: z.string(), asOf: z.iso.date().nullable(),
  metrics: z.object({
    ma5: nullableNumber, ma10: nullableNumber, ma20: nullableNumber,
    rsi14: nullableNumber, dif: nullableNumber, dea: nullableNumber, macd: nullableNumber,
    atr14: nullableNumber, return5Percent: nullableNumber,
    relative5PercentPoints: nullableNumber, lastClosedVolumeRatio5: nullableNumber,
    intradayAveragePrice: nullableNumber, priceVsAveragePercent: nullableNumber,
    low20: nullableNumber, high20: nullableNumber,
    mainNet5Yuan: nullableNumber, mainNet10Yuan: nullableNumber,
  }),
  evidence: z.array(z.string()), gaps: z.array(z.string()),
  scenarios: z.array(z.object({ label: z.string(), condition: z.string() })),
  sources: z.array(researchSourceSchema),
  events: z.array(announcementSchema), eventsCheckedAt: z.iso.datetime().nullable(),
  volumeComparison: volumeComparisonSchema, etf: etfContextSchema.nullable(),
});
export type TechnicalAnalysis = z.infer<typeof technicalAnalysisSchema>;

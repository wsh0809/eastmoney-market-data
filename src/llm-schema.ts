import { z } from 'zod';
import { holdingsSchema } from './holdings-schema.ts';

const text = z.string().min(1).max(1800);
export const llmOutputSchema = z.strictObject({
  summary: text,
  limitations: z.array(text).min(1).max(8),
  items: z.array(z.strictObject({
    symbol: z.string().regex(/^\d{6}$/), judgment: text,
    today: z.strictObject({ flatPosition: text, holdingPosition: text, reason: text }),
    tomorrow: z.strictObject({ watch: z.array(text).min(1).max(4), trigger: text, invalidation: text }),
    risks: z.array(text).min(1).max(5),
    evidenceIds: z.array(z.string()).min(1).max(8),
  })).min(1).max(100),
});
export const codexInfoSchema = z.object({
  available: z.boolean(), authenticated: z.boolean(), model: z.string(), provider: z.string(),
  reasoningEffort: z.string(), loginMode: z.string(), version: z.string(), message: z.string().nullable(),
});
const evidenceSchema = z.object({ id: z.string(), symbol: z.string(), label: z.string(),
  asOf: z.string().nullable(), sources: z.array(z.object({ label: z.string(), url: z.url().regex(/^https:\/\//) })) });
export const llmReportSchema = z.object({
  id: z.string(), date: z.iso.date(), tomorrowDate: z.iso.date(),
  startedAt: z.iso.datetime(), completedAt: z.iso.datetime(), dataCompletedAt: z.iso.datetime(),
  model: z.string(), provider: z.string(), reasoningEffort: z.string(),
  names: z.record(z.string(), z.string()), evidence: z.array(evidenceSchema), output: llmOutputSchema,
  inputDigest: z.string(), archiveSaved: z.boolean(),
  holdings: holdingsSchema.nullable().default(null), holdingsDigest: z.string().nullable().default(null),
});
export const llmStateSchema = z.object({
  status: z.enum(['idle', 'running', 'success', 'error']),
  info: codexInfoSchema, startedAt: z.iso.datetime().nullable(),
  error: z.string().nullable(), report: llmReportSchema.nullable(),
  holdings: holdingsSchema.nullable().default(null), holdingsError: z.string().nullable().default(null),
  reportHoldingsChanged: z.boolean().default(false),
});
export const llmResponseSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true), data: llmStateSchema }),
  z.object({ success: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
]);
export type LlmOutput = z.infer<typeof llmOutputSchema>;
export type LlmReport = z.infer<typeof llmReportSchema>;
export type LlmState = z.infer<typeof llmStateSchema>;
export type CodexInfo = z.infer<typeof codexInfoSchema>;

import { z } from 'zod';

export const GOLD_REFRESH_MS = 60_000;
export const CMB_GOLD_REFRESH_MS = 30_000;

export const goldQuoteSchema = z.object({
  price: z.number().positive(),
  low: z.number().positive(),
  high: z.number().positive(),
  tradeDate: z.iso.date(),
  quoteTime: z.iso.datetime().nullable(),
  source: z.enum(['Twelve Data', '极速数据', '新浪财经（伦敦金 CFD）', '新浪财经']),
}).refine(quote => quote.low <= quote.high);

export type GoldQuote = z.infer<typeof goldQuoteSchema>;

export const usdCnySchema = z.object({
  rate: z.number().positive(),
  quoteTime: z.iso.datetime(),
  source: z.enum(['Google Finance', 'Yahoo Finance']),
});

export type UsdCnyRate = z.infer<typeof usdCnySchema>;

export const cmbGoldQuoteSchema = z.object({
  buyPrice: z.number().positive(),
  redeemPrice: z.number().positive(),
  quoteTime: z.iso.datetime(),
}).refine(quote => quote.buyPrice >= quote.redeemPrice);

export const cmbGoldStateSchema = z.object({
  quote: cmbGoldQuoteSchema.nullable(),
  status: z.enum(['quoted', 'not-quoted', 'unavailable']),
  marketDay: z.boolean().nullable(),
});

export type CmbGoldQuote = z.infer<typeof cmbGoldQuoteSchema>;
export type CmbGoldState = z.infer<typeof cmbGoldStateSchema>;

export const cmbGoldResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({ cmb: cmbGoldStateSchema }),
});

const quoteStateSchema = z.object({
  quote: goldQuoteSchema.nullable(),
  retained: z.boolean(),
});

export const goldResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    international: quoteStateSchema,
    shanghai: quoteStateSchema,
    cmb: cmbGoldStateSchema,
    usdCny: usdCnySchema.nullable(),
    usdCnyRetained: z.boolean(),
  }),
});

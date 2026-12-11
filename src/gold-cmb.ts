import { z } from 'zod';
import { cmbGoldQuoteSchema } from './gold-schema.ts';
import type { CmbGoldState } from './gold-schema.ts';

const quoteUrl = 'https://mbmodule-openapi.paas.cmbchina.com/product/v1/func/market-center';
const responseSchema = z.object({
  code: z.literal('SUC0000'),
  success: z.literal(true),
  data: z.object({ MarketDay: z.boolean(), QuotedPrice: z.boolean(), NowTime: z.unknown(), FQAMBPRCZ1: z.unknown() }),
});
const pricesSchema = z.object({ zBuyPrc: z.string(), zSelPrc: z.string() });
const bankTimeSchema = z.string().regex(/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/);
const offsetTimeSchema = z.iso.datetime({ offset: true });

export async function fetchCmbGold(): Promise<CmbGoldState> {
  // This POST reads public market prices and requires no customer or account data.
  const response = await fetch(quoteUrl, {
    method: 'POST', headers: { Accept: 'application/json' },
    body: new URLSearchParams({ params: JSON.stringify([{ prdType: 'H', prdCode: '' }]) }),
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error('CMB gold quote unavailable');

  const { data } = responseSchema.parse(await response.json());
  if (!data.QuotedPrice) return { quote: null, status: 'not-quoted', marketDay: data.MarketDay };

  const { zBuyPrc, zSelPrc } = pricesSchema.parse(data.FQAMBPRCZ1);
  const time = offsetTimeSchema.parse(bankTimeSchema.parse(data.NowTime).replaceAll('/', '-').replace(' ', 'T') + '+08:00');
  const timestamp = Date.parse(time);
  if (timestamp > Date.now() + 60_000) throw new Error('Invalid CMB quote time');
  const quote = cmbGoldQuoteSchema.parse({ buyPrice: Number(zBuyPrc), redeemPrice: Number(zSelPrc), quoteTime: new Date(timestamp).toISOString() });
  return { quote, status: 'quoted', marketDay: data.MarketDay };
}

import { z } from 'zod';

export const holdingSchema = z.strictObject({
  symbol: z.string().regex(/^\d{6}$/), name: z.string().min(1).max(80),
  quantity: z.number().int().nonnegative(), availableQuantity: z.number().int().nonnegative(),
  costPrice: z.number().finite().nonnegative(), snapshotPrice: z.number().finite().nonnegative(),
  snapshotMarketValueYuan: z.number().finite().nonnegative(),
  reportedProfitLossYuan: z.number().finite(), reportedProfitLossPercent: z.number().finite(),
}).refine(value => value.availableQuantity <= value.quantity, '可用数量不能超过持仓数量');
export const holdingsSchema = z.strictObject({
  version: z.literal(1), currency: z.literal('CNY'), source: z.literal('user-screenshot'),
  importedAt: z.iso.datetime(), snapshotDate: z.iso.date().nullable(),
  snapshotTime: z.string().regex(/^\d{2}:\d{2}$/), timeZone: z.literal('Asia/Shanghai'),
  accountSnapshot: z.strictObject({
    withdrawableYuan: z.number().nonnegative(),
    wealthManagementAssetsYuan: z.number().nonnegative(),
    wealthManagementYesterdayIncomeYuan: z.number(),
  }).optional(),
  notes: z.array(z.string().max(500)).max(10), positions: z.array(holdingSchema).max(100),
}).refine(value => new Set(value.positions.map(position => position.symbol)).size === value.positions.length, '证券代码不能重复');
export type Holdings = z.infer<typeof holdingsSchema>;
export function holdingsTotals(holdings: Holdings) {
  const marketValueYuan = holdings.positions.reduce((sum, position) => sum + position.snapshotMarketValueYuan, 0);
  const profitLossYuan = holdings.positions.reduce((sum, position) => sum + position.reportedProfitLossYuan, 0);
  return { marketValueYuan: Math.round(marketValueYuan * 100) / 100, profitLossYuan: Math.round(profitLossYuan * 100) / 100 };
}

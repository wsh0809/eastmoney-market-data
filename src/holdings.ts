import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { holdingsSchema } from './holdings-schema.ts';
import type { Holdings } from './holdings-schema.ts';

export function holdingsDigest(value: Holdings | null): string | null {
  return value ? createHash('sha256').update(JSON.stringify(value)).digest('hex') : null;
}
export async function readHoldings(file = process.env['HOLDINGS_FILE'] ?? fileURLToPath(new URL('../config/holdings.json', import.meta.url))): Promise<Holdings | null> {
  try { return holdingsSchema.parse(JSON.parse(await readFile(file, 'utf8'))); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw new Error('持仓 JSON 无法读取或格式无效，请检查本地 holdings.json，修复前不启动分析。');
  }
}

export async function readHeldSymbols(): Promise<string[] | null> {
  const holdings = await readHoldings().catch(() => null);
  return holdings?.positions.filter(position => position.quantity > 0).map(position => position.symbol) ?? null;
}

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const envelope = z.object({ version: z.literal(1), savedAt: z.iso.datetime(),
  expiresAt: z.number().finite().nullable(), value: z.unknown() });
export type ArchiveRecord<T> = { value: T; savedAt: string; expiresAt: number | null };
export function createArchive(options: { directory?: string; now?: () => number } = {}) {
  const directory = resolve(options.directory ?? process.env['DATA_DIR'] ?? fileURLToPath(new URL('../data', import.meta.url)));
  const now = options.now ?? Date.now;
  const problems = new Set<string>();
  function path(namespace: string, key: string): string {
    if (!/^[a-z][a-z0-9-]{0,50}$/.test(namespace) || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,180}$/.test(key)) {
      throw new Error('归档名称无效。');
    }
    return join(directory, namespace, `${key}.json`);
  }
  function problem(action: string, error: unknown): void {
    const code = z.looseObject({ code: z.string() }).safeParse(error);
    if (problems.size < 8) problems.add(`本地归档${action}失败（${code.success ? code.data.code : '文件格式无效'}），请检查数据目录。`);
  }
  async function read<T>(namespace: string, key: string, schema: z.ZodType<T>): Promise<ArchiveRecord<T> | null> {
    try {
      const file = path(namespace, key);
      const decoded: unknown = JSON.parse(await readFile(file, 'utf8'));
      const parsed = envelope.parse(decoded);
      return { value: schema.parse(parsed.value), savedAt: parsed.savedAt, expiresAt: parsed.expiresAt };
    } catch (error) {
      if (!z.looseObject({ code: z.literal('ENOENT') }).safeParse(error).success) problem('读取', error);
      return null;
    }
  }
  async function write<T>(namespace: string, key: string, value: T, expiresAt: number | null = null): Promise<boolean> {
    try {
      const file = path(namespace, key);
      await mkdir(join(directory, namespace), { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, savedAt: new Date(now()).toISOString(), expiresAt, value }, null, 2) + '\n');
      await rename(temporary, file);
      return true;
    } catch (error) { problem('保存', error); return false; }
  }
  return { directory, read, write, issues: () => [...problems],
    fresh: (record: ArchiveRecord<unknown>) => record.expiresAt === null || record.expiresAt > now() };
}
export type Archive = ReturnType<typeof createArchive>;

import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { llmOutputSchema } from './llm-schema.ts';
import type { CodexInfo, LlmOutput } from './llm-schema.ts';
import { buildLlmPrompt, validateLlmCoverage } from './llm-input.ts';
import type { LlmInput } from './llm-input.ts';

export type CodexRunner = {
  getInfo: () => Promise<CodexInfo>;
  analyze: (input: LlmInput) => Promise<LlmOutput>;
  cancel?: () => void;
};
const configSchema = z.looseObject({ model: z.string().optional(), model_provider: z.string().optional(),
  model_reasoning_effort: z.string().optional(), profile: z.string().optional(),
  mcp_servers: z.record(z.string(), z.unknown()).optional(), profiles: z.record(z.string(), z.unknown()).optional() });

export async function readCodexSettings(directory: string) {
  async function read(name: string) {
    try { return configSchema.parse(parse(await readFile(join(directory, name), 'utf8'))); }
    catch (error) {
      if (z.looseObject({ code: z.literal('ENOENT') }).safeParse(error).success) return configSchema.parse({});
      throw new Error('Codex 配置无法解析，请检查本机 config.toml。');
    }
  }
  const root = await read('config.toml');
  let selected = root;
  const servers = new Set(Object.keys(root.mcp_servers ?? {}));
  if (root.profile && /^[A-Za-z0-9_-]+$/.test(root.profile)) {
    const inline = configSchema.safeParse(root.profiles?.[root.profile] ?? {});
    const profile = await read(`${root.profile}.config.toml`);
    selected = { ...root, ...(inline.success ? inline.data : {}), ...profile };
    for (const layer of [inline.success ? inline.data.mcp_servers : undefined, profile.mcp_servers]) {
      for (const name of Object.keys(layer ?? {})) servers.add(name);
    }
  }
  // Only this allowlist leaves the config reader. Credentials and provider headers are never copied.
  return { model: selected.model ?? 'Codex 默认模型', provider: selected.model_provider ?? 'openai',
    reasoningEffort: selected.model_reasoning_effort ?? 'Codex 默认', servers: [...servers] };
}

export function commandOutput(command: string, args: string[], options: {
  cwd?: string; input?: string; timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv;
} = {}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false, failure: Error | null = null;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    function stop(message: string) {
      if (settled || failure) return;
      failure = new Error(message); child.kill('SIGTERM');
      forceTimer = setTimeout(() => child.kill('SIGKILL'), 1500);
      forceTimer.unref();
    }
    const timer = setTimeout(() => stop('Codex 分析超时，请稍后重试或检查模型服务。'), options.timeoutMs ?? 180_000);
    const abort = () => stop('Codex 分析已中止。');
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) abort();
    function cleanup() { clearTimeout(timer); if (forceTimer) clearTimeout(forceTimer); options.signal?.removeEventListener('abort', abort); }
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (failure) return;
      stdout += chunk;
      if (Buffer.byteLength(stdout) > 1_000_000) stop('Codex 返回内容过大，本次结果未保存。');
    });
    child.stderr.on('data', (chunk: string) => { if (stderr.length < 12000) stderr += chunk; });
    child.stdin.on('error', () => { /* A failed executable can close stdin before emitting its exit. */ });
    child.on('error', () => { if (!settled) { settled = true; cleanup(); reject(new Error('无法启动 Codex CLI，请确认服务启动环境的 PATH 中包含 codex。')); } });
    child.on('close', code => {
      if (settled) return;
      settled = true; cleanup();
      if (failure) reject(failure); else resolve({ stdout, stderr, code });
    });
    child.stdin.end(options.input ?? '');
  });
}

export function createCodexRunner(options: { command?: string; home?: string; timeoutMs?: number } = {}): CodexRunner {
  const command = options.command ?? process.env['CODEX_BIN'] ?? 'codex';
  const home = options.home ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex');
  const env = { ...process.env, CODEX_HOME: home };
  let infoCache: { until: number; info: CodexInfo } | null = null;
  let active: AbortController | null = null;
  async function getInfo(): Promise<CodexInfo> {
    if (infoCache && infoCache.until > Date.now()) return infoCache.info;
    let info: CodexInfo;
    try {
      const settings = await readCodexSettings(home);
      const [version, login] = await Promise.all([
        commandOutput(command, ['--version'], { timeoutMs: 8000, env }),
        commandOutput(command, ['login', 'status'], { timeoutMs: 8000, env }),
      ]);
      const status = `${login.stdout} ${login.stderr}`.toLowerCase();
      info = { available: version.code === 0, authenticated: login.code === 0,
        model: settings.model, provider: settings.provider, reasoningEffort: settings.reasoningEffort,
        loginMode: status.includes('chatgpt') ? 'ChatGPT 登录' : login.code === 0 ? '已登录 Codex' : '未登录',
        version: /codex-cli [\d.]+/.exec(version.stdout)?.[0] ?? 'Codex CLI',
        message: version.code !== 0 ? '未检测到可用 Codex CLI。' : login.code !== 0 ? '请先在本机终端运行 codex login。' : null };
    } catch (error) {
      info = { available: false, authenticated: false, model: 'Codex 默认模型', provider: '未知',
        reasoningEffort: '未知', loginMode: '未确认', version: '',
        message: error instanceof Error ? error.message : '无法读取本机 Codex 配置。' };
    }
    infoCache = { until: Date.now() + 60_000, info }; return info;
  }
  async function analyze(input: LlmInput): Promise<LlmOutput> {
    const info = await getInfo();
    if (!info.available || !info.authenticated) throw new Error(info.message ?? '本机 Codex 尚不可用。');
    if (active) throw new Error('已有 Codex 分析正在运行。');
    const directory = await mkdtemp(join(tmpdir(), 'eastmoney-llm-'));
    const controller = new AbortController(); active = controller;
    try {
      const schemaPath = join(directory, 'response-schema.json'), outputPath = join(directory, 'response.json');
      await writeFile(schemaPath, JSON.stringify(z.toJSONSchema(llmOutputSchema, { target: 'draft-7' })), { mode: 0o600 });
      const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never',
        '--json', '-C', directory, '--output-schema', schemaPath, '--output-last-message', outputPath,
        '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
        '-c', 'skills.include_instructions=false', '-c', 'skills.bundled.enabled=false', '-c', 'mcp_servers={}'];
      for (const feature of ['shell_tool', 'multi_agent', 'apps', 'plugins', 'remote_plugin', 'hooks',
        'browser_use', 'computer_use', 'image_generation', 'memories', 'skill_search']) args.push('--disable', feature);
      args.push('-');
      const result = await commandOutput(command, args, { cwd: directory, input: buildLlmPrompt(input),
        timeoutMs: options.timeoutMs ?? 180_000, signal: controller.signal, env });
      if (result.code !== 0) {
        // CLI diagnostics may contain credentials/provider details; expose only a classified message.
        const log = `${result.stdout} ${result.stderr}`.toLowerCase();
        if (/429|rate.limit|quota|usage.limit/.test(log)) throw new Error('Codex 额度或请求频率受限，请稍后重试。');
        if (/unauthorized|401|login|authentication/.test(log)) throw new Error('Codex 登录可能已过期，请在本机终端检查 codex login status。');
        throw new Error('Codex 执行失败，请检查当前模型服务、网络和 CLI 配置后重试。');
      }
      let raw: string;
      try { raw = await readFile(outputPath, 'utf8'); }
      catch { throw new Error('Codex 执行结束但没有返回结构化结果，请检查模型服务。'); }
      if (Buffer.byteLength(raw) > 500_000) throw new Error('Codex 结果超出允许大小。');
      let output: LlmOutput;
      try { const value: unknown = JSON.parse(raw); output = llmOutputSchema.parse(value); }
      catch { throw new Error('Codex 返回结果未通过结构校验，本次结果未展示。'); }
      validateLlmCoverage(output, input);
      return output;
    } finally {
      active = null; await rm(directory, { recursive: true, force: true });
    }
  }
  return { getInfo, analyze, cancel: () => active?.abort() };
}

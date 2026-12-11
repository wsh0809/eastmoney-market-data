import { randomUUID } from 'node:crypto';
import type { DashboardService } from './dashboard.ts';
import { createArchive } from './archive.ts';
import type { Archive } from './archive.ts';
import { createCodexRunner } from './codex-runner.ts';
import type { CodexRunner } from './codex-runner.ts';
import { buildLlmInput, watchlistKey, validateLlmCoverage } from './llm-input.ts';
import { llmOutputSchema, llmReportSchema } from './llm-schema.ts';
import type { LlmReport, LlmState } from './llm-schema.ts';
import { beijingDate } from './intraday.ts';
import { readHoldings, holdingsDigest } from './holdings.ts';
import type { Holdings } from './holdings-schema.ts';

export function createLlmService(options: { dashboard: DashboardService; archive?: Archive | null; runner?: CodexRunner; now?: () => number;
  readHoldings?: () => Promise<Holdings | null> }) {
  const now = options.now ?? Date.now;
  const archive = options.archive === undefined ? createArchive({ now }) : options.archive;
  const runner = options.runner ?? createCodexRunner();
  const loadHoldings = options.readHoldings ?? readHoldings;
  let job: { key: string; startedAt: string } | null = null;
  let lastReport: { key: string; report: LlmReport } | null = null;
  let lastError: { key: string; message: string } | null = null;
  async function currentKey() {
    const config = await options.dashboard.readConfig();
    if (!config.success) throw new Error(config.error.message);
    const symbols = config.data.config.stocks.filter(stock => stock.enabled).map(stock => stock.symbol);
    return `${beijingDate(now())}-${watchlistKey(symbols)}`;
  }
  async function getState(): Promise<LlmState> {
    const [key, info, portfolio] = await Promise.all([currentKey(), runner.getInfo(),
      loadHoldings().then(holdings => ({ holdings, error: null as string | null }))
        .catch(() => ({ holdings: null, error: '持仓 JSON 无法读取或格式无效，请修复后再分析。' }))]);
    if (lastReport?.key !== key) {
      const stored = await archive?.read('llm-latest', key, llmReportSchema);
      // A job may finish while the archive read is pending. Do not erase its newer in-memory result.
      if (lastReport?.key !== key) lastReport = stored ? { key, report: stored.value } : null;
    }
    return { status: job ? 'running' : lastError?.key === key ? 'error' : lastReport ? 'success' : 'idle',
      info, startedAt: job?.startedAt ?? null, error: lastError?.key === key ? lastError.message : null,
      report: lastReport?.report ?? null, holdings: portfolio.holdings, holdingsError: portfolio.error,
      reportHoldingsChanged: lastReport !== null && (portfolio.error !== null
        || lastReport.report.holdingsDigest !== holdingsDigest(portfolio.holdings)) };
  }
  async function start(): Promise<LlmState> {
    const state = await getState();
    if (job) return state;
    if (state.holdingsError) throw new Error(state.holdingsError);
    if (!state.info.available || !state.info.authenticated) throw new Error(state.info.message ?? '本机 Codex 尚不可用。');
    const key = await currentKey();
    // Recheck after awaits so simultaneous clicks cannot launch duplicate model calls.
    if (job) return getState();
    const startedAt = new Date(now()).toISOString();
    job = { key, startedAt }; lastError = null;
    void (async () => {
      try {
        const dashboard = await options.dashboard.getDashboard(true);
        if (!dashboard.success) throw new Error(dashboard.error.message);
        if (`${dashboard.data.date}-${watchlistKey(dashboard.data.items.map(item => item.stock.symbol))}` !== key) {
          throw new Error('日期或观察列表已变化，请重新点击分析。');
        }
        if (dashboard.data.items.every(item => item.snapshot === null)) throw new Error('当前没有可用行情，暂不生成今日操作建议。');
        const input = buildLlmInput(dashboard.data, now(), state.holdings);
        const output = llmOutputSchema.parse(await runner.analyze(input));
        validateLlmCoverage(output, input);
        const report: LlmReport = { id: randomUUID(), date: dashboard.data.date, tomorrowDate: input.tomorrowDate,
          startedAt, completedAt: new Date(now()).toISOString(), dataCompletedAt: dashboard.data.completedAt,
          model: state.info.model, provider: state.info.provider, reasoningEffort: state.info.reasoningEffort,
          names: input.names, evidence: input.evidence, output, inputDigest: input.digest, archiveSaved: archive !== null,
          holdings: state.holdings, holdingsDigest: holdingsDigest(state.holdings) };
        // Archive the authorized market/portfolio snapshot; credentials never enter these records.
        const saved = await archive?.write('llm-reports', `${key}-${report.id}`, { report, input: input.packet });
        report.archiveSaved = saved === true;
        const latestSaved = await archive?.write('llm-latest', key, report);
        if (latestSaved === false) report.archiveSaved = false;
        lastReport = { key, report };
      } catch (error) {
        lastError = { key, message: error instanceof Error && !(error instanceof Error && error.name === 'ZodError')
          ? error.message : '模型返回结果不符合要求，本次结果未展示。' };
      } finally { job = null; }
    })();
    return getState();
  }
  return { getState, start, close: () => runner.cancel?.() };
}
export type LlmService = ReturnType<typeof createLlmService>;

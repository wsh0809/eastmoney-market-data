import type { CodexInfo, LlmOutput, LlmReport, LlmState } from '../src/llm-schema.ts';
import type { DashboardData } from '../src/dashboard-schema.ts';
import { buildLlmInput } from '../src/llm-input.ts';

export const testCodexInfo: CodexInfo = { available: true, authenticated: true, model: 'test-model', provider: 'fixture',
  reasoningEffort: 'test', loginMode: '测试登录', version: 'test', message: null };
export function testLlmOutput(symbol = '600127'): LlmOutput {
  return { summary: '测试摘要', limitations: ['测试数据，仅验证软件行为。'], items: [{ symbol, judgment: '<img src=x onerror=alert(1)>测试判断',
    today: { flatPosition: '等待条件确认。', holdingPosition: '若有持仓，关注失效条件。', reason: '依据测试行情。' },
    tomorrow: { watch: ['观察成交量。'], trigger: '测试触发条件。', invalidation: '测试失效条件。' },
    risks: ['数据可能延迟。'], evidenceIds: [`${symbol}.snapshot`] }] };
}
export const idleLlmState: LlmState = { status: 'idle', info: testCodexInfo, startedAt: null, error: null, report: null, holdings: null, holdingsError: null, reportHoldingsChanged: false };
export function testLlmReport(data: DashboardData, now: number): LlmReport {
  const input = buildLlmInput(data, now);
  return { id: 'test-report', date: data.date, tomorrowDate: input.tomorrowDate, startedAt: new Date(now).toISOString(),
    completedAt: new Date(now).toISOString(), dataCompletedAt: data.completedAt, model: testCodexInfo.model,
    provider: testCodexInfo.provider, reasoningEffort: testCodexInfo.reasoningEffort, names: input.names,
    evidence: input.evidence, output: testLlmOutput(), inputDigest: input.digest, archiveSaved: true, holdings: null, holdingsDigest: null };
}

export const testHoldings: import('../src/holdings-schema.ts').Holdings = {
  version: 1, currency: 'CNY', source: 'user-screenshot', importedAt: new Date(1793670000000).toISOString(),
  snapshotDate: null, snapshotTime: '10:15', timeZone: 'Asia/Shanghai', notes: ['离线测试持仓，非用户真实数据。'],
  positions: [{ symbol: '600127', name: '<img src=x onerror=alert(1)>测试持仓', quantity: 170, availableQuantity: 80,
    costPrice: 12.345, snapshotPrice: 10.25, snapshotMarketValueYuan: 1742.5,
    reportedProfitLossYuan: -356.48, reportedProfitLossPercent: -16.99 }],
};

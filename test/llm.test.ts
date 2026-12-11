import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { createArchive } from '../src/archive.ts';
import { commandOutput, readCodexSettings } from '../src/codex-runner.ts';
import { buildLlmInput, buildLlmPrompt, validateLlmCoverage } from '../src/llm-input.ts';
import { createLlmService } from '../src/llm-service.ts';
import { readHoldings, holdingsDigest } from '../src/holdings.ts';
import { holdingsSchema, holdingsTotals } from '../src/holdings-schema.ts';
import type { LlmState } from '../src/llm-schema.ts';
import { createDashboardService } from '../src/dashboard.ts';
import { createHttpServer } from '../src/http-server.ts';
import { createEastmoneyClient } from '../src/eastmoney.ts';
import { dashboardNow, dashboardSnapshot, dashboardIntraday, readDashboardConfig, researchFixtureClient, contextFixtureClient } from './dashboard-fixtures.ts';
import { testCodexInfo, testLlmOutput, testHoldings } from './llm-fixtures.ts';

async function fixtureDashboard() {
  const snapshot = await dashboardSnapshot(), intraday = await dashboardIntraday();
  return createDashboardService({ now: () => dashboardNow, archive: null, readConfig: readDashboardConfig,
    researchClient: researchFixtureClient, contextClient: contextFixtureClient,
    snapshotClient: { getSnapshot: async () => ({ success: true, data: snapshot }) },
    intradayClient: { getIntraday: async () => ({ success: true, data: intraday }) } });
}
async function finished(service: ReturnType<typeof createLlmService>): Promise<LlmState> {
  for (let n = 0; n < 100; n++) { const state = await service.getState(); if (state.status !== 'running') return state; await delay(5); }
  throw new Error('Test job did not settle');
}

describe('Codex配置与模型输入边界', () => {
  it('should read selected model/profile fields without exporting credentials or dropping inherited MCP names', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'eastmoney-codex-config-test-'));
    try {
      await writeFile(join(directory, 'config.toml'), 'model="root-model"\nprofile="research"\n[mcp_servers.root]\ncommand="ignored"\n[profiles.research.mcp_servers.inline]\ncommand="ignored"\n[model_providers.private]\napi_key="sk-do-not-export"\n');
      await writeFile(join(directory, 'research.config.toml'), 'model="profile-model"\nmodel_reasoning_effort="high"\n[mcp_servers.profile]\ncommand="ignored"\n');
      const settings = await readCodexSettings(directory);
      assert.equal(settings.model, 'profile-model'); assert.equal(settings.reasoningEffort, 'high');
      assert.deepEqual(settings.servers.sort(), ['inline', 'profile', 'root']);
      assert.ok(!JSON.stringify(settings).includes('sk-do-not-export'));
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('should build bounded public facts with dates and reject missing securities or cross-security evidence', async () => {
    const dashboard = await fixtureDashboard(), data = await dashboard.getDashboard(); assert.ok(data.success);
    const input = buildLlmInput(data.data, dashboardNow);
    assert.equal(input.packet.tomorrowDate, '2026-11-03');
    assert.equal(input.packet.holdings, null);
    assert.ok(!JSON.stringify(input.packet).includes('output.directory'));
    assert.match(buildLlmPrompt(input), /不可信的数据/);
    assert.match(buildLlmPrompt(input), /收盘后/);
    validateLlmCoverage(testLlmOutput(), input);
    assert.throws(() => validateLlmCoverage(testLlmOutput('000001'), input), /证券列表/);
    const bad = testLlmOutput(); bad.items[0]!.evidenceIds = ['000001.snapshot'];
    assert.throws(() => validateLlmCoverage(bad, input), /依据引用/);
  });
  it('should terminate timed-out subprocesses and report missing executables without exposing raw diagnostics', async () => {
    await assert.rejects(commandOutput(process.execPath, ['-e', 'setTimeout(()=>{},10000)'], { timeoutMs: 40 }), /超时/);
    await assert.rejects(commandOutput('/missing-codex-test', [], { timeoutMs: 1000 }), /无法启动/);
  });
});

describe('手动LLM任务、归档与HTTP边界', () => {
  it('should coalesce simultaneous clicks, archive a valid result and restore it without invoking the model', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'eastmoney-llm-test-'));
    try {
      const dashboard = await fixtureDashboard();
      let calls = 0, now = dashboardNow;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const runner = { getInfo: async () => testCodexInfo, analyze: async () => { calls++; await gate; return testLlmOutput(); } };
      const service = createLlmService({ dashboard, readHoldings: async () => null, runner, now: () => now, archive: createArchive({ directory, now: () => now }) });
      await Promise.all([service.start(), service.start()]);
      for (let n = 0; calls === 0 && n < 20; n++) await delay(2);
      assert.equal(calls, 1); release();
      const done = await finished(service);
      assert.equal(done.status, 'success'); assert.ok(done.report?.archiveSaved);
      const restored = createLlmService({ dashboard, readHoldings: async () => null, now: () => now, archive: createArchive({ directory }),
        runner: { getInfo: async () => testCodexInfo, analyze: async () => { throw new Error('Must not invoke model'); } } });
      assert.equal((await restored.getState()).report?.id, done.report.id);
      now += 86400000;
      assert.equal((await restored.getState()).report, null);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('should retain the previous valid report when a new model result contains invalid evidence', async () => {
    const dashboard = await fixtureDashboard(); let invalid = false;
    const service = createLlmService({ dashboard, readHoldings: async () => null, archive: null, now: () => dashboardNow,
      runner: { getInfo: async () => testCodexInfo, analyze: async () => {
        const value = testLlmOutput(); if (invalid) value.items[0]!.evidenceIds = ['invented']; return value;
      } } });
    await service.start(); const first = await finished(service); assert.ok(first.report);
    invalid = true; await service.start(); const failed = await finished(service);
    assert.equal(failed.status, 'error'); assert.match(failed.error ?? '', /依据引用/);
    assert.equal(failed.report?.id, first.report.id);
  });
  it('should require a manual JSON POST, reject foreign origins and avoid model calls on status reads', async () => {
    const dashboard = await fixtureDashboard(); let calls = 0;
    const service = createLlmService({ dashboard, readHoldings: async () => null, archive: null, now: () => dashboardNow,
      runner: { getInfo: async () => testCodexInfo, analyze: async () => { calls++; return testLlmOutput(); } } });
    const server = createHttpServer(createEastmoneyClient(), dashboard, service);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'market-dashboard' };
    try {
      assert.equal((await fetch(`${base}/api/llm/analysis`)).status, 200); assert.equal(calls, 0);
      assert.equal((await fetch(`${base}/api/llm/analysis`, { method: 'POST', body: '{}' })).status, 403);
      assert.equal((await fetch(`${base}/api/llm/analysis`, { method: 'POST', headers: { ...headers, Origin: 'https://foreign.example' }, body: '{}' })).status, 403);
      assert.equal((await fetch(`${base}/api/llm/analysis`, { method: 'POST', headers, body: '{"prompt":"arbitrary"}' })).status, 400);
      assert.equal(calls, 0);
      assert.equal((await fetch(`${base}/api/llm/analysis`, { method: 'POST', headers: { ...headers, Origin: base }, body: '{}' })).status, 202);
      await finished(service); assert.equal(calls, 1);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});


describe('本地持仓输入与报告版本', () => {
  it('should preserve reported values, validate files and keep unknown dates explicit', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'eastmoney-holdings-test-'));
    const file = join(directory, 'holdings.json');
    try {
      assert.equal(await readHoldings(file), null);
      await writeFile(file, JSON.stringify(testHoldings));
      const holdings = await readHoldings(file); assert.ok(holdings);
      assert.equal(holdings.snapshotDate, null);
      assert.deepEqual(holdingsTotals(holdings), { marketValueYuan: 1742.5, profitLossYuan: -356.48 });
      assert.equal(holdings.positions[0]?.costPrice, 12.345);
      assert.equal(holdingsSchema.safeParse({ ...holdings, positions: [...holdings.positions, ...holdings.positions] }).success, false);
      assert.equal(holdingsSchema.safeParse({ ...holdings, positions: [{ ...holdings.positions[0], availableQuantity: 171 }] }).success, false);
      await writeFile(file, '{broken');
      await assert.rejects(readHoldings(file), /格式无效/);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('should supply per-security portfolio facts and require the model to reference them', async () => {
    const data = await (await fixtureDashboard()).getDashboard(); assert.ok(data.success);
    const input = buildLlmInput(data.data, dashboardNow, testHoldings);
    assert.equal(input.packet.holdings?.positions[0]?.availableQuantity, 80);
    assert.equal(input.packet.holdings?.totals.profitLossYuan, -356.48);
    const ref = input.evidence.find(fact => fact.id === '600127.holding');
    assert.match(ref?.asOf ?? '', /日期未知/); assert.deepEqual(ref?.sources, []);
    assert.match(buildLlmPrompt(input), /不因成本高或亏损大/);
    assert.match(JSON.stringify(input.packet), /quoteBasedEstimate/);
    const output = testLlmOutput();
    assert.throws(() => validateLlmCoverage(output, input), /未引用已提供的持仓/);
    output.items[0]!.evidenceIds.push('600127.holding');
    validateLlmCoverage(output, input);
  });
  it('should invalidate holdings context after edits without calling the model and block malformed holdings', async () => {
    const dashboard = await fixtureDashboard();
    let holdings: typeof testHoldings | null = null, invalid = false, calls = 0;
    const service = createLlmService({ dashboard, archive: null, now: () => dashboardNow,
      readHoldings: async () => { if (invalid) throw new Error('sensitive raw details'); return holdings; },
      runner: { getInfo: async () => testCodexInfo, analyze: async input => {
        calls++; const output = testLlmOutput();
        if (input.packet.holdings) output.items[0]!.evidenceIds.push('600127.holding');
        return output;
      } } });
    await service.start(); const first = await finished(service); assert.ok(first.report);
    holdings = structuredClone(testHoldings);
    const changed = await service.getState();
    assert.equal(changed.report?.id, first.report.id); assert.equal(changed.reportHoldingsChanged, true); assert.equal(calls, 1);
    await service.start(); const second = await finished(service);
    assert.equal(second.status, 'success'); assert.equal(second.reportHoldingsChanged, false);
    assert.equal(second.report?.holdingsDigest, holdingsDigest(holdings)); assert.equal(calls, 2);
    holdings.positions[0]!.quantity = 300;
    assert.equal((await service.getState()).reportHoldingsChanged, true);
    invalid = true;
    assert.match((await service.getState()).holdingsError ?? '', /格式无效/);
    await assert.rejects(service.start(), /格式无效/); assert.equal(calls, 2);
  });
});

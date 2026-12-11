import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it } from 'node:test';
import { createDashboardService } from '../src/dashboard.ts';
import type { DashboardService } from '../src/dashboard.ts';
import type { DashboardItem } from '../src/dashboard-schema.ts';
import { emptyAlertCheckpoint, evaluatePriceAlerts } from '../src/price-alerts.ts';
import { createAlertService } from '../src/alert-service.ts';
import { createArchive } from '../src/archive.ts';
import { createHttpServer } from '../src/http-server.ts';
import { alertResponseSchema } from '../src/alert-schema.ts';
import { dashboardSnapshot, dashboardIntraday, dashboardNow, readDashboardConfig, researchFixtureClient, contextFixtureClient } from './dashboard-fixtures.ts';

const start = Date.parse('2026-11-04T10:00:00+08:00');
async function fixtures() {
  const snapshot = await dashboardSnapshot(), intraday = await dashboardIntraday();
  const dashboard = createDashboardService({ now: () => dashboardNow, archive: null, readConfig: readDashboardConfig,
    researchClient: researchFixtureClient, contextClient: contextFixtureClient,
    snapshotClient: { getSnapshot: async () => ({ success: true, data: snapshot }) },
    intradayClient: { getIntraday: async () => ({ success: true, data: intraday }) } });
  const data = await dashboard.getDashboard(); assert.ok(data.success);
  const base = data.data.items[0]!;
  function item(price: number, time = start): DashboardItem {
    return { ...structuredClone(base), snapshot: { ...snapshot, quoteTime: new Date(time).toISOString(),
      quoteTimeBeijing: new Date(time + 8 * 3600000).toISOString().slice(0, 19), freshness: 'recent', ageSeconds: 0,
      quote: { ...snapshot.quote, latestPrice: price, previousClose: 100, changePercent: price - 100 } } };
  }
  return { item, data: data.data, dashboard };
}
describe('跌幅阈值、有效行情和去重', () => {
  it('should trigger strictly beyond 2% within five minutes and beyond 5% daily, with cooldown and daily deduplication', async () => {
    const { item } = await fixtures(); let state = emptyAlertCheckpoint('2026-11-04');
    function check(price: number, seconds: number) {
      const value = evaluatePriceAlerts([item(price, start + seconds * 1000)], state, start + seconds * 1000);
      state = value.state; return value.events;
    }
    assert.equal(check(100, 0).length, 0);
    assert.equal(check(98, 30).length, 0);
    assert.deepEqual(check(97.9, 60).map(event => event.kind), ['rapid']);
    assert.equal(check(95, 90).length, 0);
    assert.deepEqual(check(94.9, 120).map(event => event.kind), ['daily']);
    assert.equal(check(94.9, 120).length, 0);
    assert.equal(check(100, 240).length, 0);
    assert.equal(check(97, 270).length, 0);
    assert.equal(check(100, 660).length, 0);
    assert.deepEqual(check(97, 690).map(event => event.kind), ['rapid']);
    assert.equal(check(94, 720).length, 0);
    state = evaluatePriceAlerts([], state, start + 750000).state;
    assert.equal(check(94, 780).length, 0, 'Temporarily removing/re-adding a symbol must retain daily and cooldown markers');
  });
  it('should ignore stale, retained, future and out-of-order quotes and avoid comparing across lunch or days', async () => {
    const { item } = await fixtures(); const state = evaluatePriceAlerts([item(100)], emptyAlertCheckpoint('2026-11-04'), start).state;
    const stale = item(90, start - 121000);
    assert.equal(evaluatePriceAlerts([stale], state, start).events.length, 0);
    const retained = item(90, start + 30000); retained.snapshotRetained = true;
    assert.equal(evaluatePriceAlerts([retained], state, start + 30000).events.length, 0);
    assert.equal(evaluatePriceAlerts([item(90, start + 60000)], state, start).events.length, 0);
    assert.equal(evaluatePriceAlerts([item(90)], state, start + 30000).events.length, 0);
    const morning = Date.parse('2026-11-04T11:29:59+08:00'), afternoon = Date.parse('2026-11-04T13:00:00+08:00');
    const beforeLunch = evaluatePriceAlerts([item(110, morning)], emptyAlertCheckpoint('2026-11-04'), morning).state;
    assert.equal(evaluatePriceAlerts([item(100, afternoon)], beforeLunch, afternoon).events.length, 0);
    const nextDay = Date.parse('2026-11-05T10:00:00+08:00');
    assert.deepEqual(evaluatePriceAlerts([item(94, nextDay)], state, nextDay).events.map(event => event.kind), ['daily']);
    const gap = start + 301000;
    assert.equal(evaluatePriceAlerts([item(97, gap)], state, gap).events.length, 0);
  });
});
describe('服务端告警监控与桌面通知', () => {
  it('should coalesce background checks, archive dedupe across restart, retain daily flags across outages and pause after close', async () => {
    const { item, data, dashboard } = await fixtures();
    const directory = await mkdtemp(join(tmpdir(), 'market-alerts-'));
    let now = start, price = 94, unavailable = false, calls = 0, notifications = 0;
    const source: DashboardService = { ...dashboard, getDashboard: async () => {
      calls++; return { success: true, data: { ...data, items: [unavailable ? { ...item(price, now), snapshot: null } : item(price, now)] } };
    } };
    const notifier = { supported: true, send: async () => { notifications++; } };
    try {
      const service = createAlertService({ dashboard: source, now: () => now, archive: createArchive({ directory }), notifier });
      await Promise.all([service.check(), service.check()]); assert.equal(calls, 1); assert.equal(notifications, 1);
      assert.equal((await service.getState()).events[0]?.notification, 'submitted');
      await service.check(); assert.equal(calls, 1);
      const restored = createAlertService({ dashboard: source, now: () => now, archive: createArchive({ directory }), notifier });
      now += 30000; await restored.check(); assert.equal(notifications, 1);
      unavailable = true; now += 30000; await restored.check();
      unavailable = false; now += 30000; await restored.check(); assert.equal(notifications, 1);
      now = Date.parse('2026-11-04T15:00:00+08:00'); const before = calls;
      await restored.check(); assert.equal(calls, before);
      await restored.setEnabled(false);
      const disabled = createAlertService({ dashboard: source, now: () => now, archive: createArchive({ directory }), notifier });
      assert.equal((await disabled.getState()).enabled, false);
      now = Date.parse('2026-11-05T10:00:00+08:00'); await disabled.check(); assert.equal(calls, before);
      price = 100; await restored.close(); await service.close(); await disabled.close();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  it('should record notification failure accurately and protect notification POSTs against foreign origins or arbitrary text', async () => {
    const { item, data, dashboard } = await fixtures(); let sends = 0;
    const service = createAlertService({ dashboard: { ...dashboard, getDashboard: async () => ({ success: true, data: { ...data, items: [item(94)] } }) },
      archive: null, now: () => start, notifier: { supported: true, send: async () => { sends++; throw new Error('Private native diagnostic'); } } });
    await service.check(); assert.equal((await service.getState()).events[0]?.notification, 'failed');
    assert.ok(!(JSON.stringify(await service.getState())).includes('Private native diagnostic'));
    const server = createHttpServer(undefined, dashboard, undefined, service);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}`, headers = { 'Content-Type': 'application/json', 'X-Requested-With': 'market-dashboard' };
    try {
      assert.equal(alertResponseSchema.safeParse(await (await fetch(`${url}/api/alerts`)).json()).success, true);
      assert.equal((await fetch(`${url}/api/alerts/test`, { method: 'POST', headers: { ...headers, Origin: 'https://foreign.example' }, body: '{}' })).status, 403);
      assert.equal((await fetch(`${url}/api/alerts/test`, { method: 'POST', headers, body: '{"text":"untrusted"}' })).status, 400);
      assert.equal(sends, 1);
      assert.equal((await fetch(`${url}/api/alerts/test`, { method: 'POST', headers, body: '{}' })).status, 503);
      assert.equal(sends, 2);
      assert.equal((await fetch(`${url}/api/alerts/settings`, { method: 'POST', headers, body: '{"enabled":false}' })).status, 200);
      assert.equal((await service.getState()).enabled, false);
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});

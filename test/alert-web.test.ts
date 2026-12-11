import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { renderDashboardPage } from '../src/dashboard-page.ts';
import { alertRules } from '../src/alert-schema.ts';
import { idleLlmState } from './llm-fixtures.ts';

describe('告警面板与通知操作', () => {
  it('should show monitoring and escaped logs, allow pausing, and label test notifications without inventing delivery success', async () => {
    const dom = new JSDOM(renderDashboardPage([]), { runScripts: 'outside-only', pretendToBeVisual: true, url: 'http://127.0.0.1:3002/' });
    const window = dom.window;
    let enabled = true, tests = 0;
    const state = () => ({ enabled, running: false, sessionLabel: '上午交易中', desktopSupported: true, desktopMessage: '通知可能受系统权限影响。',
      lastCheckedAt: '2026-11-04T02:00:00Z', lastFreshQuotes: 1, error: null, rules: alertRules, events: [{
        id: 'test-alert', symbol: '600127', name: '<img src=x onerror=alert(1)>测试', kind: 'daily', price: 94, referencePrice: 100,
        dropPercent: 6, quoteTime: '2026-11-04T02:00:00Z', createdAt: '2026-11-04T02:00:00Z', notification: 'submitted', notificationError: null,
      }] });
    Object.defineProperty(window, 'ResizeObserver', { value: class { observe() {} disconnect() {} } });
    Object.defineProperty(window, 'AbortSignal', { value: AbortSignal });
    Object.defineProperty(window, 'fetch', { value: async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/alerts')) {
        if (url.endsWith('/settings')) { assert.equal(init?.method, 'POST'); enabled = JSON.parse(String(init?.body)).enabled; }
        if (url.endsWith('/test')) { assert.equal(init?.method, 'POST'); assert.equal(init?.body, '{}'); tests++; }
        return Response.json({ success: true, data: state() });
      }
      if (url === '/api/llm/analysis') return Response.json({ success: true, data: idleLlmState });
      return Response.json({ success: false, error: { code: 'CONFIG_ERROR', message: '离线页面测试' } });
    } });
    window.Date.now = () => Date.parse('2026-11-04T10:00:00+08:00');
    window.setInterval = () => 1;
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    try {
      window.eval(await readFile(new URL('../public/dashboard.js', import.meta.url), 'utf8')); await settle();
      assert.match(window.document.getElementById('alert-status')?.textContent ?? '', /服务端每30秒监控/);
      assert.match(window.document.getElementById('alert-log')?.textContent ?? '', /已提交系统提示/);
      assert.equal(window.document.querySelectorAll('#alert-log img').length, 0);
      window.document.getElementById('alert-toggle')?.click(); await settle();
      assert.equal(enabled, false); assert.match(window.document.getElementById('alert-status')?.textContent ?? '', /告警已暂停/);
      window.document.getElementById('alert-test')?.click(); await settle(); assert.equal(tests, 1);
      assert.match(window.document.getElementById('alert-notice')?.textContent ?? '', /已提交 macOS.*若未看到/);
      window.document.getElementById('alert-toggle')?.click(); await settle(); assert.equal(enabled, true);
    } finally { dom.window.close(); }
  });
});

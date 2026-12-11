import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import { renderDashboardPage } from '../src/dashboard-page.ts';
import { createDashboardService } from '../src/dashboard.ts';
import { DASHBOARD_REFRESH_MS } from '../src/dashboard-schema.ts';
import { dashboardConfig, dashboardIntraday, dashboardNow, dashboardSnapshot, readDashboardConfig, researchFixtureClient, contextFixtureClient } from './dashboard-fixtures.ts';
import { alertRules } from '../src/alert-schema.ts';
import { idleLlmState, testLlmReport, testHoldings } from './llm-fixtures.ts';

describe('离线页面渲染与自动刷新', () => {
  it('should render real schema-valid fixtures, poll every 30 seconds and retain the view on network errors', async () => {
    const snapshot = await dashboardSnapshot();
    const intraday = await dashboardIntraday();
    const service = createDashboardService({
      researchClient: researchFixtureClient, archive: null,
      contextClient: { getContext: async () => ({ ...await contextFixtureClient.getContext('600127'), announcements: [{
        id: 'AN20261102001', title: '<img src=x onerror=alert(1)>减持计划', date: '2026-11-02', publishedAt: null,
        category: '减持', url: 'https://example.com/announcement', tags: ['减持/增持'],
      }] }) },
      now: () => dashboardNow, readConfig: readDashboardConfig,
      snapshotClient: { getSnapshot: async () => ({ success: true, data: snapshot }) },
      intradayClient: { getIntraday: async () => ({ success: true, data: intraday }) },
    });
    const payload = await service.getDashboard();
    assert.ok(payload.success);
    const llmReport = testLlmReport(payload.data, dashboardNow);
    llmReport.holdings = testHoldings;
    const portfolioState = { ...idleLlmState, holdings: testHoldings, reportHoldingsChanged: true };
    const script = await readFile(new URL('../public/dashboard.js', import.meta.url), 'utf8');
    // 纯离线 DOM 环境，不启动浏览器，也不访问任何网络地址。
    const dom = new JSDOM(renderDashboardPage(dashboardConfig.stocks), { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://dashboard.test/' });
    let now = dashboardNow;
    let fetches = 0;
    let fail = false;
    let modelCalls = 0;
    const timers: (() => void)[] = [];
    const window = dom.window;
    class Observer {
      constructor(privateCallback: ResizeObserverCallback) { this.callback = privateCallback; }
      callback: ResizeObserverCallback;
      observe(): void { this.callback([], this); }
      unobserve(): void {}
      disconnect(): void {}
    }
    Object.defineProperty(window, 'ResizeObserver', { value: Observer });
    Object.defineProperty(window, 'AbortSignal', { value: AbortSignal });
    Object.defineProperty(window, 'fetch', { value: async (url: string, init?: RequestInit) => {
      if (url === '/api/alerts') return Response.json({ success: true, data: { enabled: true, running: false, sessionLabel: '上午交易中', desktopSupported: true, desktopMessage: '测试通知', lastCheckedAt: null, lastFreshQuotes: 0, error: null, rules: alertRules, events: [] } });
      if (url === '/api/llm/analysis') {
        if (init?.method === 'POST') { modelCalls++; return Response.json({ success: true, data: { ...portfolioState, status: 'running', startedAt: new Date(now).toISOString() } }); }
        return Response.json({ success: true, data: modelCalls ? { ...portfolioState, reportHoldingsChanged: false, status: 'success', report: llmReport } : portfolioState });
      }
      fetches++;
      if (fail) throw new TypeError('Simulated test fetch failure');
      return Response.json(payload);
    } });
    window.Date.now = () => now;
    window.setInterval = handler => {
      timers.push(() => { if (typeof handler === 'function') handler(); });
      return timers.length;
    };
    try {
      window.eval(script);
      assert.match(window.document.getElementById('quote-rows')?.textContent ?? '', /正在获取/);
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(fetches, 1);
      assert.equal(window.document.querySelectorAll('.security').length, dashboardConfig.stocks.length);
      assert.equal(window.document.querySelectorAll('svg.price-chart').length, 1);
      assert.match(window.document.querySelector('.security h2')?.textContent ?? '', /金健米业/);
      const price = window.document.querySelector('.price strong')?.textContent;
      assert.equal(price, snapshot.quote.latestPrice?.toFixed(2));
      const quoteRow = window.document.querySelector('#quote-rows tr');
      assert.equal(window.document.querySelectorAll('#quote-rows tr').length, dashboardConfig.stocks.length);
      assert.equal(quoteRow?.querySelector('a')?.getAttribute('href'), '#security-0');
      assert.equal(quoteRow?.querySelector('.quote-latest')?.textContent, price);
      assert.equal(quoteRow?.querySelectorAll('td')[1]?.textContent, '+0.26');
      assert.equal(quoteRow?.querySelectorAll('td')[2]?.textContent, '+2.73%');
      assert.equal(quoteRow?.querySelectorAll('td')[2]?.className, 'up');
      assert.equal(quoteRow?.querySelector('.quote-time')?.textContent, snapshot.quoteTimeBeijing);
      assert.match(window.document.querySelector('.technical-label')?.textContent ?? '', /上行结构/);
      assert.match(window.document.querySelector('.technical-date')?.textContent ?? '', /2026-10-30/);
      assert.equal(window.document.querySelectorAll('.technical-scenarios p').length, 3);
      assert.match(window.document.querySelector('.technical-gaps')?.textContent ?? '', /主动买入量/);
      assert.equal(window.document.querySelectorAll('.technical-sources a').length, 4);
      assert.equal(window.document.querySelectorAll('.event-list li').length, 1);
      assert.equal(window.document.querySelectorAll('.event-list img').length, 0);
      assert.match(window.document.querySelector('.event-list a')?.textContent ?? '', /<img src=x/);
      assert.equal(window.document.querySelector('.event-list a')?.getAttribute('href'), 'https://example.com/announcement');
      const overview = window.document.getElementById('quote-rows')?.innerHTML;
      now += DASHBOARD_REFRESH_MS - 1000;
      timers.forEach(tick => tick());
      assert.equal(fetches, 1);
      now += 1000;
      timers.forEach(tick => tick());
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(fetches, 2);
      assert.equal(window.document.documentElement.dataset['refreshCount'], '2');
      fail = true;
      now += DASHBOARD_REFRESH_MS;
      timers.forEach(tick => tick());
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(fetches, 3);
      assert.equal(window.document.querySelector('.price strong')?.textContent, price);
      assert.equal(window.document.getElementById('quote-rows')?.innerHTML, overview);
      assert.match(window.document.getElementById('notice')?.textContent ?? '', /连接失败/);
      assert.equal(modelCalls, 0);
      assert.match(window.document.getElementById('holdings-overview')?.textContent ?? '', /170 \/ 80/);
      assert.match(window.document.getElementById('holdings-overview')?.textContent ?? '', /-356\.48/);
      assert.equal(window.document.querySelectorAll('#holdings-overview img').length, 0);
      assert.match(window.document.getElementById('llm-holdings-warning')?.textContent ?? '', /旧报告未使用当前持仓/);
      assert.equal(window.document.getElementById('llm-holdings-warning')?.hidden, false);
      window.document.getElementById('llm-analyze-button')?.click();
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(modelCalls, 1);
      now += 2000; timers.forEach(tick => tick());
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(window.document.querySelectorAll('.llm-security').length, 1);
      assert.equal(window.document.querySelectorAll('.llm-security img').length, 0);
      assert.match(window.document.getElementById('llm-result')?.textContent ?? '', /<img src=x/);
      assert.match(window.document.getElementById('llm-result')?.textContent ?? '', /当前持仓操作参考/);
      assert.equal(window.document.getElementById('llm-holdings-warning')?.hidden, true);
      assert.match(window.document.getElementById('llm-result')?.textContent ?? '', /可用 100/);
    } finally {
      dom.window.close();
    }
  });
  it('should pause automatic requests during lunch, after close, weekends and holidays while allowing manual refresh', async () => {
    const snapshot = await dashboardSnapshot(), intraday = await dashboardIntraday();
    const service = createDashboardService({ now: () => dashboardNow, archive: null, readConfig: readDashboardConfig,
      researchClient: researchFixtureClient, contextClient: contextFixtureClient,
      snapshotClient: { getSnapshot: async () => ({ success: true, data: snapshot }) },
      intradayClient: { getIntraday: async () => ({ success: true, data: intraday }) } });
    const payload = await service.getDashboard();
    const dom = new JSDOM(renderDashboardPage(dashboardConfig.stocks), { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://dashboard.test/' });
    const window = dom.window;
    let now = Date.parse('2026-11-03T11:29:59+08:00'), requests = 0, hidden = false;
    const timers: (() => void)[] = [];
    Object.defineProperty(window.document, 'hidden', { get: () => hidden });
    Object.defineProperty(window, 'ResizeObserver', { value: class { observe() {} disconnect() {} } });
    Object.defineProperty(window, 'AbortSignal', { value: AbortSignal });
    Object.defineProperty(window, 'fetch', { value: async (url: string) => {
      if (url === '/api/alerts') return Response.json({ success: true, data: { enabled: true, running: false, sessionLabel: '上午交易中', desktopSupported: true, desktopMessage: '测试通知', lastCheckedAt: null, lastFreshQuotes: 0, error: null, rules: alertRules, events: [] } });
      if (url === '/api/llm/analysis') return Response.json({ success: true, data: idleLlmState });
      requests++; return Response.json(payload);
    } });
    window.Date.now = () => now;
    window.setInterval = handler => { timers.push(() => { if (typeof handler === 'function') handler(); }); return timers.length; };
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    async function tick(time: string) { now = Date.parse(time); timers.forEach(timer => timer()); await settle(); }
    try {
      window.eval(await readFile(new URL('../public/dashboard.js', import.meta.url), 'utf8'));
      await settle(); assert.equal(requests, 1);
      await tick('2026-11-03T11:30:00+08:00'); assert.equal(requests, 1);
      assert.match(window.document.getElementById('countdown')?.textContent ?? '', /午间休市.*13:00/);
      await tick('2026-11-03T12:59:59+08:00');
      window.document.dispatchEvent(new window.Event('visibilitychange')); await settle(); assert.equal(requests, 1);
      await tick('2026-11-03T13:00:00+08:00'); assert.equal(requests, 2);
      await tick('2026-11-03T14:59:59+08:00'); assert.equal(requests, 3);
      await tick('2026-11-03T15:00:00+08:00'); assert.equal(requests, 3);
      assert.match(window.document.getElementById('market-refresh-label')?.textContent ?? '', /已收盘.*暂停/);
      await tick('2026-11-04T09:14:59+08:00'); assert.equal(requests, 3);
      await tick('2026-11-04T09:15:00+08:00'); assert.equal(requests, 4);
      await tick('2026-11-04T09:25:00+08:00'); assert.equal(requests, 4);
      await tick('2026-11-04T09:30:00+08:00'); assert.equal(requests, 5);
      hidden = true; await tick('2026-11-04T10:00:00+08:00'); assert.equal(requests, 5);
      hidden = false; window.document.dispatchEvent(new window.Event('visibilitychange')); await settle(); assert.equal(requests, 6);
      await tick('2026-11-07T10:00:00+08:00'); assert.equal(requests, 6);
      assert.match(window.document.getElementById('countdown')?.textContent ?? '', /周末休市/);
      window.document.getElementById('refresh-button')?.click(); await settle(); assert.equal(requests, 7);
      await tick('2026-10-01T10:00:00+08:00'); assert.equal(requests, 7);
      assert.match(window.document.getElementById('countdown')?.textContent ?? '', /国庆节休市/);
      await tick('2027-01-04T10:00:00+08:00'); assert.equal(requests, 7);
      assert.match(window.document.getElementById('countdown')?.textContent ?? '', /交易日历待更新/);
    } finally { dom.window.close(); }
  });

});

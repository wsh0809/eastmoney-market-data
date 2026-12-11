import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createDashboardService } from './dashboard.ts';
import type { DashboardService } from './dashboard.ts';
import { renderDashboardPage } from './dashboard-page.ts';
import { createEastmoneyClient } from './eastmoney.ts';
import type { EastmoneyClient } from './eastmoney.ts';
import { failure } from './result.ts';
import type { ErrorCode } from './result.ts';
import { createLlmService } from './llm-service.ts';
import type { LlmService } from './llm-service.ts';
import type { AlertService } from './alert-service.ts';
import { createGoldService } from './gold.ts';
import { readHeldSymbols } from './holdings.ts';

const statusByCode: Record<ErrorCode, number> = {
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  UPSTREAM_UNAVAILABLE: 503,
  UPSTREAM_HTTP_ERROR: 502,
  UPSTREAM_REJECTED: 502,
  UPSTREAM_INVALID_DATA: 502,
};
const routes = new Set(['/api/quote', '/api/fund-flow', '/api/snapshot']);

export function createHttpServer(client: EastmoneyClient = createEastmoneyClient(), dashboard: DashboardService = createDashboardService(),
  llm: LlmService = createLlmService({ dashboard }), alerts: AlertService | null = null) {
  const gold = createGoldService();
  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(JSON.stringify(body));
    };

    async function handle() {
      // 固定 base，客户端无法用 Host 请求头改变上游目标。
      const url = URL.parse(request.url ?? '/', 'http://127.0.0.1');
      if (!url) {
        send(400, failure('INVALID_INPUT', '请求地址无效。'));
        return;
      }
      if (['/api/alerts', '/api/alerts/settings', '/api/alerts/test'].includes(url.pathname)) {
        if (!alerts) { send(503, { success: false, error: { code: 'ALERTS_UNAVAILABLE', message: '告警服务未启动。' } }); return; }
        if (request.method === 'GET' && url.pathname === '/api/alerts') {
          send(200, { success: true, data: await alerts.getState() }); return;
        }
        if (request.method !== 'POST' || url.pathname === '/api/alerts') {
          response.setHeader('Allow', url.pathname === '/api/alerts' ? 'GET' : 'POST');
          send(405, failure('INVALID_INPUT', '告警状态使用GET，开关和测试使用POST。')); return;
        }
        const origin = request.headers.origin ? URL.parse(request.headers.origin) : null;
        const address = server.address();
        const allowed = !request.headers.origin || (origin && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
          && origin.protocol === 'http:' && address && typeof address !== 'string' && origin.port === String(address.port));
        if (!allowed || request.headers['x-requested-with'] !== 'market-dashboard'
          || request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
          send(403, failure('INVALID_INPUT', '请从本地看板操作告警。')); return;
        }
        let body = '';
        for await (const chunk of request) {
          body += String(chunk);
          if (Buffer.byteLength(body) > 512) { send(413, failure('INVALID_INPUT', '请求体过大。')); return; }
        }
        let parsed: unknown;
        try { parsed = JSON.parse(body); } catch { send(400, failure('INVALID_INPUT', '告警请求JSON无效。')); return; }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)
          || (url.pathname.endsWith('/test') ? Object.keys(parsed).length !== 0
            : Object.keys(parsed).length !== 1 || !('enabled' in parsed) || typeof parsed.enabled !== 'boolean')) {
          send(400, failure('INVALID_INPUT', '测试请求需为空对象，开关请求仅允许enabled布尔值。')); return;
        }
        try {
          const data = url.pathname.endsWith('/test') ? await alerts.testNotification()
            : await alerts.setEnabled((parsed as { enabled: boolean }).enabled);
          send(200, { success: true, data });
        } catch (error) {
          send(503, { success: false, error: { code: 'ALERTS_FAILED', message: error instanceof Error ? error.message : '告警操作失败。' } });
        }
        return;
      }
      if (url.pathname === '/api/llm/analysis') {
        if (request.method === 'GET') {
          send(200, { success: true, data: await llm.getState() }); return;
        }
        if (request.method !== 'POST') {
          response.setHeader('Allow', 'GET, POST');
          send(405, failure('INVALID_INPUT', 'LLM 分析只支持 GET 或 POST。')); return;
        }
        const origin = request.headers.origin ? URL.parse(request.headers.origin) : null;
        const address = server.address();
        const originAllowed = !request.headers.origin || (origin && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)
          && origin.protocol === 'http:' && address && typeof address !== 'string' && origin.port === String(address.port));
        if (!originAllowed || request.headers['x-requested-with'] !== 'market-dashboard'
          || request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
          send(403, { success: false, error: { code: 'LLM_REQUEST_REJECTED', message: '请从本地看板手动发起分析。' } }); return;
        }
        let body = '';
        for await (const chunk of request) {
          body += String(chunk);
          if (Buffer.byteLength(body) > 2048) {
            send(413, failure('INVALID_INPUT', '请求体过大。')); return;
          }
        }
        let valid = false;
        try { const value: unknown = JSON.parse(body); valid = typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === 0; }
        catch { /* Invalid JSON is rejected without invoking the model. */ }
        if (!valid) { send(400, failure('INVALID_INPUT', '分析请求应为空 JSON 对象；证券和数据由服务端配置决定。')); return; }
        try { send(202, { success: true, data: await llm.start() }); }
        catch (error) { send(503, { success: false, error: { code: 'LLM_UNAVAILABLE',
          message: error instanceof Error ? error.message : 'Codex 分析暂不可用。' } }); }
        return;
      }
      if (request.method !== 'GET') {
        response.setHeader('Allow', 'GET');
        send(405, failure('INVALID_INPUT', '仅支持 GET 请求。')); return;
      }
      if (url.pathname === '/') {
        const [loaded, heldSymbols] = await Promise.all([dashboard.readConfig(), readHeldSymbols()]);
        const html = renderDashboardPage(loaded.success ? loaded.data.config.stocks.filter(stock => stock.enabled) : [],
          loaded.success ? null : loaded.error.message, heldSymbols);
        response.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
        });
        response.end(html);
        return;
      }
      if (url.pathname === '/assets/dashboard.js' || url.pathname === '/assets/dashboard.css') {
        const isScript = url.pathname.endsWith('.js');
        try {
          const content = await readFile(new URL(isScript ? '../public/dashboard.js' : '../public/dashboard.css', import.meta.url));
          response.writeHead(200, { 'Content-Type': isScript ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
            'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
          response.end(content);
        } catch {
          send(503, { success: false, error: { code: 'ASSET_UNAVAILABLE', message: '页面资源缺失，请运行 npm run web:build。' } });
        }
        return;
      }
      if (url.pathname === '/api/dashboard') {
        const [result, heldSymbols] = await Promise.all([
          dashboard.getDashboard(url.searchParams.get('refresh') === '1'), readHeldSymbols(),
        ]);
        if (result.success) send(200, { success: true, data: { ...result.data, heldSymbols } });
        else send(500, result);
        return;
      }
      if (url.pathname === '/api/gold') {
        const data = url.searchParams.get('source') === 'cmb' ? { cmb: await gold.getCmb() } : await gold.getQuotes();
        send(200, { success: true, data });
        return;
      }
      if (url.pathname === '/api/storage') {
        send(200, { success: true, data: dashboard.storageStatus() });
        return;
      }
      if (url.pathname === '/health') {
        send(200, { success: true, data: { status: 'ok', service: 'eastmoney-market-data' } });
        return;
      }
      if (!routes.has(url.pathname)) {
        send(404, failure('NOT_FOUND', '可用路径：/、/health、/api/dashboard、/api/quote、/api/fund-flow、/api/snapshot。'));
        return;
      }
      if (url.searchParams.getAll('symbol').length !== 1) {
        send(400, failure('INVALID_INPUT', '请提供且仅提供一个 symbol 参数，例如 ?symbol=600127。'));
        return;
      }
      const result = await client.getSnapshot(url.searchParams.get('symbol'));
      if (!result.success) {
        send(statusByCode[result.error.code], result);
        return;
      }
      const { quote, fundFlow, ...metadata } = result.data;
      const data = url.pathname === '/api/quote' ? { ...metadata, quote }
        : url.pathname === '/api/fund-flow' ? { ...metadata, code: quote.code, name: quote.name, fundFlow }
        : result.data;
      send(200, { success: true, data });
    }

    // 捕获 HTTP 回调中的未预期异常，防止未处理的 Promise 拒绝终止服务。
    void handle().catch((error: unknown) => {
      console.error('Unexpected HTTP handler error:', error);
      if (!response.headersSent) send(500, { success: false, error: { code: 'INTERNAL_ERROR', message: '服务内部错误。' } });
      else response.destroy();
    });
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  server.on('close', () => llm.close());
  server.on('close', () => { void alerts?.close(); });
  return server;
}

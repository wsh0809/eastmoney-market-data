import { z } from 'zod';
import { setupAlertPanel } from './alerts.ts';
import { DASHBOARD_REFRESH_MS, dashboardResponseSchema, heldSymbolsSchema, publicStockSchema } from '../dashboard-schema.ts';
import type { DashboardItem, PublicStock } from '../dashboard-schema.ts';
import { escapeHtml, renderIntradaySvg } from '../intraday-chart.ts';
import { beijingDate, sessionMinute } from '../intraday.ts';
import { isEtfSymbol, resolveStock } from '../stock.ts';
import type { TechnicalAnalysis } from '../research-schema.ts';
import { llmResponseSchema } from '../llm-schema.ts';
import type { LlmReport, LlmState } from '../llm-schema.ts';
import { holdingsTotals } from '../holdings-schema.ts';
import type { Holdings } from '../holdings-schema.ts';
import { tradingSession } from '../trading-session.ts';
import { CMB_GOLD_REFRESH_MS, cmbGoldResponseSchema } from '../gold-schema.ts';

function element(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required page element: ${id}`);
  return node;
}
const cards = element('cards');
const watchlist = element('watchlist');
const quoteRows = element('quote-rows');
const notice = element('notice');
const refreshStatus = element('refresh-status');
const countdown = element('countdown');
const button = document.getElementById('refresh-button');
const formatter = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', timeStyle: 'medium', hour12: false });
const sourceFormatter = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hour12: false });
let observers: ResizeObserver[] = [];
let loading = false;
let nextRefreshAt = 0;
let refreshCount = 0;
let lastAutoWindow: string | null = null;
let goldLoading = false;
let nextGoldRefreshAt = 0;
let llmRequesting = false;
let llmRunning = false;
let llmNextPollAt = Infinity;
let llmStartedAt: string | null = null;
let lastLlmReportId: string | null = null;
const llmButton = document.getElementById('llm-analyze-button');

function renderHoldings(holdings: Holdings | null): string {
  if (!holdings) return '<p class="llm-note">未加载持仓文件；未提供的持仓不能视为空仓。</p>';
  const totals = holdingsTotals(holdings);
  const account = holdings.accountSnapshot;
  const accountLine = account
    ? `<p class="llm-note">截图可取资金 ${number(account.withdrawableYuan)} 元 · 理财资产 ${number(account.wealthManagementAssetsYuan)} 元 · 理财昨日收益 ${signedPrice(account.wealthManagementYesterdayIncomeYuan, 2)} 元</p>`
    : '';
  return `<h3>当前导入持仓 · ${holdings.positions.length} 个标的</h3><p class="llm-note">截图时间：${holdings.snapshotDate ?? '日期未显示，待核验'} ${escapeHtml(holdings.snapshotTime)} · 导入于 ${dataTime(holdings.importedAt)}<br>截图市值合计 ${number(totals.marketValueYuan)} 元 · 截图盈亏合计 <span class="${direction(totals.profitLossYuan)}">${signedPrice(totals.profitLossYuan, 2)} 元</span> · 仅合计导入的证券持仓。</p>${accountLine}<div class="quote-table-scroll" role="region" aria-label="持仓快照表，可横向滚动" tabindex="0"><table class="quote-table holdings-table"><thead><tr><th>证券 / 代码</th><th>持仓 / 可用</th><th>成本 / 元</th><th>截图价 / 元</th><th>截图市值 / 元</th><th>截图盈亏 / 元</th><th>截图盈亏幅</th><th>占导入市值</th></tr></thead><tbody>${holdings.positions.map(position => `<tr><th><strong>${escapeHtml(position.name)}</strong><small>${position.symbol}</small></th><td>${position.quantity} / ${position.availableQuantity}</td><td>${number(position.costPrice, 3)}</td><td>${number(position.snapshotPrice, 3)}</td><td>${number(position.snapshotMarketValueYuan)}</td><td class="${direction(position.reportedProfitLossYuan)}">${signedPrice(position.reportedProfitLossYuan, 2)}</td><td class="${direction(position.reportedProfitLossPercent)}">${signedPrice(position.reportedProfitLossPercent, 3)}%</td><td>${totals.marketValueYuan > 0 ? number(position.snapshotMarketValueYuan / totals.marketValueYuan * 100) + '%' : '—'}</td></tr>`).join('')}</tbody></table></div><p class="llm-note">手动快照，不随行情自动更新。日期、持仓和可用数量需核验；盈亏保留券商截图原值，成本显示舍入可能导致估算差异。</p>`;
}
function renderLlmReport(report: LlmReport): string {
  const refs = new Map(report.evidence.map(entry => [entry.id, entry]));
  return `<p class="llm-report-meta">分析日期 ${report.date} · 明日 ${report.tomorrowDate}（如休市顺延）<br>依据数据获取于 ${dataTime(report.dataCompletedAt)} · 生成于 ${dataTime(report.completedAt)}<br>${escapeHtml(report.provider)} / ${escapeHtml(report.model)} / ${escapeHtml(report.reasoningEffort)} · ${report.archiveSaved ? '结果已归档，重启可读取' : '结果未保存到归档，请留意本地存储状态'}<br>${report.holdings ? `本报告包含 ${report.holdings.positions.length} 条持仓快照（截图 ${report.holdings.snapshotDate ?? '日期未知'} ${escapeHtml(report.holdings.snapshotTime)} · 导入于 ${dataTime(report.holdings.importedAt)}）` : '本报告未包含个人持仓数据'}</p><p class="llm-summary">${escapeHtml(report.output.summary)}</p><div class="llm-report-grid">${report.output.items.map(item => {
    const evidence = item.evidenceIds.map(id => refs.get(id)).filter(entry => entry !== undefined);
    const sources = new Map(evidence.flatMap(entry => entry.sources).map(source => [source.url, source]));
    const holding = report.holdings?.positions.find(position => position.symbol === item.symbol);
    return `<article class="llm-security"><h3>${escapeHtml(report.names[item.symbol] ?? item.symbol)} <span>${item.symbol}</span></h3><p class="llm-judgment">${escapeHtml(item.judgment)}</p><h4>今日操作参考</h4>${holding ? `<p class="llm-position">本轮持仓快照：${holding.quantity} 股/份 · 可用 ${holding.availableQuantity} · 成本 ${number(holding.costPrice, 3)} 元 · 券商截图盈亏 ${signedPrice(holding.reportedProfitLossYuan, 2)} 元</p>` : ''}<p><strong>${holding ? '未来空仓时（补充）' : '空仓时'}</strong>${escapeHtml(item.today.flatPosition)}</p><p><strong>${holding ? '当前持仓操作参考' : '已有持仓时'}</strong>${escapeHtml(item.today.holdingPosition)}</p><h4>明日观察 · 如休市顺延</h4><ul>${item.tomorrow.watch.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul><p><strong>触发条件</strong>${escapeHtml(item.tomorrow.trigger)}</p><p><strong>失效条件</strong>${escapeHtml(item.tomorrow.invalidation)}</p><details class="details"><summary>判断依据与风险</summary><p>${escapeHtml(item.today.reason)}</p><ul>${item.risks.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul><p class="llm-evidence">依据：${evidence.map(entry => `${escapeHtml(entry.label)}（${escapeHtml(entry.asOf ?? '时间缺失')}）`).join('；')}</p><div class="llm-source-links">${[...sources.values()].map(source => `<a href="${escapeHtml(source.url)}" target="_blank" rel="noreferrer">${escapeHtml(source.label)} ↗</a>`).join('')}</div></details></article>`;
  }).join('')}</div><ul class="llm-limitations">${report.output.limitations.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul>`;
}
function applyLlmState(state: LlmState): void {
  llmRunning = state.status === 'running'; llmStartedAt = state.startedAt;
  if (llmButton instanceof HTMLButtonElement) {
    llmButton.disabled = llmRunning || !state.info.available || !state.info.authenticated || state.holdingsError !== null;
    llmButton.textContent = llmRunning ? '正在分析…' : state.report ? '重新分析今日与明日 ↗' : '分析今日与明日 ↗';
  }
  element('llm-status').textContent = llmRunning ? 'Codex 正在读取本轮数据并分析，请稍候…'
    : state.info.message ?? `${state.info.provider} · ${state.info.model} · ${state.info.reasoningEffort} · ${state.info.loginMode}${state.report ? ' · 建议基于下方标注时间，行情刷新不会自动重算' : ' · 等待手动分析'}`;
  const portfolioHtml = renderHoldings(state.holdings);
  if (element('holdings-overview').innerHTML !== portfolioHtml) element('holdings-overview').innerHTML = portfolioHtml;
  const warning = element('llm-holdings-warning');
  warning.hidden = !state.reportHoldingsChanged && state.holdingsError === null;
  warning.textContent = state.holdingsError ?? (state.reportHoldingsChanged ? '持仓已导入或发生变化，下方旧报告未使用当前持仓；请点击重新分析。' : '');
  const error = element('llm-error'); error.hidden = state.error === null; error.textContent = state.error;
  if (state.report && state.report.id !== lastLlmReportId) {
    element('llm-result').innerHTML = renderLlmReport(state.report); lastLlmReportId = state.report.id;
  } else if (!state.report && lastLlmReportId !== null) {
    element('llm-result').replaceChildren(); lastLlmReportId = null;
  }
  llmNextPollAt = Date.now() + (llmRunning ? 2000 : 60_000);
}
async function checkLlm(start = false): Promise<void> {
  if (llmRequesting) return;
  llmRequesting = true;
  if (start) {
    llmRunning = true;
    if (llmButton instanceof HTMLButtonElement) { llmButton.disabled = true; llmButton.textContent = '正在启动分析…'; }
    element('llm-error').hidden = true;
    element('llm-status').textContent = '正在获取本轮行情，随后使用当前 Codex 配置分析…';
  }
  try {
    const response = await fetch('/api/llm/analysis', start ? {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'market-dashboard' },
      body: '{}', signal: AbortSignal.timeout(15_000),
    } : { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
    const payload: unknown = await response.json();
    const parsed = llmResponseSchema.safeParse(payload);
    if (!parsed.success) throw new Error('AI 分析接口返回格式无效。');
    if (!parsed.data.success) throw new Error(parsed.data.error.message);
    applyLlmState(parsed.data.data);
  } catch (error) {
    element('llm-error').hidden = false;
    element('llm-error').textContent = error instanceof Error ? error.message : 'AI 分析暂不可用。';
    element('llm-status').textContent = '无法确认分析状态，稍后自动重试；已有结果保留。';
    llmNextPollAt = Date.now() + 5000;
  } finally { llmRequesting = false; }
}

function number(value: number | null | undefined, digits = 2): string {
  return value == null ? '—' : value.toFixed(digits);
}
function percent(value: number | null | undefined): string {
  return value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}
function signedPrice(value: number | null | undefined, digits: number): string {
  return value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
}
function amount(value: number | null | undefined): string {
  if (value == null) return '—';
  const absolute = Math.abs(value);
  if (absolute >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`;
  if (absolute >= 1e4) return `${(value / 1e4).toFixed(2)} 万`;
  return value.toFixed(2);
}
function direction(value: number | null | undefined): string {
  return value == null || value === 0 ? 'flat' : value > 0 ? 'up' : 'down';
}
function metric(label: string, value: string, color = ''): string {
  return `<div class="metric"><small>${label}</small><strong class="${color}">${value}</strong></div>`;
}
function showNotice(message: string | null): void {
  notice.hidden = message === null;
  notice.textContent = message;
}

function dataTime(value: string | null): string {
  return value ? `${sourceFormatter.format(new Date(value))} 北京时间` : '—';
}
function renderEvents(technical: TechnicalAnalysis, key: string, expanded: Set<string | undefined>): string {
  const eventKey = `${key}-events`;
  const events = `<details class="details event-details" data-symbol="${escapeHtml(eventKey)}" ${expanded.has(eventKey) ? 'open' : ''}><summary>公告事件 · 近30天 ${technical.events.length} 条</summary><p class="technical-caveat">获取于 ${dataTime(technical.eventsCheckedAt)} · 最近最多50条，以下展示20条。关键词标签仅供定位，不判定利好利空；请阅读公告全文。</p>${technical.events.length ? `<ul class="event-list">${technical.events.slice(0, 20).map(event => `<li><time>${event.date}</time><a href="${escapeHtml(event.url)}" target="_blank" rel="noreferrer">${escapeHtml(event.title)} ↗</a><div>${event.tags.map(tag => `<span class="event-tag">${escapeHtml(tag)}</span>`).join('')}</div>${event.publishedAt ? `<small>平台发布时间 ${dataTime(event.publishedAt)}</small>` : '<small>来源仅披露公告日期，无精确发布时间</small>'}</li>`).join('')}</ul>` : `<p>${technical.eventsCheckedAt ? '返回列表中未见近30天公告；不代表已核验全部事件。' : '公告数据暂不可用，请查看待补数据。'}</p>`}</details>`;
  const etf = technical.etf;
  if (!etf) return events;
  return `<section class="etf-context"><h4>159502 · 海外标的与折溢价</h4><div class="technical-metrics">${metric('参考折溢价（非同步估值）', percent(etf.referencePremiumPercent))}${metric('平台 IOPV / 元', number(etf.iopv, 4))}${metric(`同日期历史折溢价 · ${etf.navDate ?? '—'}`, percent(etf.historicalPremiumPercent))}${metric('同日期收盘价 / 单位净值', `${number(etf.matchedClose, 3)} / ${number(etf.nav, 4)}`)}${metric('海外目标指数 SPSIBI / USD', number(etf.underlying?.price))}${metric('海外指数当日涨跌', percent(etf.underlying?.changePercent), direction(etf.underlying?.changePercent))}${metric('美元兑人民币 / 每美元人民币元', number(etf.fx?.price, 4))}</div><p class="technical-caveat">境内价格 ${number(etf.price, 3)} 元 · ${dataTime(etf.priceTime)}<br>IOPV 估值时间未单独披露，参考溢价不能当作同时间可交易溢价。<br>海外交易日 ${etf.underlying?.marketDate ?? '—'} · ${dataTime(etf.underlying?.quoteTime ?? null)}<br>汇率时间 ${dataTime(etf.fx?.quoteTime ?? null)}</p><ul class="evidence">${etf.notes.map(note => `<li>${escapeHtml(note)}</li>`).join('')}</ul></section>${events}`;
}

function renderTechnical(item: DashboardItem | undefined, symbol: string, digits: number, expanded: Set<string | undefined>): string {
  if (!item) return '<section class="technical"><h3>短线趋势 · 1—5 个交易日</h3><p class="technical-date">正在读取历史日线与资金数据…</p></section>';
  const technical = item.technical;
  const m = technical.metrics;
  const key = `${symbol}-technical`;
  return `<section class="technical"><div class="technical-heading"><h3>短线趋势 · ${technical.horizon}</h3><span class="technical-label">${escapeHtml(technical.label)}</span></div><p class="technical-date">完整日线截至 ${technical.asOf ?? '—'} · 盘中均价使用上方行情时间</p><div class="technical-metrics">${metric('MA5 / MA10 / MA20', `${number(m.ma5, digits)} / ${number(m.ma10, digits)} / ${number(m.ma20, digits)}`)}${metric('RSI14 / ATR14（元）', `${number(m.rsi14, 1)} / ${number(m.atr14, digits)}`)}${metric('MACD 柱值', number(m.macd, 3))}${metric('当日成交均价 / 元', number(m.intradayAveragePrice, digits))}${metric('现价相对当日均价', percent(m.priceVsAveragePercent), direction(m.priceVsAveragePercent))}${metric('近5日相对沪深300 / 百分点', signedPrice(m.relative5PercentPoints, 2), direction(m.relative5PercentPoints))}${metric('5日 / 10日主力净流入（元）', `${amount(m.mainNet5Yuan)} / ${amount(m.mainNet10Yuan)}`)}${metric('最近完整日成交量 / 前5日均量', m.lastClosedVolumeRatio5 == null ? '—' : `${number(m.lastClosedVolumeRatio5)} 倍`)}${metric('前20日低 / 高（元）', `${number(m.low20, digits)} / ${number(m.high20, digits)}`)}${metric('同期累计成交量 / 前5日同刻均量', technical.volumeComparison.ratio == null ? '—' : `${number(technical.volumeComparison.ratio)} 倍`)}${metric('同期时点 / 有效样本', `${technical.volumeComparison.time ?? '—'} / ${technical.volumeComparison.dates.length} 天`)}</div>${renderEvents(technical, key, expanded)}<details class="details technical-details" data-symbol="${escapeHtml(key)}" ${expanded.has(key) ? 'open' : ''}><summary>情景、计算依据与待补数据（${technical.gaps.length} 项）</summary><p class="technical-caveat">条件情景用于后续验证，参考位随数据更新，不代表预测价格或胜率。</p><div class="technical-scenarios">${technical.scenarios.map(scenario => `<p><strong>${escapeHtml(scenario.label)}</strong>${escapeHtml(scenario.condition)}</p>`).join('')}</div><h4>计算依据</h4><ul class="evidence">${technical.evidence.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul><h4>尚缺数据 / 获取状态</h4><ul class="technical-gaps">${technical.gaps.map(value => `<li>${escapeHtml(value)}</li>`).join('')}</ul><h4>数据来源与截止时间</h4><ul class="technical-sources">${technical.sources.map(source => `<li><a href="${escapeHtml(source.url)}" target="_blank" rel="noreferrer">${escapeHtml(source.label)} ↗</a><span>截至 ${escapeHtml(source.asOf.includes('T') ? dataTime(source.asOf) : source.asOf)} · ${source.samples} 条 · 获取于 ${escapeHtml(sourceFormatter.format(new Date(source.fetchedAt)))} 北京时间</span></li>`).join('')}</ul></details></section>`;
}

function render(stocks: PublicStock[], items: DashboardItem[] = [], heldSymbols: string[] | null = null): void {
  const expanded = new Set([...cards.querySelectorAll<HTMLDetailsElement>('details[open]')].map(node => node.dataset['symbol']));
  observers.forEach(observer => observer.disconnect());
  observers = [];
  element('watchlist-count').textContent = String(stocks.length);
  watchlist.innerHTML = stocks.map((stock, index) => `<a class="watch-item" href="#security-${index}"><strong>${escapeHtml(stock.basicInfo?.name ?? stock.label ?? stock.symbol)}</strong><span>${escapeHtml(stock.symbol)}${stock.basicInfo?.securityType === 'etf' ? ' / ETF' : ''}</span></a>`).join('');
  const held = heldSymbols === null ? null : new Set(heldSymbols);
  element('quote-overview-scope').textContent = held ? '当前持仓中的启用证券' : '未读取到持仓 · 显示观察列表';
  quoteRows.innerHTML = stocks.map((stock, index) => {
    if (held) {
      const resolved = resolveStock(stock.symbol);
      if (!resolved.success || !held.has(resolved.data.code)) return '';
    }
    const item = items[index];
    const snapshot = item?.snapshot;
    const quote = snapshot?.quote;
    const digits = item?.intraday?.decimals ?? (isEtfSymbol(stock.symbol) ? 3 : 2);
    const name = quote?.name ?? stock.basicInfo?.name ?? stock.label ?? stock.symbol;
    const old = snapshot && (snapshot.freshness === 'older-snapshot' || item?.snapshotRetained);
    const status = !snapshot ? (item ? '行情暂不可用' : '正在获取…')
      : item?.snapshotRetained ? '保留上次行情' : old ? '较早快照' : '最新获取';
    return `<tr><th scope="row"><a class="quote-security" href="#security-${index}"><strong>${escapeHtml(name)}</strong><span>${escapeHtml(stock.symbol)}</span></a></th><td class="quote-latest ${direction(quote?.changePercent)}">${number(quote?.latestPrice, digits)}</td><td class="${direction(quote?.change)}">${signedPrice(quote?.change, digits)}</td><td class="${direction(quote?.changePercent)}">${percent(quote?.changePercent)}</td><td>${number(quote?.previousClose, digits)}</td><td class="quote-time">${snapshot ? escapeHtml(snapshot.quoteTimeBeijing) : '—'}</td><td><span class="status ${snapshot && !old ? 'status-normal' : 'status-old'}">${status}</span></td></tr>`;
  }).join('') || `<tr><td colspan="7" class="quote-empty">${held ? '暂无同时启用且持有的证券。' : '暂无启用的证券，请检查观察列表配置。'}</td></tr>`;
  cards.innerHTML = stocks.map((stock, index) => {
    const item = items[index];
    const snapshot = item?.snapshot;
    const quote = snapshot?.quote;
    const series = item?.intraday;
    const digits = series?.decimals ?? (isEtfSymbol(stock.symbol) ? 3 : 2);
    const name = quote?.name ?? series?.name ?? stock.basicInfo?.name ?? stock.label ?? stock.symbol;
    const change = quote?.changePercent;
    const flow = snapshot?.fundFlow;
    const old = snapshot && (snapshot.freshness === 'older-snapshot' || item?.snapshotRetained);
    const snapshotStatus = !snapshot ? '行情未就绪' : item?.snapshotRetained ? '保留上次行情' : old ? '较早快照' : '最新获取';
    const context = snapshot ? `行情 ${snapshot.quoteTimeBeijing}` : '等待行情时间';
    const errors = [item?.snapshotError ? `行情：${item.snapshotError.message}` : null,
      item?.intradayError ? `分时：${item.intradayError.message}${item.intradayRetained ? '（保留上次曲线）' : ''}` : null]
      .filter(message => message !== null).map(message => `<p class="component-error">${escapeHtml(message)}</p>`).join('');
    const distribution = flow ? [
      ['超大单', flow.superLarge], ['大单', flow.large], ['中单', flow.medium], ['小单', flow.small], ['主力合计', flow.main],
    ] satisfies [string, typeof flow.main][] : [];
    const funds = distribution.map(([label, bucket]) => `<tr><td>${label}</td><td class="${direction(bucket.netAmountYuan)}">${amount(bucket.netAmountYuan)}</td><td>${percent(bucket.netRatioPercent)}</td></tr>`).join('');
    return `<article id="security-${index}" class="security" data-index="${index}"><header class="security-top"><div class="identity"><div class="security-code">${escapeHtml(stock.symbol)}<span class="kind">${stock.basicInfo?.market ?? quote?.market ?? series?.market ?? ''} · ${stock.basicInfo?.securityType === 'etf' ? 'ETF' : '股票'}</span></div><h2>${escapeHtml(name)}</h2><div class="industry">${escapeHtml(stock.basicInfo?.industry ?? (stock.basicInfo?.securityType === 'etf' ? '场内基金' : '行业待补充'))}</div></div><div class="price"><strong>${number(quote?.latestPrice, digits)}</strong><span class="${direction(change)}">${percent(change)}</span></div></header><div class="metrics">${metric('今开 / 昨收', `${number(quote?.open, digits)} / ${number(quote?.previousClose, digits)}`)}${metric('日内低 / 高', `${number(quote?.low, digits)} / ${number(quote?.high, digits)}`)}${metric('换手率', quote?.turnoverRatePercent == null ? '—' : `${number(quote.turnoverRatePercent)}%`)}${metric('成交额 / 元', amount(quote?.turnoverYuan))}${metric('主力净流入 / 元', amount(flow?.main.netAmountYuan), direction(flow?.main.netAmountYuan))}${metric('主力净占比', percent(flow?.main.netRatioPercent), direction(flow?.main.netRatioPercent))}</div><div class="plot">${series ? '' : `<div class="plot-placeholder">${item ? '当前没有可用的日内曲线' : '<i class="loading-dot"></i>正在获取今天的分钟价格…'}</div>`}</div><p class="point-detail">${series ? `${series.date} · 截至 ${series.lastTime} · ${series.points.length} 根分钟线` : '—'}</p><div class="data-time"><span class="status ${snapshot && !old ? 'status-normal' : 'status-old'}">${snapshotStatus}</span><span>${escapeHtml(context)}</span>${snapshot ? `<a href="${escapeHtml(snapshot.sourceUrl)}" target="_blank" rel="noreferrer">行情来源 ↗</a>` : ''}</div>${errors}${item?.analysis ? `<p class="analysis">快照分析 · ${escapeHtml(item.analysis.label)}</p>` : ''}${renderTechnical(item, stock.symbol, digits, expanded)}<details class="details" data-symbol="${escapeHtml(stock.symbol)}" ${expanded.has(stock.symbol) ? 'open' : ''}><summary>资金分布与分析依据</summary>${flow ? `<table class="fund-table"><thead><tr><th>分单</th><th>净流入 / 元</th><th>占成交额</th></tr></thead><tbody>${funds}</tbody></table>` : '<p>资金数据暂不可用</p>'}${item?.analysis ? `<ul class="evidence">${item.analysis.evidence.map(evidence => `<li>${escapeHtml(evidence)}</li>`).join('')}</ul>` : ''}</details></article>`;
  }).join('');
  cards.querySelectorAll<HTMLElement>('[data-index]').forEach(section => {
    const item = items[Number(section.dataset['index'])];
    const series = item?.intraday;
    if (!series) return;
    const plot = section.querySelector<HTMLElement>('.plot');
    const detail = section.querySelector<HTMLElement>('.point-detail');
    if (!plot || !detail) return;
    const draw = () => { plot.innerHTML = renderIntradaySvg(series, Math.max(260, Math.floor(plot.getBoundingClientRect().width))); };
    const observer = new ResizeObserver(draw);
    observer.observe(plot);
    observers.push(observer);
    draw();
    plot.addEventListener('pointermove', event => {
      const rectangle = plot.getBoundingClientRect();
      const minute = (event.clientX - rectangle.left - 66) / (rectangle.width - 86) * 240;
      let nearest = series.points[0];
      let distance = Infinity;
      for (const point of series.points) {
        const value = sessionMinute(point.time);
        if (value === null) continue;
        if (Math.abs(value - minute) < distance) { nearest = point; distance = Math.abs(value - minute); }
      }
      detail.textContent = nearest && distance <= 3
        ? `${nearest.time}　价格 ${nearest.close.toFixed(series.decimals)} 元　区间 ${nearest.low.toFixed(series.decimals)}—${nearest.high.toFixed(series.decimals)} 元`
        : `${series.date} · 截至 ${series.lastTime} · 此位置没有分钟数据`;
    });
  });
}

async function refreshGold(force = false): Promise<void> {
  if (goldLoading || (!force && (document.hidden || Date.now() < nextGoldRefreshAt))) return;
  goldLoading = true;
  nextGoldRefreshAt = Date.now() + CMB_GOLD_REFRESH_MS;
  const cmbCard = element('gold-cmb');
  const cmbSource = cmbCard.querySelector('[data-gold="source"]')!;
  const cmbBuy = cmbCard.querySelector('[data-gold="buy"]')!;
  try {
    const response = await fetch('/api/gold?source=cmb', { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error('Gold quote request failed');
    const { quote, status, marketDay } = cmbGoldResponseSchema.parse(await response.json()).data.cmb;
    cmbBuy.textContent = number(quote?.buyPrice);
    cmbCard.querySelector('[data-gold="redeem"]')!.textContent = number(quote?.redeemPrice);
    cmbCard.querySelector('[data-gold="spread"]')!.textContent = number(quote ? quote.buyPrice - quote.redeemPrice : null);
    const cmbStatus = status === 'unavailable' ? '报价暂不可用'
      : marketDay === false ? '非交易日' : status === 'not-quoted' ? '当前未报价' : null;
    cmbSource.textContent = ['招商银行', cmbStatus,
      quote ? `${status === 'quoted' ? '报价' : '上次报价'} ${dataTime(quote.quoteTime)}` : null].filter(Boolean).join(' · ');
  } catch {
    if (cmbBuy.textContent === '—') cmbSource.textContent = '招商银行 · 报价暂不可用';
    else if (!cmbSource.textContent?.includes('保留上次报价')) cmbSource.textContent += ' · 保留上次报价';
  } finally {
    goldLoading = false;
  }
}

async function refresh(force = false): Promise<void> {
  if (loading) return;
  loading = true;
  if (button instanceof HTMLButtonElement) button.disabled = true;
  nextRefreshAt = Date.now() + DASHBOARD_REFRESH_MS;
  refreshStatus.textContent = '正在更新行情与日内曲线…';
  try {
    const response = await fetch(`/api/dashboard${force ? '?refresh=1' : ''}`, {
      cache: 'no-store', signal: AbortSignal.timeout(45_000),
    });
    const payload: unknown = await response.json();
    const parsed = dashboardResponseSchema.safeParse(payload);
    if (!parsed.success) {
      showNotice('返回的数据格式不符合预期，已保留页面上的上次数据。');
      refreshStatus.textContent = '更新失败，将在交易时段重试';
      return;
    }
    if (!parsed.data.success) {
      showNotice(parsed.data.error.message);
      refreshStatus.textContent = '配置读取失败，将在交易时段重试';
      return;
    }
    const data = parsed.data.data;
    render(data.items.map(item => item.stock), data.items, data.heldSymbols);
    element('market-date').textContent = data.date;
    element('summary').textContent = `${data.summary.total} 个观察标的 · ${data.summary.snapshots} 份行情 · ${data.summary.charts} 张日内图`;
    refreshStatus.textContent = `上次获取 ${formatter.format(new Date(data.completedAt))}`;
    showNotice(data.summary.failed > 0 ? `${data.summary.failed} 个标的有数据获取失败，请查看卡片提示；保留的数据仍标注原始时间。` : null);
    refreshCount++;
    document.documentElement.dataset['refreshCount'] = String(refreshCount);
    document.documentElement.dataset['updatedAt'] = data.completedAt;
  } catch {
    showNotice('连接失败或响应超时，已保留页面上的上次数据，将在交易时段自动重试，也可手动刷新。');
    refreshStatus.textContent = '更新失败，将在交易时段重试';
  } finally {
    loading = false;
    if (button instanceof HTMLButtonElement) button.disabled = false;
    updateRefreshSchedule(false);
  }
}

function updateRefreshSchedule(allowRequest = true): void {
  const session = tradingSession(Date.now());
  const label = element('market-refresh-label');
  label.textContent = session.active ? `${session.label} · 每 30 秒刷新` : `${session.label} · 自动刷新暂停`;
  label.classList.toggle('is-paused', !session.active);
  if (!session.active) {
    lastAutoWindow = null;
    countdown.textContent = `${session.label}，自动刷新已暂停${session.nextResumeLabel ? ` · ${session.nextResumeLabel} 北京时间恢复` : ' · 请更新交易日历，仍可手动刷新'}`;
    return;
  }
  if (document.hidden) { countdown.textContent = '页面在后台，自动刷新已暂停'; return; }
  countdown.textContent = loading ? '更新进行中' : `${Math.max(0, Math.ceil((nextRefreshAt - Date.now()) / 1000))} 秒后自动刷新`;
  if (allowRequest && !loading && (lastAutoWindow !== session.windowKey || Date.now() >= nextRefreshAt)) {
    lastAutoWindow = session.windowKey;
    void refresh();
  }
}

const initialSchema = z.object({ stocks: z.array(publicStockSchema), error: z.string().nullable(), heldSymbols: heldSymbolsSchema.optional() });
try {
  const input: unknown = JSON.parse(element('initial-watchlist').textContent ?? 'null');
  const initial = initialSchema.safeParse(input);
  if (initial.success) { render(initial.data.stocks, [], initial.data.heldSymbols); showNotice(initial.data.error); }
} catch {
  showNotice('初始观察列表读取失败，将通过行情接口重新加载。');
}
element('market-date').textContent = beijingDate();
button?.addEventListener('click', () => { void refreshGold(true); void refresh(true); });
window.setInterval(() => {
  updateRefreshSchedule();
  void refreshGold();
  if (llmRunning && llmStartedAt) element('llm-status').textContent = `Codex 正在分析 · 已用 ${Math.max(0, Math.floor((Date.now() - Date.parse(llmStartedAt)) / 1000))} 秒 · 结果完成后自动显示`;
  if (!document.hidden && Date.now() >= llmNextPollAt && (llmRunning || tradingSession().active)) void checkLlm();
}, 1000);
document.addEventListener('visibilitychange', () => {
  updateRefreshSchedule();
  void refreshGold();
  if (!document.hidden && Date.now() >= llmNextPollAt && (llmRunning || tradingSession().active)) void checkLlm();
});
llmButton?.addEventListener('click', () => { void checkLlm(true); });
void checkLlm();
lastAutoWindow = tradingSession().windowKey;
updateRefreshSchedule(false);
void refreshGold();
void refresh();

setupAlertPanel();

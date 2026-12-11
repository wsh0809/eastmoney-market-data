import { alertResponseSchema, closeReviewActions, closeReviewSummary, openingTrendAdvice, openingTrendRules } from '../alert-schema.ts';
import type { AlertState } from '../alert-schema.ts';
import { escapeHtml } from '../intraday-chart.ts';
import { tradingSession } from '../trading-session.ts';

const deliveryLabels = { submitted: '已提交系统提示', pending: '已记录，未提交系统提示',
  unsupported: '系统不支持桌面提示', failed: '系统提示提交失败' };

export function setupAlertPanel() {
  const status = document.getElementById('alert-status'), log = document.getElementById('alert-log');
  const toggle = document.getElementById('alert-toggle'), test = document.getElementById('alert-test');
  const notice = document.getElementById('alert-notice');
  const closeReview = document.getElementById('close-review');
  const openingReview = document.getElementById('opening-review');
  if (!status || !log || !(toggle instanceof HTMLButtonElement) || !(test instanceof HTMLButtonElement) || !notice) return;
  const toggleButton = toggle, testButton = test;
  let state: AlertState | null = null, busy = false, nextPoll = 0;
  const time = (value: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', timeStyle: 'medium', hour12: false }).format(new Date(value));
  function renderStatus(value: AlertState) {
    const session = tradingSession();
    status!.textContent = `${value.enabled ? `${session.label} · ${session.active ? '服务端每30秒监控' : '监控等待开市'}` : '告警已暂停'}${value.lastCheckedAt ? ` · 上次检查 ${time(value.lastCheckedAt)} · 有效行情 ${value.lastFreshQuotes} 份` : ' · 等待首轮有效行情'}`;
  }
  function render(value: AlertState) {
    state = value;
    renderStatus(value);
    toggleButton.textContent = value.enabled ? '暂停告警' : '启用告警'; toggleButton.disabled = false;
    testButton.disabled = !value.desktopSupported;
    notice!.textContent = value.error ?? value.desktopMessage;
    if (openingReview) {
      const review = value.openingReview;
      const last = review?.rounds.at(-1);
      if (!review || !last) openingReview.textContent = '今日暂无开盘监控记录。';
      else {
        const coverage = last.total === null ? '股票配置暂不可用' : `有效行情 ${last.checked}/${last.total} 只`;
        const matches = review.rounds.flatMap(round => round.matches.map(match => {
          const previous = match.previousPrice === null ? '' : ` · 上次 ${match.previousPrice.toFixed(2)} 元`;
          const delivery = round.notification ? ` · ${deliveryLabels[round.notification]}` : '';
          return `<li><strong>${escapeHtml(match.name)} ${match.symbol}</strong> · 较今开跌 ${match.dropPercent.toFixed(2)}%<small>腾讯行情 ${time(match.quoteTime)} · 现价 ${match.price.toFixed(2)} 元 · 今开 ${match.open.toFixed(2)} 元${previous}${delivery}</small></li>`;
        }));
        const noMatches = review.rounds.some(round => round.checked > 0)
          ? '已获取的行情中暂无下跌提醒。' : '暂无有效行情，无法判断开盘走势。';
        openingReview.innerHTML = `<p>${review.date} · 已检查 ${review.rounds.length}/${openingTrendRules.minutes} 轮 · 最近 ${time(last.checkedAt)} · ${coverage}</p>${matches.length
          ? `<p>${openingTrendAdvice}</p><ol>${matches.join('')}</ol>` : `<p>${noMatches}</p>`}`;
      }
    }
    if (closeReview) {
      const review = value.closeReview;
      if (!review) closeReview.textContent = '今日暂无尾盘提醒记录。';
      else {
        const delivery = deliveryLabels[review.notification];
        closeReview.innerHTML = `<p>${review.date} ${time(review.createdAt)} · ${closeReviewSummary(review)} · ${delivery}</p>${review.matches.length ? `<ol>${review.matches.map(match => {
          const { label, advice } = closeReviewActions[match.kind];
          const change = `${match.changePercent > 0 ? '+' : ''}${match.changePercent.toFixed(2)}%`;
          return `<li><strong>${escapeHtml(match.name)} ${match.symbol}</strong> · ${label} · ${change} · ${match.price.toFixed(2)} 元<small>腾讯行情 ${time(match.quoteTime)} · ${advice}</small></li>`;
        }).join('')}</ol>` : ''}`;
      }
    }
    log!.innerHTML = value.events.length ? `<ol>${value.events.slice(0, 10).map(event => `<li><strong>${escapeHtml(event.name)} ${event.symbol}</strong> · ${event.kind === 'rapid' ? '近5分钟内' : '较昨收'}下跌 ${event.dropPercent.toFixed(2)}% · 现价 ${event.price.toFixed(3)} 元<small>行情 ${time(event.quoteTime)} · ${event.notification === 'submitted' ? '已提交系统提示' : event.notification === 'pending' ? '等待提交系统提示' : event.notification === 'unsupported' ? '仅页面记录，系统不支持' : '系统提示提交失败'}</small></li>`).join('')}</ol>` : '<p>今日暂无触发记录。</p>';
  }
  async function request(action?: 'settings' | 'test') {
    if (busy) return;
    busy = true; toggleButton.disabled = true; testButton.disabled = true;
    try {
      const response = await fetch(`/api/alerts${action ? `/${action}` : ''}`, action ? {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'market-dashboard' },
        body: JSON.stringify(action === 'settings' ? { enabled: !state?.enabled } : {}), signal: AbortSignal.timeout(10_000),
      } : { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
      const parsed = alertResponseSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error('告警接口返回格式无效。');
      if (!parsed.data.success) throw new Error(parsed.data.error.message);
      render(parsed.data.data);
      if (action === 'test') notice!.textContent = '测试提示已提交 macOS；若未看到横幅，请检查系统设置 → 通知中的脚本编辑器（或实际通知来源），以及专注模式。';
    } catch (error) {
      notice!.textContent = error instanceof Error ? error.message : '告警服务暂不可用。';
    } finally {
      busy = false; nextPoll = Date.now() + 30_000;
      toggleButton.disabled = state === null; testButton.disabled = state === null || !state.desktopSupported;
    }
  }
  toggleButton.addEventListener('click', () => { void request('settings'); });
  testButton.addEventListener('click', () => { void request('test'); });
  window.setInterval(() => {
    if (state) renderStatus(state);
    if (!document.hidden && tradingSession().active && Date.now() >= nextPoll) void request();
  }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() >= nextPoll) void request(); });
  void request();
}

import { z } from 'zod';
import type { DashboardService } from './dashboard.ts';
import { createArchive } from './archive.ts';
import type { Archive } from './archive.ts';
import { createDesktopNotifier } from './desktop-notifier.ts';
import type { DesktopNotifier } from './desktop-notifier.ts';
import { alertCheckpointSchema, alertRules } from './alert-schema.ts';
import type { AlertState } from './alert-schema.ts';
import { emptyAlertCheckpoint, evaluatePriceAlerts } from './price-alerts.ts';
import { tradingSession } from './trading-session.ts';
import { createCloseReviewMonitor } from './close-review.ts';
import { createOpeningTrendMonitor } from './opening-trend.ts';

export function createAlertService(options: { dashboard: DashboardService; archive?: Archive | null; notifier?: DesktopNotifier; now?: () => number }) {
  const now = options.now ?? Date.now;
  const archive = options.archive === undefined ? createArchive({ now }) : options.archive;
  const notifier = options.notifier ?? createDesktopNotifier();
  const closeReview = createCloseReviewMonitor({ readConfig: options.dashboard.readConfig, archive, notifier, now });
  const openingTrend = createOpeningTrendMonitor({ readConfig: options.dashboard.readConfig, archive, notifier, now });
  let checkpoint = emptyAlertCheckpoint(tradingSession(now()).date);
  let enabled = true, running = false, lastCheckedAt: string | null = null, lastFreshQuotes = 0, error: string | null = null;
  let nextCheck = 0, previousWindow: string | null = null, lastTest = -Infinity;
  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  let initialization: Promise<void> | null = null;
  async function initialize() {
    initialization ??= (async () => {
      const settings = await archive?.read('alert-settings', 'default', z.object({ enabled: z.boolean() }));
      if (settings) enabled = settings.value.enabled;
      const saved = await archive?.read('alerts', checkpoint.date, alertCheckpointSchema);
      if (saved) checkpoint = saved.value;
    })();
    await initialization;
  }
  async function persist() {
    if (archive && !await archive.write('alerts', checkpoint.date, checkpoint)) error = '告警状态归档失败，重启可能重复提醒。';
  }
  async function getState(): Promise<AlertState> {
    await initialize();
    const session = tradingSession(now());
    const [todayCloseReview, openingReview] = await Promise.all([closeReview.getToday(session.date), openingTrend.getToday(session.date)]);
    return { enabled, running, sessionLabel: session.label, desktopSupported: notifier.supported,
      desktopMessage: notifier.supported ? 'macOS 原生提示；系统可能受通知权限、专注模式影响，请先测试。' : '当前系统暂不支持原生桌面提示，告警仍记录在页面。',
      lastCheckedAt, lastFreshQuotes, error: error ?? archive?.issues()[0] ?? null, rules: alertRules,
      events: checkpoint.date === session.date ? checkpoint.events : [], closeReview: todayCloseReview, openingReview };
  }
  async function checkDrops() {
    if (inFlight) return inFlight;
    if (stopped) return;
    inFlight = (async () => {
      const session = tradingSession(now());
      if (!enabled || !session.active) { previousWindow = null; return; }
      if (previousWindow === session.windowKey && now() < nextCheck) return;
      previousWindow = session.windowKey; nextCheck = now() + alertRules.intervalSeconds * 1000;
      running = true; error = null;
      try {
        const data = await options.dashboard.getDashboard();
        if (!data.success) throw new Error('行情配置或数据读取失败，等待下次检查。');
        if (stopped || !enabled) return;
        const evaluated = evaluatePriceAlerts(data.data.items, checkpoint, now());
        checkpoint = evaluated.state; lastFreshQuotes = evaluated.freshQuotes;
        lastCheckedAt = new Date(now()).toISOString();
        if (lastFreshQuotes === 0 && tradingSession(now()).active) error = '暂无同交易时段且两分钟内的有效行情，未用旧快照触发告警。';
        // Save dedupe markers before sending so restart does not resend an already-triggered condition.
        await persist();
        if (evaluated.events.length) {
          const title = `行情跌幅告警 · ${new Set(evaluated.events.map(event => event.symbol)).size} 个标的`;
          const body = evaluated.events.map(event => `${event.name} ${event.symbol}：${event.kind === 'rapid' ? '近5分钟内' : '较昨收'}跌${event.dropPercent.toFixed(2)}%，现价${event.price}元`).join('；');
          let message: string | null = null;
          if (notifier.supported) { try { await notifier.send(title, body); } catch { message = '桌面提示提交失败，请测试并检查系统通知设置。'; } }
          for (const event of evaluated.events) {
            event.notification = !notifier.supported ? 'unsupported' : message ? 'failed' : 'submitted';
            event.notificationError = message;
          }
          if (message) error = message;
          await persist();
        }
      } catch { error = '告警检查失败，等待下一交易时段重试。'; }
      finally { running = false; }
    })();
    try { await inFlight; } finally { inFlight = null; }
  }
  async function check() {
    await initialize();
    const isEnabled = () => enabled && !stopped;
    await Promise.all([checkDrops(), closeReview.check(isEnabled), openingTrend.check(isEnabled)]);
  }
  async function setEnabled(value: boolean) {
    await initialize(); enabled = value;
    if (archive && !await archive.write('alert-settings', 'default', { enabled })) error = '告警开关保存失败。';
    if (value) { nextCheck = 0; previousWindow = null; void check(); }
    return getState();
  }
  async function testNotification() {
    if (now() - lastTest < 10_000) throw new Error('测试提示请间隔10秒再发送。');
    lastTest = now();
    await notifier.send('行情告警 · 测试提示', '桌面提示通道测试，不是真实行情告警。规则：近5分钟内跌超2%，或较昨收跌超5%。');
    return getState();
  }
  function start() {
    if (timer) return;
    stopped = false;
    void check().catch(() => { error = '告警监控初始化失败。'; });
    timer = setInterval(() => { void check().catch(() => { error = '告警监控初始化失败。'; }); }, 1000);
    timer.unref();
  }
  async function close() { stopped = true; if (timer) clearInterval(timer); timer = null; await Promise.all([inFlight, closeReview.wait(), openingTrend.wait()]); }
  return { getState, check, start, close, setEnabled, testNotification };
}
export type AlertService = ReturnType<typeof createAlertService>;

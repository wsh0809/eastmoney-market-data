// Calendar verified 2026-11-03 against https://www.sse.com.cn/disclosure/dealinstruc/closed/
// Only exchange trading days count; government weekend make-up workdays remain closed.
const holidays = [
  ['2026-01-01', '2026-01-03', '元旦'], ['2026-02-15', '2026-02-23', '春节'],
  ['2026-04-04', '2026-04-06', '清明节'], ['2026-05-01', '2026-05-05', '劳动节'],
  ['2026-06-19', '2026-06-21', '端午节'], ['2026-09-25', '2026-09-27', '中秋节'],
  ['2026-10-01', '2026-10-07', '国庆节'],
] as const;
const coveredYears = new Set(['2026']);
const dayMs = 86_400_000;
const offsetMs = 8 * 3_600_000;
const windows = [{ start: 555, end: 565, key: 'opening', label: '开盘集合竞价' },
  { start: 570, end: 690, key: 'morning', label: '上午交易中' },
  { start: 780, end: 900, key: 'afternoon', label: '下午交易中' }];

function dayState(date: string): { trading: boolean; label: string } {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  if (weekday === 0 || weekday === 6) return { trading: false, label: '周末休市' };
  if (!coveredYears.has(date.slice(0, 4))) return { trading: false, label: '交易日历待更新' };
  const holiday = holidays.find(([start, end]) => date >= start && date <= end);
  return holiday ? { trading: false, label: `${holiday[2]}休市` } : { trading: true, label: '' };
}
function nextOpening(now: number): number | null {
  const dayStart = Math.floor((now + offsetMs) / dayMs) * dayMs - offsetMs;
  for (let n = 0; n < 370; n++) {
    const start = dayStart + n * dayMs;
    const date = new Date(start + offsetMs).toISOString().slice(0, 10);
    if (!coveredYears.has(date.slice(0, 4))) return null;
    if (!dayState(date).trading) continue;
    for (const window of windows) {
      const candidate = start + window.start * 60_000;
      if (candidate > now) return candidate;
    }
  }
  return null;
}
export function tradingSession(now = Date.now()) {
  // Shift UTC components explicitly, independent of the computer/browser timezone.
  const clock = new Date(now + offsetMs);
  const date = clock.toISOString().slice(0, 10);
  const minute = clock.getUTCHours() * 60 + clock.getUTCMinutes();
  const day = dayState(date);
  const window = day.trading ? windows.find(window => minute >= window.start && minute < window.end) : undefined;
  const active = window !== undefined;
  const label = !day.trading ? day.label : window ? (minute >= 897 ? '收盘集合竞价' : window.label)
    : minute < 555 ? '尚未开市' : minute < 570 ? '集合竞价结束，等待连续交易'
      : minute < 780 ? '午间休市' : '今日已收盘';
  const nextResumeAt = active ? null : nextOpening(now);
  const nextResumeLabel = nextResumeAt === null ? null : new Date(nextResumeAt + offsetMs).toISOString().slice(0, 16).replace('T', ' ');
  return { date, active, label, windowKey: window ? `${date}:${window.key}` : null, nextResumeAt, nextResumeLabel };
}

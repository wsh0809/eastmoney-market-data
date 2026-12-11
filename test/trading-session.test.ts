import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { tradingSession } from '../src/trading-session.ts';

const at = (date: string, time: string) => Date.parse(`${date}T${time}+08:00`);
describe('北京时间交易时段与休市日历', () => {
  it('should stop exactly at auction breaks, lunch and close, and resume at market openings', () => {
    for (const [time, active, label] of [
      ['09:14:59', false, '尚未开市'], ['09:15:00', true, '开盘集合竞价'],
      ['09:24:59', true, '开盘集合竞价'], ['09:25:00', false, '集合竞价结束'],
      ['09:30:00', true, '上午交易中'], ['11:29:59', true, '上午交易中'],
      ['11:30:00', false, '午间休市'], ['12:59:59', false, '午间休市'],
      ['13:00:00', true, '下午交易中'], ['14:57:00', true, '收盘集合竞价'],
      ['14:59:59', true, '收盘集合竞价'], ['15:00:00', false, '今日已收盘'],
    ] as const) {
      const state = tradingSession(at('2026-11-03', time));
      assert.equal(state.active, active, time); assert.ok(state.label.startsWith(label), time);
    }
    assert.equal(tradingSession(at('2026-11-03', '11:30:00')).nextResumeAt, at('2026-11-03', '13:00:00'));
    assert.equal(tradingSession(at('2026-11-03', '15:00:00')).nextResumeAt, at('2026-11-04', '09:15:00'));
  });
  it('should skip exchange holidays and weekends including government make-up working days', () => {
    assert.equal(tradingSession(at('2026-10-01', '10:00:00')).active, false);
    assert.match(tradingSession(at('2026-10-01', '10:00:00')).label, /国庆节/);
    assert.equal(tradingSession(at('2026-10-01', '10:00:00')).nextResumeAt, at('2026-10-08', '09:15:00'));
    assert.equal(tradingSession(at('2026-10-10', '10:00:00')).active, false);
    assert.equal(tradingSession(at('2026-02-14', '10:00:00')).nextResumeAt, at('2026-02-24', '09:15:00'));
    assert.equal(tradingSession(at('2026-11-06', '15:00:00')).nextResumeAt, at('2026-11-09', '09:15:00'));
  });
  it('should use Beijing time across UTC dates and pause when the holiday calendar is not covered', () => {
    assert.equal(tradingSession(Date.parse('2026-11-02T23:59:59Z')).date, '2026-11-03');
    const uncovered = tradingSession(at('2027-01-04', '10:00:00'));
    assert.equal(uncovered.active, false); assert.equal(uncovered.label, '交易日历待更新');
    assert.equal(uncovered.nextResumeAt, null);
    assert.equal(tradingSession(at('2026-12-31', '15:00:00')).nextResumeAt, null);
  });
});

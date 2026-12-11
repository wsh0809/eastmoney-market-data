import type { Snapshot } from './eastmoney.ts';
import { beijingDate } from './intraday.ts';
import type { DailyBar, FlowBar, History } from './research.ts';
import type { Result } from './result.ts';
import type { TechnicalAnalysis } from './research-schema.ts';
import type { MarketContext } from './context-schema.ts';
import { compareSameTimeVolume } from './market-context.ts';

type Input = {
  date: string; isEtf: boolean; snapshot: Snapshot | null;
  daily: Result<History<DailyBar>>; flows: Result<History<FlowBar>>;
  benchmark: Result<History<DailyBar>>;
  context?: MarketContext;
  now?: number;
};
const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
function average(values: number[], period: number): number | null {
  return values.length < period ? null : mean(values.slice(-period));
}
function ema(values: number[], period: number): number[] {
  let previous = values[0] ?? 0;
  return values.map((value, index) => previous = index === 0 ? value : (2 * value + (period - 1) * previous) / (period + 1));
}
function wilder(values: number[], period: number): number | null {
  if (values.length < period) return null;
  let result = mean(values.slice(0, period));
  for (const value of values.slice(period)) result = (result * (period - 1) + value) / period;
  return result;
}

export function analyzeTechnical(input: Input): TechnicalAnalysis {
  const { date, isEtf, snapshot, daily, flows, benchmark } = input;
  const context = input.context ?? { announcements: [], announcementsCheckedAt: null, minutes: [], etf: null, sources: [], gaps: [] };
  const volumeComparison = compareSameTimeVolume(context, daily.success ? daily.data.bars : [], date, snapshot?.quoteTime ?? null, input.now);
  const result: TechnicalAnalysis = {
    horizon: '1—5 个交易日', label: '历史数据不足', asOf: null,
    metrics: { ma5: null, ma10: null, ma20: null, rsi14: null, dif: null, dea: null, macd: null,
      atr14: null, return5Percent: null, relative5PercentPoints: null, lastClosedVolumeRatio5: null,
      intradayAveragePrice: null, priceVsAveragePercent: null, low20: null, high20: null,
      mainNet5Yuan: null, mainNet10Yuan: null },
    events: context.announcements, eventsCheckedAt: context.announcementsCheckedAt, volumeComparison, etf: context.etf,
    evidence: [], scenarios: [], sources: [...context.sources], gaps: [
      '缺少逐笔成交及委托队列，无法计算真实主动买入量、撤单或盘口承接。',
      '公告仅按标题列出事件线索，未解读全文或验证事件生效安排；新闻与行业相对强弱未接入。',
      ...context.gaps,
    ],
  };
  if (!context.announcementsCheckedAt) result.gaps.push('公告事件尚无可用数据，不能判断是否有新增公告。');
  else result.evidence.push(`近30天获取 ${context.announcements.length} 条公告标题（最多50条），标签为关键词线索，不判定利好利空或解释涨跌原因。`);
  if (volumeComparison.ratio === null) result.gaps.push(`历史同刻成交量暂不可比：${volumeComparison.notes.join(' ')}`);
  else result.evidence.push(`截至 ${date} ${volumeComparison.time}，已完成5分钟线累计成交量为最近5个完整交易日同刻均量的 ${volumeComparison.ratio.toFixed(2)} 倍；样本日期 ${volumeComparison.dates.join('、')}。`);
  const m = result.metrics;
  const digits = isEtf ? 3 : 2;
  const price = (value: number) => value.toFixed(digits);
  const q = snapshot?.quote;
  if (snapshot && beijingDate(Date.parse(snapshot.quoteTime)) === date && q?.turnoverYuan != null
    && q.volumeShares != null && q.turnoverYuan > 0 && q.volumeShares > 0) {
    m.intradayAveragePrice = q.turnoverYuan / q.volumeShares;
    m.priceVsAveragePercent = q.latestPrice != null && q.latestPrice > 0
      ? (q.latestPrice / m.intradayAveragePrice - 1) * 100 : null;
    result.sources.push({ label: '当日行情快照', url: snapshot.sourceUrl, fetchedAt: snapshot.fetchedAt,
      asOf: snapshot.quoteTimeBeijing, samples: 1 });
    result.evidence.push(`当日成交均价 ${price(m.intradayAveragePrice)} 元，由累计成交额 ÷ 成交股数计算；它不是买方持仓成本。`);
    if (snapshot.freshness === 'older-snapshot') result.gaps.push('当日快照较早，均价与价格偏离仅描述标注时间。');
  } else result.gaps.push('缺少同日有效成交快照，当日均价及价格偏离暂不可用。');
  if (isEtf) {
    if (!context.etf) result.gaps.push('跨境 ETF 尚无海外标的、汇率及折溢价数据，不作综合趋势结论。');
    else {
      result.gaps.push('IOPV估值时间未单独披露；海外行情、汇率与境内交易时段不同，不能确认同时间可交易折溢价；申赎额度未核验。');
      if (context.etf.referencePremiumPercent !== null) result.evidence.push(`平台价格/IOPV参考折溢价 ${context.etf.referencePremiumPercent.toFixed(2)}%；估值时间未披露，只作参考。`);
      if (context.etf.historicalPremiumPercent !== null) result.evidence.push(`${context.etf.navDate} 同日期不复权收盘价/单位净值折溢价 ${context.etf.historicalPremiumPercent.toFixed(2)}%，不把今天价格与旧净值混算。`);
      if (context.etf.underlying) result.evidence.push(`海外目标指数 SPSIBI ${context.etf.underlying.price.toFixed(2)} USD，源时间 ${context.etf.underlying.quoteTime}；单独标记海外交易日。`);
    }
  }

  if (!daily.success) {
    result.gaps.push(`历史日线不可用：${daily.error.message}`);
    return result;
  }
  const bars = daily.data.bars.filter(bar => bar.date < date);
  const last = bars.at(-1);
  if (!last) { result.gaps.push('没有完整交易日数据。'); return result; }
  result.asOf = last.date;
  result.sources.push({ label: '前复权日线', url: daily.data.sourceUrl, fetchedAt: daily.data.fetchedAt,
    asOf: last.date, samples: bars.length });
  result.evidence.push(`使用截至 ${last.date} 的 ${bars.length} 根完整前复权日线，排除 ${date} 当日未确认日线；成交量不复权。`);
  const close = bars.map(bar => bar.close);
  m.ma5 = average(close, 5); m.ma10 = average(close, 10); m.ma20 = average(close, 20);
  const changes = close.slice(1).map((value, i) => value - close[i]!);
  const gains = wilder(changes.map(value => Math.max(value, 0)), 14);
  const losses = wilder(changes.map(value => Math.max(-value, 0)), 14);
  if (gains !== null && losses !== null) m.rsi14 = losses === 0 ? (gains === 0 ? 50 : 100) : 100 - 100 / (1 + gains / losses);
  m.atr14 = wilder(bars.slice(1).map((bar, i) => Math.max(bar.high - bar.low,
    Math.abs(bar.high - bars[i]!.close), Math.abs(bar.low - bars[i]!.close))), 14);
  // A longer warm-up avoids displaying a freshly seeded MACD as a mature signal.
  if (close.length >= 60) {
    const fast = ema(close, 12), slow = ema(close, 26);
    const dif = fast.map((value, i) => value - slow[i]!);
    const dea = ema(dif, 9);
    m.dif = dif.at(-1)!; m.dea = dea.at(-1)!; m.macd = 2 * (m.dif - m.dea);
  } else result.gaps.push('完整日线少于 60 根，MACD 预热不足，暂不展示。');
  if (bars.length >= 6) {
    m.return5Percent = (last.close / bars.at(-6)!.close - 1) * 100;
    const averagePreviousVolume = mean(bars.slice(-6, -1).map(bar => bar.volumeLots));
    m.lastClosedVolumeRatio5 = averagePreviousVolume > 0 ? last.volumeLots / averagePreviousVolume : null;
  }
  if (bars.length >= 20) {
    m.low20 = Math.min(...bars.slice(-20).map(bar => bar.low));
    m.high20 = Math.max(...bars.slice(-20).map(bar => bar.high));
  } else result.gaps.push('完整日线少于 20 根，趋势结构及 20 日高低位不足。');
  if (m.ma5 !== null && m.ma10 !== null && m.ma20 !== null) {
    const previous5 = average(close.slice(0, -1), 5), previous20 = average(close.slice(0, -1), 20);
    if (m.ma5 > m.ma10 && m.ma10 > m.ma20 && previous5 !== null && previous20 !== null
      && m.ma5 > previous5 && m.ma20 > previous20) result.label = '上行结构';
    else if (m.ma5 < m.ma10 && m.ma10 < m.ma20 && previous5 !== null && previous20 !== null
      && m.ma5 < previous5 && m.ma20 < previous20) result.label = '下行结构';
    else result.label = '均线交错 / 修复观察';
    result.evidence.push(`完整日线判断为「${result.label}」：MA5 / MA10 / MA20 为 ${price(m.ma5)} / ${price(m.ma10)} / ${price(m.ma20)} 元，结合 MA5、MA20 斜率判断。`);
  }
  if (m.rsi14 !== null) result.evidence.push(`RSI14 ${m.rsi14.toFixed(1)}；低于 30 不等于见底，高于 70 不等于立即下跌。`);
  if (m.macd !== null) result.evidence.push(`MACD(12,26,9)：DIF ${m.dif!.toFixed(3)}，DEA ${m.dea!.toFixed(3)}，柱值 2×(DIF−DEA) 为 ${m.macd.toFixed(3)}。`);
  if (m.atr14 !== null) result.evidence.push(`ATR14 ${price(m.atr14)} 元，仅衡量历史波动，不代表未来区间或上涨概率。`);
  if (m.lastClosedVolumeRatio5 !== null) result.evidence.push(`${last.date} 全天成交量为其此前 5 个完整交易日均量的 ${m.lastClosedVolumeRatio5.toFixed(2)} 倍；不是今天的盘中量比。`);

  if (!isEtf) {
    if (benchmark.success) {
      const indexBars = benchmark.data.bars.filter(bar => bar.date < date);
      const end = indexBars.at(-1);
      if (end) result.sources.push({ label: '沪深300不复权日线', url: benchmark.data.sourceUrl,
        fetchedAt: benchmark.data.fetchedAt, asOf: end.date, samples: indexBars.length });
      const matched = bars.slice(-6), benchmarkMatched = indexBars.slice(-6);
      if (matched.length === 6 && benchmarkMatched.length === 6
        && matched.every((bar, i) => bar.date === benchmarkMatched[i]!.date) && m.return5Percent !== null) {
        const benchmarkReturn = (benchmarkMatched[5]!.close / benchmarkMatched[0]!.close - 1) * 100;
        m.relative5PercentPoints = m.return5Percent - benchmarkReturn;
        result.evidence.push(`截至 ${last.date}，近 5 个交易区间收益相对沪深300为 ${m.relative5PercentPoints.toFixed(2)} 个百分点；它不是行业超额收益。`);
      } else result.gaps.push('个股与沪深300最近 6 个日线日期不齐，相对 5 日收益暂不可用。');
    } else result.gaps.push(`沪深300对照不可用：${benchmark.error.message}`);
    if (flows.success) {
      const flowBars = flows.data.bars.filter(bar => bar.date < date);
      const end = flowBars.at(-1);
      if (end) result.sources.push({ label: '个股历史分单资金', url: flows.data.sourceUrl,
        fetchedAt: flows.data.fetchedAt, asOf: end.date, samples: flowBars.length });
      const byDate = new Map(flowBars.map(bar => [bar.date, bar.mainNetYuan]));
      function total(period: number): number | null {
        if (bars.length < period) return null;
        let sum = 0;
        for (const bar of bars.slice(-period)) {
          const value = byDate.get(bar.date);
          if (value == null) return null;
          sum += value;
        }
        return sum;
      }
      m.mainNet5Yuan = total(5); m.mainNet10Yuan = total(10);
      if (m.mainNet5Yuan === null || m.mainNet10Yuan === null) result.gaps.push('资金历史与日线日期不齐或金额缺失，缺失期间的累计净流入不计算。');
      result.evidence.push('5/10 日主力净流入按完整日线日期对齐后求和，不含今天；分单分类不代表真实机构身份、持仓或基金申赎。');
    } else result.gaps.push(`历史资金不可用：${flows.error.message}`);
  }

  const ageDays = (Date.parse(date) - Date.parse(last.date)) / 86400000;
  if (ageDays > 7) result.gaps.push(`最新完整日线距分析日 ${ageDays} 个自然日，可能停牌、长假或数据滞后，结构只描述历史。`);
  if (bars.length >= 20 && m.ma5 !== null && m.ma10 !== null) {
    const low5 = Math.min(...bars.slice(-5).map(bar => bar.low));
    const high5 = Math.max(...bars.slice(-5).map(bar => bar.high));
    const threshold = Math.max(m.ma5, m.ma10, m.intradayAveragePrice ?? 0);
    result.scenarios = [
      { label: '偏强确认条件', condition: `未来收盘站上 ${price(threshold)} 元（当前 MA5、MA10 与可用当日均价的较高值），再观察前 5 日高点 ${price(high5)} 元；需量价支持，动态均线每日重算。` },
      { label: '震荡观察条件', condition: `未确认收复上述参考位、也未确认跌破前 5 日低点 ${price(low5)} 元时，暂按区间观察；反弹本身不足以确认趋势反转。` },
      { label: '偏弱 / 失效条件', condition: `未来收盘跌破或持续低于前 5 日低点 ${price(low5)} 元且资金未改善，修复假设减弱；重新收复该位后需重评。` },
    ];
  }
  result.evidence.push('以上为技术条件情景，没有经过策略回测或概率校准，不输出胜率、目标收益或自动买卖指令。');
  return result;
}

import type { ConfiguredStock } from './batch-config.ts';
import { CMB_GOLD_REFRESH_MS } from './gold-schema.ts';

export function renderDashboardPage(stocks: ConfiguredStock[], error: string | null = null, heldSymbols: string[] | null = null): string {
  const initial = JSON.stringify({ stocks, error, heldSymbols }).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Will · 行情观察</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/assets/dashboard.css">
<script type="module" src="/assets/dashboard.js"></script></head>
<body><div class="app-shell"><aside class="sidebar"><a class="wordmark" href="/">Will<span>MARKET OBSERVATORY</span></a><div class="rail-caption">我的观察列表 <span id="watchlist-count">—</span></div><nav id="watchlist" aria-label="观察证券"></nav><div class="rail-note">东方财富公开行情<br>股票 · ETF<br><span>北京时间 / Asia·Shanghai</span></div></aside>
<main class="workspace">
<section class="gold-overview" aria-labelledby="gold-title">
  <h2 id="gold-title">黄金行情</h2>
  <article class="gold-card" id="gold-cmb" aria-labelledby="gold-cmb-title">
    <h3 id="gold-cmb-title">招行黄金账户 <span>每 ${CMB_GOLD_REFRESH_MS / 1000} 秒刷新</span></h3>
    <dl class="gold-prices">
      <div><dt>客户买入价</dt><dd><strong data-gold="buy">—</strong> <small>元／克</small></dd></div>
      <div><dt>客户赎回价</dt><dd data-gold="redeem">—</dd></div>
      <div><dt>买卖点差</dt><dd data-gold="spread">—</dd></div>
    </dl>
    <p class="gold-source" data-gold="source">正在读取招商银行报价…</p>
  </article>
</section>
<header class="page-heading"><div><div class="eyebrow">WATCH THE MARKET. KEEP THE CONTEXT.</div><h1>行情观察<span id="market-date"></span></h1><p>价格、资金与日内走势，在同一个视野。</p></div><div class="refresh-panel"><span id="market-refresh-label" class="live-label"><i></i>交易时段每 30 秒刷新</span><button id="refresh-button" type="button">立即刷新 <span aria-hidden="true">↻</span></button><div id="refresh-status" role="status" aria-live="polite">正在读取行情…</div><div id="countdown" class="mono">—</div></div></header>
<section class="quote-overview" aria-labelledby="quote-overview-title"><div class="quote-overview-heading"><h2 id="quote-overview-title">行情速览</h2><span id="quote-overview-scope">${heldSymbols === null ? "未读取到持仓 · 显示观察列表" : "当前持仓中的启用证券"}</span></div><p id="quote-overview-note">今日涨跌以昨收为基准；行情可能延迟，请留意各行的行情时间。</p><div class="quote-table-scroll" role="region" aria-label="行情速览表，可横向滚动" tabindex="0"><table class="quote-table" aria-describedby="quote-overview-note"><thead><tr><th scope="col">证券 / 代码</th><th scope="col">最新价 / 元</th><th scope="col">今日涨跌 / 元</th><th scope="col">今日涨跌幅</th><th scope="col">昨收 / 元</th><th scope="col">行情时间 / 北京时间</th><th scope="col">状态</th></tr></thead><tbody id="quote-rows"></tbody></table></div></section>
<section class="alert-panel" aria-labelledby="alert-title">
  <div class="alert-heading"><div><h2 id="alert-title">行情告警</h2><p>近5分钟内较监测高点跌超2% · 当日较昨收跌超5%</p></div><div class="alert-actions"><button id="alert-toggle" type="button" disabled>正在读取…</button><button id="alert-test" type="button" disabled>测试桌面提示</button></div></div>
  <p id="alert-status" role="status" aria-live="polite">正在读取监控状态…</p>
  <p class="alert-note">本机服务运行时持续监控当前启用的证券，页面关闭或切到后台也可提醒。午休和休市暂停。采样约30秒，短时同一标的10分钟内最多一次，日跌幅每天一次。旧快照不触发，最近5分钟以服务实际采样为准，启动前的短时变化不追溯。电脑睡眠或服务停止期间无法监控。</p>
  <p class="alert-note">交易日北京时间 09:31–09:40 每分钟检查启用的股票。现价低于今开并继续下跌时，首次提示评估减仓。</p>
  <p class="alert-note">交易日北京时间 14:55 检查启用的股票。涨停、跌停或当日涨跌超过 7.5% 时列出尾盘买卖参考。</p>
  <p id="alert-notice" class="alert-note" role="status"></p>
  <details class="alert-history"><summary>今日告警记录</summary><div id="alert-log"></div></details>
  <details class="alert-history"><summary>开盘 10 分钟监控记录</summary><div id="opening-review">正在读取记录…</div></details>
  <details class="alert-history"><summary>14:55 尾盘提醒记录</summary><div id="close-review">正在读取记录…</div></details>
</section>
<section class="llm-panel" aria-labelledby="llm-title"><div class="llm-heading"><div><h2 id="llm-title">AI 操作参考</h2><p>结合当前配置的证券，生成今日操作参考与明日观察条件。</p></div><button id="llm-analyze-button" type="button" disabled>分析今日与明日 <span aria-hidden="true">↗</span></button></div><p class="llm-note">仅点击时调用本机 Codex，会使用当前账户额度。行情自动刷新不会重算建议；点击分析会将下方持仓数量、成本及盈亏连同行情发送至当前 Codex 配置的模型平台；结果结合已导入持仓，风险偏好及现金未知，不自动交易。明日如休市，顺延至下一交易日。</p><div id="holdings-overview" class="holdings-overview"></div><p id="llm-holdings-warning" class="notice" role="status" hidden></p><p id="llm-status" class="llm-status" role="status" aria-live="polite">正在检查本机 Codex 配置…</p><p id="llm-error" class="notice" role="alert" hidden></p><div id="llm-result"></div></section>
<details class="research-coverage"><summary>分析数据与本地归档</summary><p>已接入完整日线、历史分单资金、沪深300、近30天公告标题与多日5分钟成交量；159502 额外展示目标指数 SPSIBI、美元兑人民币、平台 IOPV 参考折溢价及净值同日期历史折溢价。数据实际截止时间与缺失状态见各卡片。</p><p>历史同刻比较使用最近5个完整交易日、相同已完成5分钟时点；缺失区间不补零。公告标签未解读全文，IOPV 未单独披露估值时间。逐笔主动买卖、新闻及行业对照仍未接入，技术情景不代表确定性预测。</p><p>数据以 JSON 文件归档在项目 data 目录（可用 DATA_DIR 指定）。重启复用已保存历史；行情、分钟增量、公告、估值与海外数据按各自时效刷新。迁移时一并复制 data 目录即可。AI 分析另存数据快照与结果，读取归档不会再次调用模型。<a href="/api/storage" target="_blank" rel="noreferrer">查看归档状态 ↗</a></p></details>
<div class="overview-line"><span id="summary">正在加载配置中的证券</span><span class="chart-legend"><i class="legend-price"></i>分钟价格 <i class="legend-reference"></i>昨收</span></div>
<p id="notice" class="notice" role="alert" hidden></p><div id="cards" class="security-grid" aria-live="off"></div>
<footer class="page-footer">行情与分时可能存在延迟，以每张图的来源时间为准。曲线来自一分钟 OHLC，并非全部逐笔成交；午休已压缩。资金分类为平台估算，缺失数据保持空值。页面仅在交易时段每 30 秒发起更新；午休、收盘及休市日暂停，开市后自动恢复。首次打开和手动刷新仍可读取数据，未完成的请求不会重叠。</footer>
</main></div><script id="initial-watchlist" type="application/json">${initial}</script></body></html>`;
}

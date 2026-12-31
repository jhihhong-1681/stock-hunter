/* 阿紘的股票儀表板 App（可加到手機主畫面的網頁 App，放在 GitHub Pages：/stock-hunter/app/）。
 *
 * 資料來源跟 Streamlit 儀表板完全一樣，這裡只負責顯示：
 *   - 報酬日曆、持股、成交、未成交訂單：portfolio-calendar/*.js（雲端每日快照、桌機 Firstrade 排程寫的）
 *   - 交易系統：data/trading_signals.json、data/screener.json、data/news_scores.json（GitHub Actions 算好的）
 *   - 全美股最新收盤：data/last_close.json（選股掃描順便寫的）
 *   - 研究監控日誌、Hunting、待辦、交易紀錄：阿紘自己的 Apps Script 中繼（scripts/research_log_relay.gs、scripts/journal_relay.gs）
 * repo 是公開的：中繼的網址和金鑰不在程式裡，阿紘在手機的「設定」貼一次，只存在那支手機的瀏覽器（localStorage）。
 * 漲跌顏色一律綠漲紅跌（國際慣例，阿紘 2026-12-31 由紅漲綠跌改）。
 */
"use strict";

// ── 小工具 ────────────────────────────────────────────────
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nf0 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const fmtInt = (v) => (v == null || isNaN(v) ? "-" : nf0.format(Math.round(v)));
const fmtNT = (v) => (v == null || isNaN(v) ? "-" : (v < 0 ? "−" : "") + "NT$" + nf0.format(Math.abs(Math.round(v))));
const fmtUSD = (v, d = 2) => (v == null || isNaN(v) ? "-" : "$" + Number(v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }));
const fmtG = (v) => (v == null || isNaN(v) ? "-" : String(+Number(v).toPrecision(6)));
const cls = (v) => (v == null || isNaN(v) || Math.abs(v) < 1e-9 ? "flat" : v > 0 ? "up" : "down");
// x 是比例（0.12 = 12%）；scale=1 代表 x 已經是百分比
function signed(x, digits = 1, scale = 100) {
  if (x == null || isNaN(x)) return '<span class="flat">-</span>';
  const v = x * scale;
  const s = (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(digits) + "%";
  return `<span class="${cls(v)}">${s}</span>`;
}
const signedNT = (v) => `<span class="${cls(v)}">${v > 0 ? "+" : ""}${fmtNT(v)}</span>`;
const TZ = "Asia/Taipei";
const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"];
function taipeiParts(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, md: `${p.month}/${p.day}` };
}
const todayTaipei = () => taipeiParts().date;
function fmtTaipei(iso, withDate = false) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return iso;
  const p = taipeiParts(d);
  return withDate ? `${p.md} ${p.time}` : p.time;
}
function dayTitle(ds) {
  const [y, m, d] = ds.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${m}/${d}（${WEEKDAY[wd]}）`;
}
function etToday() {   // 美東日期（期權到期以美東為準，用 UTC−4 粗估，跟 Streamlit 版一致）
  return new Date(Date.now() - 4 * 3600e3).toISOString().slice(0, 10);
}
function daysBetween(a, b) { return Math.round((Date.parse(b) - Date.parse(a)) / 86400e3); }
function sparkline(vals, w = 96, h = 28) {
  if (!vals || vals.length < 3) return "";
  const lo = Math.min(...vals), hi = Math.max(...vals), span = hi - lo || 1;
  const pts = vals.map((v, i) => `${(i * (w - 2) / (vals.length - 1) + 1).toFixed(1)},${(h - 2 - (v - lo) / span * (h - 4)).toFixed(1)}`).join(" ");
  const col = vals[vals.length - 1] >= vals[0] ? "#2FBF6A" : "#FF5A5A";
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline fill="none" stroke="${col}" stroke-width="1.6" points="${pts}"/></svg>`;
}

// ── 設定（中繼網址與金鑰，只存在這支手機）──────────────────
const CFG_KEY = "sh_app_cfg_v1";
function getCfg() { try { return JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch (e) { return {}; } }
function setCfg(c) { localStorage.setItem(CFG_KEY, JSON.stringify(c)); }
const hasResearch = () => !!(getCfg().RESEARCH_API_URL && getCfg().RESEARCH_API_KEY);
const hasJournal = () => !!(getCfg().JOURNAL_API_URL && getCfg().JOURNAL_API_KEY);
const CFG_NAMES = ["RESEARCH_API_URL", "RESEARCH_API_KEY", "JOURNAL_API_URL", "JOURNAL_API_KEY"];
function parseSecrets(text) {
  // 接受 Streamlit secrets 的寫法：NAME = "value"（也接受單引號、沒引號、冒號）。只認上面 4 個名稱，其他（密碼、GH_PAT…）一律不存。
  const out = {};
  for (const line of String(text || "").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_]+)\s*[=:]\s*["']?([^"'\s]+)["']?\s*$/);
    if (m && CFG_NAMES.includes(m[1])) out[m[1]] = m[2];
  }
  return out;
}

// ── 資料載入 ──────────────────────────────────────────────
const BASE = new URL("..", location.href).href;            // https://…/stock-hunter/
const bust = () => Math.floor(Date.now() / 60000);           // 一分鐘一個版本：資料每天更新，打開就是最新
function loadScript(path) {
  return new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = `${BASE}${path}?v=${bust()}`;
    s.onload = () => resolve(true);
    s.onerror = () => resolve(false);
    document.head.appendChild(s);
  });
}
async function fetchJSON(path) {
  try {
    const r = await fetch(`${BASE}${path}?v=${bust()}`, { cache: "no-store" });
    return r.ok ? await r.json() : null;
  } catch (e) { return null; }
}
const D = { ready: false };
async function loadAll() {
  for (const k of ["PORTFOLIO_HISTORY", "HOLDINGS", "PENDING_ORDERS", "TRADES", "POSITIONS_HISTORY"]) delete window[k];
  const [, , , , , sig, scr, news, lc, est, kd, ed, td, wl] = await Promise.all([
    loadScript("portfolio-calendar/data.js"), loadScript("portfolio-calendar/holdings.js"),
    loadScript("portfolio-calendar/pending_orders.js"), loadScript("portfolio-calendar/trades.js"),
    loadScript("portfolio-calendar/positions_history.js"),
    fetchJSON("data/trading_signals.json"), fetchJSON("data/screener.json"), fetchJSON("data/news_scores.json"), fetchJSON("data/last_close.json"),
    fetchJSON("data/app/portfolio_est.json"),
    fetchJSON("data/app/key_dates.json"), fetchJSON("data/app/earnings_dates.json"),
    fetchJSON("data/app/trades_derived.json"), fetchJSON("data/watchlist.json"),
  ]);
  Object.assign(D, {
    history: window.PORTFOLIO_HISTORY || [], holdings: window.HOLDINGS || null,
    pending: window.PENDING_ORDERS || [], trades: window.TRADES || [],
    sig, scr, news: news || {}, lastClose: (lc && lc.prices) || {}, lastCloseDate: lc && lc.date, est, posHist: window.POSITIONS_HISTORY || {}, keyDates: kd, earnDates: ed, tradesDerived: td, watchlist: Array.isArray(wl) ? wl : [], ready: true,
  });
  D.daily = buildDaily(D.history);
}

// 每日損益：跟報酬日曆（portfolio-calendar/app.js 的 dailyMap）同一套算法：扣掉入金、統計口徑換了那天不算。
function buildDaily(hist) {
  const m = new Map();
  hist.forEach((row, i) => {
    const prev = i > 0 ? hist[i - 1] : null;
    const basisChanged = !!prev && !!prev.basis && !!row.basis && prev.basis !== row.basis;
    if (!prev || basisChanged) { m.set(row.date, { total: row.total, delta: null, pct: null }); return; }
    const delta = row.total - prev.total - (row.deposit || 0);
    m.set(row.date, { total: row.total, delta, pct: prev.total ? delta / prev.total : null });
  });
  return m;
}
function periodReturn(prefix) {
  let acc = 1, n = 0;
  for (const [d, v] of D.daily) if (d.startsWith(prefix) && v.pct != null) { acc *= 1 + v.pct; n++; }
  return n ? acc - 1 : null;
}

// ── 中繼 API（Apps Script）────────────────────────────────
async function researchGet(params) {
  const c = getCfg();
  const u = new URL(c.RESEARCH_API_URL);
  u.searchParams.set("key", c.RESEARCH_API_KEY);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  let last;
  for (let i = 0; i < 3; i++) {   // Apps Script 轉址那一步偶爾 404，重打就好（同 Streamlit 版）
    try {
      const r = await fetch(u, { redirect: "follow" });
      if (r.ok) {
        const data = await r.json();
        if (data.error) throw new Error(data.error === "unauthorized" ? "金鑰不對（請到設定重新貼上）" : data.error);
        return data;
      }
      last = new Error("HTTP " + r.status);
    } catch (e) { last = e; if (/金鑰/.test(e.message)) throw e; }
  }
  throw last;
}
async function journalGet(params) {
  const c = getCfg();
  const u = new URL(c.JOURNAL_API_URL);
  u.searchParams.set("key", c.JOURNAL_API_KEY);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u);
  const data = await r.json();
  if (!data.ok) throw new Error(data.error === "unauthorized" ? "金鑰不對（請到設定重新貼上）" : data.error || "讀取失敗");
  return data;
}
async function journalPost(body) {
  const c = getCfg();
  // text/plain 送 JSON，瀏覽器不會做跨網域預檢（同 journal.html 的做法）
  const r = await fetch(c.JOURNAL_API_URL, { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ key: c.JOURNAL_API_KEY, ...body }) });
  const data = await r.json();
  if (!data.ok) throw new Error(data.error || "寫入失敗");
  return data;
}
const cache = {};   // 研究日誌等中繼資料：這次開 App 期間共用，按右上「重新整理」才重抓
async function removedKeys(force = false) {
  if (!hasJournal()) return [];
  if (!force && cache.removed) return cache.removed;
  cache.removed = (await journalGet({ what: "removed" })).keys || [];
  return cache.removed;
}
async function researchDates() {
  if (!cache.dates) cache.dates = (await researchGet({ action: "list" })).dates || [];
  return cache.dates;
}
function mergeParts(date, parts) {
  const runs = {}, arts = {};
  for (const p of parts || []) {
    for (const r of p.runs || []) runs[r.ranAtUtc] = r;
    for (const a of p.articles || []) arts[(a.url || a.title) + "|" + a.publishedAtUtc] = a;
  }
  return { date, runs: Object.values(runs), articles: Object.values(arts) };
}
async function researchDays(dates) {
  cache.days = cache.days || {};
  const need = dates.filter((d) => !cache.days[d]);
  for (let i = 0; i < need.length; i += 30) {        // 中繼一次最多 31 天
    const chunk = need.slice(i, i + 30);
    const raw = (await researchGet({ action: "get", dates: chunk.join(",") })).days || {};
    for (const d of chunk) cache.days[d] = mergeParts(d, raw[d] || []);
  }
  return dates.map((d) => cache.days[d]).filter(Boolean);
}

// ── 路由與外框 ────────────────────────────────────────────
const TABS = { watch: "看盤", stock: "個股", home: "總覽", cal: "日曆", research: "研究", trade: "交易", market: "市場", settings: "設定" };
const sub = { cal: "cal", research: "log", trade: "today", researchDays: 7 };
function route() {
  const parts = location.hash.slice(1).split("/");
  const tab = parts[0] || "watch";
  if (tab === "stock") { route.sym = decodeURIComponent(parts[1] || "").toUpperCase().replace(/[^A-Z0-9.\-]/g, ""); if (!route.sym) return "watch"; }
  if (location.hash !== route.h && (route.h = location.hash) && tab === "cal" && parts[1] === "kd") { sub.cal = "kd"; if (/^\d{4}-\d{2}$/.test(parts[2] || "")) sub.kdMonth = parts[2]; }
  return TABS[tab] ? tab : "watch";
}
function setStamp() {
  const h = D.holdings;
  const pd = D.sig && D.sig.price_date;
  $("#stamp").innerHTML = (h && h.asOf ? `<span>快照 ${esc(mdOf(h.asOf))}</span>` : "") + (pd ? `<span>價格 ${esc(mdOf(pd))} 收盤</span>` : "");
}
async function render() {
  const tab = route();
  const name = tab === "stock" ? route.sym : TABS[tab];
  document.title = name + "｜股票儀表板";
  $("#title").textContent = name;
  document.querySelectorAll(".tabbar a").forEach((a) => a.classList.toggle("on", a.dataset.tab === (tab === "stock" ? "watch" : tab)));
  const view = $("#view");
  view.classList.toggle("full", tab === "cal" || tab === "watch");
  if (!D.ready) { view.innerHTML = '<div class="loading">載入中…</div>'; return; }
  try {
    view.innerHTML = ({ watch: viewWatch, stock: () => viewStock(route.sym), home: viewHome, cal: viewCal, research: viewResearch, trade: viewTrade, market: viewMarket, settings: viewSettings }[tab])();
  } catch (e) {
    console.error(e);
    view.innerHTML = `<div class="err">這頁顯示失敗：${esc(e.message)}</div>`;
  }
  const after = AFTER[tab];
  if (after) after().catch((e) => { console.error(e); });
}
const AFTER = {};
function seg(items, cur, attr) {
  return `<div class="seg" role="tablist">${items.map(([k, label]) =>
    `<button role="tab" aria-selected="${k === cur}" class="${k === cur ? "on" : ""}" data-${attr}="${k}">${esc(label)}</button>`).join("")}</div>`;
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-sub]");
  if (b) {
    const [tab, key] = b.dataset.sub.split(":");
    sub[tab] = key;
    render();
    window.scrollTo(0, 0);
  }
});


// ── 看盤與個股頁（2026-12-31）─────────────────────────────
// 上面是 TradingView 官方免費圖表（Advanced Chart 嵌入元件，報價來自 TradingView，可畫線、加指標、切週期）；
// 個股頁下面是「我的價位圖」：TradingView 開源的 Lightweight Charts，日 K 來自 data/app/prices/<代號>.json
// （GitHub Actions「App Market Data」每天台北 07:10、16:20 用 yfinance 寫），畫上均價／下一批加碼價／止損價和買賣點、財報日、Paradigm 關鍵日期。
// 買賣點：trades.js（Firstrade 成交）到它的最後一天，之後用 data/app/trades_derived.json（從每日快照股數變化推算，標「推算」）。
const LAST_SYM = "sh_last_sym";
const UP_C = "#2FBF6A", DOWN_C = "#FF5A5A";     // 綠漲紅跌
const LWC_URL = "https://cdn.jsdelivr.net/npm/lightweight-charts@4.2/dist/lightweight-charts.standalone.production.js";
const okSym = (x) => /^[A-Z][A-Z0-9.\-]{0,9}$/.test(x || "");
const heldStocks = () => ((D.holdings || {}).positions || []).filter((p) => p.type !== "option").sort((a, b) => (b.value || 0) - (a.value || 0));
function chipSyms() {
  const held = heldStocks().map((p) => p.symbol);
  const rest = [...(D.watchlist || []), ...((D.sig && D.sig.stocks) || []).map((s) => s.symbol)];
  const seen = new Set(held);
  return { held: new Set(held), list: [...held, ...rest.filter((x) => okSym(x) && !seen.has(x) && seen.add(x))] };
}
function watchSym() {
  const saved = localStorage.getItem(LAST_SYM);
  if (okSym(saved)) return saved;
  const h = heldStocks();
  return h.length ? h[0].symbol : "SPY";
}
function symEvents(sym) {   // 財報日（灰）、Paradigm 關鍵日期（金）
  const ev = [];
  for (const e of ((D.earnDates || {}).events || [])) if (e.symbol === sym) ev.push({ date: e.date, kind: "er", label: e.event || "財報", note: "" });
  for (const e of ((D.keyDates || {}).events || [])) if (e.symbol === sym && /^\d{4}-\d{2}-\d{2}$/.test(e.date || "")) ev.push({ date: e.date, kind: "pd", label: e.event, note: e.note || "" });
  return ev.sort((a, b) => a.date.localeCompare(b.date));
}
function nextDateText(sym) {
  const t = todayTaipei();
  const e = symEvents(sym).find((x) => x.date >= t);
  return e ? `下個日期：${e.kind === "pd" ? "Paradigm " : ""}${esc(e.label)} ${esc(mdOf(e.date))}` : "近期沒有財報或關鍵日期";
}
function posLine(sym) {
  const p = heldStocks().find((x) => x.symbol === sym);
  if (p) return `你的部位：${fmtG(p.shares)} 股｜均價 ${fmtG(p.avgCost)}｜<span class="num ${cls(p.pct)}">${signed(p.pct, 1, 1)}</span>`;
  const lc = D.lastClose[sym];
  return `沒有持股${lc ? `｜收盤 $${fmtG(lc[0])}` : ""}`;
}
function symTrades(sym) {   // 正股和期權都列；只有正股畫在 K 線上
  const td = D.tradesDerived || {}, since = td.since || "";
  const real = (D.trades || []).filter((t) => t.symbol === sym && (!since || t.date <= since)).map((t) => ({ ...t, est: false }));
  const der = (td.trades || []).filter((t) => t.symbol === sym && t.date > since);
  return [...real, ...der].sort((a, b) => a.date.localeCompare(b.date));
}
const isBuySide = (s) => /買|buy/i.test(s || "") && !/賣出開倉/.test(s || "");
function tvSlot(id) { return `<div class="tv" id="${id}"></div>`; }
function mountTV(id, sym) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = `<div class="tradingview-widget-container"><div class="tradingview-widget-container__widget"></div>
    <div class="tradingview-widget-copyright"><a href="https://tw.tradingview.com/" rel="noopener nofollow" target="_blank"><span class="blue-text">追蹤 TradingView 上的所有市場</span></a></div></div>`;
  const s = document.createElement("script");
  s.type = "text/javascript"; s.async = true;
  s.src = "https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js";
  s.text = JSON.stringify({ autosize: true, symbol: sym, interval: "D", timezone: "Asia/Taipei", theme: "dark", style: "1", locale: "zh_TW",
    backgroundColor: "#0B0B0C", gridColor: "rgba(42, 42, 48, 0.6)", allow_symbol_change: false, hide_side_toolbar: false, calendar: false,
    withdateranges: true, save_image: false, support_host: "https://www.tradingview.com" });
  el.querySelector(".tradingview-widget-container").appendChild(s);
}
function viewWatch() {
  const sym = watchSym();
  const { held, list } = chipSyms();
  if (!list.includes(sym)) list.unshift(sym);
  return `<div class="w-wrap"><div class="w-chips" role="tablist" aria-label="切換股票">${list.map((x) =>
      `<button role="tab" aria-selected="${x === sym}" class="${x === sym ? "on" : ""}" data-wsym="${esc(x)}">${held.has(x) ? "★" : ""}${esc(x)}</button>`).join("")}</div>
    ${tvSlot("tvMain")}
    <a class="w-info" href="#stock/${encodeURIComponent(sym)}"><span class="grow"><span class="w-l1">${posLine(sym)}</span><span class="w-l2">${nextDateText(sym)}</span></span><span class="go">個股頁 ›</span></a></div>`;
}
AFTER.watch = async () => {
  const sym = watchSym();
  mountTV("tvMain", sym);
  const on = $(".w-chips .on");
  if (on) on.scrollIntoView({ block: "nearest", inline: "center" });
};
function viewStock(sym) {
  const p = heldStocks().find((x) => x.symbol === sym);
  const s = ((D.sig && D.sig.stocks) || []).find((x) => x.symbol === sym);
  const pos = (s && s.position) || {};
  const avg = pos["成本均價"] ?? (p && p.avgCost), add = pos["下一批加碼價"], stop = pos["止損價"];
  const lines = [["均價", avg, "lv-avg"], ["下一批加碼", add, "lv-add"], ["止損", stop, "lv-stop"]].filter((x) => x[1]);
  const td = D.tradesDerived || {};
  const tr = symTrades(sym).slice(-12).reverse();
  const t = todayTaipei();
  const up = symEvents(sym).filter((e) => e.date >= t).slice(0, 4);
  return `<div class="st-name">${esc((p && p.name) || (s && s.name) || "")}</div>
    <p class="st-pos">${posLine(sym)}</p>
    ${tvSlot("tvStock")}
    <section aria-label="我的價位圖"><div class="hhead"><h2 class="hh">我的價位圖</h2><a href="#watch" data-wsym="${esc(sym)}">在看盤頁看</a></div>
      ${lines.length ? `<div class="lv">${lines.map((x) => `<span class="${x[2]}"><i></i>${x[0]} $${fmtG(x[1])}</span>`).join("")}</div>` : `<p class="note">沒有持股，所以沒有均價、加碼價和止損價。</p>`}
      <div id="lwc" class="lwc"><div class="loading">載入日 K…</div></div>
      <div class="mk-legend"><span class="mk-b">▲ 買進</span><span class="mk-s">▼ 賣出</span><span class="mk-e">● 財報</span><span class="mk-p">■ Paradigm 日期</span></div>
      <div id="lwcDetail" class="note">點圖上的記號，下面會列出那天的買賣和日期。</div>
      <p class="note lwc-attr"><span id="lwcStamp"></span>我的價位圖：<a href="https://www.tradingview.com/" target="_blank" rel="noopener">TradingView Lightweight Charts™</a>，美股盤中約每 15 分鐘更新（Yahoo 報價本身延遲約 15 分鐘），收盤後每天台北 07:10、16:20 再整理一次。按右上重新整理就會讀最新的。</p>
    </section>
    ${up.length ? `<section aria-label="接下來的日期"><div class="hhead"><h2 class="hh">接下來的日期</h2></div><ul class="evl">${up.map((e) =>
      `<li class="${e.kind}"><b>${esc(mdOf(e.date))}</b><span>${e.kind === "pd" ? "Paradigm " : ""}${esc(e.label)}${e.note ? `　${esc(e.note)}` : ""}</span></li>`).join("")}</ul></section>` : ""}
    <section aria-label="買賣紀錄"><div class="hhead"><h2 class="hh">買賣紀錄</h2></div>
    ${tr.length ? `<ul class="evl">${tr.map(tradeLi).join("")}</ul>
      <p class="note">${td.since ? `${esc(mdOf(td.since))} 以前是 Firstrade 成交紀錄；之後標「推算」的是從每天的 Sheet 快照股數變化推算，價格是估計值，日期是快照日期。` : ""}</p>`
      : `<p class="quiet">這檔沒有買賣紀錄。</p>`}</section>`;
}
function tradeLi(x) {
  const b = x.short ? x.side === "買回平倉" : isBuySide(x.side);
  const word = x.short ? x.side : b ? "買進" : "賣出";
  const what = x.type === "option" ? esc(x.name || x.description || "期權") + (x.spread ? `（${esc(x.spread)} 價差）` : "") : `${fmtG(x.qty)} 股`;
  return `<li><b>${esc(mdOf(x.date))}</b><span><span class="${b ? "up" : "down"}">${word}</span> ${what}${x.price ? ` @ $${fmtG(x.price)}` : ""}${x.est ? ' <span class="b b-na">推算</span>' : ""}</span></li>`;
}
function loadLWC() {
  if (window.LightweightCharts) return Promise.resolve(true);
  if (!loadLWC.p) loadLWC.p = new Promise((resolve) => {
    const s = document.createElement("script");
    s.src = LWC_URL; s.onload = () => resolve(true); s.onerror = () => { loadLWC.p = null; resolve(false); };
    document.head.appendChild(s);
  });
  return loadLWC.p;
}
AFTER.stock = async () => {
  const sym = route.sym;
  localStorage.setItem(LAST_SYM, sym);
  mountTV("tvStock", sym);
  const [ok, px] = await Promise.all([loadLWC(), fetchJSON(`data/app/prices/${encodeURIComponent(sym)}.json`)]);
  const box = $("#lwc");
  if (!box || route() !== "stock" || route.sym !== sym) return;
  if (!ok) { box.innerHTML = '<div class="empty">圖表元件載入失敗，請按右上重新整理。</div>'; return; }
  if (!px || !px.d || px.d.length < 2) { box.innerHTML = '<div class="empty">這檔還沒有日 K 資料。持股、自選、交易系統追蹤和選股雷達前 40 名每天會更新。</div>'; return; }
  box.innerHTML = "";
  const st = $("#lwcStamp");
  if (st && px.updated) st.textContent = `資料更新 ${fmtTaipei(px.updated, true)}（台北），最後一根 K 線 ${mdOf(px.d[px.d.length - 1])}。`;
  drawMyChart(box, sym, px);
};
function drawMyChart(box, sym, px) {
  const LW = window.LightweightCharts;
  const chart = LW.createChart(box, { autoSize: true, layout: { background: { type: "solid", color: "#0B0B0C" }, textColor: "#A9A59B", fontSize: 13 },
    grid: { vertLines: { color: "rgba(42,42,48,.6)" }, horzLines: { color: "rgba(42,42,48,.6)" } },
    rightPriceScale: { borderColor: "#2A2A30" }, timeScale: { borderColor: "#2A2A30" }, crosshair: { mode: 0 },
    localization: { locale: "zh-TW" } });
  const ser = chart.addCandlestickSeries({ upColor: UP_C, downColor: DOWN_C, wickUpColor: UP_C, wickDownColor: DOWN_C, borderVisible: false });
  const bars = px.d.map((d, i) => ({ time: d, open: px.o[i], high: px.h[i], low: px.l[i], close: px.c[i] })).filter((b) => b.open != null && b.close != null);
  const last = bars[bars.length - 1].time, first = bars[0].time;
  const snap = (d) => { let lo = 0, hi = bars.length - 1; if (d < first) return null; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (bars[m].time <= d) lo = m; else hi = m - 1; } return bars[lo].time; };
  const marks = [], byDay = {};
  const add = (d, m, info) => { const t = d > last ? d : snap(d); if (!t) return; (byDay[t] = byDay[t] || []).push(info); if (m) marks.push({ time: t, ...m }); };
  for (const x of symTrades(sym)) {
    const b = isBuySide(x.side);
    add(x.date, x.type === "option" ? null : (b ? { position: "belowBar", shape: "arrowUp", color: UP_C, text: "買" } : { position: "aboveBar", shape: "arrowDown", color: DOWN_C, text: "賣" }), tradeLi(x));
  }
  for (const e of symEvents(sym)) {
    if (e.date > last) continue;   // 還沒到的日期 K 線上畫不出來（Lightweight Charts 會擠到最後一根），列在下面「接下來的日期」
    add(e.date, e.kind === "pd" ? { position: "aboveBar", shape: "square", color: "#F2C230", text: "P" } : { position: "aboveBar", shape: "circle", color: "#8A867D", text: "財" },
      `<li class="${e.kind}"><b>${esc(mdOf(e.date))}</b><span>${e.kind === "pd" ? "Paradigm " : ""}${esc(e.label)}${e.note ? `　${esc(e.note)}` : ""}</span></li>`);
  }
  ser.setData(bars);
  const seen = new Set();
  ser.setMarkers(marks.sort((a, b) => a.time.localeCompare(b.time)).filter((m) => { const k = m.time + m.text; return seen.has(k) ? false : seen.add(k); }));
  const s = ((D.sig && D.sig.stocks) || []).find((x) => x.symbol === sym);
  const pos = (s && s.position) || {}, hp = heldStocks().find((x) => x.symbol === sym);
  const avg = pos["成本均價"] ?? (hp && hp.avgCost);
  [[avg, "#F5F3EE", "均價", 0], [pos["下一批加碼價"], "#F2C230", "加碼", 2], [pos["止損價"], "#D3A8FF", "止損", 2]].forEach(([price, color, title, style]) => {
    if (price) ser.createPriceLine({ price, color, lineWidth: 2, lineStyle: style, axisLabelVisible: true, title });
  });
  const n = bars.length;
  chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, n - 130), to: n + 4 });
  chart.subscribeClick((param) => {
    if (!param.time) return;
    const t = typeof param.time === "string" ? param.time : `${param.time.year}-${String(param.time.month).padStart(2, "0")}-${String(param.time.day).padStart(2, "0")}`;
    const det = $("#lwcDetail");
    if (det) det.innerHTML = byDay[t] ? `<ul class="evl">${byDay[t].join("")}</ul>` : `${esc(mdOf(t))} 沒有買賣或日期。`;
  });
}
document.addEventListener("click", (e) => {
  const w = e.target.closest("[data-wsym]");
  if (w) { localStorage.setItem(LAST_SYM, w.dataset.wsym); if (route() === "watch") { e.preventDefault(); render(); } return; }
  if (e.target.closest("a, input, button, select, label")) return;
  const el = e.target.closest("[data-sym], .sym");
  if (!el) return;
  const sym = (el.dataset.sym || el.textContent || "").trim().replace(/^★/, "").toUpperCase();
  if (okSym(sym)) location.hash = `#stock/${encodeURIComponent(sym)}`;
});

// ── 總覽 ──────────────────────────────────────────────────
// 美股收盤後雲端估算（scripts/build_app_market.py → data/app/portfolio_est.json）：
// 最新快照的持股 × 收盤價，期權用 Option Prices 的成交價，再加快照之後 Firstrade 成交紀錄的正股買賣。13:30 快照進來後就不顯示。
const mdOf = (d) => (d ? String(d).slice(5).replace("-", "/") : "-");
function heroBlock({ label, delta, pct, pctDigits, figs, extra, todoLine }) {
  return `<section class="hero" aria-label="今日損益">
    <div class="hero-l">${label}</div>
    <div class="hero-n num ${cls(delta)}">${delta == null ? "-" : (delta > 0 ? "+" : "") + fmtNT(delta)}</div>
    <div class="hero-p num ${cls(delta)}">${pct == null ? "" : signed(pct, 2, pctDigits)}</div>
    <dl class="figs">${figs.map(([l, v]) => `<div><dt>${l}</dt><dd class="num">${v}</dd></div>`).join("")}</dl>
    ${extra || ""}${todoLine}
  </section>`;
}
function estHero(e, last, lastD, mRet, yRet, todoLine) {
  const notes = [];
  if ((e.missing || []).length) notes.push(`${e.missing.length} 檔抓不到收盤價，沿用快照數字`);
  if ((e.trades_applied || []).length) notes.push(`已算進快照後的 ${e.trades_applied.length} 筆正股成交`);
  if ((e.trades_skipped || []).length) notes.push(`${e.trades_skipped.length} 筆期權成交還沒算進去`);
  const multi = e.base_date && e.date && dayDiffTrading(e.base_date, e.date) > 1;
  const extra = `${last && last.delta != null ? `<p class="hero-note">前一份 Sheet 快照（${esc(mdOf(lastD))}）<span class="num ${cls(last.delta)}">${(last.delta > 0 ? "+" : "") + fmtNT(last.delta)}</span>；本月、今年算到那天。</p>` : ""}
    <p class="hero-note">不用更新 Sheet，雲端用收盤價自動算；台北 13:30 的每日快照進來後改用 Sheet 數字。${notes.length ? esc(notes.join("；")) + "。" : ""}</p>`;
  return heroBlock({
    label: `${esc(mdOf(e.date))} 美股收盤後估算${multi ? `，較 ${esc(mdOf(e.base_date))}` : ""}`,
    delta: e.change, pct: e.pct, pctDigits: 1,
    figs: [["估算總資產", fmtInt(e.total)], ["本月", signed(mRet, 1)], ["今年", signed(yRet, 1)]], extra, todoLine,
  });
}
// 每日快照第 4b 步的檢查（SNAPSHOT_TASK.md）：期權現值整批沒變、有 Firstrade 成交信但 Sheet 部位沒動
function sheetAlertLines(h) {
  const c = (h && h.sheetCheck) || {};
  const lines = [];
  if (c.optionsAllUnchanged) lines.push(`期權現值全部跟上次快照一樣${c.optionsUnchangedDays > 1 ? `（已連續 ${c.optionsUnchangedDays} 個交易日）` : ""}，可能忘了更新。`);
  if ((c.unreflectedTrades || []).length) lines.push(`Firstrade ${c.unreflectedTrades.map(mdOf).join("、")} 有成交確認信，但 Sheet 的股數、現金、已實現損益${c.lastChange ? `從 ${mdOf(c.lastChange)} 之後` : ""}都沒變。`);
  return lines;
}
function dayDiffTrading(a, b) {
  let n = 0;
  for (let d = new Date(a + "T00:00:00Z"); d < new Date(b + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) {
    const w = new Date(d.getTime() + 86400000).getUTCDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}
const dteText = (d) => (d < 0 ? "已過到期日" : d === 0 ? "今天到期" : d === 1 ? "明天到期" : `${d} 天後到期`);
// 要處理的事（阿紘 12/30）：Sheet 提醒、今日行動、7 天內到期期權合成一張清單，依急迫度排。
function todoItems(h) {
  const sig = D.sig || { actions: [] };
  const all = sig.actions || [];
  const items = [];
  for (const o of expiringOptions(h, 7)) {
    items.push({ rank: o.dte <= 2 ? 0 : 4, sub: o.dte, tag: "到期", title: o.name,
      detailHtml: `現值 ${fmtInt(o.value)}，損益 ${o.pct == null ? "-" : signed(o.pct, 0, 1)}`, side: dteText(o.dte), hot: o.dte <= 2, href: "#trade", subKey: "trade:hold" });
  }
  // 已觸發止損的每天都一樣，收成一行（阿紘 12/23 選的）
  const stops = all.filter((a) => a.kind === "stop");
  if (stops.length) items.push({ rank: 1, sub: 0, tag: "止損", title: `持續止損中 ${stops.length} 檔`, detail: stops.map((a) => a.symbol).join("、"), href: "#trade", subKey: "trade:today" });
  const lines = sheetAlertLines(h);
  if (lines.length) items.push({ rank: 3, sub: 0, tag: "Sheet", title: `Sheet 可能沒更新（${mdOf(h.asOf)} 快照）`, detail: lines.join(" ") });
  const fresh = [...all.filter((a) => a.kind === "near"), ...all.filter((a) => a.kind === "add"), ...all.filter((a) => a.kind === "entry")];
  const tagOf = { near: "接近止損", add: "加碼", entry: "進場區" };
  const rankOf = { near: 2, add: 5, entry: 6 };
  fresh.slice(0, 5).forEach((a, i) => items.push({ rank: rankOf[a.kind], sub: i, tag: tagOf[a.kind], title: `${a.symbol} ${a.title.replace(a.symbol, "").trim()}`, detail: a.detail, href: "#trade", subKey: "trade:today" }));
  items.sort((a, b) => a.rank - b.rank || a.sub - b.sub);
  return { items, more: Math.max(0, fresh.length - 5) };
}
function todoRow(it) {
  const tagName = it.href ? "a" : "div";
  const attrs = it.href ? ` href="${it.href}"${it.subKey ? ` data-sub="${it.subKey}"` : ""}` : "";
  return `<li><${tagName} class="todo"${attrs}><span class="todo-tag">${esc(it.tag)}</span>
    <span class="todo-main"><span class="todo-t">${esc(it.title)}</span><span class="todo-d">${it.detailHtml ?? esc(it.detail)}</span></span>
    ${it.side ? `<span class="todo-side${it.hot ? " hot" : ""}">${esc(it.side)}</span>` : ""}</${tagName}></li>`;
}
const ordersText = (orders) => `${orders.length} 筆，共 ${new Set(orders.map((o) => o.symbol)).size} 檔`;
function viewHome() {
  const h = D.holdings || { totals: {} };
  const t = h.totals || {};
  const dates = [...D.daily.keys()].sort();
  const lastD = dates[dates.length - 1];
  const last = D.daily.get(lastD) || {};
  const ym = (lastD || todayTaipei()).slice(0, 7), y = ym.slice(0, 4);
  const mRet = periodReturn(ym), yRet = periodReturn(y);
  const orders = pendingAlive([]).orders;
  const est = D.est && D.est.status === "estimate" && D.est.date > (lastD || "") ? D.est : null;
  const { items, more } = todoItems(h);
  const todoLine = items.length ? `<p class="hero-todo">有 ${items.length} 件事要處理</p>` : `<p class="hero-calm">今天沒有要處理的事</p>`;
  const hero = est ? estHero(est, last, lastD, mRet, yRet, todoLine) : heroBlock({
    label: `${esc(mdOf(lastD))} 損益（Sheet 快照）`, delta: last.delta, pct: last.pct, pctDigits: 100,
    figs: [["總資產", fmtInt(t.totalAssets ?? last.total)], ["本月", signed(mRet, 1)], ["今年", signed(yRet, 1)]], todoLine,
  });
  const mv = movers(est);
  return `${hero}
  ${items.length ? `<section class="todo-box" id="todo" aria-label="要處理的事"><h2 class="hh">要處理的事</h2><ul class="todos">${items.map(todoRow).join("")}</ul>
    ${more ? `<p class="note">另外還有 ${more} 項，在交易頁的「今日」。</p>` : ""}</section>` : ""}
  <a class="plain-row" href="#research" data-sub="research:orders"><span class="grow"><span class="pr-t">未成交訂單</span><span class="pr-d" id="homeOrders">${ordersText(orders)}</span></span><span class="go">查看</span></a>
  <section aria-label="持股誰動最大"><div class="hhead"><h2 class="hh">持股誰動最大</h2><a href="#trade" data-sub="trade:hold">全部持股</a></div>
  ${mv.rows.length ? `<ul class="movers">${mv.rows.map((r) => `<li><span class="mv-l"><span class="mv-s" data-sym="${esc(r.sym)}">${esc(r.label)}</span>${r.isNew ? '<span class="mv-new">新部位</span>' : ""}<span class="mv-v num">現值 ${fmtInt(r.value)}</span></span>
      <span class="mv-r"><span class="mv-d num ${cls(r.delta)}">${(r.delta > 0 ? "+" : "") + fmtNT(r.delta)}</span><span class="mv-p num ${cls(r.delta)}">${r.pct == null ? "" : signed(r.pct, 1, 1)}</span></span></li>`).join("")}</ul>
    <p class="note">${esc(mv.note)}</p>` : `<p class="quiet">${esc(mv.note || "還沒有可以比較的前一天資料")}</p>`}</section>
  <section aria-label="Hunting 與待辦"><div class="hhead"><h2 class="hh">Hunting 與待辦</h2><a href="#research" data-sub="research:lists">清單</a></div>
  <div id="homeResearch">${hasJournal() ? '<p class="quiet">讀取中…</p>'
    : `<p class="quiet">Hunting、待辦要先在<a href="#settings">設定</a>貼一次金鑰。</p>`}</div></section>`;
}
// 持股誰動最大（阿紘 12/23：照賺賠金額排）。有收盤後估算時用估算對快照；否則用 positions_history 最後兩天的損益差（跟 Sheet 一致）。
function movers(est) {
  const out = [];
  let note = "";
  if (est) {
    for (const p of est.positions || []) {
      if (p.value == null || p.prev == null) continue;
      out.push({ sym: p.symbol, label: p.type === "option" ? p.name : p.symbol, value: p.value, delta: p.value - p.prev, pct: p.prev ? ((p.value - p.prev) / p.prev) * 100 : null });
    }
    note = `${est.date.slice(5).replace("-", "/")} 收盤後估算，跟 ${String(est.base_date || "").slice(5).replace("-", "/")} 的 Sheet 快照比。`;
  } else {
    const ph = D.posHist || {};
    const ds = Object.keys(ph).sort();
    if (ds.length < 2) return { rows: [], note: "還沒有可以比較的前一天資料" };
    const cur = ph[ds[ds.length - 1]], prev = ph[ds[ds.length - 2]];
    const key = (p) => `${p.symbol}|${p.name}`;
    // 正股用代號比對（名稱寫法變了也算同一檔），期權用代號＋名稱（12/30 修：名稱被寫錯時不再當成新部位）
    const isOpt = (p) => p.type === "option" || /\b(call|put)\b/i.test(p.name || "");
    const holdNow = ((D.holdings || {}).positions || []);
    const stockSyms = new Set(holdNow.filter((p) => p.type !== "option").map((p) => p.symbol));
    const k2 = (p) => (stockSyms.has(p.symbol) && !(p.type === "option") && !holdNow.some((h) => h.type === "option" && key(h) === key(p)) ? `S|${p.symbol}` : key(p));
    const kPrev = (p) => (stockSyms.has(p.symbol) && !isOpt(p) ? `S|${p.symbol}` : key(p));
    const pm = new Map((prev.positions || []).map((p) => [kPrev(p), p]));
    const val = new Map(holdNow.map((p) => [p.type === "option" ? key(p) : `S|${p.symbol}`, p]));
    for (const p of cur.positions || []) {
      const kk = k2(p);
      if (!val.has(kk)) continue; // 今天平倉的不列
      const q = pm.get(kk);
      const now = (p.pl || 0) + (p.realized || 0), was = q ? (q.pl || 0) + (q.realized || 0) : 0;
      const hp = val.get(kk), v = hp.value;
      const d = now - was;
      out.push({ sym: p.symbol, label: hp.type === "option" ? hp.name : p.symbol, value: v, delta: d, pct: v - d ? (d / (v - d)) * 100 : null, isNew: !q });
    }
    note = `${ds[ds.length - 1].slice(5).replace("-", "/")} 對 ${ds[ds.length - 2].slice(5).replace("-", "/")}，用 Sheet 快照的損益差。`;
  }
  out.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  return { rows: out.filter((r) => Math.abs(r.delta) >= 1).slice(0, 5), note };
}
// 7 天內到期的期權（阿紘 12/23：總覽只放快到期）
function expiringOptions(h, days) {
  const today = new Date(todayTaipei() + "T00:00:00Z");
  const out = [];
  for (const p of (h && h.positions) || []) {
    if (p.type !== "option") continue;
    const m = String(p.name || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if (!m) continue;
    const yy = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    const exp = new Date(Date.UTC(yy, +m[1] - 1, +m[2]));
    const dte = Math.round((exp - today) / 86400000);
    if (dte <= days) out.push({ name: p.name, value: p.value, pct: p.pct, dte });
  }
  return out.sort((a, b) => a.dte - b.dte);
}
AFTER.home = async () => {
  const box = $("#homeResearch");
  if (!box || !hasJournal()) return;
  const parts = [];
  try {
    if (hasJournal()) {
      const keys = await removedKeys();
      const hunts = parsePrefixed(keys, "hunt|"), todos = parsePrefixed(keys, "todo|");
      const today = todayTaipei();
      const due = todos.filter((t) => t.due && t.due <= today).length;
      const oa = pendingAlive(keys).orders, ho = $("#homeOrders");
      if (ho) ho.textContent = ordersText(oa);
      parts.push(`<a class="plain-row" href="#research" data-sub="research:lists"><span class="grow"><span class="pr-t">${hunts.length} 檔準備下單，${todos.length} 筆待辦</span>
        ${due ? `<span class="pr-d hot">${due} 筆待辦今天到期或已逾期</span>` : ""}</span><span class="go">打開</span></a>`);
    }
    if (route() === "home" && $("#homeResearch")) $("#homeResearch").innerHTML = parts.join("") || "";
  } catch (e) {
    if ($("#homeResearch")) $("#homeResearch").innerHTML = `<div class="err">清單讀取失敗：${esc(e.message)}</div>`;
  }
};

// ── 日曆（直接嵌入原本的報酬日曆網站，功能完全一樣）────────────
function viewCal() {
  const pages = { cal: "portfolio-calendar/index.html", net: "portfolio-calendar/networth.html" };
  const head = seg([["cal", "報酬日曆・持股"], ["net", "資產淨值"], ["kd", "關鍵日期"]], sub.cal, "sub").replace(/data-sub="/g, 'data-sub="cal:');
  if (sub.cal === "kd") return `<div class="kd-wrap">${head}${viewKeyDates()}</div>`;
  return `<div class="frame-wrap">${head}
    <iframe title="${sub.cal === "net" ? "資產淨值" : "報酬日曆"}" src="${BASE}${pages[sub.cal] || pages.cal}?v=${bust()}"></iframe></div>`;
}

// ── 關鍵日期月曆（2026-12-31）─────────────────────────────
// Paradigm 研究的催化劑日期 data/app/key_dates.json（金色，Claude 排程從新文章補）
// + 持股下次財報日 data/app/earnings_dates.json（灰色，GitHub Actions「Earnings Dates」每天抓）。
// 每格只放代號和兩個字的事件，細節不顯示；★ = 目前有部位（holdings.js 任一部位的 symbol）。
const KD_WHEN = { Q1: "第一季", Q2: "第二季", Q3: "第三季", Q4: "第四季", H1: "上半年", H2: "下半年" };
function kdEvents() {
  const held = new Set(((D.holdings && D.holdings.positions) || []).map((p) => String(p.symbol || "").toUpperCase()));
  const out = [];
  for (const e of (D.keyDates && D.keyDates.events) || []) if (e.date && e.symbol) out.push({ ...e, kind: "pd" });
  for (const e of (D.earnDates && D.earnDates.events) || []) if (e.date && e.symbol) out.push({ ...e, event: e.event || "財報", kind: "er" });
  out.forEach((e) => { e.symbol = String(e.symbol).toUpperCase(); e.held = held.has(e.symbol); });
  out.sort((a, b) => (a.kind === b.kind ? (b.held - a.held) || a.symbol.localeCompare(b.symbol) : a.kind === "pd" ? -1 : 1));
  const byDay = new Map();
  for (const e of out) { if (!byDay.has(e.date)) byDay.set(e.date, []); byDay.get(e.date).push(e); }
  return byDay;
}
function kdTag(e) {
  return `<span class="kd-ev ${e.kind}"><b>${e.held ? "★" : ""}${esc(e.symbol)}</b><i>${esc(e.event)}</i></span>`;
}
function viewKeyDates() {
  const today = todayTaipei();
  const ym = sub.kdMonth || today.slice(0, 7);
  const [y, m] = ym.split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const ndays = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const byDay = kdEvents();
  const pad = (n) => String(n).padStart(2, "0");
  const cells = [];
  for (let i = 0; i < first; i++) cells.push('<div class="kd-c blank"></div>');
  for (let d = 1; d <= ndays; d++) {
    const ds = `${y}-${pad(m)}-${pad(d)}`;
    const evs = byDay.get(ds) || [];
    const more = evs.length > 2 ? `<span class="kd-more">+${evs.length - 2}</span>` : "";
    const c = ["kd-c", ds === today ? "today" : "", evs.length ? "has" : "", sub.kdDay === ds ? "sel" : ""].filter(Boolean).join(" ");
    cells.push(evs.length
      ? `<button class="${c}" data-kdday="${ds}" aria-label="${m}/${d} ${evs.length} 個事件"><span class="kd-d">${d}</span>${evs.slice(0, 2).map(kdTag).join("")}${more}</button>`
      : `<div class="${c}"><span class="kd-d">${d}</span></div>`);
  }
  const shift = (k) => { const t = new Date(Date.UTC(y, m - 1 + k, 1)); return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}`; };
  // 這天的清單（點有事件的日子才展開）
  let dayList = "";
  if (sub.kdDay && sub.kdDay.startsWith(ym) && byDay.get(sub.kdDay)) {
    dayList = `<div class="kd-day"><div class="kd-day-h">${dayTitle(sub.kdDay)}</div>${byDay.get(sub.kdDay).map((e) =>
      `<div class="kd-day-r ${e.kind}" data-sym="${esc(e.symbol)}"><b>${e.held ? "★" : ""}${esc(e.symbol)}</b><span>${esc(e.event)}</span></div>`).join("")}</div>`;
  }
  // 日期未定：只列這個月份涵蓋得到的（2027 Q1 只在 1–3 月顯示，2027 整年 12 個月都顯示）
  const groups = new Map();
  for (const u of (D.keyDates && D.keyDates.undated) || []) {
    const mt = String(u.when || "").match(/^(\d{4})(?:\s*([QH])([1-4]))?/);
    if (!mt || Number(mt[1]) !== y) continue;
    if (mt[2] === "Q" && Math.ceil(m / 3) !== Number(mt[3])) continue;
    if (mt[2] === "H" && Math.ceil(m / 6) !== Number(mt[3])) continue;
    const label = mt[2] ? KD_WHEN[mt[2] + mt[3]] : `${y} 年內`;
    if (!groups.has(label)) groups.set(label, new Set());
    groups.get(label).add(String(u.symbol).toUpperCase());
  }
  const undated = groups.size
    ? `<div class="kd-und"><b>日期未定</b>${[...groups].map(([l, set]) => `<span>${l}：${[...set].map(esc).join("、")}</span>`).join("")}</div>` : "";
  const er = D.earnDates && D.earnDates.updated ? `財報日 ${mdOf(D.earnDates.updated)} 更新` : "財報日還沒抓到";
  return `<div class="kd-nav">
      <button class="icon-btn" data-kdmonth="${shift(-1)}" aria-label="上個月">‹</button>
      <h2>${y} 年 ${m} 月</h2>
      <button class="icon-btn" data-kdmonth="${shift(1)}" aria-label="下個月">›</button>
    </div>
    <div class="kd-grid kd-wk">${WEEKDAY.map((w) => `<div>${w}</div>`).join("")}</div>
    <div class="kd-grid">${cells.join("")}</div>
    ${dayList}${undated}
    <div class="kd-legend"><span class="pd">■ Paradigm</span><span class="er">■ 財報</span><span>★ 有部位</span><span>${er}</span></div>`;
}
document.addEventListener("click", (e) => {
  const mb = e.target.closest("[data-kdmonth]");
  if (mb) { sub.kdMonth = mb.dataset.kdmonth; sub.kdDay = null; render(); return; }
  const db = e.target.closest("[data-kdday]");
  if (db) { sub.kdDay = sub.kdDay === db.dataset.kdday ? null : db.dataset.kdday; render(); }
});

// ── 交易系統 ──────────────────────────────────────────────
const WEIGHTS = { 基本面: 0.40, 價格: 0.35, 預期資金: 0.05, 消息: 0.20 };
const USD_TWD = 31;
function scoreNews(n) {
  if (!n) return [50, null];
  const pct = n.score == null ? 50 : Math.max(0, Math.min(100, (n.score + 10) * 5));
  return [n.veto ? 0 : Math.round(pct * 10) / 10, n.veto || null];
}
const totalScore = (p) => Math.round(Object.keys(WEIGHTS).reduce((s, k) => s + WEIGHTS[k] * (p[k] ?? 0), 0) * 10) / 10;
const totalNoNews = (p) => Math.round((["基本面", "價格", "預期資金"].reduce((s, k) => s + WEIGHTS[k] * (p[k] ?? 0), 0) / 0.8) * 10) / 10;
const scoreLabel = (s) => (s >= 80 ? "很強" : s >= 65 ? "不錯" : s >= 50 ? "普通" : "偏弱");
const scoreColor = (s) => (s >= 80 ? "#5AA9FF" : s >= 65 ? "#7EC0C8" : s >= 50 ? "#9AA0A6" : "#F5A623");
function enrichPicks() {   // 同 pages/12_交易系統.py 的 enrich()：消息面 14 天內有效，紅線排最後
  if (D._picks) return D._picks;
  const scores = (D.news && D.news.scores) || {};
  const out = ((D.scr && D.scr.candidates) || []).map((c) => {
    if (!c.pillars) return c;
    let n = scores[c.symbol];
    if (n && n.asof && daysBetween(n.asof, todayTaipei()) > 14) n = null;
    const [np, nveto] = scoreNews(n);
    const pillars = { ...c.pillars, 消息: np };
    const tot = totalScore(pillars);
    return { ...c, pillars, total: tot, score_label: scoreLabel(tot), news: n, veto_final: c.veto || nveto };
  });
  out.sort((a, b) => (!!a.veto_final - !!b.veto_final) || ((b.total ?? b.quant_score ?? 0) - (a.total ?? a.quant_score ?? 0)));
  return (D._picks = out);
}
function verdictBadge(v) {
  v = v || "資料不足";
  const c = { 通過: "b-ok", 警示: "b-warn", 排除: "b-bad" }[v] || "b-na";
  return `<span class="b ${c}">基本面${esc(v)}</span>`;
}
const kindBadge = (t) => (t && t !== "-" ? `<span class="b b-na">${esc(t)}</span>` : "");
function ruler(price, stop, first, nextAdd, reentry) {
  const marks = [["止損價", stop, "#FF7043"], ["首批價", first, "#9AA0A6"]];
  if (nextAdd) marks.push(["下一批加碼", nextAdd, "#5AA9FF"]);
  if (reentry && price <= stop) marks.push(["再進場", reentry, "#B27AFF"]);
  const vals = [...marks.map((m) => m[1]), price].filter((v) => v > 0);
  const lo = Math.min(...vals) * 0.85, hi = Math.max(...vals) * 1.08;
  const pos = (v) => Math.max(1, Math.min(99, (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo)) * 100));
  return `<div class="ruler" aria-hidden="true"><div class="track"><div class="danger" style="width:${pos(stop).toFixed(1)}%"></div></div>
    ${marks.map((m) => `<div class="tick" style="left:${pos(m[1]).toFixed(1)}%;background:${m[2]}"></div>`).join("")}
    <div class="now" style="left:${pos(price).toFixed(1)}%"></div></div>
    <div class="legend">${marks.slice().sort((a, b) => a[1] - b[1]).map((m) => `<span><i style="background:${m[2]}"></i>${m[0]} $${fmtG(m[1])}</span>`).join("")}</div>`;
}
function cardHint(p, verdict, n) {
  if (p["已觸發止損"]) {
    const tail = verdict === "通過" ? "基本面仍通過，到再進場價可開新一輪" : (verdict === "警示" || verdict === "排除") ? `基本面${verdict}，再進場前先確認` : "";
    return "已觸發止損，規則：出清" + (tail ? "　·　" + tail : "");
  }
  if (verdict === "排除") return "基本面排除：不再加碼";
  if (n > 3) return "批數已超過 3 批（舊部位），不再加碼" + (verdict === "警示" ? "　·　基本面警示" : "");
  if (verdict === "警示") return "基本面警示：加碼前先複查";
  return p["下一批加碼價"] ? "可依規則加碼" : "";
}
function holdingCard(s) {
  const p = s.position, n = p["已買批數"];
  const state = p["已觸發止損"] ? "stop" : p["距止損價"] <= 0.15 ? "near" : "";
  const why = (s.reasons || []).slice(0, 2).join("；") || (s.notes || []).join("；");
  const hint = cardHint(p, s.verdict, n);
  return `<div class="card tcard ${state}"><div class="th"><span class="sym">${esc(s.symbol)}</span><span class="nm">${esc(s.name)}</span>${kindBadge(s.type)}${verdictBadge(s.verdict)}</div>
    <div class="stats"><div><div class="l">現價</div><div class="v num" style="font-size:20px">$${fmtG(p["現價"])}</div></div>
      <div><div class="l">距首批價</div><div class="v num">${signed(p["距首批價"], 0)}</div></div>
      <div><div class="l">帳面報酬</div><div class="v num">${signed(p["報酬率"], 1, 1)}</div></div>
      <div class="sp">${sparkline(s.spark)}</div></div>
    ${ruler(p["現價"], p["止損價"], p["首批價"], p["下一批加碼價"], p["止損後再進場價"])}
    ${hint ? `<div class="hint">${esc(hint)}</div>` : ""}${why ? `<div class="why">${esc(why)}</div>` : ""}
    <div class="facts"><span>首批價 $${fmtG(p["首批價"])}</span><span>已買 ${n} 批${n > 3 ? "（舊部位）" : " / 最多 3 批"}</span><span>市值 ${fmtNT(p["現值NT$"])}</span></div></div>`;
}
function actionCard(a) {
  const v = ((D.sig.stocks || []).find((s) => s.symbol === a.symbol) || {}).verdict;
  return `<div class="card tcard ${esc(a.kind)}"><div style="font-weight:700;margin-bottom:4px">${esc(a.title)} ${v ? verdictBadge(v) : ""}</div><div class="small" style="color:#D8D4CB">${esc(a.detail)}</div></div>`;
}
function pillarBars(p, newsMissing) {
  return `<div class="pbars">${["基本面", "價格", "預期資金", "消息"].filter((k) => p[k] != null).map((k) =>
    `<div class="pb"><span class="pn">${k}</span><span class="bar"><span style="width:${p[k].toFixed(0)}%;background:${scoreColor(p[k])}"></span></span><span class="pv">${p[k].toFixed(0)}${k === "消息" && newsMissing ? "*" : ""}</span></div>`).join("")}</div>`;
}
function candidateCard(c) {
  const m = c.metrics || {}, pl = c.plan || {};
  const facts = [];
  if (m["營收年增率"] != null) facts.push(`營收年增 ${signed(m["營收年增率"], 0)}`);
  if (c.track === "成長虧損型") { if (m["不燒錢"]) facts.push("不燒錢"); else if (m["可撐月數"] != null) facts.push(`現金可撐 ${m["可撐月數"].toFixed(0)} 個月`); }
  else if (c.track === "已獲利型") facts.push("已獲利");
  if (c.mcap) facts.push(c.mcap >= 1e9 ? `市值 $${(c.mcap / 1e9).toFixed(1)}B` : `市值 $${(c.mcap / 1e6).toFixed(0)}M`);
  if (c.partners && c.partners.length) facts.push("巨頭合作：" + c.partners.map(esc).join("、"));
  let badges = "";
  if (c.kind_source === "已登記") badges += '<span class="b b-ok">類型已登記</span>';
  else if (c.kind_source === "自動推定") badges += `<span class="b ${c.kind_conf === "低" ? "b-warn" : "b-na"}">自動推定・${esc(c.kind_conf)}</span>`;
  if (c.is_new) badges += '<span class="b b-new">NEW</span>';
  const ed = c.earnings_days;
  if (ed != null && ed >= 0 && ed <= 14) badges += `<span class="b ${ed <= 7 ? "b-warn" : "b-na"}">財報 ${ed} 天後</span>`;
  const veto = c.veto_final, news = c.news || {};
  const bullets = [];
  if (c.kind_why && c.kind_source === "自動推定") bullets.push(`類型判斷：${esc(c.kind_why)} → ${esc(c.kind || "")}`);
  if (veto) bullets.push(`<span style="color:var(--bad);font-weight:700">紅線：${esc(veto)}</span>`);
  for (const k of ["基本面", "價格"]) ((c.why || {})[k] || []).slice(0, 2).forEach((x) => bullets.push(esc(x)));
  ((c.why || {})["預期資金"] || []).slice(0, 1).forEach((x) => bullets.push(esc(x)));
  if (news.summary) {
    const link = ((news.events || []).find((e) => e.source) || {}).source;
    bullets.push(`消息：${esc(news.summary)}${link && /^https:\/\//.test(link) ? ` <a href="${esc(link)}" target="_blank" rel="noopener">出處</a>` : ""}`);
  }
  const total = c.total;
  return `<div class="card tcard entry${veto ? " veto" : ""}"><div class="row" style="align-items:flex-start"><div class="grow"><div class="th"><span class="sym">${esc(c.symbol)}</span><span class="nm">${esc(c.name || "")}</span></div>
      <div class="th">${kindBadge(c.kind)}${verdictBadge(c.verdict)}${badges}</div></div>
    ${total != null ? `<div class="score" style="border-color:${scoreColor(total)}"><div class="sv" style="color:${scoreColor(total)}">${total.toFixed(0)}</div><div class="sl">${esc(c.score_label || "")}</div></div>` : ""}</div>
    ${c.pillars ? pillarBars(c.pillars, !c.news) : ""}
    <div class="stats"><div><div class="l">現價</div><div class="v num" style="font-size:20px">${fmtUSD(c.price)}</div></div>
      <div><div class="l">距 26 週高</div><div class="v num">${signed(c.dd, 0)}</div></div>
      <div><div class="l">年化波動</div><div class="v num">${c.vol != null ? (c.vol * 100).toFixed(0) + "%" : "-"}</div></div>
      <div class="sp">${sparkline(c.spark)}</div></div>
    ${facts.length ? `<div class="facts">${facts.join("　·　")}</div>` : ""}
    ${pl && Object.keys(pl).length ? `<div class="plan"><span>首批 NT$${fmtInt(pl["首批NT$"])} ≈ <b>${pl["首批股數"] || 0}</b> 股</span><span>第 2 批 <b>$${fmtG(pl["第2批價"])}</b></span><span>第 3 批 <b>$${fmtG(pl["第3批價"])}</b></span><span style="border-color:rgba(255,112,67,.5)">止損 <b>$${fmtG(pl["止損價"])}</b></span></div>` : ""}
    ${bullets.length ? `<details class="more" style="margin-top:6px"><summary>為什麼</summary><ul class="whyl">${bullets.map((b) => `<li>${b}</li>`).join("")}</ul></details>` : ""}</div>`;
}
function viewTrade() {
  const sig = D.sig;
  if (!sig) return '<div class="empty">還沒有交易系統的計算結果（data/trading_signals.json）。</div>';
  const items = [["today", "今日"], ["hold", "持股"], ["pick", "選股"], ["scan", "自選股"], ["opt", "期權檢查"], ["optrec", "期權成績"], ["journal", "交易紀錄"]];
  const head = seg(items, sub.trade, "sub").replace(/data-sub="/g, 'data-sub="trade:');
  const body = { today: tradeToday, hold: tradeHold, pick: tradePick, scan: tradeScan, opt: tradeOpt, optrec: tradeOptRec, journal: tradeJournal }[sub.trade] || tradeToday;
  return head + body();
}
function tradeToday() {
  const sig = D.sig, acts = sig.actions || [];
  const held = (sig.stocks || []).filter((s) => s.held);
  const n = (k) => acts.filter((a) => a.kind === k).length;
  const verdicts = (D.scr && D.scr.stats && D.scr.stats.verdicts) || {};
  let html = `<div class="card"><div class="kv">
    <div><div class="l">正股檔數</div><div class="v">${held.length}</div></div>
    <div><div class="l">已觸發止損</div><div class="v" style="color:${n("stop") ? "#FF7043" : "inherit"}">${n("stop")}</div></div>
    <div><div class="l">接近止損</div><div class="v">${n("near")}</div></div>
    <div><div class="l">可加碼</div><div class="v">${n("add")}</div></div>
    <div><div class="l">雷達通過</div><div class="v">${verdicts["通過"] ?? "-"}</div></div>
    <div><div class="l">期權檔數</div><div class="v">${(sig.options || []).length}</div></div></div></div>`;
  if (!acts.length) html += '<div class="empty">今天沒有需要處理的動作</div>';
  for (const [title, kinds] of [["需要處理", ["stop", "near"]], ["加碼提示", ["add"]], ["進場候選（依優先序）", ["entry"]]]) {
    const it = acts.filter((a) => kinds.includes(a.kind));
    if (it.length) html += `<div class="sec"><h2>${title}</h2></div>` + it.map(actionCard).join("");
  }
  const ok = enrichPicks().filter((x) => !x.veto_final && (x.verdict === "通過" || x.verdict === "警示"));
  for (const [kd, ttl] of [["成長型", "選股雷達：成長型前 3 名"], ["成熟型", "選股雷達：成熟型（被錯殺）前 3 名"]]) {
    const top = ok.filter((x) => x.kind === kd).slice(0, 3);
    if (top.length) html += `<div class="sec"><h2>${ttl}</h2></div>` + top.map(candidateCard).join("");
  }
  return html + `<div class="note">價格資料 ${esc(sig.price_date)} 收盤 · 規則：距 26 週高點回檔 ≥ 20% 進場 → 金字塔三批 → 首批價再跌 50% 全出。止盈由你自己判斷。</div>`;
}
function tradeHold() {
  const held = (D.sig.stocks || []).filter((s) => s.held && s.position);
  const key = (s) => { const p = s.position; return [p["已觸發止損"] ? 0 : p["距止損價"] <= 0.15 ? 1 : 2, -(p["現值NT$"] || 0)]; };
  held.sort((a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || x[1] - y[1]; });
  const opts = (D.sig.options || []).slice().sort((a, b) => (a.dte ?? 9999) - (b.dte ?? 9999));
  const t = (D.holdings && D.holdings.totals) || {};
  const sum = `<div class="card"><div class="kv">
    <div><div class="l">持股市值</div><div class="v num">${fmtInt(t.value)}</div></div>
    <div><div class="l">未實現</div><div class="v num">${t.unrealizedPL == null ? "-" : signedNT(t.unrealizedPL).replace("NT$", "")}</div></div>
    <div><div class="l">現金</div><div class="v num">${fmtInt(t.cash)}</div></div></div>
    <div class="note" style="margin:8px 0 0">${esc(mdOf(D.holdings && D.holdings.asOf))} Sheet 快照</div></div>`;
  return `${sum}<div class="note">價格尺：橘色區是止損價以下，白點是現價；標橘色的先處理。</div>${held.map(holdingCard).join("") || '<div class="empty">沒有正股持股資料。</div>'}
    ${opts.length ? `<div class="sec"><h2>期權持倉（${opts.length} 檔）</h2></div><div class="list">${opts.map((o) => `<div class="item"><div class="grow"><div class="mono" style="font-weight:700;font-size:14px">${esc(o.name)}</div>
      <div class="tiny muted">${o.dte != null ? `距到期 ${o.dte} 天` : ""}${o.exit_hit ? "　·　<span style='color:#FF7043'>已達出場線（虧 60%）</span>" : o.dte != null && o.dte <= 2 ? "　·　2 天內到期" : ""}</div></div>
      <div style="text-align:right"><div class="num">${signed(o.pct, 1, 1)}</div><div class="tiny muted num">${fmtNT(o.value)}</div></div></div>`).join("")}</div>
      <div class="note">現有期權部位只提示、不處理。</div>` : ""}`;
}
function tradePick() {
  if (!D.scr) return '<div class="empty">選股雷達還沒有掃描結果。</div>';
  const st = D.scr.stats || {}, v = st.verdicts || {};
  const mode = sub.pickMode || "all", kind = sub.pickKind || "成長型";
  let ok = enrichPicks().filter((x) => !x.veto_final && (x.verdict === "通過" || x.verdict === "警示"));
  if (mode === "quant") {
    ok = ok.map((x) => x.pillars ? (() => { const t = totalNoNews(x.pillars); const { 消息, ...rest } = x.pillars; return { ...x, total: t, score_label: scoreLabel(t), pillars: rest }; })() : x)
      .sort((a, b) => (b.total || 0) - (a.total || 0));
  }
  const growth = ok.filter((x) => x.kind === "成長型"), mature = ok.filter((x) => x.kind === "成熟型");
  const bad = enrichPicks().filter((x) => x.veto_final || !(x.verdict === "通過" || x.verdict === "警示"));
  const lists = { 成長型: growth, 成熟型: mature, 排除: bad.slice(0, 20) };
  const lst = lists[kind] || growth;
  const shown = sub.pickAll ? lst : lst.slice(0, 10);
  return `<div class="note">全美股 ${fmtInt(st.universe)} 檔 → 流動性通過 ${fmtInt(st.liquid)} 檔 → 進入進場區且還沒持有 ${fmtInt(st.in_zone)} 檔 · 基本面通過 ${v["通過"] ?? "-"}、警示 ${v["警示"] ?? "-"}、排除 ${v["排除"] ?? "-"}</div>
    ${seg([["成長型", `成長型 ${growth.length}`], ["成熟型", `成熟型・被錯殺 ${mature.length}`], ["排除", `紅線與排除 ${bad.length}`]], kind, "sub").replace(/data-sub="/g, 'data-sub="pickKind:')}
    <div class="row" style="margin:-4px 0 10px;gap:8px">${seg([["all", "含消息面"], ["quant", "純量化分"]], mode, "sub").replace(/data-sub="/g, 'data-sub="pickMode:').replace('class="seg"', 'class="seg" style="margin:0"')}</div>
    ${shown.map(candidateCard).join("") || '<div class="empty">目前沒有符合的候選。</div>'}
    ${lst.length > shown.length ? `<button class="btn" style="width:100%" data-sub="pickAll:1">再顯示 ${lst.length - shown.length} 檔</button>` : ""}
    <div class="note">總分 ＝ 基本面 40％＋價格位置與止跌 35％＋預期與資金 5％＋消息 20％。消息分後面有 * 代表還沒評、用中性分。兩種類型各自排名。</div>`;
}
document.addEventListener("click", (e) => {   // 選股頁的子選項（存在 sub 裡，不改網址）
  const b = e.target.closest('[data-sub^="pickKind:"],[data-sub^="pickMode:"],[data-sub^="pickAll:"]');
  if (!b) return;
  e.stopImmediatePropagation();
  const [k, v] = b.dataset.sub.split(":");
  sub[k] = k === "pickAll" ? true : v;
  if (k !== "pickAll") sub.pickAll = false;
  render();
}, true);
function tradeScan() {
  const sc = (D.sig.stocks || []).filter((s) => s.dd != null).sort((a, b) => a.dd - b.dd);
  const vorder = { 通過: 0, 警示: 1, 排除: 2 };
  const zone = sc.filter((s) => s.in_zone).sort((a, b) => (a.held - b.held) || ((vorder[a.verdict] ?? 3) - (vorder[b.verdict] ?? 3)) || (a.dd - b.dd));
  const color = (s) => !s.in_zone ? "rgba(255,255,255,.25)" : ({ 通過: "#5AA9FF", 警示: "#F5A623", 排除: "#B27AFF" }[s.verdict] || "#9AA0A6");
  const minDd = Math.min(-0.5, ...sc.map((s) => s.dd));
  return `<div class="note">距 26 週高點的回檔。藍＝進場區且基本面通過、琥珀＝警示、紫＝排除、灰＝還沒到進場區（★ 已持有）。</div>
    <div class="card">${sc.map((s) => `<div class="row" style="gap:8px;margin:3px 0"><div class="mono small" style="width:64px">${s.held ? "★" : ""}${esc(s.symbol)}</div>
      <div class="grow" style="height:12px;background:rgba(255,255,255,.05);border-radius:3px;position:relative"><div style="position:absolute;right:0;top:0;bottom:0;width:${Math.min(100, s.dd / minDd * 100).toFixed(1)}%;background:${color(s)};border-radius:3px"></div></div>
      <div class="num small" style="width:46px;text-align:right">${(s.dd * 100).toFixed(0)}%</div></div>`).join("")}</div>
    <div class="sec"><h2>進場區（${zone.length} 檔）</h2></div>
    <div class="list">${zone.map((s) => `<div class="item"><div class="sym" style="width:60px">${esc(s.symbol)}</div><div class="grow"><div class="th">${s.held ? '<span class="b b-na">已持有</span>' : '<span class="b b-new">候選</span>'}${verdictBadge(s.verdict)}${kindBadge(s.type)}</div>
      <div class="tiny muted">${esc((s.reasons || []).slice(0, 2).join("；") || "-")}</div></div><div class="num" style="text-align:right">${signed(s.dd, 0)}<div class="tiny muted">波動 ${s.vol ? (s.vol * 100).toFixed(0) + "%" : "-"}</div></div></div>`).join("") || '<div class="item muted">目前沒有標的進入進場區。</div>'}</div>
    <div class="note">掃描範圍是自選股清單＋目前持股，想多看哪幾檔，在 Streamlit 的「自選股清單」頁加代號。</div>`;
}

// 期權檢查：同 utils/option_parse.py 與 utils/trading_system.py 的 check_option
function parseOptionText(text) {
  const out = { symbol: null, kind: null, strike: null, expiry: null, premium: null, qty: null };
  if (!text || !text.trim()) return out;
  const num = (s) => parseFloat(s.replace(/,/g, ""));
  let m = text.match(/\b([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})\b/);
  if (m) { out.symbol = m[1]; out.expiry = `20${m[2]}-${m[3]}-${m[4]}`; out.kind = m[5] === "C" ? "Call" : "Put"; out.strike = parseInt(m[6], 10) / 1000; }
  if (!out.symbol) { m = text.match(/(?:ticker|symbol|股票代號|代號)\s*(?:is|為|:|：)?\s*[:：]?\s*\$?([A-Z]{1,6})\b/); if (m) out.symbol = m[1]; }
  if (out.strike == null) {
    for (const re of [/\$\s*(\d+(?:\.\d+)?)\s*strike/i, /strike(?:\s*price)?\s*(?:of|is|:)?\s*\$\s*(\d+(?:\.\d+)?)/i, /(\d+(?:\.\d+)?)\s*(?:美元|元|USD)的?\s*行使價/i, /行使價\s*(?:為|是|:|：)?\s*\$?\s*(\d+(?:\.\d+)?)/i]) {
      m = text.match(re); if (m) { out.strike = num(m[1]); break; }
    }
  }
  if (!out.kind) { const low = text.toLowerCase(); if (/\bcalls?\b|呼叫|買權|看漲/.test(low)) out.kind = "Call"; else if (/\bputs?\b|賣權|看跌/.test(low)) out.kind = "Put"; }
  if (!out.expiry) {
    m = text.match(/(?:expir\w*|到期)[^A-Za-z0-9]{0,20}(?:on\s+)?([A-Z][a-z]+\.?\s+\d{1,2},?\s+\d{4})/);
    if (m) { const d = new Date(m[1].replace(/[.,]/g, "") + " UTC"); if (!isNaN(d)) out.expiry = d.toISOString().slice(0, 10); }
    if (!out.expiry) { m = text.match(/(\d{4})[年/-](\d{1,2})[月/-](\d{1,2})/); if (m) out.expiry = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`; }
  }
  for (const re of [/limit(?:\s*(?:price|order))?\s*(?:of|at|:)?\s*\$\s*(\d+(?:\.\d+)?)/i, /(\d+(?:\.\d+)?)\s*(?:美元|元|USD)的?\s*限額/i, /限(?:價|額)\s*(?:為|是|:|：)?\s*\$?\s*(\d+(?:\.\d+)?)/i, /限額[^0-9]{0,10}(\d+(?:\.\d+)?)\s*美元/i]) {
    m = text.match(re); if (m) { out.premium = num(m[1]); break; }
  }
  m = text.match(/(\d+)\s*(?:contracts?|份合約|口)/i);
  if (m) out.qty = parseInt(m[1], 10);
  else { m = text.match(/([一兩二三四五六七八九十])\s*(?:份|口)/); if (m) out.qty = { 一: 1, 兩: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }[m[1]]; else if (/pairs? of contracts/i.test(text)) out.qty = 2; }
  return out;
}
function moneyness(strike, spot, kind) {
  const otm = kind === "Call" ? strike / spot - 1 : 1 - strike / spot;
  return otm < -0.03 ? "價內" : otm <= 0.03 ? "價平" : otm <= 0.10 ? "輕微價外" : "價外樂透";
}
function tradeOpt() {
  const f = sub.opt || { text: "", symbol: "", kind: "Call", strike: "", expiry: "", premium: "", qty: 1, spot: "", high: "" };
  sub.opt = f;
  return `<div class="note">把報牌整段貼上（英文、中文、或 RIG270617C00004000 這種代碼都可以），會自動解析並對照你的期權規則。</div>
    <textarea class="inp" id="optText" placeholder="例如：The symbol is RIG270617C00004000 … Use a limit of $2.50">${esc(f.text)}</textarea>
    <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:0 8px">
      <label class="field">標的<input id="o_symbol" value="${esc(f.symbol)}" autocapitalize="characters"></label>
      <label class="field">類型<select id="o_kind"><option ${f.kind === "Call" ? "selected" : ""}>Call</option><option ${f.kind === "Put" ? "selected" : ""}>Put</option></select></label>
      <label class="field">口數<input id="o_qty" type="number" inputmode="numeric" min="1" value="${esc(f.qty)}"></label>
      <label class="field">行使價<input id="o_strike" type="number" inputmode="decimal" step="0.5" value="${esc(f.strike)}"></label>
      <label class="field">到期日<input id="o_expiry" type="date" value="${esc(f.expiry)}"></label>
      <label class="field">限價 US$<input id="o_premium" type="number" inputmode="decimal" step="0.05" value="${esc(f.premium)}"></label>
      <label class="field">現價（選填）<input id="o_spot" type="number" inputmode="decimal" value="${esc(f.spot)}"></label>
      <label class="field">26 週高（選填）<input id="o_high" type="number" inputmode="decimal" value="${esc(f.high)}"></label>
    </div>
    <div id="optResult"></div>`;
}
AFTER.trade = async () => {
  if (sub.trade === "optrec") return optRecAfter();
  if (sub.trade !== "opt") return;
  const f = sub.opt;
  const ids = ["symbol", "kind", "strike", "expiry", "premium", "qty", "spot", "high"];
  $("#optText").addEventListener("input", (e) => {
    f.text = e.target.value;
    const p = parseOptionText(f.text);
    for (const k of ["symbol", "kind", "strike", "expiry", "premium", "qty"]) if (p[k] != null) { f[k] = p[k]; $("#o_" + k).value = p[k]; }
    optCheck();
  });
  ids.forEach((k) => $("#o_" + k).addEventListener("input", (e) => { f[k] = e.target.value; optCheck(); }));
  optCheck();
};
function optCheck() {
  const f = sub.opt, box = $("#optResult");
  const sym = String(f.symbol || "").trim().toUpperCase(), strike = +f.strike, prem = +f.premium, qty = Math.max(1, parseInt(f.qty, 10) || 1);
  if (!(sym && strike > 0 && prem > 0)) { box.innerHTML = f.text.trim() ? '<div class="note">至少要有標的、行使價和限價才能檢查，缺的請在上面補。</div>' : ""; return; }
  const known = (D.sig.stocks || []).find((s) => s.symbol === sym) || (enrichPicks().find((c) => c.symbol === sym));
  let spot = +f.spot || null, high = +f.high || null, verdict = null, src = "";
  if (known) {
    verdict = known.verdict || null;
    const kp = known.price || (known.position && known.position["現價"]);
    if (kp || known.high_ref) { spot = spot || kp || null; high = high || known.high_ref || null; src = `股價與基本面取自每日計算（${D.sig.price_date} 收盤）`; }
  }
  if (!spot) {
    const h = ((D.holdings && D.holdings.positions) || []).find((p) => p.symbol === sym && p.type !== "option");
    if (h && h.price) { spot = h.price; src = `股價取自每日快照（${D.holdings.asOf}）`; }
    else if (D.lastClose[sym]) { spot = D.lastClose[sym][0]; src = `股價取自 ${D.lastCloseDate || ""} 收盤`; }
  }
  if (!spot) { box.innerHTML = '<div class="err">找不到這檔的股價，請在上面手動填「現價」和「26 週高」。</div>'; return; }
  const dte = f.expiry ? daysBetween(todayTaipei(), f.expiry) : null;
  const tot = (D.holdings && D.holdings.totals) || {};
  const optsNow = ((D.holdings && D.holdings.positions) || []).filter((p) => p.type === "option");
  const namesNow = new Set(optsNow.map((p) => p.symbol)).size, isNew = !optsNow.some((p) => p.symbol === sym);
  const cost = prem * 100 * qty * USD_TWD;
  const checks = [];
  if (high) { const dd = spot / high - 1; checks.push(["標的在進場區（距 26 週高點回檔）", dd <= -0.2, `距高點 ${(dd * 100).toFixed(1)}%，門檻 ≤ −20%`]); }
  else checks.push(["標的在進場區（距 26 週高點回檔）", null, "沒有 26 週高點資料，請手動填"]);
  if (!verdict || verdict === "資料不足") checks.push(["基本面判定不是「排除」", null, "基本面資料不足，請自行確認"]);
  else if (verdict === "不適用") checks.push(["基本面判定不是「排除」", null, "ETF 沒有公司財報"]);
  else checks.push(["基本面判定不是「排除」", verdict !== "排除", `基本面判定：${verdict}`]);
  checks.push(["到期日夠遠", dte == null ? null : dte >= 14, dte == null ? "請填到期日" : `買進時距到期 ${dte} 天，至少 14 天`]);
  if (namesNow > 10) checks.push(["期權檔數", "note", `現有 ${namesNow} 檔已超過上限 10 檔，舊部位不處理，這項僅提示`]);
  else checks.push(["期權檔數", namesNow + (isNew ? 1 : 0) <= 10, `買進後 ${namesNow + (isNew ? 1 : 0)} 檔，上限 10 檔`]);
  const hard = checks.filter((c) => c[1] !== "note"), bad = hard.filter((c) => c[1] === false), unk = hard.filter((c) => c[1] == null);
  const be = f.kind === "Call" ? strike + prem : strike - prem;
  const title = `${sym} ${f.expiry || "?"} $${fmtG(strike)} ${f.kind} × ${qty}　限價 $${fmtG(prem)}`;
  box.innerHTML = `${!bad.length && !unk.length ? `<div class="banner ok">符合進場規則<div class="small" style="font-weight:400">${esc(title)}</div></div>`
      : `<div class="banner no">不完全符合　${bad.length ? "不符合：" + bad.map((c) => esc(c[0])).join("、") : ""}${unk.length ? "　資料不足：" + unk.map((c) => esc(c[0])).join("、") : ""}<div class="small" style="font-weight:400">${esc(title)}</div></div>`}
    <div class="card">${checks.map((c) => `<div class="chk"><div class="ic">${c[1] === true ? "✓" : c[1] === false ? "✗" : c[1] === "note" ? "i" : "?"}</div><div class="grow"><div style="font-weight:600">${esc(c[0])}</div><div class="small muted">${esc(c[2])}</div></div></div>`).join("")}</div>
    <div class="card"><div class="kv">
      <div><div class="l">成本（最大虧損）</div><div class="v">${fmtNT(cost)}</div><div class="tiny muted">${tot.totalAssets ? "占總資產 " + (cost / tot.totalAssets * 100).toFixed(1) + "%" : ""}</div></div>
      <div><div class="l">價外程度</div><div class="v">${moneyness(strike, spot, f.kind)}</div><div class="tiny muted">損益兩平 $${be.toFixed(2)}（${((be / spot - 1) * 100).toFixed(1)}%）</div></div>
      <div><div class="l">出場權利金</div><div class="v">$${(prem * 0.4).toFixed(2)}</div><div class="tiny muted">虧 60% 就出場</div></div></div></div>
    <div class="note">${esc(src)}　現價 $${fmtG(spot)}${high ? `，26 週高 $${fmtG(high)}` : ""}</div>`;
}

// ── 期權成績單（2026-12-31）────────────────────────────────
// 已平倉期權：data/app/options_closed.json（scripts/derive_trades.py；損益照抄 Sheet 已平倉的已實現損益，價差單兩腳併成一筆）。
// 來源（Paradigm／Oxford Club／Banyan Hill／自己研究）是付費電子報內容，不進公開 repo：在手機上比對
// (1) 交易紀錄 Sheet 的「買進理由／來源」第一段，(2) 研究監控日誌的買進推薦（同代號、開倉前 21 天內，同合約優先）；都對不到算「未分類」。
const OR_BUCKETS = [["≤7 天", 0, 7], ["8–30 天", 8, 30], ["31–90 天", 31, 90], ["90 天以上", 91, 1e9]];
const OR_SRC = ["Paradigm", "Oxford Club", "Banyan Hill", "自己研究", "未分類"];
const occOf = (r) => `${r.symbol}${r.expiry.slice(2, 4)}${r.expiry.slice(5, 7)}${r.expiry.slice(8, 10)}${r.cp}${String(Math.round((r.strike || 0) * 1000)).padStart(8, "0")}`;
function srcLabel(text) {
  const t = String(text || "");
  if (/paradigm|altucher|blanco|james/i.test(t)) return "Paradigm";
  if (/oxford/i.test(t)) return "Oxford Club";
  if (/banyan/i.test(t)) return "Banyan Hill";
  if (/自己|自行|own/i.test(t)) return "自己研究";
  return null;
}
function conKey(sym, con) {   // 交易紀錄的合約「11/20/26 45C」→ 代號|到期日|履約價|C/P
  const m = String(con || "").match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s*\$?([\d.]+)\s*(C|P|Call|Put)/i);
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
  return `${sym}|${y}-${String(m[1]).padStart(2, "0")}-${String(m[2]).padStart(2, "0")}|${parseFloat(m[4])}|${m[5][0].toUpperCase()}`;
}
function orStats(rows) {
  const n = rows.length, win = rows.filter((r) => r.realized > 0).length;
  const inv = rows.reduce((a, r) => a + r.invested, 0), pl = rows.reduce((a, r) => a + r.realized, 0);
  const avg = n ? rows.reduce((a, r) => a + (r.invested ? r.realized / r.invested : 0), 0) / n : null;
  return { n, win: n ? win / n : null, avg, pl, inv };
}
function orRow(label, st) {
  if (!st.n) return "";
  return `<div class="item"><div class="grow"><div style="font-weight:700">${esc(label)}</div>
    <div class="small muted">${st.n} 筆　勝率 ${(st.win * 100).toFixed(0)}%　平均報酬 ${signed(st.avg, 0)}　投入 ${fmtNT(st.inv)}</div></div>
    <div class="num" style="font-weight:700;text-align:right">${signedNT(st.pl)}</div></div>`;
}
function tradeOptRec() {
  return `<div id="orBody"><div class="loading">讀取已平倉期權…</div></div>`;
}
async function optRecAfter() {
  const box = $("#orBody");
  if (!box) return;
  if (!cache.optClosed) cache.optClosed = await fetchJSON("data/app/options_closed.json");
  const all = ((cache.optClosed || {}).trades || []).map((r) => ({ ...r }));
  if (!all.length) { box.innerHTML = '<div class="empty">還沒有已平倉期權的資料（data/app/options_closed.json）。</div>'; return; }
  // 來源比對
  let jRows = [], rRows = [], warn = [];
  try { if (hasJournal()) jRows = (await journalGet({})).rows || []; } catch (e) { warn.push("交易紀錄讀不到：" + e.message); }
  try {
    if (hasResearch()) rRows = buildRows(await researchDays((await researchDates()).slice(0, 200))).filter((r) => isBuy(r.action));
  } catch (e) { warn.push("研究監控日誌讀不到：" + e.message); }
  const jByCon = new Map(), jBySym = [];
  for (const j of jRows) {
    const sym = String(j.sym || "").toUpperCase(), lab = srcLabel(String(j.why || "").split(/[｜|\n]/)[0]);
    if (!lab) continue;
    const k = conKey(sym, j.con);
    if (k) jByCon.set(k, lab); else jBySym.push({ sym, date: j.date, lab });
  }
  for (const r of all) {
    const k = `${r.symbol}|${r.expiry}|${r.strike}|${r.cp}`;
    let lab = jByCon.get(k);
    if (!lab) { const j = jBySym.find((x) => x.sym === r.symbol && x.date && Math.abs(daysBetween(x.date, r.opened)) <= 3); if (j) lab = j.lab; }
    if (!lab && rRows.length) {
      const lo = Date.parse(r.opened) - 21 * 86400e3, hi = Date.parse(r.opened) + 2 * 86400e3;
      const cand = rRows.filter((x) => x.ticker === r.symbol && Date.parse(x.published) >= lo && Date.parse(x.published) <= hi);
      const best = cand.find((x) => x.symbol === occOf(r)) || cand.find((x) => /期權/.test(x.kind));
      if (best) lab = { paradigm: "Paradigm", oxford: "Oxford Club", banyan: "Banyan Hill" }[best.site] || null;
    }
    r.src = lab || "未分類";
  }
  const unk = all.filter((r) => r.src === "未分類").length;
  const tot = orStats(all);
  const first = all.reduce((a, r) => (r.opened < a ? r.opened : a), all[0].opened);
  const spreads = all.filter((r) => r.spread).length;
  box.innerHTML = `<section class="hero" aria-label="期權成績總計" style="padding-top:4px">
      <div class="hero-l">已平倉期權 ${tot.n} 筆（${esc(mdOf(first))} 起）</div>
      <div class="hero-n num ${cls(tot.pl)}" style="font-size:clamp(32px,10vw,48px)">${(tot.pl > 0 ? "+" : "") + fmtNT(tot.pl)}</div>
      <dl class="figs"><div><dt>勝率</dt><dd class="num">${(tot.win * 100).toFixed(0)}%</dd></div><div><dt>平均報酬</dt><dd class="num">${signed(tot.avg, 0)}</dd></div><div><dt>總投入</dt><dd class="num">${fmtInt(tot.inv)}</dd></div></dl>
    </section>
    <div class="hhead"><h2 class="hh">依來源</h2></div>
    <div class="list">${OR_SRC.map((s) => orRow(s, orStats(all.filter((r) => r.src === s)))).join("")}</div>
    <p class="note">${unk ? `${unk} 筆對不到來源，算「未分類」。` : "每一筆都對到來源。"}來源先看交易紀錄的「買進理由／來源」，再用研究監控日誌找開倉前 21 天內同代號的買進推薦（同合約優先）。${!hasJournal() || !hasResearch() ? "要先在<a href=\"#settings\">設定</a>貼金鑰才比對得到。" : ""}${warn.length ? esc(warn.join("；")) : ""}</p>
    <div class="hhead"><h2 class="hh">依開倉時的到期天數</h2></div>
    <div class="list">${OR_BUCKETS.map(([l, a, b]) => orRow(l, orStats(all.filter((r) => r.dte >= a && r.dte <= b)))).join("")}</div>
    <p class="note">損益是 Sheet 已平倉的已實現損益（NT$），平均報酬是每筆報酬率的平均，勝率算損益大於 0 的筆數。${spreads ? `價差單兩腳併成 1 筆、用淨成本算（目前 ${spreads} 組，12/10 之後是從快照推算的）。` : ""}</p>
    <div class="hhead"><h2 class="hh">最近 10 筆</h2></div>
    <div class="list">${all.slice().sort((a, b) => b.closed.localeCompare(a.closed)).slice(0, 10).map((r) => `<div class="item"><div class="grow">
      <div class="row" style="gap:8px"><span class="sym" data-sym="${esc(r.symbol)}" style="font-size:15px">${esc(r.name)}</span><span class="b b-na">${esc(r.src)}</span></div>
      <div class="small muted">${esc(mdOf(r.opened))} 開倉・${r.dte} 天到期・投入 ${fmtNT(r.invested)}</div></div>
      <div style="text-align:right"><div class="num" style="font-weight:700">${signedNT(r.realized)}</div><div class="small">${signed(r.invested ? r.realized / r.invested : null, 0)}</div></div></div>`).join("")}</div>`;
}

function tradeJournal() {
  if (!hasJournal()) return `<div class="card small">交易紀錄存在你的 Google Sheet，要先在<a href="#settings">設定</a>貼一次金鑰。</div>`;
  const c = getCfg();
  const src = `${BASE}portfolio-calendar/journal.html?v=${bust()}#api=${encodeURIComponent(c.JOURNAL_API_URL)}&key=${encodeURIComponent(c.JOURNAL_API_KEY)}`;
  return `<iframe title="交易紀錄" src="${esc(src)}" style="width:100%;height:calc(100dvh - var(--top) - var(--nav) - 80px);border:0;border-radius:12px;background:var(--bg)"></iframe>
    <div class="note">「新建倉位待補紀錄」（從快照自動預填）目前還在 Streamlit 的交易紀錄頁。</div>`;
}

// ── 研究監控日誌 ──────────────────────────────────────────
const SITE_LABEL = { paradigm: "PARADIGM PRESS", oxford: "THE OXFORD CLUB", banyan: "BANYAN HILL" };
const SITE_SHORT = { paradigm: "Paradigm", oxford: "Oxford", banyan: "Banyan" };
const isBuy = (a) => /買進/.test(a || "");
const isExit = (a) => !/買進|調整|放空|開倉/.test(a || "") && /賣出|停損|出場|了結/.test(a || "");
function viewResearch() {
  const items = [["log", "日誌"], ["picks", "標的總表"], ["orders", "未成交訂單"], ["lists", "Hunting・待辦"]];
  const head = seg(items, sub.research, "sub").replace(/data-sub="/g, 'data-sub="research:');
  if (sub.research === "orders") return head + '<div id="rsBody"><div class="loading">整理中…</div></div>';
  const need = sub.research === "lists" ? hasJournal() : hasResearch();
  if (!need) return head + `<div class="card small">這頁的資料在你的私人 Google Drive／Sheet，要先在<a href="#settings">設定</a>貼一次金鑰（只存在這支手機）。</div>`;
  const loadingMsg = { log: "讀取監控日誌中…（第一次約 10～30 秒）", picks: "彙整最近 90 個交易日的推薦中…（第一次約 30～60 秒）", lists: "讀取中…" }[sub.research];
  return head + `<div id="rsBody"><div class="loading">${loadingMsg}</div></div>`;
}
AFTER.research = async () => {
  const box = $("#rsBody");
  if (!box) return;
  const want = sub.research;
  try {
    const html = await ({ log: researchLog, picks: researchPicks, orders: researchOrders, lists: researchLists }[want])();
    if (route() === "research" && sub.research === want && $("#rsBody")) $("#rsBody").innerHTML = html;
  } catch (e) {
    if ($("#rsBody")) $("#rsBody").innerHTML = `<div class="err">讀取失敗：${esc(e.message)}</div>`;
  }
};
function runCls(run) {
  const rs = run.results || [];
  const ok = rs.filter((r) => r.ok).length;
  return !rs.length ? "" : ok === rs.length ? "ok" : ok === 0 ? "fail" : "partial";
}
function tradeBox(e) {
  if (!e || !e.ticker) return "";
  const a = e.action || "";
  const c = /買進/.test(a) ? "buy" : /停損/.test(a) ? "stop" : "sell";
  return `<div class="trade ${c}"><span class="sym" style="font-size:17px">${esc(e.ticker)}</span>
    ${a ? `<span class="act">${esc(a)}${e.instrument ? " · " + esc(e.instrument) : ""}</span>` : ""}
    ${e.entry ? `<span class="ent">${c === "buy" ? "進場價" : "出場價"}<b>${esc(e.entry)}</b></span>` : ""}
    ${e.contract ? `<span class="ctr mono">${esc(e.contract)}</span>` : ""}
    ${e.currentPrice ? `<span class="ctr tiny muted">監控查到的現價（來源未驗證）${esc(e.currentPrice)}${e.priceAsOfUtc ? `（${esc(fmtTaipei(e.priceAsOfUtc))}）` : ""}</span>` : ""}</div>`;
}
const safeUrl = (u) => (/^https:\/\//i.test(u || "") ? u : null);
function articleCard(a, i) {
  const e = a.entryExit || {};
  const url = safeUrl(a.url);
  const chips = [["exit", "出場"], ["target", "目標價"], ["stop", "停損"]].filter(([k]) => e[k]).map(([k, l]) => `<span class="chip">${l} <b>${esc(e[k])}</b></span>`).join("");
  const more = [a.summary, e.note && "補充：" + e.note].filter(Boolean).map((x) => `<p class="small" style="margin:6px 0 0;color:#CFCBC2">${esc(x)}</p>`).join("");
  const canHunt = hasJournal() && e.ticker && /買進/.test(e.action || "");
  return `<div class="card"><div class="row" style="justify-content:space-between"><span class="site">${esc(SITE_LABEL[a.site] || a.site || "")}</span><span class="tiny muted mono">${esc(fmtTaipei(a.publishedAtUtc))}</span></div>
    ${tradeBox(e)}
    ${url ? `<a class="art-title" href="${esc(url)}" target="_blank" rel="noopener">${esc(a.title)}</a>` : `<span class="art-title">${esc(a.title)}</span>`}
    ${chips ? `<div class="chips">${chips}</div>` : ""}
    ${more ? `<details class="more"><summary>摘要</summary>${more}</details>` : ""}
    ${canHunt ? `<button class="btn sm" style="margin-top:8px" data-hunt="${i}">加入 Hunting</button>` : ""}</div>`;
}
async function researchLog() {
  const dates = await researchDates();
  if (!dates.length) return '<div class="empty">還沒有任何監控紀錄。</div>';
  const n = sub.researchDays;
  const days = await researchDays(dates.slice(0, n));
  const hunts = hasJournal() ? parsePrefixed(await removedKeys(), "hunt|") : [];
  const huntIds = new Set(hunts.map((h) => h.id));
  cache.logArticles = [];
  let html = `<div class="row" style="justify-content:space-between;margin-bottom:6px"><span class="small muted">交易日台北 21:30～03:30 每小時掃描</span>
    <select class="inp" id="rsDays" style="width:auto;margin:0;padding:6px 10px;font-size:14px">${[3, 7, 14, 30].map((k) => `<option value="${k}" ${k === n ? "selected" : ""}>最近 ${k} 天</option>`).join("")}</select></div>`;
  for (const day of days) {
    const runs = (day.runs || []).slice().sort((a, b) => (a.ranAtUtc || "").localeCompare(b.ranAtUtc || ""));
    const arts = (day.articles || []).slice().sort((a, b) => (b.publishedAtUtc || "").localeCompare(a.publishedAtUtc || ""));
    const fails = [...new Set(runs.flatMap((r) => (r.results || []).filter((x) => !x.ok && x.error).map((x) => `${SITE_LABEL[x.site] || x.site}：${x.error}`)))];
    html += `<div class="sec" style="margin-top:14px"><h2>${esc(dayTitle(day.date))}</h2><span class="tiny muted">${arts.length} 篇 · ${runs.length} 次檢查</span></div>
      <div class="dots">${runs.map((r) => `<span class="dot ${runCls(r)}" title="${esc(fmtTaipei(r.ranAtUtc))}"></span>`).join("")}</div>
      ${arts.length ? "" : '<div class="small muted">這天沒有新文章</div>'}
      ${arts.map((a) => { const i = cache.logArticles.push(a) - 1; const hid = huntId(a); return articleCard(a, i).replace(`data-hunt="${i}">加入 Hunting`, huntIds.has(hid) ? `data-hunt="${i}" disabled>已在 Hunting` : `data-hunt="${i}">加入 Hunting`); }).join("")}
      ${fails.length ? `<div class="err small">檢查失敗：${fails.map(esc).join("；")}</div>` : ""}`;
  }
  return html + '<div class="note">按右上角重新整理才會重抓最新資料。</div>';
}
document.addEventListener("change", (e) => {
  if (e.target.id === "rsDays") { sub.researchDays = +e.target.value; render(); }
});
const huntId = (a) => a.url || `${a.title}|${a.publishedAtUtc}`;
document.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-hunt]");
  if (!b || b.disabled) return;
  const a = (cache.logArticles || [])[+b.dataset.hunt];
  if (!a) return;
  const en = a.entryExit || {};
  // 欄位與順序跟 utils/hunting.py 的 make_item 一樣，Streamlit 版讀得到同一筆
  const item = { id: huntId(a), ticker: en.ticker ?? null, action: en.action ?? null, instrument: en.instrument ?? null, contract: en.contract ?? null,
    entry: en.entry ?? null, target: en.target ?? null, stop: en.stop ?? null, title: a.title ?? null, url: a.url ?? null, site: a.site ?? null,
    published: a.publishedAtUtc ?? null, added: new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00") };
  b.disabled = true; b.textContent = "加入中…";
  try {
    await journalPost({ action: "removePending", pkey: "hunt|" + JSON.stringify(item) });
    cache.removed = null;
    b.textContent = "已在 Hunting";
  } catch (err) { b.disabled = false; b.textContent = "加入失敗，再試一次"; }
});

// 標的總表：同 utils/research_log.py 的 build_rows（每則推薦一列，股票＋期權拆兩列）
const ANALYSTS = [["Marc Lichtenfeld", /Lichtenfeld|Trigger Event Trader|Technical Pattern Profits|23謎題|Enigma/i], ["Alexander Green", /Alexander Green|亞歷山大[·・]?格林|Oxford Microcap Trader|Insider Alert/i],
  ["Mark Skousen", /Skousen|史庫森/i], ["Kristin Orman", /Kristin Orman/i], ["Jim Rickards", /Rickards|瑞卡茲|Strategic Intelligence|內部情報/i], ["Dan Amoss", /Dan Amoss|丹[·・]?阿莫斯/i],
  ["Matt Badiali", /Badiali/i], ["Ray Blanco", /Ray Blanco/i], ["Enrique Abeyta", /Abeyta/i], ["Alan Knuckman", /Knuckman|Project Prophecy/i], ["Chris Cimorelli", /Cimorelli|10X Trade Club/i],
  ["Mason Sexton", /Mason Sexton|梅森[·・]?塞克斯頓|The Map/i], ["Ronan McMahon", /McMahon|Real Estate Trend Alert/i], ["Tim Sykes", /Tim Sykes|XGPT/i],
  ["Jon Najarian", /Najarian|納吉安|TRADEMONSTER|TradeMonster|MONSTER\.ai/i], ["Ian Dyer", /Ian Dyer|伊恩[·・]?戴爾|TRADEMONSTER|TradeMonster|MONSTER\.ai/i], ["Ian King", /Ian King/i],
  ["Adam O'Dell", /O'Dell/i], ["Ted Bauman", /Bauman/i], ["James Altucher", /Altucher(?!'s Investment Network)/i], ["Zach Scheidt", /Scheidt/i], ["Byron King", /Byron King/i]];
function detectAnalyst(a) {
  if (a.analyst) return a.analyst;
  const t = [a.title, a.summary, (a.entryExit || {}).note].map((x) => x || "").join(" ");
  const f = ANALYSTS.filter(([, re]) => re.test(t)).map(([n]) => n);
  return f.length ? f.join("、") : "未標示";
}
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function pickSegment(text, t, multi) {
  if (!text || !multi) return text;
  const head = new RegExp("^" + reEsc(t) + "(?![A-Za-z])");
  for (const sep of [/[；;]/, /／/]) {
    const segs = text.split(sep);
    if (segs.length < 2) continue;
    for (const s of segs) if (head.test(s.trim())) return s.trim();
  }
  return text;
}
function recPriceFor(text, t, multi) {
  if (!text) return null;
  const m = multi ? text.match(new RegExp(reEsc(t) + "\\s*\\$([\\d,]+(?:\\.\\d+)?)")) : text.match(/\$([\d,]+(?:\.\d+)?)/);
  return m ? parseFloat(m[1].replace(/,/g, "")) : null;
}
function priceIn(text) {
  if (!text) return null;
  const segs = text.split(/[；;]/);
  const buys = segs.filter((s) => s.includes("買進"));
  let t = buys.length && segs.length > 1 ? buys.join("；") : text;
  t = t.replace(/停損[^，,；;。]*/g, "").replace(/履約價\s*\$?\s*[\d,.]+\s*(?:美元)?/g, "");
  const m = t.match(/限價[^\d$，,；;]{0,6}\$?\s*([\d,]+(?:\.\d+)?)/) || t.match(/\$\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*美元/);
  if (!m) return null;
  return parseFloat((m[1] || m[2]).replace(/,/g, ""));
}
function kindOf(e, contract) {
  const inst = e.instrument || "";
  const opt = !!contract || /Call|Put|買權|賣權|選擇權/i.test(inst);
  const stock = /股票|ETF/.test(inst);
  return opt && stock ? "股票＋期權" : opt ? "期權" : "股票";
}
function optionSymbol(t, contract) {   // 只認寫了完整到期日的合約；只寫月份的（Streamlit 版會去 Yahoo 查）這裡算不出來
  if (!contract) return null;
  let m = contract.match(/\b([A-Z]{1,6})(\d{6})([CP])(\d{8})\b/);
  if (m && m[1] === t) return m[0];
  const s = contract.match(/履約價\s*\$?\s*([\d.]+)|(?:strike\s*\$?|\$)\s*([\d.]+)\s*(?:Call|Put)|([\d.]+)\s*(?:美元\s*)?(?:Call|Put|買權|賣權)/i);
  if (!s) return null;
  const px = s[1] || s[2] || s[3];
  const ex = contract.match(/(\d{4})\/(\d{1,2})\/(\d{1,2})\s*到期/);
  if (!ex) return null;
  const cp = /Put|賣權/i.test(contract) ? "P" : "C";
  return `${t}${ex[1].slice(2)}${ex[2].padStart(2, "0")}${ex[3].padStart(2, "0")}${cp}${String(Math.round(parseFloat(px) * 1000)).padStart(8, "0")}`;
}
function legSegment(entry, leg) {
  if (!entry || !leg) return entry;
  const segs = entry.split(/[；;]/).map((x) => x.trim()).filter(Boolean);
  const sr = /股票|正股|股價/, or = /期權|Call|Put|買權|賣權|權利金|合約/i;
  const pick = segs.filter((x) => (leg === "stock" ? sr : or).test(x) && !(leg === "stock" && or.test(x)));
  if (pick.length) return pick.join("；");
  return leg === "stock" ? null : entry;
}
function buildRows(days) {
  const rows = new Map();
  for (const day of days) for (const a of day.articles || []) {
    const e = a.entryExit || {};
    const tickers = String(e.ticker || "").split(/[／/、,，]/).map((x) => x.trim()).filter(Boolean);
    const multi = tickers.length > 1;
    for (const t of tickers) {
      let contract = pickSegment(e.contract, t, multi);
      const entry = pickSegment(e.entry, t, multi);
      const kind = kindOf(e, contract);
      if (kind.includes("期權") && !multi && !optionSymbol(t, contract)) {
        const merged = `${contract || ""} ${[e.note, a.summary, a.title].filter(Boolean).join(" ")}`.trim();
        if (optionSymbol(t, merged)) contract = merged;
      }
      const legs = kind === "股票＋期權" ? [["stock", "股票"], ["option", "期權"]] : [[null, kind]];
      for (const [leg, lkind] of legs) {
        const lentry = legSegment(entry, leg);
        const occ = lkind === "期權" ? optionSymbol(t, contract) : null;
        rows.set([a.url || a.title, a.publishedAtUtc, t, leg].join("|"), {
          ticker: t, published: a.publishedAtUtc || "", leg, kind: lkind, action: e.action || "", entry: lentry, contract: lkind === "期權" ? contract : null,
          site: a.site, analyst: detectAnalyst(a), url: a.url, title: a.title, rec_price: recPriceFor(e.currentPrice, t, multi), symbol: occ || t, entry_px: priceIn(lentry),
        });
      }
    }
  }
  return [...rows.values()].sort((a, b) => a.published.localeCompare(b.published));
}
// 現價：持股的取每日快照（期權是權利金），其他股票取 data/last_close.json；沒持有的期權沒有報價（改用正股估）
function heldPrices() {
  const stock = {}, opt = {};
  for (const p of (D.holdings && D.holdings.positions) || []) {
    if (p.type === "option") { const k = optionKeyOf(p.name); if (k && p.price != null) opt[k] = p.price; }
    else if (p.price != null) stock[p.symbol] = p.price;
  }
  return { stock, opt };
}
function optionKeyOf(desc) {
  const m = String(desc || "").match(/^(\w+)\s+(\d\d)\/(\d\d)\/(\d{2,4})\s+([\d.]+)\s+([CP])/i);
  return m ? `${m[1].toUpperCase()}|${m[2]}${m[3]}${m[4].slice(-2)}|${+m[5]}|${m[6].toUpperCase()}` : null;
}
function occToKey(occ) {   // RKLB261016C00072000 → RKLB|101626|72|C
  const m = String(occ || "").match(/^([A-Z]{1,6})(\d\d)(\d\d)(\d\d)([CP])(\d{8})$/);
  return m ? `${m[1]}|${m[3]}${m[4]}${m[2]}|${parseInt(m[6], 10) / 1000}|${m[5]}` : null;
}
function stockNow(sym, hp) { return hp.stock[sym] ?? (D.lastClose[sym] ? D.lastClose[sym][0] : null); }
function attachReturns(rows) {
  const hp = heldPrices();
  rows.forEach((r, i) => {
    r.change = null; r.px = null;
    const optUnit = r.symbol !== r.ticker;
    let buy = optUnit ? r.entry_px : r.kind === "股票" ? (r.entry_px || r.rec_price) : r.rec_price;
    let unit = optUnit ? "權利金" : r.kind === "股票" ? "股價" : "正股";
    if (isBuy(r.action)) {
      let now = optUnit ? hp.opt[occToKey(r.symbol)] : stockNow(r.ticker, hp);
      if (!(buy && now) && optUnit && r.rec_price) { buy = r.rec_price; now = stockNow(r.ticker, hp); unit = "正股"; }
      if (buy && now) { r.change = (now - buy) / buy * 100; r.px = [buy, now, unit, null]; }
      return;
    }
    if (!isExit(r.action)) return;
    const earlier = rows.slice(0, i).filter((b) => b.ticker === r.ticker && isBuy(b.action) && b.published < r.published);
    if (!earlier.length) return;
    const pool = earlier.filter((x) => x.symbol === r.symbol);
    const b = (pool.length ? pool : earlier.filter((x) => x.site === r.site).length ? earlier.filter((x) => x.site === r.site) : earlier).slice(-1)[0];
    const bOpt = b.symbol !== b.ticker;
    let bBuy = bOpt ? b.entry_px : b.kind === "股票" ? (b.entry_px || b.rec_price) : b.rec_price;
    let bUnit = bOpt ? "權利金" : b.kind === "股票" ? "股價" : "正股";
    let exit = bUnit === "正股" ? r.rec_price : r.entry_px;
    if (!(bBuy && exit) && bUnit === "權利金" && b.rec_price && r.rec_price) { bBuy = b.rec_price; exit = r.rec_price; bUnit = "正股"; }
    if (bBuy && exit) { r.change = (exit - bBuy) / bBuy * 100; r.px = [bBuy, exit, bUnit, b.published]; }
  });
}
function contractInfo(r) {
  const occ = r.kind.includes("期權") ? optionSymbol(r.ticker, r.contract) : null;
  const m = occ && occ.match(/^([A-Z]{1,6})(\d{6})([CP])(\d{8})$/);
  if (!m) return [r.kind !== "期權" ? "股票" : "期權", null];
  const d = m[2], opt = `${d.slice(2, 4)}/${d.slice(4)} ${fmtG(parseInt(m[4], 10) / 1000)}${m[3]}`;
  return [r.kind === "股票＋期權" ? "股票＋" + opt : opt, daysBetween(etToday(), `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4)}`)];
}
const shortAction = (a) => (/停損/.test(a) && isExit(a) ? "停損" : isExit(a) ? "賣出" : /放空/.test(a) ? "放空" : /開倉/.test(a) ? "賣出開倉" : isBuy(a) ? "買進" : a.slice(0, 4));
const shortAnalyst = (n) => (!n || n === "未標示" ? "—" : n.split("、").map((x) => x.trim().split(/\s+/).pop()).join("/"));
async function researchPicks() {
  const dates = (await researchDates()).slice(0, 90);
  const rows = buildRows(await researchDays(dates));
  if (!rows.length) return '<div class="empty">還沒有帶具體標的的推薦。</div>';
  attachReturns(rows);
  const held = new Set(((D.holdings && D.holdings.positions) || []).map((p) => p.symbol));
  const pend = new Set(pendingAlive([]).orders.map((o) => o.symbol));
  rows.forEach((r, i) => {
    [r.opt, r.days] = contractInfo(r);
    r.mine = (held.has(r.ticker) ? "📌" : "") + (pend.has(r.ticker) ? "⏳" : "");
    r.closed = isBuy(r.action) && rows.slice(i + 1).some((x) => x.ticker === r.ticker && isExit(x.action));
  });
  let listed = rows.filter((r) => r.change != null && !(isBuy(r.action) && r.days != null && r.days < 0)
    && (isExit(r.action) || ((r.entry_px || (r.leg === "stock" && r.rec_price)) && !/調整/.test(r.action))));
  const seen = new Set(), dd = [];
  for (const r of listed.slice().reverse()) {
    const k = [r.ticker, shortAction(r.action), r.opt, r.px ? r.px[0] : ""].join("|");
    if (!seen.has(k)) { seen.add(k); dd.push(r); }
  }
  cache.picks = dd;   // 新到舊
  return picksFilterBar() + '<div id="picksList"></div>';
}
function picksFilterBar() {
  const f = sub.pf || (sub.pf = { site: "", q: "", entry: false, mine: false });
  return `<div class="row" style="gap:8px;flex-wrap:wrap;margin-bottom:6px">
    <select class="inp" id="pfSite" style="width:auto;margin:0;padding:8px 10px;font-size:14px"><option value="">全部網站</option>${Object.entries(SITE_SHORT).map(([k, v]) => `<option value="${k}" ${f.site === k ? "selected" : ""}>${v}</option>`).join("")}</select>
    <input class="inp" id="pfQ" placeholder="搜尋代號" value="${esc(f.q)}" autocapitalize="characters" style="width:110px;margin:0;padding:8px 10px;font-size:14px">
    <label class="check"><input type="checkbox" id="pfEntry" ${f.entry ? "checked" : ""}>可進場</label>
    <label class="check"><input type="checkbox" id="pfMine" ${f.mine ? "checked" : ""}>我有部位／掛單</label></div>`;
}
function entryState(r) {
  if (!isBuy(r.action)) return "";
  if (r.closed) return "已出場";
  if (!r.px || r.px[2] === "正股") return "";
  return r.px[1] <= r.px[0] ? "可進場" : "已超過";
}
function renderPicksList() {
  const box = $("#picksList");
  if (!box || !cache.picks) return;
  const f = sub.pf;
  const shown = cache.picks.filter((r) => (!f.site || r.site === f.site) && (!f.q || r.ticker.toUpperCase().includes(f.q.toUpperCase()))
    && (!f.entry || entryState(r) === "可進場") && (!f.mine || r.mine));
  box.innerHTML = shown.length ? `<div class="list">${shown.slice(0, 150).map((r) => {
    const st = entryState(r);
    const stCol = st === "可進場" ? "#5FD48C" : st === "已超過" ? "#F5A623" : st === "已出場" ? "var(--tx2)" : "";
    const px = r.px ? `${r.px[3] ? fmtTaipei(r.px[3], true).slice(0, 5) + "買 " : ""}$${r.px[0].toFixed(2)} → $${r.px[1].toFixed(2)}${r.px[2] === "正股" ? "（正股）" : ""}` : "";
    const url = safeUrl(r.url);
    return `<div class="pick"><div class="top-line"><span class="sym">${esc(r.ticker)}</span><span>${r.mine}</span><span class="b b-na">${esc(shortAction(r.action))}</span>
        ${st ? `<span class="small" style="color:${stCol};font-weight:700">${st}</span>` : ""}<span class="chg num ${cls(r.change)}">${r.change > 0 ? "+" : ""}${r.change.toFixed(1)}%</span></div>
      <div class="small" style="color:#CFCBC2">${esc(r.opt)}${r.days != null && r.days >= 0 ? `　<span style="color:${r.days <= 7 ? "#FF5C5C" : r.days <= 14 ? "#F5A524" : "inherit"}">${r.days} 天到期</span>` : ""}　<span class="num">${esc(px)}</span></div>
      <div class="tiny muted">${esc(fmtTaipei(r.published, true))} · ${esc(SITE_SHORT[r.site] || r.site || "")}·${esc(shortAnalyst(r.analyst))}${url ? ` · <a href="${esc(url)}" target="_blank" rel="noopener">原文</a>` : ""}</div></div>`;
  }).join("")}</div>${shown.length > 150 ? `<div class="note">只列最新 150 則，請用上面的篩選縮小範圍。</div>` : ""}`
    : '<div class="empty">沒有符合條件的推薦。</div>';
  box.insertAdjacentHTML("beforeend", `<div class="note">${shown.length} 則 · 📌 我有持倉 ⏳ 我有掛單 · 漲跌幅：買進＝建議價→現價；賣出＝買進價→出場價。現價：持股用每日快照，其他股票用 ${esc(D.lastCloseDate || "最新")} 收盤；沒持有的期權沒有報價，改用推薦當下與現在的正股價估（標「正股」）。推薦當下價格取監控抓到的數字，比 Streamlit 版（用 Yahoo 收盤驗證）粗略。</div>`);
}
document.addEventListener("input", (e) => {
  if (!sub.pf) return;
  const id = e.target.id;
  if (id === "pfQ") { sub.pf.q = e.target.value.trim(); renderPicksList(); }
});
document.addEventListener("change", (e) => {
  if (!sub.pf) return;
  const id = e.target.id;
  if (id === "pfSite") sub.pf.site = e.target.value;
  else if (id === "pfEntry") sub.pf.entry = e.target.checked;
  else if (id === "pfMine") sub.pf.mine = e.target.checked;
  else return;
  renderPicksList();
});
const _origAfterResearch = AFTER.research;
AFTER.research = async () => { await _origAfterResearch(); if (sub.research === "picks") renderPicksList(); };

// 未成交訂單：同 utils/pending_orders.py（已成交、已到期、重複的不列；手動「不追蹤」的用 PendingRemoved 遮掉）
const orderKey = (o) => ["date", "time", "symbol", "side", "description", "limitPrice"].map((k) => (o[k] == null ? "" : o[k])).join("|");
const sideBuy = (s) => /buy|買/i.test(s || "");
function pendingAlive(removed) {
  const rm = new Set(removed);
  let alive = (D.pending || []).filter((o) => !o.filled && !o.removed && !rm.has(orderKey(o)));
  const bought = [];
  alive = alive.filter((o) => {
    const hit = (D.trades || []).some((t) => sideBuy(t.side) === sideBuy(o.side) && t.type === o.type && t.symbol === o.symbol
      && (o.type !== "option" || optionKeyOf(t.description) === optionKeyOf(o.description))
      && (t.time ? (t.date + " " + t.time) > (o.date + " " + (o.time || "")) : t.date > o.date));
    if (hit) bought.push(o);
    return !hit;
  });
  const today = etToday();
  const expiryOf = (o) => { const m = String(o.description || "").match(/^(\w+)\s+(\d\d)\/(\d\d)\/(\d{2,4})/); if (o.type !== "option" || !m) return null; const y = m[4].length === 4 ? m[4] : "20" + m[4]; return `${y}-${m[2]}-${m[3]}`; };
  const live = alive.filter((o) => { const e = expiryOf(o); return !(e && e < today); });
  const best = new Map();
  for (const o of live) {
    const k = (o.description || o.symbol) + "|" + o.side, lim = o.limitPrice;
    const pr = sideBuy(o.side) ? (lim ?? -Infinity) : (lim != null ? -lim : -Infinity);
    const rank = [pr, o.date, o.time || ""];
    const cur = best.get(k);
    if (!cur || rank[0] > cur[0][0] || (rank[0] === cur[0][0] && (rank[1] + rank[2]) > (cur[0][1] + cur[0][2]))) best.set(k, [rank, o]);
  }
  const keep = new Set([...best.values()].map((v) => v[1]));
  const orders = live.filter((o) => keep.has(o));
  const times = {};
  live.forEach((o) => { times[o.symbol] = (times[o.symbol] || 0) + 1; });
  return { orders, bought: bought.length, expired: alive.length - live.length, dup: live.length - orders.length, times };
}
function shortLabel(o) {
  const m = String(o.description || "").match(/^(\w+)\s+(\d\d)\/(\d\d)\/(\d{2,4})\s+([\d.]+)\s+([CP])/i);
  return o.type !== "option" || !m ? o.symbol : `${m[1].toUpperCase()} ${m[2]}/${m[3]} ${+m[5]}${m[6].toUpperCase()}`;
}
async function researchOrders() {
  let removed = [], note = "";
  if (hasJournal()) { try { removed = await removedKeys(); } catch (e) { note = `<div class="err small">讀不到「不追蹤」清單（${esc(e.message)}），先全部列出。</div>`; } }
  const res = pendingAlive(removed), hp = heldPrices();
  const orders = res.orders.slice().sort((a, b) => (b.date + (b.time || "")).localeCompare(a.date + (a.time || "")));
  cache.orders = orders;
  const hidden = [res.bought && `${res.bought} 筆後來已成交`, res.expired && `${res.expired} 筆合約已到期`, res.dup && `${res.dup} 筆重複掛單`].filter(Boolean);
  return `${note}<div class="note">${orders.length} 筆 · ${new Set(orders.map((o) => o.symbol)).size} 檔${hidden.length ? "　已隱藏：" + hidden.join("、") : ""}</div>
    ${orders.length ? `<div class="list">${orders.map((o, i) => {
      const lim = o.limitPrice;
      const cur = o.type === "option" ? hp.opt[optionKeyOf(o.description)] : stockNow(o.symbol, hp);
      const dist = lim && cur != null ? (cur - lim) / lim * 100 : null;
      return `<div class="item">${hasJournal() ? `<input type="checkbox" class="pchk" data-i="${i}" aria-label="不追蹤 ${esc(shortLabel(o))}" style="width:22px;height:22px;accent-color:var(--gold)">` : ""}
        <div class="grow"><div class="row" style="gap:8px"><span class="sym" style="font-size:15px">${esc(shortLabel(o))}</span><span class="b ${sideBuy(o.side) ? "b-ok" : "b-warn"}">${esc(o.side)}</span>${res.times[o.symbol] > 1 ? `<span class="tiny muted">掛過 ${res.times[o.symbol]} 次</span>` : ""}</div>
          <div class="tiny muted">${esc(o.date.slice(5).replace("-", "/"))} ${esc((o.time || "").slice(0, 5))} · ${o.qty ?? "-"} ${o.type === "option" ? "口" : "股"} · 限價 ${lim != null ? "$" + fmtG(lim) : "市價"}${cur != null ? ` · 現價 $${fmtG(cur)}` : ""}</div></div>
        <div class="num" style="text-align:right;font-weight:700">${dist == null ? '<span class="flat">-</span>' : `<span class="${cls(dist)}">${dist > 0 ? "+" : ""}${dist.toFixed(1)}%</span>`}<div class="tiny muted">距限價</div></div></div>`;
    }).join("")}</div>` : '<div class="empty">目前沒有追蹤中的未成交訂單。</div>'}
    ${hasJournal() && orders.length ? '<button class="btn" id="pDel" style="width:100%" disabled>不再追蹤勾選的 0 筆</button><div class="note">只是不再顯示，資料仍留在 pending_orders.js。跟 Streamlit 版共用同一份清單。</div>' : ""}
    <div class="note">現價：持股取每日快照；沒持有的股票取 ${esc(D.lastCloseDate || "最新")} 收盤；沒持有的期權沒有報價（空白）。距限價 =（現價 − 限價）÷ 限價。</div>`;
}
document.addEventListener("change", (e) => {
  if (!e.target.classList.contains("pchk")) return;
  const n = document.querySelectorAll(".pchk:checked").length;
  const b = $("#pDel"); if (b) { b.disabled = !n; b.textContent = `不再追蹤勾選的 ${n} 筆`; }
});
document.addEventListener("click", async (e) => {
  if (e.target.id !== "pDel") return;
  const picked = [...document.querySelectorAll(".pchk:checked")].map((c) => cache.orders[+c.dataset.i]).filter(Boolean);
  if (!picked.length) return;
  e.target.disabled = true; e.target.textContent = "處理中…";
  try {
    for (const o of picked) await journalPost({ action: "removePending", pkey: orderKey(o) });
    cache.removed = null;
    await removedKeys(true);
    render();
  } catch (err) { e.target.disabled = false; e.target.textContent = "失敗了，再試一次"; }
});

// Hunting 與待辦：存在交易紀錄那支 Apps Script 的 PendingRemoved 分頁（key 用 hunt| / todo| 開頭，同 utils/hunting.py）
function parsePrefixed(keys, prefix) {
  const out = [], seen = new Set();
  for (const k of keys || []) {
    if (!k.startsWith(prefix)) continue;
    try {
      const it = JSON.parse(k.slice(prefix.length));
      if (prefix === "hunt|" && seen.has(it.id)) continue;
      seen.add(it.id); it._key = k; out.push(it);
    } catch (e) { /* 壞掉的列略過 */ }
  }
  if (prefix === "hunt|") out.sort((a, b) => (b.added || "").localeCompare(a.added || ""));
  else out.sort((a, b) => (!a.due - !b.due) || (a.due || "").localeCompare(b.due || "") || (a.added || "").localeCompare(b.added || ""));
  return out;
}
const firstPrice = (t) => { const m = String(t || "").replace(/,/g, "").match(/\d+(?:\.\d+)?/); return m ? parseFloat(m[0]) : null; };
async function researchLists() {
  const keys = await removedKeys();
  const hunts = parsePrefixed(keys, "hunt|"), todos = parsePrefixed(keys, "todo|");
  cache.hunts = hunts; cache.todos = todos;
  const hp = heldPrices(), today = todayTaipei();
  const heldOpts = ((D.holdings && D.holdings.positions) || []).filter((p) => p.type === "option").map((p) => p.name);
  const heldStocks = ((D.holdings && D.holdings.positions) || []).filter((p) => p.type !== "option").map((p) => p.symbol).sort();
  return `<div class="sec" style="margin-top:4px"><h2>Hunting（準備下單）· ${hunts.length}</h2></div>
    ${hunts.length ? `<div class="list">${hunts.map((h, i) => {
      // 期權只用持有中的權利金比（拿正股價跟權利金比沒有意義）
      const isOpt = !!h.contract || /期權|Call|Put|買權|賣權|選擇權/i.test(h.instrument || "");
      const lim = firstPrice(h.entry);
      const cur = isOpt ? hp.opt[occToKey(optionSymbol(h.ticker, h.contract))] ?? null : stockNow(h.ticker, hp);
      const dist = lim && cur != null ? (cur - lim) / lim * 100 : null;
      const url = safeUrl(h.url);
      return `<div class="item" style="align-items:flex-start"><div class="grow"><div class="row" style="gap:8px"><span class="sym">${esc(h.ticker)}</span><span class="tiny muted">${esc((h.action || "").slice(0, 4))}${h.instrument ? " · " + esc(h.instrument) : ""}</span></div>
          ${h.contract ? `<div class="tiny mono" style="color:#CFCBC2">${esc(h.contract)}</div>` : ""}
          <div class="tiny">進場 ${esc(h.entry || "-")}${h.target ? " · 目標 " + esc(h.target) : ""}${h.stop ? " · 停損 " + esc(h.stop) : ""}</div>
          <div class="tiny muted">${esc(SITE_SHORT[h.site] || h.site || "")} · ${esc(fmtTaipei(h.published, true))}${url ? ` · <a href="${esc(url)}" target="_blank" rel="noopener">原文</a>` : ""}</div></div>
        <div style="text-align:right"><div class="num" style="font-weight:700">${dist == null ? '<span class="flat">-</span>' : `<span class="${cls(dist)}">${dist > 0 ? "+" : ""}${dist.toFixed(1)}%</span>`}</div><div class="tiny muted">距進場價</div>
          <button class="btn sm" style="margin-top:6px" data-unhunt="${i}">移除</button></div></div>`;
    }).join("")}</div><div class="note">現價：股票用最新收盤（持股用快照）；期權只有持有中的才有報價。進場價取原文第一個數字，下單請以券商即時報價為準。</div>`
      : '<div class="empty small">還沒有。在「日誌」的文章卡片按「加入 Hunting」。</div>'}
    <div class="sec"><h2>待辦 · ${todos.length}</h2></div>
    <div class="card"><input class="inp" id="tdText" placeholder="要做的事，例如：OXY 跌到 8 以下買 Call" style="margin:0">
      <div class="row" style="margin-top:8px;gap:8px;flex-wrap:wrap"><input class="inp" type="date" id="tdDue" style="width:auto;margin:0;padding:8px 10px">
        <select class="inp" id="tdTicker" style="width:auto;flex:1;margin:0;padding:8px 10px;font-size:14px"><option value="">（無相關標的）</option>${heldStocks.map((s) => `<option value="${esc(s)}（正股）">${esc(s)}（正股）</option>`).join("")}${heldOpts.map((n) => `<option value="${esc(n)}（期權）">${esc(n)}（期權）</option>`).join("")}${[...new Set(hunts.map((h) => h.ticker).filter(Boolean))].map((t) => `<option value="${esc(t)}">${esc(t)}（Hunting）</option>`).join("")}</select>
        <button class="btn primary sm" id="tdAdd">新增</button></div></div>
    ${todos.length ? `<div class="list">${todos.map((t, i) => `<div class="item"><div class="grow"><div style="font-size:14px">${esc(t.text)}</div>
        <div class="tiny ${t.due && t.due <= today ? "" : "muted"}" style="${t.due && t.due <= today ? "color:#F5A623;font-weight:700" : ""}">${t.due ? (t.due <= today ? "到期 " : "") + esc(t.due) : "沒有日期"}${t.ticker ? " · " + esc(t.ticker) : ""}</div></div>
        <button class="btn sm" data-untodo="${i}">完成</button></div>`).join("")}</div>` : '<div class="empty small">目前沒有待辦。</div>'}
    <div class="note">Hunting 和待辦跟 Streamlit 版的研究監控日誌共用同一份清單。</div>`;
}
document.addEventListener("click", async (e) => {
  const un = e.target.closest("[data-unhunt],[data-untodo]");
  if (un) {
    const item = un.dataset.unhunt != null ? cache.hunts[+un.dataset.unhunt] : cache.todos[+un.dataset.untodo];
    if (!item) return;
    un.disabled = true; un.textContent = "處理中…";
    try { await journalPost({ action: "restorePending", pkey: item._key }); cache.removed = null; render(); }
    catch (err) { un.disabled = false; un.textContent = "失敗，重試"; }
    return;
  }
  if (e.target.id === "tdAdd") {
    const text = $("#tdText").value.trim();
    if (!text) { $("#tdText").focus(); return; }
    const tk = $("#tdTicker").value;
    const now = new Date();
    const id = now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 17) + String(Math.floor(Math.random() * 1000)).padStart(3, "0");
    // 欄位跟 utils/hunting.py 的 make_todo 一樣
    const item = { id, text, due: $("#tdDue").value || "", ticker: tk.includes("（") || tk.includes(" ") ? tk : tk.toUpperCase(), added: now.toISOString().replace(/\.\d{3}Z$/, "+00:00") };
    e.target.disabled = true; e.target.textContent = "新增中…";
    try { await journalPost({ action: "removePending", pkey: "todo|" + JSON.stringify(item) }); cache.removed = null; render(); }
    catch (err) { e.target.disabled = false; e.target.textContent = "失敗，重試"; }
  }
});

// ── 市場（第二版：資料由 GitHub Actions 每天先算好，見 scripts/build_app_market.py）──────────
const ST_URL = "https://jhihhong-stock-hunter-v2.streamlit.app/";
const MK = {};   // market.json、法人、抄底資料：開到那一頁才抓
async function mkLoad(name) {
  if (MK[name] !== undefined) return MK[name];
  const path = { market: "data/app/market.json", inst: "data/institutional_latest.json", fut: "data/futures_latest.json",
    etf: "data/etf_holdings.json", bus: "data/app/bottom_us.json", btw: "data/app/bottom_tw.json" }[name];
  MK[name] = await fetchJSON(path);
  return MK[name];
}
Object.assign(sub, { market: "quote", heatMk: "us", heatP: 0, rotP: "1 個月", instType: "外資", cmpP: 63, cmpSel: null, botMk: "sp500", botDays: 30, botDrop: 10, botReb: 0 });
function viewMarket() {
  const items = [["quote", "行情"], ["rot", "產業輪動"], ["inst", "法人籌碼"], ["watch", "自選・對比"], ["bottom", "抄底怪物"], ["more", "更多"]];
  const head = seg(items, sub.market, "sub").replace(/data-sub="/g, 'data-sub="market:');
  if (sub.market === "more") return head + marketMore();
  return head + '<div id="mkBody"><div class="loading">載入中…</div></div>';
}
AFTER.market = async () => {
  const want = sub.market;
  if (want === "more") return;
  try {
    const html = await ({ quote: mkQuote, rot: mkRot, inst: mkInst, watch: mkWatch, bottom: mkBottom }[want])();
    if (route() === "market" && sub.market === want && $("#mkBody")) { $("#mkBody").innerHTML = html; if (want === "quote") drawHeat(); if (want === "bottom") drawBottom(); }
  } catch (e) {
    console.error(e);
    if ($("#mkBody")) $("#mkBody").innerHTML = `<div class="err">讀取失敗：${esc(e.message)}</div>`;
  }
};
function mkSeg(items, cur, key) {   // 市場頁裡的小選項（存在 sub[key]）
  return `<div class="seg" style="margin-bottom:10px">${items.map(([v, l]) => `<button class="${String(v) === String(cur) ? "on" : ""}" data-mk="${key}:${esc(v)}">${esc(l)}</button>`).join("")}</div>`;
}
document.addEventListener("click", (e) => {
  const b = e.target.closest("[data-mk]");
  if (!b) return;
  const i = b.dataset.mk.indexOf(":"), k = b.dataset.mk.slice(0, i), v = b.dataset.mk.slice(i + 1);
  sub[k] = /^-?\d+$/.test(v) ? +v : v;
  if (k === "heatMk" || k === "heatP") { $("#heatSeg") && ($("#heatSeg").outerHTML = heatControls()); drawHeat(); return; }
  if (k === "botMk" || k === "botDays") { $("#botCtl") && ($("#botCtl").outerHTML = botControls()); drawBottom(); return; }
  render();
});
const mkStamp = (m) => m && m.generated ? `資料計算時間 ${fmtTaipei(m.generated, true)}（台北）` : "";
function noMarket() { return '<div class="empty">市場資料還沒產生。雲端排程每天台北 07:10 和 16:20 會跑，第一次跑完就會出現。</div>'; }

// 行情：大盤＋熱力圖
async function mkQuote() {
  const m = await mkLoad("market");
  if (!m || !(m.indices || []).length) return noMarket();
  return `<div class="list">${m.indices.map((x) => `<div class="item"><div class="grow"><div style="font-weight:700">${esc(x.name)}</div><div class="tiny muted">${esc(x.date)} · 1 週 ${signed(x.w1, 1, 1)} · 1 月 ${signed(x.m1, 1, 1)}</div></div>
      <div>${sparkline(x.spark, 70, 26)}</div><div style="text-align:right;min-width:86px"><div class="num" style="font-weight:700">${x.last.toLocaleString("en-US", { maximumFractionDigits: 2 })}</div><div class="num small">${signed(x.chg, 2, 1)}</div></div></div>`).join("")}</div>
    <div class="sec"><h2>產業熱力圖</h2></div>${heatControls()}
    <div id="heat" class="heat" role="img" aria-label="產業熱力圖，綠漲紅跌"></div><div id="heatInfo" class="note">點一個方塊看細節。方塊大小＝成交金額，顏色綠漲紅跌。</div>
    <div class="note">${esc(mkStamp(m))}${(m.errors || []).length ? "　部分資料沒抓到：" + esc(m.errors.join("；")) : ""}</div>`;
}
function heatControls() {
  return `<div id="heatSeg">${mkSeg([["us", "美股 S&P 500"], ["tw", "台股上市櫃"]], sub.heatMk, "heatMk")}${mkSeg([[0, "1 日"], [1, "1 週"], [2, "1 個月"], [3, "3 個月"]], sub.heatP, "heatP")}</div>`;
}
function squarify(items, x, y, w, h) {   // items: [{v, ...}]，依面積比例切成長方形（squarified treemap）
  const total = items.reduce((s, it) => s + it.v, 0);
  const out = [];
  if (!total || w <= 0 || h <= 0) return out;
  let rest = items.slice().sort((a, b) => b.v - a.v).map((it) => ({ ...it, a: it.v / total * w * h }));
  while (rest.length) {
    const short = Math.min(w, h);
    let row = [rest[0]], worst = Infinity;
    for (let i = 1; i <= rest.length; i++) {
      const cand = rest.slice(0, i), s = cand.reduce((t, r) => t + r.a, 0);
      const mx = Math.max(...cand.map((r) => r.a)), mn = Math.min(...cand.map((r) => r.a));
      const wr = Math.max(short * short * mx / (s * s), (s * s) / (short * short * mn));
      if (wr > worst) break;
      worst = wr; row = cand;
    }
    const s = row.reduce((t, r) => t + r.a, 0);
    if (w >= h) {   // 直向一欄
      const cw = s / h; let cy = y;
      row.forEach((r) => { const rh = r.a / cw; out.push({ ...r, x, y: cy, w: cw, h: rh }); cy += rh; });
      x += cw; w -= cw;
    } else {
      const rh = s / w; let cx = x;
      row.forEach((r) => { const rw = r.a / rh; out.push({ ...r, x: cx, y, w: rw, h: rh }); cx += rw; });
      y += rh; h -= rh;
    }
    rest = rest.slice(row.length);
  }
  return out;
}
function heatColor(v, cap) {
  if (v == null) return "#2A2A30";
  const t = Math.min(1, Math.abs(v) / cap);
  return v >= 0 ? `rgba(46,160,90,${0.18 + t * 0.77})` : `rgba(229,57,53,${0.18 + t * 0.77})`;
}
function drawHeat() {
  const box = $("#heat"), m = MK.market;
  if (!box || !m) return;
  const rows = (sub.heatMk === "tw" ? m.heat_tw : m.heat_us) || [];
  if (!rows.length) { box.innerHTML = '<div class="empty">這個市場還沒有資料。</div>'; return; }
  const col = 5 + sub.heatP, cap = [3, 6, 12, 25][sub.heatP];
  const W = box.clientWidth || 360, H = Math.round(Math.min(620, Math.max(420, W * 1.25)));
  box.style.height = H + "px";
  const groups = {};
  rows.forEach((r) => { (groups[r[2]] = groups[r[2]] || []).push(r); });
  const secs = squarify(Object.entries(groups).map(([k, rs]) => ({ k, rs, v: rs.reduce((s, r) => s + (r[3] || 0), 0) })), 0, 0, W, H);
  let html = "";
  for (const s of secs) {
    const lab = s.h > 34 && s.w > 40 ? 14 : 0;
    html += `<div class="hsec" style="left:${s.x}px;top:${s.y}px;width:${s.w}px;height:${s.h}px">${lab ? `<div class="hlab">${esc(s.k)}</div>` : ""}</div>`;
    const tiles = squarify(s.rs.map((r) => ({ r, v: r[3] || 0 })), s.x + 1, s.y + lab + 1, s.w - 2, s.h - lab - 2);
    for (const t of tiles) {
      const v = t.r[col], big = t.w > 44 && t.h > 30;
      const name = sub.heatMk === "tw" ? t.r[1].split(" ").slice(1).join(" ") || t.r[0] : t.r[0];
      html += `<button class="htile" data-ht="${esc(t.r[0])}" style="left:${t.x}px;top:${t.y}px;width:${Math.max(0, t.w - 1)}px;height:${Math.max(0, t.h - 1)}px;background:${heatColor(v, cap)}" aria-label="${esc(t.r[1])} ${v == null ? "" : v.toFixed(2) + "%"}">${big ? `<span>${esc(name)}</span><span>${v == null ? "" : (v > 0 ? "+" : "") + v.toFixed(1) + "%"}</span>` : ""}</button>`;
    }
  }
  box.innerHTML = html;
}
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-ht]");
  if (!t || !MK.market) return;
  const rows = sub.heatMk === "tw" ? MK.market.heat_tw : MK.market.heat_us;
  const r = rows.find((x) => x[0] === t.dataset.ht);
  if (!r) return;
  $("#heatInfo").innerHTML = `<b>${esc(r[1])}</b>（${esc(r[0])}，${esc(r[2])}）收盤 ${fmtG(r[4])}　1 日 ${signed(r[5], 2, 1)}　1 週 ${signed(r[6], 1, 1)}　1 月 ${signed(r[7], 1, 1)}　3 月 ${signed(r[8], 1, 1)}`;
});
window.addEventListener("resize", () => { if (route() === "market" && sub.market === "quote") drawHeat(); });

// 產業輪動：同 pages/7_產業輪動.py
async function mkRot() {
  const [m, etf] = await Promise.all([mkLoad("market"), mkLoad("etf")]);
  if (!m || !(m.sectors || []).length) return noMarket();
  const p = sub.rotP;
  const list = m.sectors.slice().sort((a, b) => (b.ret[p] ?? -1e9) - (a.ret[p] ?? -1e9));
  const mx = Math.max(1, ...list.map((s) => Math.abs(s.ret[p] || 0)));
  const held = new Set(((D.holdings && D.holdings.positions) || []).map((x) => x.symbol));
  const pick = sub.rotEtf;
  const hold = pick && etf && etf.holdings ? etf.holdings[pick] || [] : [];
  return `${mkSeg(["1 週", "1 個月", "3 個月", "6 個月", "1 年"].map((x) => [x, x]), p, "rotP")}
    <div class="card">${list.map((s) => { const v = s.ret[p]; const wpc = Math.abs(v || 0) / mx * 50;
      return `<button class="rotrow" data-mk="rotEtf:${esc(s.etf)}" aria-label="${esc(s.name)} ${v == null ? "" : v.toFixed(2) + "%"}"><span class="rn">${esc(s.name)}<i class="tiny muted"> ${esc(s.etf)}</i></span>
        <span class="rb"><span style="${v >= 0 ? `left:50%;width:${wpc}%;background:var(--up)` : `left:${50 - wpc}%;width:${wpc}%;background:var(--down)`}"></span></span><span class="rv num">${signed(v, 1, 1)}</span></button>`; }).join("")}</div>
    ${pick ? `<div class="sec"><h2>${esc((m.sectors.find((s) => s.etf === pick) || {}).name || "")}（${esc(pick)}）成分股</h2><button class="link small" data-mk="rotEtf:">收起</button></div>
      ${hold.length ? `<div class="list">${hold.slice(0, 15).map((h) => `<div class="item"><span class="sym" style="width:64px;font-size:14px">${esc(h["代號"])}</span><span class="grow small">${esc(h["名稱"])}${held.has(h["代號"]) ? ' <span class="b b-new">我有持股</span>' : ""}</span><span class="num small">${(+h["權重"]).toFixed(1)}%</span></div>`).join("")}</div>`
        : '<div class="empty small">這檔 ETF 還沒有成分股資料。</div>'}` : '<div class="note">點一個產業看 ETF 前幾大成分股，跟你的持股重疊的會標出來。</div>'}
    <div class="note">${esc(mkStamp(m))}　區間報酬 = 往前 5／21／63／126／252 個交易日。</div>`;
}

// 法人籌碼：直接讀 data/institutional_latest.json、data/futures_latest.json（同 pages/5_法人籌碼.py）
async function mkInst() {
  const [inst, fut] = await Promise.all([mkLoad("inst"), mkLoad("fut")]);
  if (!inst || !(inst.records || []).length) return '<div class="empty">還沒有法人資料。</div>';
  const k = sub.instType, col = { 外資: "外資", 投信: "投信", 自營商: "自營商(自行)" }[k];
  const rs = inst.records.filter((r) => typeof r[col] === "number");
  const buy = rs.slice().sort((a, b) => b[col] - a[col]).slice(0, 20), sell = rs.slice().sort((a, b) => a[col] - b[col]).slice(0, 20);
  const lots = (v) => `${v > 0 ? "+" : ""}${nf0.format(Math.round(v / 1000))} 張`;
  const listOf = (arr) => `<div class="list">${arr.map((r, i) => `<div class="item" style="padding:9px 14px"><span class="tiny muted" style="width:18px">${i + 1}</span><span class="grow small">${esc(r["代號"])} ${esc(String(r["名稱"]).trim())}</span><span class="num small ${cls(r[col])}" style="font-weight:700">${lots(r[col])}</span></div>`).join("")}</div>`;
  return `${fut ? `<div class="card"><div class="small muted">外資台指期（TX）未平倉 · ${esc(fut.date)}</div>
      <div class="kv" style="margin-top:6px"><div><div class="l">淨多空未平倉</div><div class="v num ${cls(fut["外資淨多空未平倉口數"])}">${(fut["外資淨多空未平倉口數"] > 0 ? "+" : "") + nf0.format(fut["外資淨多空未平倉口數"])} 口</div></div>
      <div><div class="l">今日淨交易</div><div class="v num ${cls(fut["外資淨多空交易口數"])}">${(fut["外資淨多空交易口數"] > 0 ? "+" : "") + nf0.format(fut["外資淨多空交易口數"])} 口</div></div>
      <div><div class="l">多／空未平倉</div><div class="v num small">${nf0.format(fut["多方未平倉口數"])}／${nf0.format(fut["空方未平倉口數"])}</div></div></div></div>` : ""}
    ${mkSeg([["外資", "外資"], ["投信", "投信"], ["自營商", "自營商"]], k, "instType")}
    <div class="sec" style="margin-top:4px"><h2>${k}買超前 20</h2></div>${listOf(buy)}
    <div class="sec"><h2>${k}賣超前 20</h2></div>${listOf(sell)}
    <div class="note">資料日期 ${esc(inst.date)}，台股上市，每天 17:30 由雲端自動更新。自營商只算自行買賣（不含避險）。</div>`;
}

// 自選股＋個股對比：自選股清單＋目前持股的一年收盤（基準：S&P 500、Nasdaq）
async function mkWatch() {
  const m = await mkLoad("market");
  const w = m && m.watch;
  if (!w || !w.dates || !w.dates.length) return noMarket();
  const ser = w.series, n = w.dates.length;
  const ret = (s, o) => { const a = ser[s]; if (!a) return null; let i = n - 1; while (i >= 0 && a[i] == null) i--; let j = i - o; while (j > 0 && a[j] == null) j--; return i > 0 && j >= 0 && a[j] ? (a[i] / a[j] - 1) * 100 : null; };
  const last = (s) => { const a = ser[s] || []; for (let i = a.length - 1; i >= 0; i--) if (a[i] != null) return a[i]; return null; };
  const syms = Object.keys(ser).filter((s) => !s.startsWith("^"));
  if (!sub.cmpSel) sub.cmpSel = (w.watchlist || []).filter((s) => ser[s]).slice(0, 3);
  const heldSet = new Set(w.held || []), watchSet = new Set(w.watchlist || []);
  const rows = syms.map((s) => ({ s, last: last(s), d1: ret(s, 1), w1: ret(s, 5), m1: ret(s, 21), m3: ret(s, 63), y1: ret(s, n - 1) }))
    .sort((a, b) => (b.m1 ?? -1e9) - (a.m1 ?? -1e9));
  return `<div class="sec" style="margin-top:4px"><h2>走勢對比</h2><span class="tiny muted">起點 = 100</span></div>
    ${mkSeg([[21, "1 個月"], [63, "3 個月"], [126, "6 個月"], [n - 1, "1 年"]], sub.cmpP, "cmpP")}
    <div class="card" style="padding:10px">${cmpChart(w, sub.cmpP)}</div>
    <div class="note">勾選下面的代號加入對比（最多 6 檔）。灰色虛線是 S&P 500、Nasdaq。</div>
    <div class="list">${rows.map((r) => `<label class="item" style="cursor:pointer"><input type="checkbox" class="cmpchk" value="${esc(r.s)}" ${sub.cmpSel.includes(r.s) ? "checked" : ""} style="width:20px;height:20px;accent-color:var(--gold)">
      <div class="grow"><div class="row" style="gap:6px"><span class="sym" style="font-size:15px">${esc(r.s)}</span>${heldSet.has(r.s) ? '<span class="b b-na">持股</span>' : ""}${watchSet.has(r.s) ? '<span class="b b-na">自選</span>' : ""}</div>
        <div class="tiny muted num">1 週 ${signed(r.w1, 1, 1)}　1 月 ${signed(r.m1, 1, 1)}　3 月 ${signed(r.m3, 1, 1)}　1 年 ${signed(r.y1, 1, 1)}</div></div>
      <div style="text-align:right"><div class="num" style="font-weight:700">${fmtG(r.last)}</div><div class="num small">${signed(r.d1, 2, 1)}</div></div></label>`).join("")}</div>
    <div class="note">${esc(mkStamp(m))}　要新增或刪除自選股，在 <a href="${ST_URL}${encodeURI("自選股清單")}" target="_blank" rel="noopener">Streamlit 的自選股清單</a>改，隔天這裡就會更新。查清單以外的代號用 <a href="${ST_URL}${encodeURI("個股對比")}" target="_blank" rel="noopener">個股對比</a>。</div>`;
}
const CMP_COLORS = ["#F2C230", "#5AA9FF", "#B27AFF", "#34D3C0", "#F472B6", "#FF8A3D"];
function cmpChart(w, offset) {
  const n = w.dates.length, start = Math.max(0, n - 1 - offset);
  const lines = [...sub.cmpSel.map((s, i) => [s, CMP_COLORS[i % 6], false]), ["^GSPC", "#8A867D", true], ["^IXIC", "#6E6A62", true]].filter(([s]) => w.series[s]);
  const W = 340, H = 200, pad = 6;
  const norm = lines.map(([s, c, dash]) => {
    const a = w.series[s].slice(start);
    const b = a.find((v) => v != null);
    return [s, c, dash, a.map((v) => (v == null || !b ? null : v / b * 100))];
  });
  const all = norm.flatMap((x) => x[3]).filter((v) => v != null);
  if (!all.length) return '<div class="muted small">沒有資料</div>';
  const lo = Math.min(...all, 100), hi = Math.max(...all, 100), span = hi - lo || 1, len = n - start;
  const X = (i) => pad + i * (W - 2 * pad) / Math.max(1, len - 1), Y = (v) => H - pad - (v - lo) / span * (H - 2 * pad);
  const paths = norm.map(([s, c, dash, a]) => {
    let d = "", pen = false;
    a.forEach((v, i) => { if (v == null) { pen = false; return; } d += (pen ? "L" : "M") + X(i).toFixed(1) + "," + Y(v).toFixed(1); pen = true; });
    return `<path d="${d}" fill="none" stroke="${c}" stroke-width="${dash ? 1.3 : 2}" ${dash ? 'stroke-dasharray="4 3"' : ""}/>`;
  }).join("");
  const legend = norm.map(([s, c, , a]) => { const v = [...a].reverse().find((x) => x != null); return `<span><i style="background:${c}"></i>${esc(s.replace("^GSPC", "S&P 500").replace("^IXIC", "Nasdaq"))} ${v == null ? "" : `<span class="${cls(v - 100)}">${v >= 100 ? "+" : ""}${(v - 100).toFixed(1)}%</span>`}</span>`; }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="走勢對比圖"><line x1="0" x2="${W}" y1="${Y(100).toFixed(1)}" y2="${Y(100).toFixed(1)}" stroke="#3A3A40" stroke-width="1"/>${paths}</svg>
    <div class="legend" style="margin-top:6px">${legend}</div><div class="tiny muted" style="display:flex;justify-content:space-between"><span>${esc(w.dates[start])}</span><span>${esc(w.dates[n - 1])}</span></div>`;
}
document.addEventListener("change", (e) => {
  if (!e.target.classList.contains("cmpchk")) return;
  const s = e.target.value;
  if (e.target.checked) { if (sub.cmpSel.length >= 6) { e.target.checked = false; return; } sub.cmpSel.push(s); }
  else sub.cmpSel = sub.cmpSel.filter((x) => x !== s);
  const card = e.target.closest("#mkBody").querySelector(".card");
  if (card && MK.market) card.innerHTML = cmpChart(MK.market.watch, sub.cmpP);
});

// 抄底怪物：同 1_抄底怪物.py 的技術面篩選（期間高點到現在的跌幅、谷底反彈）。Rule of 30 基本面要即時抓財報，還在 Streamlit。
async function mkBottom() {
  const isTw = sub.botMk.startsWith("tw");
  const [m, b] = await Promise.all([mkLoad("market"), mkLoad(isTw ? "btw" : "bus")]);
  if (!b || !Object.keys(b.rows || {}).length) return noMarket();
  return `${botControls()}<div id="botList"></div>
    <div class="note">資料 ${esc(b.date || "-")} 收盤。跌幅 = 區間最高收盤到最新收盤，反彈 = 區間最低收盤到最新收盤。這裡只做技術面；要加 Rule of 30（營收年增＋淨利率 &gt; 30%）的基本面篩選，用 <a href="${ST_URL}" target="_blank" rel="noopener">Streamlit 的抄底怪物</a>。</div>`;
}
function botControls() {
  return `<div id="botCtl">${mkSeg([["sp500", "S&P 500"], ["ndx", "Nasdaq 100"], ["us", "全美"], ["twse", "台灣上市"], ["tpex", "台灣上櫃"], ["twall", "台灣全部"]], sub.botMk, "botMk")}
    ${mkSeg([5, 15, 30, 60, 90, 180].map((d) => [d, d + " 天"]), sub.botDays, "botDays")}
    <div class="row" style="gap:10px;margin-bottom:8px"><label class="field" style="margin:0;flex:1">最少跌幅 %<input id="botDrop" type="number" inputmode="numeric" min="0" max="90" value="${sub.botDrop}"></label>
      <label class="field" style="margin:0;flex:1">最少反彈 %<input id="botReb" type="number" inputmode="numeric" min="0" max="90" value="${sub.botReb}"></label></div></div>`;
}
async function drawBottom() {
  const box = $("#botList");
  if (!box) return;
  const isTw = sub.botMk.startsWith("tw");
  const [m, b] = await Promise.all([mkLoad("market"), mkLoad(isTw ? "btw" : "bus")]);
  if (!b || !b.rows) { box.innerHTML = noMarket(); return; }
  const wi = (b.windows || []).indexOf(sub.botDays);
  if (wi < 0) { box.innerHTML = '<div class="empty">沒有這個天數的資料。</div>'; return; }
  let syms = Object.keys(b.rows);
  if (sub.botMk === "sp500") { const s = new Set((m && m.sp500) || []); syms = syms.filter((x) => s.has(x)); }
  else if (sub.botMk === "ndx") { const s = new Set((m && m.ndx) || []); syms = syms.filter((x) => s.has(x)); }
  else if (sub.botMk === "twse") syms = syms.filter((x) => (b.market || {})[x] === "上市");
  else if (sub.botMk === "tpex") syms = syms.filter((x) => (b.market || {})[x] === "上櫃");
  const res = [];
  for (const s of syms) {
    const r = b.rows[s], last = r[0], hi = r[1 + wi * 2], lo = r[2 + wi * 2];
    if (!last || !hi || !lo) continue;
    const drop = (last - hi) / hi * 100, reb = (last - lo) / lo * 100;
    if (drop > -sub.botDrop || reb < sub.botReb) continue;
    res.push({ s, last, drop, reb });
  }
  res.sort((a, c) => a.drop - c.drop);
  if ((sub.botMk === "sp500" || sub.botMk === "ndx") && !syms.length) { box.innerHTML = '<div class="empty">成分股名單還沒產生，等雲端排程跑完。</div>'; return; }
  const held = new Set(((D.holdings && D.holdings.positions) || []).map((x) => x.symbol));
  box.innerHTML = `<div class="note">掃描 ${nf0.format(syms.length)} 檔，符合 ${nf0.format(res.length)} 檔${res.length > 200 ? "（只列跌最深的 200 檔）" : ""}</div>
    ${res.length ? `<div class="list">${res.slice(0, 200).map((x, i) => `<div class="item" style="padding:9px 14px"><span class="tiny muted" style="width:22px">${i + 1}</span>
      <div class="grow"><div class="row" style="gap:6px"><span class="sym" style="font-size:14px">${esc(isTw ? (b.names[x.s] || x.s) : x.s)}</span>${held.has(x.s) ? '<span class="b b-na">持股</span>' : ""}</div>${isTw ? "" : `<div class="tiny muted">${esc((b.names || {})[x.s] || "")}</div>`}</div>
      <div style="text-align:right"><div class="num small"><span class="down" style="font-weight:700">${x.drop.toFixed(1)}%</span>　反彈 ${x.reb.toFixed(1)}%</div><div class="tiny muted num">${fmtG(x.last)}</div></div></div>`).join("")}</div>` : '<div class="empty">沒有股票符合條件，可以放寬跌幅或縮短天數。</div>'}`;
}
document.addEventListener("input", (e) => {
  if (e.target.id !== "botDrop" && e.target.id !== "botReb") return;
  const v = Math.max(0, Math.min(90, +e.target.value || 0));
  if (e.target.id === "botDrop") sub.botDrop = v; else sub.botReb = v;
  clearTimeout(drawBottom._t); drawBottom._t = setTimeout(drawBottom, 250);
});

function marketMore() {
  const links = [["每日行情（可放大看個股）", "每日行情"], ["自選股清單（新增、刪除）", "自選股清單"], ["個股對比（任意代號）", "個股對比"], ["抄底怪物（含 Rule of 30）", ""], ["尋找職缺", "尋找職缺"]];
  return `<div class="note">這些功能需要即時查 Yahoo 或寫入資料，還是在 Streamlit 網站做。</div>
    <div class="list">${links.map(([label, path]) => `<a class="item" style="color:inherit" href="${ST_URL}${encodeURI(path)}" target="_blank" rel="noopener"><span class="grow">${label}</span><span style="color:var(--gold)">›</span></a>`).join("")}</div>`;
}

// ── 設定 ──────────────────────────────────────────────────
function viewSettings() {
  const c = getCfg();
  const mask = (v) => (v ? "已設定（…" + esc(v.slice(-4)) + "）" : "還沒設定");
  return `<div class="card settings-help small">研究監控日誌、Hunting、待辦和交易紀錄的資料在你的私人 Google Drive／Sheet，要靠 Apps Script 的網址和金鑰讀取。這些只會存在這支手機的瀏覽器裡，不會上傳到 GitHub。
      <ol><li>電腦打開 Streamlit Cloud → 你的 app → Settings → Secrets。</li><li>整段複製，傳到手機（例如用 LINE 的 Keep 或備忘錄）。</li><li>貼到下面的框，按「儲存」。只會留下 RESEARCH_API_URL、RESEARCH_API_KEY、JOURNAL_API_URL、JOURNAL_API_KEY 這 4 項，密碼和其他設定一律不存。</li></ol></div>
    <textarea class="inp" id="secText" placeholder='RESEARCH_API_URL = "https://script.google.com/…"&#10;RESEARCH_API_KEY = "…"&#10;JOURNAL_API_URL = "https://script.google.com/…"&#10;JOURNAL_API_KEY = "…"'></textarea>
    <div class="row" style="margin-top:10px;gap:8px"><button class="btn primary" id="secSave">儲存</button><button class="btn" id="secClear">清除這支手機的金鑰</button></div>
    <div id="secMsg" class="note"></div>
    <div class="list" style="margin-top:12px">${CFG_NAMES.map((k) => `<div class="item"><span class="grow mono small">${k}</span><span class="small ${c[k] ? "" : "muted"}">${mask(c[k])}</span></div>`).join("")}</div>
    <div class="sec"><h2>加到主畫面</h2></div>
    <div class="card small">iPhone：用 Safari 打開這頁 → 下方「分享」→「加入主畫面」。Android：Chrome 右上「⋮」→「加到主畫面」或「安裝應用程式」。</div>
    <div class="note">資料來源跟 Streamlit 網站相同：每日快照台北 13:30、交易系統與選股掃描由 GitHub Actions 每天計算。這支手機的瀏覽器只要清除網站資料，金鑰就會一起清掉。</div>`;
}
document.addEventListener("click", async (e) => {
  if (e.target.id === "secSave") {
    const got = parseSecrets($("#secText").value);
    if (!Object.keys(got).length) { $("#secMsg").innerHTML = '<span style="color:#FFB3B3">沒有讀到任何一項，請確認貼的是 Streamlit 的 Secrets 內容。</span>'; return; }
    setCfg({ ...getCfg(), ...got });
    Object.keys(cache).forEach((k) => delete cache[k]);
    $("#secMsg").textContent = "檢查中…";
    const msgs = [];
    if (hasResearch()) { try { await researchDates(); msgs.push("研究監控日誌：連線成功"); } catch (err) { msgs.push("研究監控日誌：" + err.message); } }
    if (hasJournal()) { try { await removedKeys(true); msgs.push("交易紀錄／Hunting：連線成功"); } catch (err) { msgs.push("交易紀錄／Hunting：" + err.message); } }
    render();
    setTimeout(() => { if ($("#secMsg")) $("#secMsg").textContent = `已儲存 ${Object.keys(got).length} 項。` + msgs.join("；"); }, 0);
  }
  if (e.target.id === "secClear") {
    localStorage.removeItem(CFG_KEY);
    Object.keys(cache).forEach((k) => delete cache[k]);
    render();
  }
});

// ── 啟動 ──────────────────────────────────────────────────
$("#settingsBtn").addEventListener("click", () => { location.hash = "#settings"; });
$("#refreshBtn").addEventListener("click", async () => {
  Object.keys(cache).forEach((k) => delete cache[k]);
  Object.keys(MK).forEach((k) => delete MK[k]);
  D._picks = null;
  $("#refreshBtn").style.opacity = ".4";
  await loadAll();
  $("#refreshBtn").style.opacity = "";
  setStamp();
  render();
});
document.addEventListener("click", (e) => {   // 總覽卡片的「data-sub + href」：先切子分頁再換頁
  const a = e.target.closest("a[href][data-sub]");
  if (a) { const [t, k] = a.dataset.sub.split(":"); sub[t] = k; }
}, true);
window.addEventListener("hashchange", () => { render(); window.scrollTo(0, 0); });
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
render();
loadAll().then(() => { setStamp(); render(); });

import hmac
import html
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd
import requests
import streamlit as st
import yfinance as yf

st.set_page_config(page_title="研究監控日誌 - 阿紘的股票儀表板", page_icon="📰", layout="wide")
from utils.styles import load_css
load_css()
import importlib
from utils import pending_orders as po
from utils import hunting as hunt
from utils import job_board as jobs
importlib.reload(po)
importlib.reload(hunt)
importlib.reload(jobs)   # Streamlit Cloud 部署後舊模組會留在快取裡，缺新函式就 AttributeError（同交易系統頁的做法）
st.title("📰 研究監控日誌")

# 付費電子報內容只存在阿紘的私人 Google Drive 資料夾，這個 app 的 repo 是公開的，所以：
#   1. 資料由伺服器透過 Apps Script 中繼 API（scripts/research_log_relay.gs）帶金鑰讀取，
#      網址跟金鑰都只放在 Streamlit secrets，不會出現在公開 repo 或網頁原始碼裡。
#   2. 沒輸入密碼前完全不讀資料，瀏覽器拿不到任何內容。
# Cowork 的每小時監控排程（台北 21:30～03:30）每跑一次就在 Drive 資料夾新增一個小檔案
# （這次的執行紀錄＋這次新抓到的文章），同一天的多個檔案在這裡合併。
API_URL = st.secrets.get("RESEARCH_API_URL", "")
API_KEY = st.secrets.get("RESEARCH_API_KEY", "")
PASSWORD = st.secrets.get("RESEARCH_PASSWORD", "")
TAIPEI = timezone(timedelta(hours=8))

SITE_LABEL = {"paradigm": "PARADIGM PRESS", "oxford": "THE OXFORD CLUB", "banyan": "BANYAN HILL"}
WEEKDAY = ["週一", "週二", "週三", "週四", "週五", "週六", "週日"]


# ── 密碼鎖 ──────────────────────────────────────────────
if not (PASSWORD and API_URL and API_KEY):
    missing = [k for k, v in (("RESEARCH_PASSWORD", PASSWORD), ("RESEARCH_API_URL", API_URL), ("RESEARCH_API_KEY", API_KEY)) if not v]
    try:
        seen = list(st.secrets.keys())
    except Exception:
        seen = []
    # 只列設定「名稱」方便排查（例如被寫到某個 [區段] 底下），不顯示任何值。
    st.warning(
        f"尚未設定：{'、'.join(missing)}（Streamlit Cloud → Settings → Secrets）。\n\n"
        f"目前讀得到的最上層設定名稱：{'、'.join(seen) or '（無）'}"
    )
    st.stop()

if not st.session_state.get("research_unlocked"):
    with st.form("research_login"):
        pw = st.text_input("這頁包含付費電子報內容，請輸入密碼", type="password")
        if st.form_submit_button("解鎖"):
            if hmac.compare_digest(pw, PASSWORD):
                st.session_state["research_unlocked"] = True
                st.rerun()
            else:
                st.error("密碼錯誤")
    st.stop()


from utils.research_log import (
    OCC_RE,
    build_rows,
    is_buy,
    is_exit,
    is_listed,
    list_dates,
    load_days,
    option_symbol,
)


# ── 畫面 ────────────────────────────────────────────────
st.markdown("""
<style>
.rl-day { margin: 0.4rem 0 1.6rem; }
.rl-dayhead { display:flex; justify-content:space-between; align-items:baseline; gap:12px; margin-bottom:6px; }
.rl-daytitle { font-weight:700; font-size:1.02rem; }
.rl-daycount { color:rgba(250,250,250,0.55); font-size:0.82rem; }
.rl-dots { display:flex; gap:3px; flex-wrap:wrap; margin-bottom:10px; }
.rl-dot { width:10px; height:10px; border-radius:2px; background:#3a3f4a; }
.rl-dot.ok { background:#2fbf6a; } .rl-dot.fail { background:#ff5c5c; } .rl-dot.partial { background:#d9a24b; }
.rl-card { background:rgba(255,255,255,0.04); border:1px solid rgba(255,255,255,0.09); border-radius:10px; padding:12px 14px; margin-bottom:10px; }
.rl-top { display:flex; align-items:center; gap:8px; margin-bottom:8px; flex-wrap:wrap; }
.rl-site { font-size:0.68rem; font-weight:700; letter-spacing:0.05em; padding:2px 8px; border-radius:20px; border:1px solid rgba(255,255,255,0.15); color:#f0c37e; }
.rl-time { margin-left:auto; font-size:0.72rem; color:rgba(250,250,250,0.45); font-family:monospace; }
.rl-trade { display:flex; align-items:center; gap:10px; row-gap:6px; flex-wrap:wrap; border-radius:9px; padding:9px 12px; margin-bottom:9px; }
.rl-trade.buy { background:rgba(47,191,106,0.12); border:1.5px solid #2fbf6a; }
.rl-trade.sell { background:rgba(217,162,75,0.10); border:1.5px solid #d9a24b; }
.rl-trade.stop { background:rgba(255,92,92,0.12); border:1.5px solid #ff5c5c; }
.rl-ticker { font-family:monospace; font-weight:700; font-size:1.25rem; }
.rl-trade.buy .rl-ticker { color:#5fd48c; } .rl-trade.sell .rl-ticker { color:#f0c37e; } .rl-trade.stop .rl-ticker { color:#ff8a8a; }
.rl-price { font-family:monospace; font-size:0.74rem; color:rgba(250,250,250,0.6); }
.rl-action { font-size:0.74rem; font-weight:600; padding:2px 9px; border-radius:20px; border:1px solid rgba(255,255,255,0.15); }
.rl-entry { margin-left:auto; text-align:right; }
.rl-entry .lbl { display:block; font-size:0.62rem; color:rgba(250,250,250,0.55); }
.rl-entry .val { font-family:monospace; font-weight:700; font-size:1.02rem; }
.rl-contract { flex-basis:100%; font-family:monospace; font-size:0.74rem; color:rgba(250,250,250,0.7); }
.rl-card h4 { margin:0 0 4px; font-size:1rem; }
.rl-card h4 a { color:#fafafa; text-decoration:none; } .rl-card h4 a:hover { text-decoration:underline; }
.rl-summary { color:rgba(250,250,250,0.7); font-size:0.87rem; margin:0 0 8px; }
.rl-chips { display:flex; gap:6px; flex-wrap:wrap; }
.rl-chip { font-family:monospace; font-size:0.74rem; padding:3px 8px; border-radius:6px; background:rgba(255,255,255,0.05); border:1px solid rgba(255,255,255,0.1); }
.rl-chip b { color:#f0c37e; }
.rl-more { margin-top:6px; }
.rl-more summary { cursor:pointer; font-size:0.78rem; color:rgba(250,250,250,0.5); list-style:none; }
.rl-more summary::-webkit-details-marker { display:none; }
.rl-more summary::before { content:"▸ "; }
.rl-more[open] summary::before { content:"▾ "; }
.rl-more .rl-summary { margin:6px 0 0; }
.rl-fail { font-size:0.78rem; color:#ff8a8a; background:rgba(255,92,92,0.1); border-radius:6px; padding:5px 10px; display:inline-block; }
</style>
""", unsafe_allow_html=True)


def esc(v) -> str:
    return html.escape("" if v is None else str(v))


def fmt_taipei(iso: str | None) -> str:
    if not iso:
        return ""
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(TAIPEI).strftime("%H:%M") + " 台北"
    except ValueError:
        return iso


def day_title(date_str: str) -> str:
    d = datetime.strptime(date_str, "%Y-%m-%d")
    return f"{d.year}年{d.month}月{d.day}日（{WEEKDAY[d.weekday()]}）"


def run_cls(run: dict) -> str:
    results = run.get("results") or []
    ok = sum(1 for r in results if r.get("ok"))
    return "" if not results else "ok" if ok == len(results) else "fail" if ok == 0 else "partial"


def trade_box(e: dict | None) -> str:
    if not e or not e.get("ticker"):
        return ""
    action = e.get("action") or ""
    cls = "buy" if "買進" in action else "stop" if "停損" in action else "sell"
    price = f'<span class="rl-price">監控查到的現價（來源未驗證，可能非即時） <b>{esc(e["currentPrice"])}</b>（{esc(fmt_taipei(e.get("priceAsOfUtc")))}）</span>' if e.get("currentPrice") else ""
    act = f'<span class="rl-action">{esc(action)}{" · " + esc(e["instrument"]) if e.get("instrument") else ""}</span>' if action else ""
    entry = f'<span class="rl-entry"><span class="lbl">{"進場價" if cls == "buy" else "出場價"}</span><span class="val">{esc(e["entry"])}</span></span>' if e.get("entry") else ""
    contract = f'<span class="rl-contract">{esc(e["contract"])}</span>' if e.get("contract") else ""
    return f'<div class="rl-trade {cls}"><div><div class="rl-ticker">{esc(e["ticker"])}</div>{price}</div>{act}{entry}{contract}</div>'


def chips(e: dict | None) -> str:
    """卡片上只留目標價、停損這種數字；長的補充說明（note）收進「摘要」裡。"""
    if not e:
        return ""
    out = [f'<span class="rl-chip">{label} <b>{esc(e[k])}</b></span>' for k, label in (("exit", "出場"), ("target", "目標價"), ("stop", "停損")) if e.get(k)]
    return f'<div class="rl-chips">{"".join(out)}</div>' if out else ""


def article_card(a: dict) -> str:
    """一眼看：網站、時間、交易重點框、標題、目標價／停損。完整摘要和補充說明預設收起，點「摘要」才展開。"""
    title = f'<a href="{esc(a["url"])}" target="_blank" rel="noopener">{esc(a.get("title"))}</a>' if a.get("url") else esc(a.get("title"))
    note = (a.get("entryExit") or {}).get("note")
    more = "".join(f'<p class="rl-summary">{esc(x)}</p>' for x in (a.get("summary"), note and f"補充：{note}") if x)
    details = f'<details class="rl-more"><summary>摘要</summary>{more}</details>' if more else ""
    return (
        f'<div class="rl-card"><div class="rl-top"><span class="rl-site">{esc(SITE_LABEL.get(a.get("site"), a.get("site")))}</span>'
        f'<span class="rl-time">{esc(fmt_taipei(a.get("publishedAtUtc")))}</span></div>'
        f'{trade_box(a.get("entryExit"))}<h4>{title}</h4>{chips(a.get("entryExit"))}{details}</div>'
    )


def render_day(day: dict) -> None:
    runs = sorted(day.get("runs") or [], key=lambda r: r.get("ranAtUtc") or "")
    articles = sorted(day.get("articles") or [], key=lambda a: a.get("publishedAtUtc") or "", reverse=True)
    dots = "".join(f'<span class="rl-dot {run_cls(r)}" title="{esc(fmt_taipei(r.get("ranAtUtc")))}"></span>' for r in runs)
    fails = sorted({f'{SITE_LABEL.get(x.get("site"), x.get("site"))}：{x["error"]}' for r in runs for x in (r.get("results") or []) if not x.get("ok") and x.get("error")})
    fail_html = f'<div class="rl-fail">檢查失敗：{"；".join(esc(f) for f in fails)}</div>' if fails else ""
    st.markdown(
        f'<div class="rl-day"><div class="rl-dayhead"><span class="rl-daytitle">{esc(day_title(day["date"]))}</span>'
        f'<span class="rl-daycount">{len(articles)} 篇新文章 · {len(runs)} 次檢查</span></div>'
        f'<div class="rl-dots">{dots}</div></div>',
        unsafe_allow_html=True,
    )
    if not articles:
        st.markdown('<div class="rl-daycount">這天沒有新文章</div>', unsafe_allow_html=True)
    hunted = {h["id"] for h in hunting_items()} if HUNT_OK else set()
    for i, a in enumerate(articles):
        st.markdown(article_card(a), unsafe_allow_html=True)
        if HUNT_OK and hunt.can_hunt(a):
            item = hunt.make_item(a)
            done = item["id"] in hunted
            if st.button("✅ 已在 Hunting" if done else "🎯 加入 Hunting", key=f'hunt_{day["date"]}_{i}', disabled=done):
                try:
                    hunt.add(JOURNAL_URL, JOURNAL_KEY, item)
                    hunting_items.clear()
                    st.rerun()
                except Exception as e:
                    st.error(f"加入失敗：{e}")
    if fail_html:
        st.markdown(fail_html, unsafe_allow_html=True)


@st.cache_data(ttl=600, show_spinner=False)
def daily_closes(symbols: tuple[str, ...]) -> pd.DataFrame:
    """股票與期權合約近 6 個月的日收盤（yfinance；期權用 OCC 代碼，已到期的合約會抓不到）。"""
    valid = [s for s in symbols if re.fullmatch(r"[A-Z][A-Z0-9.\-]{0,20}", s)]
    if not valid:
        return pd.DataFrame()
    try:
        df = yf.download(valid, period="6mo", interval="1d", progress=False, auto_adjust=False, threads=True)["Close"]
    except Exception:
        return pd.DataFrame()
    if isinstance(df, pd.Series):
        df = df.to_frame(valid[0])
    df.index = pd.to_datetime(df.index).tz_localize(None)
    return df


@st.cache_data(ttl=600, show_spinner=False)
def option_quotes(occ_symbols: tuple[str, ...]) -> dict[str, tuple[float, str]]:
    """期權現在的報價：Yahoo 期權鏈的「買價、賣價中間值」（冷門合約的最後成交價常是好幾天前的，中間價比較接近券商畫面）。
    沒有買賣報價才用最後成交價。回傳 {OCC代碼: (價格, "中間價"|"成交價")}；抓不到（已到期等）就不放。"""
    groups: dict[tuple[str, str], list[str]] = {}
    for s in occ_symbols:
        m = OCC_RE.fullmatch(s)
        if m:
            d = m.group(2)
            groups.setdefault((m.group(1), f"20{d[:2]}-{d[2:4]}-{d[4:]}"), []).append(s)
    out = {}
    for (under, exp), syms in groups.items():
        try:
            chain = yf.Ticker(under).option_chain(exp)
        except Exception:
            continue
        table = pd.concat([chain.calls, chain.puts]).set_index("contractSymbol")
        for s in syms:
            if s not in table.index:
                continue
            q = table.loc[s]
            bid, ask, last = (float(q.get(k) or 0) for k in ("bid", "ask", "lastPrice"))
            if bid > 0 and ask > 0:
                out[s] = ((bid + ask) / 2, "中間價")
            elif last > 0:
                out[s] = (last, "成交價")
    return out


def close_on(closes: pd.DataFrame, symbol: str, iso: str | None = None) -> float | None:
    """某標的在某個時間點（美東日期）當天或之前最後一筆收盤；iso 為空就是最新收盤。"""
    if symbol not in closes.columns:
        return None
    s = closes[symbol].dropna()
    if iso:
        et_day = (datetime.fromisoformat(iso.replace("Z", "+00:00")) - timedelta(hours=4)).date()
        s = s[s.index.date <= et_day]
    return float(s.iloc[-1]) if not s.empty else None


def px_at(closes: pd.DataFrame, symbol: str, iso: str | None) -> float | None:
    """推薦「當下」的正股價（yfinance 日收盤，可驗證）：美東盤中（16:00 前）發布就用前一個交易日收盤，
    收盤後才發布就用當天收盤。取代監控自己查到的 currentPrice（來源常是 TradingView／舊報價，已發現過錯誤，例如 BFLY 寫 9.15、實際約 6）。"""
    if not iso or symbol not in closes.columns:
        return None
    s = closes[symbol].dropna()
    et = datetime.fromisoformat(iso.replace("Z", "+00:00")) - timedelta(hours=5)
    s = s[s.index.date < et.date()] if et.hour < 16 else s[s.index.date <= et.date()]
    return float(s.iloc[-1]) if not s.empty else None


def rec_px(r: dict, closes: pd.DataFrame) -> float | None:
    """推薦當下正股價：優先用 yfinance 驗證過的收盤，查不到才退回監控抓的 currentPrice。"""
    return px_at(closes, r["ticker"], r["published"]) or r["rec_price"]


def base_price(r: dict, closes: pd.DataFrame | None = None) -> tuple[float | None, str]:
    """這則推薦拿來算漲跌幅的「起算價」和它的計價單位，之後的現價／出場價必須是同一種單位：
    - 有完整期權合約代碼（可查 Yahoo 報價）：進場權利金（權利金）。
    - 純股票：進場價，沒寫就用推薦當下正股價（股價）。
    - 「股票＋期權」或抓不到合約代碼的期權：原文的進場價常是權利金，不能跟正股價相比，
      只能用推薦當下的正股價（正股）；沒有就算不出來。"""
    rec = rec_px(r, closes) if closes is not None else r["rec_price"]
    if r["symbol"] != r["ticker"]:
        return r["entry_px"], "權利金"
    if r["kind"] == "股票":
        return r["entry_px"] or rec, "股價"
    return rec, "正股"


def attach_returns(rows: list[dict], closes: pd.DataFrame, quotes: dict[str, tuple[float, str]] | None = None) -> None:
    """漲跌幅：
    - 買進推薦：推薦時的進場價 → 現在價格（股票用最新收盤；期權用 Yahoo 期權鏈的買賣中間價，沒有才用收盤）。
    - 賣出／停損警報：往前找同一檔最近一次買進推薦（同合約優先，再來同網站），買進進場價 → 出場價
      （原文有寫出場價就用，沒寫就用出場當天的收盤）。
    期權合約抓不到報價（例如已到期或原文沒寫完整到期日）時，改用推薦當下與現在的正股價格，並標明「正股」。"""
    for i, r in enumerate(rows):
        r["change"], r["basis"], r["px"] = float("nan"), "", None
        buy_px, unit = base_price(r, closes)
        if is_buy(r["action"]):
            now_label = "最新收盤"
            quote = (quotes or {}).get(r["symbol"]) if unit == "權利金" else None
            if quote:
                now_px, now_label = quote[0], f"現在{quote[1]}"
            else:
                now_px = close_on(closes, r["symbol"] if unit != "正股" else r["ticker"])
            if not (buy_px and now_px) and unit == "權利金" and rec_px(r, closes):
                # 期權抓不到報價：改用推薦當下與現在的正股價格（兩邊都是正股，才能相比）
                buy_px, now_px, unit, now_label = rec_px(r, closes), close_on(closes, r["ticker"]), "正股", "最新收盤"
            if buy_px and now_px:
                r["change"] = (now_px - buy_px) / buy_px * 100
                r["basis"] = f"進場 ${buy_px:,.2f} → {now_label} ${now_px:,.2f}（{unit}）"
                r["px"] = (buy_px, now_px, unit, None)
            continue
        if not is_exit(r["action"]):
            continue
        earlier = [b for b in rows[:i] if b["ticker"] == r["ticker"] and is_buy(b["action"]) and b["published"] < r["published"]]
        if not earlier:
            r["basis"] = "查無先前買進紀錄"
            continue
        b = ([x for x in earlier if x["symbol"] == r["symbol"]] or [x for x in earlier if x["site"] == r["site"]] or earlier)[-1]
        sym = b["symbol"]
        buy_px, unit = base_price(b, closes)
        if unit == "正股":  # 買進價是正股價，出場價也得是正股價（不能拿權利金限價來比）
            exit_px = rec_px(r, closes) or close_on(closes, b["ticker"], r["published"])
        else:
            exit_px = r["entry_px"] or close_on(closes, sym, r["published"])
        if not (buy_px and exit_px) and unit == "權利金" and rec_px(b, closes) and rec_px(r, closes):
            buy_px, exit_px, unit = rec_px(b, closes), rec_px(r, closes), "正股"
        when = fmt_dt_taipei(b["published"])
        if buy_px and exit_px:
            r["change"] = (exit_px - buy_px) / buy_px * 100
            r["basis"] = f"{when} 買進 ${buy_px:,.2f} → 出場 ${exit_px:,.2f}（{unit}）"
            r["px"] = (buy_px, exit_px, unit, b["published"])
        else:
            r["basis"] = f"{when} 買進，但缺少價格無法計算"


def fmt_dt_taipei(iso: str, fmt: str = "%m/%d %H:%M") -> str:
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(TAIPEI).strftime(fmt)
    except ValueError:
        return iso


# ── 💼 職缺（本機排程每週一、四找的職缺，資料與狀態都在研究監控日誌的私人 Drive 資料夾）──
@st.cache_data(ttl=600, show_spinner=False)
def load_job_files() -> list[dict]:
    from utils.research_log import _call
    return _call({"action": "jobs", "limit": 60})["files"]


@st.cache_data(ttl=30, show_spinner=False)
def load_job_statuses() -> dict[str, dict]:
    from utils.research_log import _call
    return _call({"action": "jobStatus"})["statuses"]


def render_jobs() -> None:
    try:
        with st.spinner("讀取職缺中…"):
            files = load_job_files()
    except Exception as e:
        st.error(f"讀取職缺失敗：{e}（Apps Script 中繼還沒更新到有職缺功能的版本時，會出現這個錯誤）")
        return
    ran, sources = jobs.latest_sources(files)
    rows = jobs.merge_jobs(files)
    if ran:
        src = "　".join(f"{'✅' if s.get('ok') else '⚠️'} {esc(s.get('name'))} {s.get('kept', 0)}/{s.get('found', 0)}" for s in sources)
        st.caption(f"最近一次搜尋：{fmt_dt_taipei(ran)} 台北 · 每週一、四 08:30 自動搜尋近 14 天的職缺　{src}")
    if not rows:
        st.info("還沒有職缺資料。排程每週一、四早上執行一次。")
        return

    try:
        statuses = load_job_statuses()
    except Exception as e:
        statuses = {}
        st.warning(f"讀取職缺狀態失敗：{e}")

    f1, f2, f3 = st.columns([2, 3, 3])
    min_star = f1.selectbox("最低星等", [1, 2, 3, 4, 5], index=2, format_func=lambda x: f"{x} 星以上")
    show_status = f2.multiselect("狀態", jobs.STATUSES, default=["未處理", "有興趣", "已投遞"])
    kw = f3.text_input("搜尋公司／職稱", "")

    for j in rows:
        j["_status"] = (statuses.get(j["id"]) or {}).get("status", "未處理")
    shown = [
        j for j in rows
        if (j.get("stars") or 0) >= min_star and j["_status"] in show_status
        and (not kw or kw.lower() in f"{j.get('company')} {j.get('title')}".lower())
    ]
    shown.sort(key=lambda j: (j.get("stars") or 0, j.get("foundOn") or ""), reverse=True)
    st.markdown(f"共 {len(rows)} 筆，顯示 {len(shown)} 筆")

    for j in shown:
        n = max(0, min(5, int(j.get("stars") or 0)))
        sal = j.get("salary") or "未寫薪資"
        if j.get("salaryNegotiable") and "面議" not in sal:
            sal += "（面議）"
        meta = " · ".join(x for x in [
            j.get("location"), j.get("workMode"), sal, j.get("experience"), j.get("market"), j.get("role"),
            f"英文：{j['english']}" if j.get("english") else None,
            f"證照：{j['licenses']}" if j.get("licenses") else None,
        ] if x)
        with st.container(border=True):
            c1, c2 = st.columns([5, 1.3])
            c1.markdown(
                f"<span style='color:#f0c37e'>{'★' * n}{'☆' * (5 - n)}</span>　"
                f"<b><a href='{esc(j.get('url'))}' target='_blank'>{esc(j.get('title'))}</a></b>　{esc(j.get('company'))}<br>"
                f"<span class='rl-price'>{esc(meta)}</span><br>"
                f"<span class='rl-summary'>{esc(j.get('reason'))}</span><br>"
                f"<span class='rl-price'>{esc(j.get('source'))} · 刊登 {esc(j.get('postedAt') or '—')} · 找到 {esc(j.get('foundOn'))}</span>",
                unsafe_allow_html=True,
            )
            cur = j["_status"]
            new = c2.selectbox("狀態", jobs.STATUSES, index=jobs.STATUSES.index(cur) if cur in jobs.STATUSES else 0,
                               key=f"jobst_{j['id']}", label_visibility="collapsed")
            if new != cur:
                try:
                    jobs.set_status(API_URL, API_KEY, j["id"], new)
                    load_job_statuses.clear()
                    st.rerun()
                except Exception as e:
                    st.error(f"更新狀態失敗：{e}")


# ── Hunting（準備下單清單）──────────────────────────────────
JOURNAL_URL = st.secrets.get("JOURNAL_API_URL", "")
JOURNAL_KEY = st.secrets.get("JOURNAL_API_KEY", "")
HUNT_OK = bool(JOURNAL_URL and JOURNAL_KEY)


@st.cache_data(ttl=30, show_spinner=False)
def hunting_items() -> list[dict]:
    if not HUNT_OK:
        return []
    try:
        return hunt.load(JOURNAL_URL, JOURNAL_KEY)
    except Exception:
        return []


@st.cache_data(ttl=30, show_spinner=False)
def todo_items() -> list[dict]:
    if not HUNT_OK:
        return []
    try:
        return hunt.load_todos(JOURNAL_URL, JOURNAL_KEY)
    except Exception:
        return []


@st.cache_data(ttl=600, show_spinner=False)
def held_labels() -> list[str]:
    """目前持有的部位（holdings.js），期權寫完整合約並標「期權」，股票標「正股」，待辦選單用。"""
    stocks, options = [], []
    try:
        text = (MY_DATA_DIR / "holdings.js").read_text(encoding="utf-8").split("closedPositions")[0]
    except OSError:
        return []
    for line in text.splitlines():
        if not line.strip().startswith("{symbol"):
            continue
        try:
            p = po._js_obj(line)
        except ValueError:
            continue
        if p.get("type") == "option":
            options.append(f'{p.get("name") or p["symbol"]}（期權）')
        else:
            stocks.append(f'{p["symbol"]}（正股）')
    return sorted(stocks) + options


def render_todos() -> None:
    """Hunting 旁邊的待辦清單：登記想做的事（買進賣出、某天要做什麼），可直接新增、勾選刪除。"""
    if not HUNT_OK:
        return
    items = todo_items()
    today = datetime.now(TAIPEI).date().isoformat()
    due_n = sum(1 for t in items if t.get("due") and t["due"] <= today)
    with st.expander(f"📝 待辦清單 · {len(items)} 筆" + (f"（{due_n} 筆到期／逾期）" if due_n else ""), expanded=True):
        with st.form("todo_add", clear_on_submit=True):
            text = st.text_input("要做的事", placeholder="例如：OXY 跌到 8 以下買 Call、週五前賣掉 XOM 期權…")
            c1, c2, c3 = st.columns([1.3, 1, 1])
            has_due = c1.checkbox("指定日期")
            due = c1.date_input("日期", value=datetime.now(TAIPEI).date(), label_visibility="collapsed")
            opts = ["（無）"] + held_labels() + sorted({h["ticker"] for h in hunting_items() if h.get("ticker")})
            pick = c2.selectbox("相關標的（我的持股／Hunting）", opts)
            other = c2.text_input("其他標的（可空）", placeholder="沒持有的才填，例如 OXY")
            ticker = other.strip().upper() or ("" if pick == "（無）" else pick)
            if c3.form_submit_button("＋ 新增待辦", use_container_width=True):
                if not text.strip():
                    st.warning("請先寫要做的事")
                else:
                    try:
                        hunt.add_todo(JOURNAL_URL, JOURNAL_KEY, hunt.make_todo(text, due.isoformat() if has_due else None, ticker))
                        todo_items.clear()
                        st.rerun()
                    except Exception as e:
                        st.error(f"新增失敗：{e}")
        if not items:
            st.caption("目前沒有待辦。")
            return
        df = pd.DataFrame([{
            "完成／刪除": False,
            "日期": ("⚠️ " if t.get("due") and t["due"] <= today else "") + (t.get("due") or "—"),
            "標的": t.get("ticker") or "",
            "待辦": t.get("text") or "",
        } for t in items])
        edited = st.data_editor(
            df, hide_index=True, use_container_width=True, key="todo_table", height=min(35 * len(df) + 38, 420),
            column_config={
                "完成／刪除": st.column_config.CheckboxColumn(width="small", pinned=True),
                "日期": st.column_config.TextColumn(width="small"),
                "標的": st.column_config.TextColumn(width="small"),
                "待辦": st.column_config.TextColumn(width="large"),
            },
            disabled=[c for c in df.columns if c != "完成／刪除"],
        )
        picked = [t for t, chk in zip(items, edited["完成／刪除"]) if chk]
        if st.button(f"刪除勾選的 {len(picked)} 筆", disabled=not picked, key="todo_del"):
            try:
                for t in picked:
                    hunt.remove_todo(JOURNAL_URL, JOURNAL_KEY, t)
                todo_items.clear()
                st.rerun()
            except Exception as e:
                st.error(f"刪除失敗：{e}")
        st.caption("有指定日期的排在前面，到期或逾期的標 ⚠️。")


def render_hunting() -> None:
    """監控日誌最上方：我按「加入 Hunting」的推薦，對照現價看離進場價多遠；勾選後可移除。"""
    if not HUNT_OK:
        return
    items = hunting_items()
    with st.expander(f"🎯 Hunting（準備下單清單）· {len(items)} 筆", expanded=bool(items)):
        if not items:
            st.caption("還沒有。在下方文章卡片按「🎯 加入 Hunting」就會出現在這裡。")
            return
        stocks = tuple(sorted({h["ticker"] for h in items if h.get("ticker")}))
        closes = daily_closes(stocks) if stocks else pd.DataFrame()
        occ = {h["id"]: option_symbol(h["ticker"], h.get("contract"), h.get("published")) if "期權" in (h.get("instrument") or "") else None for h in items}
        quotes = option_quotes(tuple(sorted({v for v in occ.values() if v}))) if any(occ.values()) else {}
        rows = []
        for h in items:
            lim = hunt.first_price(h.get("entry"))
            o = occ[h["id"]]
            if o:
                q = quotes.get(o)
                cur = q[0] if q else None
            else:
                cur = close_on(closes, h["ticker"])
            rows.append({
                "移除": False,
                "標的": h["ticker"],
                "動作": f'{(h.get("action") or "")[:4]}{" · " + h["instrument"] if h.get("instrument") else ""}',
                "合約": h.get("contract") or "",
                "進場價": h.get("entry") or "",
                "現價": cur,
                "距進場價": (cur - lim) / lim * 100 if (lim and cur is not None) else None,
                "目標價": h.get("target") or "",
                "停損": h.get("stop") or "",
                "來源": SITE_LABEL.get(h.get("site"), h.get("site") or ""),
                "推薦時間": fmt_dt_taipei(h["published"], "%m/%d %H:%M") if h.get("published") else "",
                "原文": h.get("url"),
            })
        df = pd.DataFrame(rows)
        edited = st.data_editor(
            df, hide_index=True, use_container_width=True, key="hunting_table", height=min(35 * len(rows) + 38, 420),
            column_config={
                "移除": st.column_config.CheckboxColumn(width="small", pinned=True),
                "標的": st.column_config.TextColumn(width="small", pinned=True),
                "現價": st.column_config.NumberColumn(format="%.2f", width="small"),
                "距進場價": st.column_config.NumberColumn(format="%+.1f%%", width="small"),
                "原文": st.column_config.LinkColumn(display_text="開啟", width="small"),
            },
            disabled=[c for c in df.columns if c != "移除"],
        )
        picked = [h for h, chk in zip(items, edited["移除"]) if chk]
        if st.button(f"從 Hunting 移除勾選的 {len(picked)} 筆", disabled=not picked):
            try:
                for h in picked:
                    hunt.remove(JOURNAL_URL, JOURNAL_KEY, h)
                hunting_items.clear()
                st.rerun()
            except Exception as e:
                st.error(f"移除失敗：{e}")
        st.caption("現價：股票＝最新收盤，期權＝Yahoo 買賣中間價（延遲報價；抓不到就空白）。距進場價 = (現價 − 進場價) ÷ 進場價，"
                   "進場價取原文第一個數字，僅供參考，下單請以券商即時報價與原文為準。")


# ── 總表顯示用的精簡格式 ──────────────────────────────────
MY_DATA_DIR = Path(__file__).resolve().parent.parent / "portfolio-calendar"


@st.cache_data(ttl=600, show_spinner=False)
def my_symbols() -> tuple[set[str], set[str]]:
    """報酬日曆每天快照的持股（holdings.js 的 positions）與還在追蹤的 Firstrade 未成交訂單（pending_orders.js），
    回傳（持有的代號, 掛單中的代號）。檔案讀不到就回空集合。"""
    held, pending = set(), set()
    try:
        text = (MY_DATA_DIR / "holdings.js").read_text(encoding="utf-8")
        held = set(re.findall(r'symbol:\s*"([A-Z.\-]+)"', text.split("closedPositions")[0]))
    except OSError:
        pass
    try:
        for line in (MY_DATA_DIR / "pending_orders.js").read_text(encoding="utf-8").splitlines():
            m = re.search(r'symbol:\s*"([A-Z.\-]+)"', line)
            if m and "filled:" not in line and "removed:" not in line:
                pending.add(m.group(1))
    except OSError:
        pass
    return held, pending


def short_action(action: str) -> str:
    if "停損" in action and is_exit(action):
        return "停損"
    if is_exit(action):
        return "賣出"
    if "放空" in action:
        return "放空"
    if "開倉" in action:
        return "賣出開倉"
    return "買進" if is_buy(action) else action[:4]


def contract_info(r: dict) -> tuple[str, int | None]:
    """合約欄的短寫法（股票／10/16 72C）和離到期還剩幾天；「股票＋期權」兩個都寫。"""
    occ = option_symbol(r["ticker"], r["contract"], r["published"]) if "期權" in r["kind"] else None
    m = OCC_RE.fullmatch(occ) if occ else None
    if not m:
        return ("股票" if r["kind"] != "期權" else "期權"), None
    d, strike = m.group(2), int(m.group(4)) / 1000
    opt = f"{d[2:4]}/{d[4:]} {strike:g}{m.group(3)}"
    left = (datetime(2000 + int(d[:2]), int(d[2:4]), int(d[4:])).date() - (datetime.now(timezone.utc) - timedelta(hours=4)).date()).days
    return (f"股票＋{opt}" if r["kind"] == "股票＋期權" else opt), left


def short_analyst(name: str) -> str:
    """只留姓：Marc Lichtenfeld → Lichtenfeld；Jon Najarian、Ian Dyer → Najarian/Dyer。"""
    if not name or name == "未標示":
        return "—"
    return "/".join(n.strip().split()[-1] for n in name.split("、"))


def fmt_px(r: dict) -> str:
    if not r.get("px"):
        return ""
    a, b, unit, ref = r["px"]
    s = f"${a:,.2f} → ${b:,.2f}"
    if ref:  # 賣出警報：標出對應的買進日期
        s = f"{fmt_dt_taipei(ref, '%m/%d')}買 {s}"
    return s + ("（正股）" if unit == "正股" else "")


def entry_state(r: dict) -> str:
    """買進推薦：分析師後來已經發了賣出／停損就標「已出場」；否則看現價還在不在建議價以內
    （改用正股估算的看不出權利金，不判斷）。"""
    if not is_buy(r["action"]):
        return ""
    if r.get("closed"):
        return "⛔ 已出場"
    if not r.get("px") or r["px"][2] == "正股":
        return ""
    return "🟢 可進場" if r["px"][1] <= r["px"][0] else "🟠 已超過"


def color_days(v) -> str:
    if pd.isna(v):
        return ""
    return "color: #ff5c5c; font-weight: 700" if v <= 7 else "color: #f5a524; font-weight: 700" if v <= 14 else ""


def color_change(v) -> str:
    if pd.isna(v) or round(v, 1) == 0:  # 顯示成 0.0% 的就不上色（避免「-0.0%」變紅）
        return ""
    return "color: #2fbf6a; font-weight: 700" if v > 0 else "color: #ff5c5c; font-weight: 700"


@st.cache_data(ttl=60, show_spinner=False)
def removed_pending_keys() -> frozenset[str]:
    """手動「不再追蹤」的清單（交易紀錄同一支 Apps Script 中繼）；沒設定或讀不到就當沒有。"""
    if not (JOURNAL_URL and JOURNAL_KEY):
        return frozenset()
    try:
        return frozenset(po.fetch_removed(JOURNAL_URL, JOURNAL_KEY))
    except Exception:
        return frozenset()


def render_pending_orders() -> None:
    """標的總表右邊：Firstrade 還在追蹤的未成交訂單，對照持股現價看離限價多遠。"""
    removed = removed_pending_keys()
    today_et = (datetime.now(timezone.utc) - timedelta(hours=4)).date()   # 美東日期（合約到期以美東為準）
    alive = [o for o in po.read_orders() if po.order_key(o) not in removed]
    alive, bought = po.split_filled(alive, po.read_trades())
    live = [o for o in alive if not po.is_expired(o, today_et)]
    n_expired = len(alive) - len(live)
    orders = po.dedupe_keep_best(live)
    n_dup = len(live) - len(orders)
    st.markdown(f"**⏳ 未成交訂單**（{len(orders)} 筆 · {len({o['symbol'] for o in orders})} 檔）")
    hidden = [t for t in (f"{len(bought)} 筆後來已成交（成交紀錄裡有同合約、同方向、較晚的成交）" if bought else "",
                          f"{n_expired} 筆合約已到期的期權掛單" if n_expired else "",
                          f"{n_dup} 筆同合約、同方向的重複掛單（買單留限價最高、賣單留最低）" if n_dup else "") if t]
    if hidden:
        st.caption("已隱藏：" + "；".join(hidden) + "。")
    if not orders:
        st.caption("目前沒有追蹤中的未成交訂單。")
        return
    stock_px, opt_px = po.current_prices()
    # 快照只有「持有中」的標的現價；掛單通常是還沒買到的，所以沒持有的改問 Yahoo（延遲報價）：股票用最新收盤，期權用買賣中間價。
    need_stock = tuple(sorted({o["symbol"] for o in orders if o.get("type") != "option" and o["symbol"] not in stock_px}))
    need_opt = tuple(sorted({po.occ_symbol(o) for o in orders if o.get("type") == "option"
                             and po.option_key(o.get("description")) not in opt_px} - {None}))
    yahoo_stock = daily_closes(need_stock) if need_stock else pd.DataFrame()
    yahoo_opt = option_quotes(need_opt) if need_opt else {}
    yahoo_used = False
    times = {}
    for o in live:                        # 「次數」是去重前的掛單次數，看得出哪幾檔一直在等價位
        times[o["symbol"]] = times.get(o["symbol"], 0) + 1
    rows = []
    for o in sorted(orders, key=lambda o: (o["date"], o.get("time") or ""), reverse=True):
        lim = o.get("limitPrice")
        cur = opt_px.get(po.option_key(o.get("description"))) if o.get("type") == "option" else stock_px.get(o["symbol"])
        if cur is None and lim is not None:
            if o.get("type") == "option":
                q = yahoo_opt.get(po.occ_symbol(o))
                cur = q[0] if q else None
            else:
                cur = close_on(yahoo_stock, o["symbol"])
            yahoo_used = yahoo_used or cur is not None
        rows.append({
            "日期": f'{o["date"][5:].replace("-", "/")} {(o.get("time") or "")[:5]}'.strip(),
            "標的": po.short_label(o),
            "動作": o["side"],
            "數量": o.get("qty"),
            "限價": lim,
            "現價": cur if lim is not None else None,
            "距限價": (cur - lim) / lim * 100 if (lim and cur is not None) else None,
            "次數": times[o["symbol"]],
        })
    can_remove = bool(JOURNAL_URL and JOURNAL_KEY)
    shown = sorted(orders, key=lambda o: (o["date"], o.get("time") or ""), reverse=True)   # 跟 rows 同順序
    df = pd.DataFrame(rows)
    cfg = {
        "日期": st.column_config.TextColumn(width="small", pinned=True),
        "標的": st.column_config.TextColumn(width="small", pinned=True),
        "動作": st.column_config.TextColumn(width="small"),
        "數量": st.column_config.NumberColumn(width="small"),
        "限價": st.column_config.NumberColumn(width="small", format="%.2f"),
        "現價": st.column_config.NumberColumn(width="small", format="%.2f"),
        "距限價": st.column_config.NumberColumn(width="small", format="%+.1f%%"),
        "次數": st.column_config.NumberColumn(width="small", help="同一檔被掛過幾次（一直在等價位的會比較多）"),
    }
    if can_remove:
        df.insert(0, "不追蹤", False)
        cfg["不追蹤"] = st.column_config.CheckboxColumn(width="small", pinned=True, help="勾選後按下方按鈕，這幾筆就不再顯示")
    edited = st.data_editor(
        df, hide_index=True, use_container_width=True, height=min(35 * len(rows) + 38, 460),
        column_config=cfg, disabled=[c for c in df.columns if c != "不追蹤"], key="pending_table",
    )
    st.caption("現價：持有中的取自每日快照；沒持有的取 Yahoo 延遲報價（股票＝最新收盤，期權＝買賣中間價），"
               "抓不到（已到期、冷門合約）就空白。距限價 = (現價 − 限價) ÷ 限價。")

    if not can_remove:
        return
    picked = [o for o, chk in zip(shown, edited["不追蹤"]) if chk]
    if st.button(f"不再追蹤勾選的 {len(picked)} 筆", disabled=not picked):
        try:
            for o in picked:
                po.remove_order(JOURNAL_URL, JOURNAL_KEY, o)
            removed_pending_keys.clear()
            st.rerun()
        except Exception as e:
            st.error(f"刪除失敗：{e}")
    st.caption("只是不再顯示；資料仍留在 pending_orders.js，要恢復跟 Claude 說。")


def render_positions(dates: list[str]) -> None:
    # 賣出警報要往前找買進紀錄，所以讀最多 90 個交易日（中繼一次最多 31 天，分批讀）。
    span = dates[:90]
    try:
        with st.spinner(f"彙整最近 {len(span)} 個交易日的推薦中…（第一次開啟約需 10～60 秒）"):
            days = {}
            for i in range(0, len(span), 30):
                days.update(load_days(tuple(span[i:i + 30])))
    except Exception as e:
        st.error(f"讀取監控資料失敗：{e}")
        return
    rows = build_rows(days)
    if not rows:
        st.info("還沒有帶具體標的的推薦。")
        return
    with st.spinner("抓取最新收盤價中…"):
        closes = daily_closes(tuple(sorted({r["symbol"] for r in rows} | {r["ticker"] for r in rows})))
        quotes = option_quotes(tuple(sorted({r["symbol"] for r in rows if is_buy(r["action"]) and r["symbol"] != r["ticker"]})))
    attach_returns(rows, closes, quotes)

    held, pending = my_symbols()
    for i, r in enumerate(rows):
        r["opt"], r["days"] = contract_info(r)
        r["mine"] = ("📌" if r["ticker"] in held else "") + ("⏳" if r["ticker"] in pending else "")
        # 之後同一檔出現賣出／停損警報，這筆買進就算已出場，不再顯示「可進場」。
        r["closed"] = is_buy(r["action"]) and any(x["ticker"] == r["ticker"] and is_exit(x["action"]) for x in rows[i + 1:])
    # 不列：已到期的期權買進（不能再進場）、算不出漲跌幅的（放空、賣出開倉、缺價格）。
    listed = [r for r in rows if is_listed(r) and not pd.isna(r["change"])
              and not (is_buy(r["action"]) and r["days"] is not None and r["days"] < 0)]
    # 同一筆建議常發兩次（快訊＋後續說明），同標的、同動作、同合約、同進場價只留最新一則。
    seen, deduped = set(), []
    for r in reversed(listed):
        key = (r["ticker"], short_action(r["action"]), r["opt"], r["px"][0] if r["px"] else None)
        if key not in seen:
            seen.add(key)
            deduped.append(r)
    listed = deduped[::-1]

    f1, f2, f3, f4, f5 = st.columns([2, 2, 1.4, 1.3, 1.5])
    sites = f1.multiselect("網站", list(SITE_LABEL), format_func=SITE_LABEL.get, placeholder="全部網站", label_visibility="collapsed")
    analysts = sorted({short_analyst(n) for r in listed for n in r["analyst"].split("、")} - {"—"})
    picked = f2.multiselect("分析師", analysts, placeholder="全部分析師", label_visibility="collapsed")
    term = f3.text_input("代號", placeholder="搜尋代號", label_visibility="collapsed").strip().upper()
    only_entry = f4.checkbox("只看可進場")
    only_mine = f5.checkbox("只看我有部位／掛單")

    shown = [r for r in listed
             if (not sites or r["site"] in sites)
             and (not picked or any(short_analyst(n) in picked for n in r["analyst"].split("、")))
             and (not term or term in r["ticker"].upper())
             and (not only_entry or entry_state(r).startswith("🟢"))
             and (not only_mine or r["mine"])]
    left, right = st.columns([3.4, 1.6], gap="medium")
    with right:
        render_pending_orders()
    with left:
        render_picks_table(shown)


def render_picks_table(shown: list[dict]) -> None:
    if not shown:
        st.info("沒有符合條件的推薦。")
        return

    # 只留判斷用得到的資訊：代號（不放公司名）、短動作、合約短寫、到期天數、兩個價格、網站＋分析師姓。
    # 漲跌幅固定在左側，橫向捲動時也一直看得到。
    site_short = {"paradigm": "Paradigm", "oxford": "Oxford", "banyan": "Banyan"}
    df = pd.DataFrame([{
        "日期": fmt_dt_taipei(r["published"], "%m/%d"),
        "標的": f'{r["ticker"]} {r["mine"]}'.strip(),
        "漲跌幅": r["change"],
        "進場": entry_state(r),
        "動作": short_action(r["action"]),
        "合約": r["opt"],
        "到期": r["days"] if r["days"] is not None and r["days"] >= 0 else None,
        "價格": fmt_px(r),
        "來源": f'{site_short.get(r["site"], r["site"])}·{short_analyst(r["analyst"])}',
        "原文": r["url"],
    } for r in reversed(shown)])

    st.caption(f"{len(df)} 則 · 📌 我有持倉　⏳ 我有掛單　🟢 現價仍在建議價內　🟠 已超過建議價 · "
               "漲跌幅：買進＝建議價→現價，賣出＝買進價→出場價（期權比權利金）")
    df["漲跌幅"] = df["漲跌幅"].round(1) + 0.0  # +0.0 把 -0.0 變成 0.0
    styled = df.style.map(color_change, subset=["漲跌幅"]).map(color_days, subset=["到期"])
    st.dataframe(
        # 表格高度固定在一個螢幕內（超過就在表格裡上下捲），橫向捲軸在表格底部，不用捲整頁到最下面才拉得到。
        styled, hide_index=True, use_container_width=True, height=min(35 * len(df) + 38, 460),
        column_config={
            "日期": st.column_config.TextColumn(width="small", pinned=True),
            "標的": st.column_config.TextColumn(width="small", pinned=True),
            "漲跌幅": st.column_config.NumberColumn(width="small", pinned=True, format="%+.1f%%"),
            "進場": st.column_config.TextColumn(width="small"),
            "動作": st.column_config.TextColumn(width="small"),
            "合約": st.column_config.TextColumn(width="small"),
            "到期": st.column_config.NumberColumn(width="small", format="%d 天"),
            "價格": st.column_config.TextColumn(width="medium"),
            "來源": st.column_config.TextColumn(width="medium"),
            "原文": st.column_config.LinkColumn(display_text="開啟", width="small"),
        },
    )


st.markdown("Paradigm Press／The Oxford Club／Banyan Hill，交易日台北 21:30～03:30 每小時自動掃描。🟩 成功　🟥 失敗　🟨 部分失敗")

try:
    with st.spinner("讀取監控資料中…"):
        dates = list_dates()
except Exception as e:
    st.error(f"讀取監控資料失敗：{e}")
    st.stop()

if not dates:
    st.info("還沒有任何監控紀錄。")
    st.stop()

v1, v2 = st.columns([4, 1])
view = v1.radio("檢視", ["📋 監控日誌", "🎯 標的總表", "💼 職缺"], horizontal=True, label_visibility="collapsed")
if v2.button("🔄 重新整理"):
    st.cache_data.clear()
    st.rerun()

if view == "💼 職缺":
    render_jobs()
elif view == "🎯 標的總表":
    render_positions(dates)
else:
    hl, hr = st.columns([3, 2], gap="medium")
    with hl:
        render_hunting()
    with hr:
        render_todos()
    c1, c2 = st.columns([2, 2])
    mode = c1.radio("顯示", ["最近幾天", "指定日期"], horizontal=True, label_visibility="collapsed")
    if mode == "最近幾天":
        n = c2.selectbox("天數", [3, 7, 14, 30], index=1, format_func=lambda x: f"最近 {x} 個交易日", label_visibility="collapsed")
        show = dates[:n]
    else:
        show = [c2.selectbox("日期", dates, format_func=day_title, label_visibility="collapsed")]

    try:
        with st.spinner(f"讀取 {len(show)} 天的監控紀錄中…（第一次開啟約需 10～30 秒）"):
            loaded = load_days(tuple(show))
    except Exception as e:
        st.error(f"讀取監控資料失敗：{e}")
        st.stop()
    for d in show:
        if d in loaded:
            render_day(loaded[d])

st.caption(f"資料每 10 分鐘快取一次，要看最新請按「重新整理」 · 讀取時間 {datetime.now(TAIPEI):%H:%M} 台北")

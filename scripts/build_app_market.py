"""手機 App（app/）「市場」分頁的資料：每天由 GitHub Actions（.github/workflows/app_market.yml）預先算好。

手機瀏覽器抓不到 Yahoo，所以 Streamlit「每日行情」「產業輪動」「個股對比」「自選股清單」「抄底怪物（台股）」要用的價格
在這裡先算成 data/app/market.json、data/app/bottom_tw.json，App 只讀檔。全部是公開市場資料，不含任何個人內容
（持股代號本來就在公開的 holdings.js 裡）。美股的抄底資料由選股掃描（screen_universe.py）順便寫 data/app/bottom_us.json。

算法照抄各頁：
  - 大盤：pages/2_每日行情.py 的 INDICES
  - 熱力圖：同一頁，S&P 500 依（成交量×收盤）取前 N 大、台股上市櫃全市場同樣取前 N 大；區間 1 日／1 週／1 個月／3 個月 = 往前 1／5／21／63 根
  - 產業輪動：pages/7_產業輪動.py 的 SECTOR_ETFS、PERIODS（改那頁的清單時這裡要一起改）
"""
from __future__ import annotations

import io
import json
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd
import requests
import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from utils.trading_system import _js_obj, read_positions, read_trades  # noqa: E402

OUT = ROOT / "data" / "app" / "market.json"
OUT_TW = ROOT / "data" / "app" / "bottom_tw.json"
OUT_EST = ROOT / "data" / "app" / "portfolio_est.json"
OUT_PRICES = ROOT / "data" / "app" / "prices"     # App「我的價位圖」的日 K：一檔一個檔
USD_TWD = 31
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}

INDICES = {"^TWII": "台股加權", "^GSPC": "S&P 500", "^IXIC": "Nasdaq", "DIA": "道瓊ETF", "^SOX": "費城半導體"}
SECTOR_ETFS = {
    "科技": "XLK", "半導體": "SOXX", "軟體服務": "IGV", "金融": "XLF", "銀行": "KBE", "金融科技": "FINX",
    "能源": "XLE", "油氣開採": "XOP", "公用事業": "XLU", "核能鈾礦": "NLR", "醫療保健": "XLV", "生技": "XBI",
    "製藥": "XPH", "工業": "XLI", "國防太空": "ITA", "運輸": "XTN", "非必需消費": "XLY", "零售": "XRT",
    "房屋建築": "XHB", "必需消費": "XLP", "原材料": "XLB", "稀土關鍵金屬": "SETM", "礦業": "XME",
    "房地產": "XLRE", "通訊服務": "XLC", "資安": "CIBR",
}
PERIODS = {"1 週": 5, "1 個月": 21, "3 個月": 63, "6 個月": 126, "1 年": 252}
HEAT_OFFSETS = (1, 5, 21, 63)
GICS_ZH = {"Information Technology": "資訊科技", "Communication Services": "通訊服務", "Consumer Discretionary": "非必需消費",
           "Consumer Staples": "必需消費", "Health Care": "醫療保健", "Financials": "金融", "Industrials": "工業", "Energy": "能源",
           "Utilities": "公用事業", "Real Estate": "房地產", "Materials": "原物料"}
HEAT_TOP = 200
BOTTOM_WINDOWS = (5, 15, 30, 60, 90, 180)
TW_INDUSTRY = {
    "01": "水泥工業", "02": "食品工業", "03": "塑膠工業", "04": "紡織纖維", "05": "電機機械", "06": "電器電纜", "07": "化學工業",
    "08": "生技醫療業", "09": "玻璃陶瓷", "10": "造紙工業", "11": "鋼鐵工業", "12": "橡膠工業", "13": "汽車工業", "14": "建材營造",
    "15": "航運業", "16": "觀光餐旅", "17": "金融保險", "18": "貿易百貨", "19": "綜合", "20": "其他", "21": "化學生技醫療業",
    "22": "生技醫療業", "23": "油電燃氣業", "24": "半導體業", "25": "電腦及週邊設備業", "26": "光電業", "27": "通信網路業",
    "28": "電子零組件業", "29": "電子通路業", "30": "資訊服務業", "31": "其他電子業", "32": "文化創意業", "33": "農業科技業", "34": "電子商務業",
}


def r4(x) -> float | None:
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if x != x else float(f"{x:.4g}")


def _get(part: list[str], period: str) -> pd.DataFrame | None:
    for attempt in range(2):
        try:
            df = yf.download(part, period=period, progress=False, threads=True, auto_adjust=True)
            if df is not None and not df.empty:
                if not isinstance(df.columns, pd.MultiIndex):     # 只有一檔時 yfinance 回單層欄位
                    df.columns = pd.MultiIndex.from_product([df.columns, part])
                return df[["Close", "Volume"]]
        except Exception as e:
            print(f"  下載失敗：{e}", flush=True)
        time.sleep(10)
    return None


def download(tickers: list[str], period: str, chunk: int = 100) -> pd.DataFrame:
    """分批下載（一次太多會被 Yahoo 限流），回傳含 Close、Volume 的寬表。
    被限流時 yfinance 只會印錯誤、回空欄位，所以全部跑完後把缺資料的等一分鐘再補抓一輪。"""
    frames = []
    def run(syms: list[str]) -> None:
        for i in range(0, len(syms), chunk):
            df = _get(syms[i:i + chunk], period)
            if df is not None:
                frames.append(df)
            time.sleep(4)
            print(f"  {min(i + chunk, len(syms))}/{len(syms)}", flush=True)
    def have() -> set[str]:
        got = set()
        for f in frames:
            c = f["Close"]
            got |= {t for t in c.columns if c[t].notna().any()}
        return got
    run(tickers)
    for _ in range(2):
        miss = [t for t in tickers if t not in have()]
        if not miss or len(miss) > len(tickers) * 0.9:
            break
        print(f"  補抓 {len(miss)} 檔", flush=True)
        time.sleep(60)
        run(miss)
    if not frames:
        return pd.DataFrame()
    # 同一檔可能出現在第一輪（空值）和補抓輪：保留有資料的那份
    close, vol = {}, {}
    for f in frames:
        for t in f["Close"].columns:
            c = f["Close"][t]
            if c.notna().any() or t not in close:
                close[t], vol[t] = c, f["Volume"][t]
    return pd.concat({"Close": pd.DataFrame(close), "Volume": pd.DataFrame(vol)}, axis=1).sort_index()


def series(df: pd.DataFrame, field: str, sym: str) -> pd.Series:
    try:
        return df[field][sym].dropna()
    except KeyError:
        return pd.Series(dtype=float)


def change(s: pd.Series, offset: int) -> float | None:
    if len(s) > offset:
        past = float(s.iloc[-(offset + 1)])
    elif len(s) >= 2:
        past = float(s.iloc[0])
    else:
        return None
    return r4((float(s.iloc[-1]) / past - 1) * 100) if past > 0 else None


def heat_rows(df: pd.DataFrame, syms: list[str], meta: dict[str, tuple[str, str]], top: int) -> list[list]:
    """[代號, 名稱, 產業, 規模(成交量×收盤), 收盤, 1日%, 1週%, 1月%, 3月%]，依規模排序取前 top。"""
    rows = []
    for t in syms:
        c, v = series(df, "Close", t), series(df, "Volume", t)
        if len(c) < 2 or v.empty:
            continue
        size = float(v.iloc[-1]) * float(c.iloc[-1])
        if size <= 0:
            continue
        name, sector = meta.get(t, (t, "其他"))
        rows.append([t, name, sector, r4(size), r4(c.iloc[-1])] + [change(c, o) for o in HEAT_OFFSETS])
    rows.sort(key=lambda r: -(r[3] or 0))
    return rows[:top]


def bottom_rows(df: pd.DataFrame, syms: list[str]) -> dict[str, list]:
    out = {}
    for t in syms:
        c = series(df, "Close", t)
        if c.empty:
            continue
        vals = [float(x) for x in c.values[-(max(BOTTOM_WINDOWS) + 1):]]
        row = [r4(vals[-1])]
        for w in BOTTOM_WINDOWS:
            win = vals[-(w + 1):]
            row += [r4(max(win)), r4(min(win))] if len(win) == w + 1 else [None, None]
        out[t] = row
    return out


def sp500() -> dict[str, tuple[str, str]]:
    r = requests.get("https://en.wikipedia.org/wiki/List_of_S%26P_500_companies", headers=UA, timeout=30)
    t = pd.read_html(io.StringIO(r.text))[0]
    return {s.replace(".", "-"): (n, GICS_ZH.get(sec, sec)) for s, n, sec in zip(t["Symbol"], t["Security"], t["GICS Sector"])}


def nasdaq100() -> list[str]:
    """Nasdaq 官方 API（雲端 IP 偶爾逾時，重試）；不行再試 Wikipedia 的成分股表。"""
    for _ in range(2):
        try:
            r = requests.get("https://api.nasdaq.com/api/quote/list-type/nasdaq100",
                             headers={**UA, "Accept": "application/json, text/plain, */*"}, timeout=60)
            rows = [row["symbol"].replace(".", "-") for row in r.json()["data"]["data"]["rows"] if row.get("symbol")]
            if len(rows) > 80:
                return rows
        except Exception as e:
            print(f"  Nasdaq API：{e}", flush=True)
        time.sleep(5)
    pages = [("Wikipedia", "https://en.wikipedia.org/wiki/Nasdaq-100"),
             ("Slickcharts", "https://www.slickcharts.com/nasdaq100")]
    for name, url in pages:
        try:
            r = requests.get(url, headers={**UA, "Accept-Language": "en-US,en;q=0.9"}, timeout=30)
            tables = pd.read_html(io.StringIO(r.text))
        except Exception as e:
            print(f"  {name}：{e}", flush=True)
            continue
        for t in tables:
            cols = [" ".join(map(str, c)) if isinstance(c, tuple) else str(c) for c in t.columns]
            idx = next((i for i, c in enumerate(cols) if "ticker" in c.lower() or "symbol" in c.lower()), None)
            if idx is not None and 80 < len(t) < 130:
                syms = [str(x).strip().replace(".", "-") for x in t.iloc[:, idx] if str(x).strip().isupper()]
                if len(syms) > 80:
                    return syms
        print(f"  {name}：找不到成分股表，表格欄位 {[list(t.columns)[:4] for t in tables[:6]]}", flush=True)
    raise RuntimeError("Nasdaq API、Wikipedia、Slickcharts 都抓不到成分股")


def taiwan() -> dict[str, tuple[str, str, str]]:
    """FinMind 的台股清單（上市、上櫃；Streamlit 每日行情頁同一個來源）：{ticker: (名稱, 產業, 市場)}。"""
    r = requests.get("https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInfo", headers=UA, timeout=30).json()
    out = {}
    for it in r.get("data", []):
        code = it.get("stock_id", "")
        if len(code) != 4 or not code.isdigit() or it.get("type") not in ("twse", "tpex"):
            continue
        tkr = code + (".TW" if it["type"] == "twse" else ".TWO")
        ind = it.get("industry_category") or "其他"
        out.setdefault(tkr, (f'{code} {it.get("stock_name", "")}'.strip(), TW_INDUSTRY.get(ind, ind), "上市" if it["type"] == "twse" else "上櫃"))
    return out


def holdings_meta() -> tuple[str | None, dict]:
    """holdings.js 的 asOf 與 totals（每日快照寫的，Sheet 的數字）。"""
    import re
    text = (ROOT / "portfolio-calendar" / "holdings.js").read_text(encoding="utf-8")
    m = re.search(r'asOf:\s*"([0-9-]+)"', text)
    t = re.search(r"totals:\s*(\{[^}]*\})", text)
    return (m.group(1) if m else None), (_js_obj(t.group(1)) if t else {})


def after_close(est_date: str) -> bool:
    """現在是不是在 est_date 美股收盤（美東 16:00）之後、下一個交易日開盤（09:30）之前。"""
    from datetime import timedelta
    from zoneinfo import ZoneInfo
    now = datetime.now(ZoneInfo("America/New_York"))
    close = datetime.fromisoformat(est_date + "T16:05").replace(tzinfo=ZoneInfo("America/New_York"))
    nxt = close + timedelta(days=1)
    while nxt.weekday() >= 5:
        nxt += timedelta(days=1)
    return close <= now < nxt.replace(hour=9, minute=30)


def portfolio_estimate(closes: pd.DataFrame, est_date: str | None) -> dict:
    """不用等 Sheet：拿最新快照的持股，套美股收盤價（正股）和 Option Prices 的成交價（期權），
    再加上快照之後 Firstrade 成交紀錄裡的正股買賣，估出收盤後的總資產。13:30 的每日快照出來後以快照為準。"""
    as_of, totals = holdings_meta()
    res = {"generated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "date": est_date,
           "base_date": as_of, "base_total": totals.get("totalAssets")}
    if not est_date or not as_of or est_date <= as_of or totals.get("cash") is None:
        res["status"] = "snapshot_current"
        return res
    opt = json.loads((ROOT / "data" / "option_prices.json").read_text(encoding="utf-8")).get("by_date", {}).get(est_date, {})
    cash = float(totals["cash"])
    rows, missing = [], []
    shares = {}
    for p in read_positions():
        if p.get("type") == "option":
            q = opt.get(f'{p["symbol"]}|{p["name"]}', {})
            if q.get("price") is not None:
                val = q["price"] * p["shares"] * USD_TWD
            else:
                val = p.get("value") or 0
                missing.append(p["name"])
            rows.append({"symbol": p["symbol"], "name": p["name"], "type": "option", "value": round(val),
                         "prev": p.get("value"), "price": q.get("price")})
        else:
            shares[p["symbol"]] = shares.get(p["symbol"], 0) + (p.get("shares") or 0)
            rows.append({"symbol": p["symbol"], "name": p["name"], "type": "stock", "prev": p.get("value")})
    applied, skipped = [], []
    for t in read_trades():
        if not (as_of < t.get("date", "") <= est_date):
            continue
        if t.get("type") != "stock":
            skipped.append(f'{t["date"]} {t.get("side")} {t.get("description") or t["symbol"]}')
            continue
        sign = 1 if t.get("side") == "買進" else -1
        shares[t["symbol"]] = shares.get(t["symbol"], 0) + sign * t["qty"]
        cash -= sign * t["qty"] * t["price"] * USD_TWD
        applied.append(f'{t["date"]} {t["side"]} {t["symbol"]} {t["qty"]} 股 @ {t["price"]}')
        if not any(r["symbol"] == t["symbol"] and r["type"] == "stock" for r in rows):
            rows.append({"symbol": t["symbol"], "name": t["symbol"], "type": "stock", "prev": 0})
    for r in rows:
        if r["type"] != "stock":
            continue
        n = shares.get(r["symbol"], 0)
        c = closes[r["symbol"]].dropna() if r["symbol"] in closes.columns else pd.Series(dtype=float)
        c = c[[str(d.date()) <= est_date for d in c.index]] if len(c) else c
        px = float(c.iloc[-1]) if len(c) and str(c.index[-1].date()) == est_date else None
        if px is None and after_close(est_date):
            # Yahoo 的日線有時收盤後好幾個小時還沒有當天那根（指數有、個股沒有）；收盤後到隔天開盤前，報價就是當天收盤價
            try:
                px = float(yf.Ticker(r["symbol"]).fast_info["last_price"]); r["source"] = "quote"
            except Exception as e:
                print(f"  {r['symbol']} 報價：{e}", flush=True)
        if px:
            r["price"] = r4(px); r["value"] = round(n * px * USD_TWD)
        else:
            r["value"] = r.get("prev") or 0
            missing.append(r["symbol"])
        r["shares"] = n
    rows = [r for r in rows if not (r["type"] == "stock" and r.get("shares") == 0)]
    stocks = [r for r in rows if r["type"] == "stock"]
    if stocks and sum(r["symbol"] in missing for r in stocks) > len(stocks) * 0.3:
        res.update({"status": "waiting", "missing": missing})
        return res
    total = round(cash + sum(r["value"] for r in rows))
    base = totals.get("totalAssets")
    res.update({"status": "estimate", "total": total, "cash": round(cash),
                "change": None if base is None else total - base,
                "pct": None if not base else round((total - base) / base * 100, 2),
                "positions": rows, "missing": missing, "trades_applied": applied, "trades_skipped": skipped})
    return res


def chart_universe(watch_syms: list[str]) -> list[str]:
    """看盤頁／個股頁會用到的代號：持股（含期權標的）、自選、交易系統追蹤、選股雷達前 40 名。"""
    syms = set(watch_syms) | {p["symbol"] for p in read_positions()}
    for f, key, top in (("trading_signals.json", "stocks", None), ("screener.json", "candidates", 40)):
        try:
            rows = json.loads((ROOT / "data" / f).read_text(encoding="utf-8")).get(key) or []
            if top:
                rows = sorted(rows, key=lambda r: -(r.get("quant_score") or 0))[:top]
            syms |= {r["symbol"] for r in rows if r.get("symbol")}
        except Exception:
            pass
    return sorted(s for s in syms if re.fullmatch(r"[A-Z][A-Z0-9.\-]{0,9}", s))


def write_prices(syms: list[str]) -> int:
    """兩年日 K（開高低收），寫 data/app/prices/<代號>.json：{"d":[日期...],"o":[],"h":[],"l":[],"c":[]}。
    抓不到的代號保留上一次的檔，不刪。"""
    OUT_PRICES.mkdir(parents=True, exist_ok=True)
    n = 0
    for i in range(0, len(syms), 50):
        part = syms[i:i + 50]
        df = None
        for _ in range(2):
            try:
                df = yf.download(part, period="2y", interval="1d", progress=False, threads=True, auto_adjust=False)
                if df is not None and not df.empty:
                    break
            except Exception as e:
                print(f"  日K下載失敗：{e}", flush=True)
            time.sleep(10)
        if df is None or df.empty:
            continue
        if not isinstance(df.columns, pd.MultiIndex):
            df.columns = pd.MultiIndex.from_product([df.columns, part])
        for t in part:
            try:
                k = df[["Open", "High", "Low", "Close"]].xs(t, axis=1, level=1).dropna()
            except KeyError:
                continue
            if len(k) < 20:
                continue
            rec = {"symbol": t, "updated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "d": [str(x.date()) for x in k.index]}
            for col, short in (("Open", "o"), ("High", "h"), ("Low", "l"), ("Close", "c")):
                rec[short] = [r4(x) for x in k[col].tolist()]
            (OUT_PRICES / f"{t}.json").write_text(json.dumps(rec, separators=(",", ":")), encoding="utf-8")
            n += 1
        time.sleep(4)
    have = sorted(f.stem for f in OUT_PRICES.glob("*.json") if f.stem != "index")
    (OUT_PRICES / "index.json").write_text(json.dumps({"generated": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                                                       "symbols": have}, separators=(",", ":")), encoding="utf-8")
    return n


def main() -> None:
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    prev = json.loads(OUT.read_text(encoding="utf-8")) if OUT.exists() else {}
    out = {"generated": now, "errors": []}

    # 1. 大盤、產業 ETF、自選股＋持股（一起抓 1 年）
    try:
        watch = json.loads((ROOT / "data" / "watchlist.json").read_text(encoding="utf-8"))
    except Exception:
        watch = []
    held = sorted({p["symbol"] for p in read_positions() if not p.get("type")})
    as_of, _ = holdings_meta()
    traded = {t["symbol"] for t in read_trades() if t.get("type") == "stock" and as_of and t.get("date", "") > as_of}
    watch_syms = sorted(set(watch) | set(held) | traded)
    base = list(INDICES) + list(SECTOR_ETFS.values()) + watch_syms
    print(f"大盤／ETF／自選 {len(base)} 檔", flush=True)
    df = download(sorted(set(base)), "1y")
    out["indices"] = []
    for t, name in INDICES.items():
        c = series(df, "Close", t)
        if len(c) >= 2:
            out["indices"].append({"symbol": t, "name": name, "last": r4(c.iloc[-1]), "chg": change(c, 1), "w1": change(c, 5),
                                   "m1": change(c, 21), "date": str(c.index[-1].date()), "spark": [r4(x) for x in c.iloc[-30:]]})
    out["sectors"] = [{"name": n, "etf": e, "ret": {p: change(series(df, "Close", e), o) for p, o in PERIODS.items()}}
                      for n, e in SECTOR_ETFS.items() if len(series(df, "Close", e)) >= 2]
    closes = df["Close"] if not df.empty else pd.DataFrame()
    w = closes[[s for s in watch_syms + ["^GSPC", "^IXIC"] if s in closes.columns]].dropna(how="all")
    out["watch"] = {"dates": [str(d.date()) for d in w.index], "watchlist": watch, "held": held,
                    "series": {s: [r4(x) for x in w[s].tolist()] for s in w.columns}}

    # 1b. 收盤後估算總資產（不用等 Sheet；13:30 快照出來後 App 以快照為準）
    try:
        spx = series(df, "Close", "^GSPC")
        est = portfolio_estimate(closes, str(spx.index[-1].date()) if len(spx) else None)
        OUT_EST.write_text(json.dumps(est, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"估算：{est.get('date')} {est.get('status')} 總資產 {est.get('total')} 變動 {est.get('change')}，"
              f"缺價 {est.get('missing')}，套用成交 {len(est.get('trades_applied', []))}、未計入 {est.get('trades_skipped')}", flush=True)
    except Exception as e:
        print(f"估算失敗：{e}", flush=True); out["errors"].append("收盤後估算失敗")

    # 1c. 看盤頁／個股頁的日 K
    try:
        cu = chart_universe(watch_syms)
        print(f"日K {len(cu)} 檔", flush=True)
        print(f"日K 寫入 {write_prices(cu)} 檔", flush=True)
    except Exception as e:
        print(f"日K失敗：{e}", flush=True); out["errors"].append("個股日K沿用上一次")

    # 2. S&P 500 熱力圖、Nasdaq 100 名單（抄底怪物的市場範圍）
    try:
        spx = sp500()
        print(f"S&P 500 {len(spx)} 檔", flush=True)
        dfu = download(sorted(spx), "6mo")
        out["heat_us"] = heat_rows(dfu, sorted(spx), spx, HEAT_TOP)
        out["sp500"] = sorted(spx)
    except Exception as e:
        print(f"S&P 500 失敗：{e}", flush=True); out["errors"].append("S&P 500 熱力圖沿用上一次")
        out["heat_us"], out["sp500"] = prev.get("heat_us", []), prev.get("sp500", [])
    try:
        out["ndx"] = nasdaq100()
    except Exception as e:
        print(f"Nasdaq 100 失敗：{e}", flush=True); out["errors"].append("Nasdaq 100 成分股名單沿用上一次")
        out["ndx"] = prev.get("ndx") or []

    # 3. 台股上市櫃：熱力圖＋抄底怪物
    try:
        tw = taiwan()
        print(f"台股 {len(tw)} 檔", flush=True)
        dft = download(sorted(tw), "1y")
        out["heat_tw"] = heat_rows(dft, sorted(tw), {k: v[:2] for k, v in tw.items()}, HEAT_TOP)
        rows = bottom_rows(dft, sorted(tw))
        dates = [series(dft, "Close", t).index[-1] for t in list(rows)[:50]]
        OUT_TW.write_text(json.dumps({"date": str(max(dates).date()) if dates else None, "windows": list(BOTTOM_WINDOWS),
                                      "names": {k: tw[k][0] for k in rows}, "market": {k: tw[k][2] for k in rows}, "rows": rows},
                                     ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    except Exception as e:
        print(f"台股失敗：{e}", flush=True); out["errors"].append("台股熱力圖與抄底資料沿用上一次")
        out["heat_tw"] = prev.get("heat_tw", [])

    if not out["indices"] and prev:
        raise RuntimeError("大盤資料全部抓不到，不覆蓋舊檔")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"完成：大盤 {len(out['indices'])}、產業 {len(out['sectors'])}、自選 {len(out['watch']['series'])}、"
          f"美股熱力 {len(out['heat_us'])}、台股熱力 {len(out['heat_tw'])}；錯誤 {out['errors']}", flush=True)


if __name__ == "__main__":
    main()

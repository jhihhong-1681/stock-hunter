"""每日抓「選股雷達高分標的」的近月 call 收盤價 → data/option_chains.json（給 Duet 模擬帳戶 D 用）。

阿紘 2026-12-30 要求：模擬帳戶 D 照選股評分操作，也要練期權；Duet 雲端讀不到期權報價，所以由這裡抓好存檔。
- 標的：screener.json 候選裡，合併 14 天內新聞分後總分 ≥ 72、判定「通過」、沒有紅線的（最多 15 檔，總分高的先）。
  總分算法跟頁面 enrich() 一樣（utils/scoring.py）。
- 合約：距到期 30–60 天的到期日（最多 3 個），履約價在標的價 97%–112%（價平到約 10% 價外）的 call。
- 追蹤：出現過的合約到期前每天繼續抓（D 買進後標的分數掉下來也要有價格），不用另外維護持倉清單。
- 價格：收盤後 bid/ask 通常是 0，只有成交價 lastPrice；lastTrade 不是當天就標 stale。
- 保留最近 10 個交易日的價格（by_date），排程漏讀一天可以補。
只在 GitHub Actions 跑（雲端 Claude 連不到 Yahoo）。失敗不影響 option_prices.json。
"""
import json
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from utils.scoring import score_news, total_score  # noqa: E402

OUT = ROOT / "data" / "option_chains.json"
MIN_SCORE = 72
MAX_NAMES = 15
DTE_MIN, DTE_MAX, MAX_EXPIRIES = 30, 60, 3
STRIKE_LO, STRIKE_HI = 0.97, 1.12
KEEP_DAYS = 10
MAX_CHAIN_CALLS = 80          # 每次最多查幾個 (代號, 到期日)，避免被 Yahoo 限流


def asof_date() -> date:
    now_et = datetime.now(ZoneInfo("America/New_York"))
    d = now_et.date()
    if now_et.hour < 16:
        d -= timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d


def pick_candidates(today: date) -> list:
    scr = json.loads((ROOT / "data" / "screener.json").read_text(encoding="utf8"))
    news_path = ROOT / "data" / "news_scores.json"
    news = json.loads(news_path.read_text(encoding="utf8")).get("scores", {}) if news_path.exists() else {}
    out = []
    for c in scr.get("candidates", []):
        if "pillars" not in c or c.get("verdict") != "通過" or c.get("veto"):
            continue
        n = news.get(c["symbol"])
        if n and n.get("asof") and (today - date.fromisoformat(n["asof"])).days > 14:
            n = None
        pct, _, nveto = score_news(n)
        if nveto:
            continue
        tot = total_score({**c["pillars"], "消息": pct})
        if tot >= MIN_SCORE:
            out.append({"symbol": c["symbol"], "total": tot, "kind": c.get("kind"), "price": round(float(c["price"]), 4),
                        "price_date": scr.get("price_date")})
    out.sort(key=lambda x: -x["total"])
    return out[:MAX_NAMES]


def row_to_rec(r, sym, exp, asof, pd):
    def num(k):
        v = r.get(k)
        return float(v) if v is not None and pd.notna(v) else None
    ltd = r.get("lastTradeDate")
    last_trade = pd.Timestamp(ltd).strftime("%Y-%m-%d") if ltd is not None and pd.notna(ltd) else None
    last = num("lastPrice")
    return {"symbol": sym, "expiry": exp, "strike": num("strike"), "last": last, "bid": num("bid") or None,
            "ask": num("ask") or None, "volume": num("volume"), "oi": num("openInterest"),
            "iv": round(num("impliedVolatility"), 4) if num("impliedVolatility") else None,
            "lastTrade": last_trade, "stale": not (last and last_trade == asof.isoformat())}


def main():
    import pandas as pd
    import yfinance as yf

    asof = asof_date()
    old = json.loads(OUT.read_text(encoding="utf8")) if OUT.exists() else {}
    tracked = {k: v for k, v in (old.get("tracked") or {}).items() if v["expiry"] >= asof.isoformat()}
    cands = pick_candidates(asof)
    print(f"asof {asof}：高分標的 {len(cands)} 檔 {[c['symbol'] for c in cands]}，續追合約 {len(tracked)} 口")

    # 要查的 (代號, 到期日)：先續追持有中的，再新候選
    want, new_strikes = {}, {}
    for v in tracked.values():
        want.setdefault((v["symbol"], v["expiry"]), set())
    errors = []
    for c in cands:
        try:
            exps = yf.Ticker(c["symbol"]).options or ()
        except Exception as e:  # noqa: BLE001
            errors.append(f"{c['symbol']} 到期日清單：{type(e).__name__}")
            continue
        ok = [e for e in exps if DTE_MIN <= (date.fromisoformat(e) - asof).days <= DTE_MAX][:MAX_EXPIRIES]
        if not ok:
            errors.append(f"{c['symbol']} 沒有 {DTE_MIN}–{DTE_MAX} 天的到期日")
        for e in ok:
            want.setdefault((c["symbol"], e), set())
            new_strikes[(c["symbol"], e)] = (c["price"] * STRIKE_LO, c["price"] * STRIKE_HI)

    contracts, calls = {}, 0
    for (sym, exp) in sorted(want, key=lambda k: (k not in {(v["symbol"], v["expiry"]) for v in tracked.values()}, k)):
        if calls >= MAX_CHAIN_CALLS:
            errors.append(f"超過每次 {MAX_CHAIN_CALLS} 個到期日上限，略過 {sym} {exp}")
            continue
        calls += 1
        try:
            df = yf.Ticker(sym).option_chain(exp).calls
        except Exception as e:  # noqa: BLE001
            errors.append(f"{sym} {exp}：{type(e).__name__}: {str(e)[:60]}")
            continue
        keep_ids = {k for k, v in tracked.items() if v["symbol"] == sym and v["expiry"] == exp}
        lo, hi = new_strikes.get((sym, exp), (None, None))
        for _, r in df.iterrows():
            cid = r["contractSymbol"]
            in_band = lo is not None and lo <= float(r["strike"]) <= hi
            if cid in keep_ids or in_band:
                contracts[cid] = row_to_rec(r, sym, exp, asof, pd)
                if cid not in tracked:
                    tracked[cid] = {"symbol": sym, "expiry": exp, "strike": float(r["strike"]), "first_seen": asof.isoformat()}

    print(f"查了 {calls} 個到期日，取得 {len(contracts)} 口合約")
    for e in errors:
        print("  !", e)
    if not contracts and not cands:
        print("沒有高分標的也沒有續追合約，照樣寫檔（空清單）")
    elif not contracts:
        print("一口都沒抓到，不寫檔")
        return

    by_date = old.get("by_date", {})
    by_date[asof.isoformat()] = contracts
    by_date = dict(sorted(by_date.items())[-KEEP_DAYS:])
    out = {"generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S+00:00"), "asof": asof.isoformat(),
           "note": "給 Duet 模擬帳戶 D：高分標的（總分≥72、通過、無紅線）30–60 天 call，價平到約 10% 價外；價格＝每股權利金 USD，"
                   "last=收盤成交價，stale=當天沒成交；by_date 保留 10 個交易日；tracked=到期前每天續抓的合約",
           "rules": {"min_score": MIN_SCORE, "dte": [DTE_MIN, DTE_MAX], "strike_band": [STRIKE_LO, STRIKE_HI]},
           "candidates": cands, "errors": errors, "tracked": tracked, "by_date": by_date}
    OUT.write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf8")


if __name__ == "__main__":
    main()

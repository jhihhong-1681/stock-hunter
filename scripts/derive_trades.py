"""從每日快照（portfolio-calendar/holdings.js）的 git 歷史推算買賣點 → data/app/trades_derived.json。

為什麼：Firstrade 成交紀錄 trades.js 靠桌機排程，停在 12/10；但阿紘幾乎每天手動更新 Sheet，
雲端快照每天把持股股數、總投入寫進 holdings.js。比對相鄰兩天的股數就知道哪天買賣（阿紘 2026-12-31 要求）。

規則：
- 同一個快照日期（asOf）有多個 commit 時取最後一個（手動修正過的版本）。
- 正股用代號比對；期權用「代號＋名稱」比對（type: "option"）。
- 股數增加 = 買進，價格 ≈ Δ總投入(NT$) ÷ 31 ÷ Δ股數；減少或整筆不見 = 賣出，價格用當天快照的現價（期權用現值反推權利金），
  部位已經不見就用前一天的。全部標 est: true（推算）。
- 日期用快照的 asOf（Sheet 日期），實際成交可能早一兩天。
- 只輸出 trades.js 最後一天之後的推算；之前的 App 直接用 trades.js（真正成交紀錄）。
- 賣出開倉（價差單的賣方腳、賣 Put）：Sheet 裡賣方腳的股數、總投入也是正數，快照分不出買賣方向（2026-12-31 查證：
  12/14 ORCL 12/18 95 Put 是賣出開倉，快照記 shares 100、invested 10540）。所以
  (1) Sheet 股數填負數的一律當賣方腳（阿紘之後可以這樣標）；
  (2) 否則 trades.js 之後「同一天新出現、同代號同到期日同 Call/Put、股數相同、履約價不同」的兩腳認成垂直價差單（買方價差）：
      Put 價差低履約價那腳、Call 價差高履約價那腳是賣方腳，標 spread（推算）。
  賣方腳開倉＝賣出開倉、平倉＝買回平倉；平倉價用 closedPositions 的已實現損益反推（買方：(投入+損益)/31/股數，賣方：(收到−損益)/31/股數）。
另外輸出 data/app/options_closed.json：每筆已平倉期權的開倉日、到期天數、投入、已實現損益（App 交易頁「期權成績單」用；
價差單兩腳併成一筆，淨成本＝買方投入−賣方收到）。來源（Paradigm／Oxford Club／Banyan Hill／自己研究）不在這裡：
那是付費電子報內容，不進公開 repo，App 在手機上用研究監控日誌和交易紀錄比對。
"""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATH = "portfolio-calendar/holdings.js"
OUT = ROOT / "data" / "app" / "trades_derived.json"
OUT_CLOSED = ROOT / "data" / "app" / "options_closed.json"
USD_TWD = 31


def git(*args: str) -> str:
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout


def js_obj(s: str) -> dict | None:
    try:
        return json.loads(re.sub(r"([{,]\s*)([A-Za-z_]\w*)\s*:", r'\1"\2":', s))
    except Exception:
        return None


def parse(text: str) -> tuple[str | None, list[dict]]:
    m = re.search(r'asOf:\s*"(\d{4}-\d{2}-\d{2})"', text)
    seg = text.split("positions:", 1)[1] if "positions:" in text else ""
    seg = seg.split("closedPositions", 1)[0]
    rows = [js_obj(x) for x in re.findall(r"\{[^{}]*\}", seg)]
    return (m.group(1) if m else None), [r for r in rows if r and r.get("symbol")]


def key(p: dict) -> str:
    return f"O|{p['symbol']}|{str(p.get('name', '')).strip().lower()}" if p.get("type") == "option" else f"S|{p['symbol']}"


def unit_price(p: dict | None) -> float | None:
    if not p:
        return None
    if p.get("type") == "option":
        sh, v = p.get("shares") or 0, p.get("value")
        return round(v / USD_TWD / sh, 4) if sh and v is not None else None
    return p.get("price")


def merged(rows: list[dict]) -> dict[str, dict]:
    """同一部位分成多列時（例如同代號兩列）股數、總投入加總。"""
    m: dict[str, dict] = {}
    for p in rows:
        k = key(p)
        if k in m:
            m[k]["shares"] = (m[k].get("shares") or 0) + (p.get("shares") or 0)
            m[k]["invested"] = (m[k].get("invested") or 0) + (p.get("invested") or 0)
        else:
            m[k] = {**p}
    return m


def last_trade_date() -> str:
    try:
        text = (ROOT / "portfolio-calendar" / "trades.js").read_text(encoding="utf-8")
        ds = re.findall(r'date:\s*"(\d{4}-\d{2}-\d{2})"', text)
        return max(ds) if ds else ""
    except OSError:
        return ""


OPT = re.compile(r"^([A-Z.\-]+)\s+(\d{1,2})/(\d{1,2})/(\d{2,4})\s+\$?([\d.]+)\s+(Call|Put)$", re.I)


def okey(name: str) -> tuple | None:
    """期權名稱 → (代號, 到期日, 履約價, C/P)。快照是 "SPY 12/24/26 735 Call"，trades.js 是 "XOM 08/21/2026 125.00 Call"。"""
    m = OPT.match(str(name or "").strip())
    if not m:
        return None
    y = int(m.group(4)); y = y + 2000 if y < 100 else y
    return (m.group(1).upper(), f"{y:04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}", float(m.group(5)), m.group(6)[0].upper())


def read_closed() -> list[dict]:
    text = (ROOT / PATH).read_text(encoding="utf-8")
    seg = text.split("closedPositions", 1)[1] if "closedPositions" in text else ""
    return [r for r in (js_obj(x) for x in re.findall(r"\{[^{}]*\}", seg)) if r]


def read_trades_js() -> list[dict]:
    text = (ROOT / "portfolio-calendar" / "trades.js").read_text(encoding="utf-8")
    return [r for r in (js_obj(x) for x in re.findall(r"\{[^{}]*\}", text.split("[", 1)[1] if "[" in text else "")) if r and r.get("date")]


def days(a: str, b: str) -> int:
    from datetime import date
    return (date.fromisoformat(b) - date.fromisoformat(a)).days


def main() -> None:
    commits = git("log", "--reverse", "--format=%H", "--", PATH).split()
    snaps: dict[str, list[dict]] = {}
    for c in commits:
        try:
            as_of, rows = parse(git("show", f"{c}:{PATH}"))
        except subprocess.CalledProcessError:
            continue
        if as_of and rows:
            snaps[as_of] = rows          # 同一天後面的 commit 覆蓋前面的
    dates = sorted(snaps)
    since = last_trade_date()
    closed = read_closed()
    realized_by = {}
    for c in closed:
        k = okey(c.get("name"))
        if k and c.get("realized") is not None:
            realized_by[k] = realized_by.get(k, 0) + c["realized"]

    # 每檔期權：第一次／最後一次出現在快照的日期、最大股數與投入
    seen: dict[tuple, dict] = {}
    for d in dates:
        for p in snaps[d]:
            if p.get("type") != "option":
                continue
            k = okey(p.get("name"))
            if not k:
                continue
            e = seen.setdefault(k, {"first": d, "last": d, "shares": 0, "invested": 0, "neg": False, "name": p.get("name")})
            e["last"] = d
            e["shares"] = max(e["shares"], abs(p.get("shares") or 0))
            e["invested"] = max(e["invested"], abs(p.get("invested") or 0))
            e["neg"] = e["neg"] or (p.get("shares") or 0) < 0
    # 賣方腳：股數負數；或 trades.js 之後同一天新開的垂直價差
    short: set[tuple] = {k for k, e in seen.items() if e["neg"]}
    spread_of: dict[tuple, str] = {}
    groups: dict[tuple, list[tuple]] = {}
    for k, e in seen.items():
        if e["first"] > since and e["first"] != dates[0]:
            groups.setdefault((e["first"], k[0], k[1], k[3], e["shares"]), []).append(k)
    for g, ks in groups.items():
        if len(ks) == 2 and ks[0][2] != ks[1][2]:
            lo, hi = sorted(ks, key=lambda x: x[2])
            sk = lo if g[3] == "P" else hi
            if not short & set(ks):
                short.add(sk)
            sid = f"{g[1]} {g[2]} {lo[2]:g}/{hi[2]:g}{g[3]}"
            for k in ks:
                spread_of[k] = sid

    out = []
    for prev_d, d in zip(dates, dates[1:]):
        if d <= since:
            continue
        pm, cm = merged(snaps[prev_d]), merged(snaps[d])
        for k in sorted(set(pm) | set(cm)):
            a, b = pm.get(k), cm.get(k)
            s0, s1 = abs((a or {}).get("shares") or 0), abs((b or {}).get("shares") or 0)
            if abs(s1 - s0) < 1e-9:
                continue
            ref = b or a
            is_opt = ref.get("type") == "option"
            ok = okey(ref.get("name")) if is_opt else None
            is_short = ok in short
            row = {"date": d, "symbol": ref["symbol"], "type": "option" if is_opt else "stock",
                   "name": ref.get("name") if is_opt else None, "qty": round(abs(s1 - s0), 4), "est": True}
            if ok in spread_of:
                row["spread"] = spread_of[ok]
            if is_short:
                row["short"] = True
            if s1 > s0:
                di = abs((b or {}).get("invested") or 0) - abs((a or {}).get("invested") or 0)
                row.update(side="賣出開倉" if is_short else "買進", price=round(di / USD_TWD / (s1 - s0), 4) if di > 0 else None)
            else:
                px = unit_price(b) or unit_price(a)
                if is_opt and not b and ok in realized_by and s0:     # 整筆平倉：用已實現損益反推平倉價
                    inv = abs((a or {}).get("invested") or 0)
                    px = round(((inv - realized_by[ok]) if is_short else (inv + realized_by[ok])) / USD_TWD / s0, 4)
                row.update(side="買回平倉" if is_short else "賣出", price=px)
            out.append(row)

    # 期權成績單：每筆已平倉期權
    tj = read_trades_js()
    buys: dict[tuple, dict] = {}
    for t in tj:
        if t.get("type") != "option" or not re.search(r"buy", str(t.get("side")), re.I):
            continue
        k = okey(t.get("description"))
        if not k:
            continue
        e = buys.setdefault(k, {"first": t["date"], "cost": 0.0})
        e["first"] = min(e["first"], t["date"])
        e["cost"] += (t.get("qty") or 0) * (t.get("price") or 0) * 100 * USD_TWD
    rows = []
    for c in closed:
        k = okey(c.get("name"))
        if not k or c.get("realized") is None:
            continue
        s, b = seen.get(k), buys.get(k)
        opened = min(x for x in [(s or {}).get("first"), (b or {}).get("first")] if x) if (s or b) else None
        inv = (s or {}).get("invested") or round((b or {}).get("cost") or 0)
        if not opened or not inv:
            continue
        nxt = [d for d in dates if s and d > s["last"]]
        closed_on = min(nxt[0] if nxt else k[1], k[1])
        rows.append({"symbol": k[0], "name": c["name"], "expiry": k[1], "strike": k[2], "cp": k[3], "opened": opened, "closed": closed_on,
                     "dte": days(opened, k[1]), "invested": round(inv), "realized": round(c["realized"]), "short": k in short,
                     "spread": spread_of.get(k), "from_snapshot": bool(s and s["first"] != dates[0])})
    # 價差單兩腳併成一筆
    merged_rows, by_spread = [], {}
    for r in rows:
        if r["spread"]:
            by_spread.setdefault(r["spread"], []).append(r)
        else:
            merged_rows.append({k: v for k, v in r.items() if k not in ("short", "spread")})
    for sid, legs in by_spread.items():
        if len(legs) != 2:
            merged_rows.extend({k: v for k, v in r.items() if k not in ("short", "spread")} for r in legs)
            continue
        net = sum(-r["invested"] if r["short"] else r["invested"] for r in legs)
        merged_rows.append({"symbol": legs[0]["symbol"], "name": sid + " 價差", "expiry": legs[0]["expiry"], "cp": legs[0]["cp"],
                            "opened": min(r["opened"] for r in legs), "closed": max(r["closed"] for r in legs), "dte": legs[0]["dte"],
                            "invested": net, "realized": sum(r["realized"] for r in legs), "spread": True, "from_snapshot": True})
    merged_rows.sort(key=lambda r: r["opened"])
    OUT_CLOSED.write_text(json.dumps({
        "note": "已平倉期權（closedPositions 的已實現損益 NT$；投入取快照最大總投入，快照之前用 trades.js 的買進成本）。dte＝開倉日到到期日的天數。價差單兩腳併成一筆，invested 是淨成本。",
        "trades": merged_rows,
    }, ensure_ascii=False, indent=0), encoding="utf-8")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "note": "從每日快照股數變化推算的買賣（est=true）；價格是估計值，日期是 Sheet 快照日期。trades.js 最後一天之前請用 trades.js。"
                "short=賣方腳（賣出開倉／買回平倉），spread=推算為同一組垂直價差。",
        "since": since, "first_snapshot": dates[0] if dates else None, "last_snapshot": dates[-1] if dates else None,
        "trades": out,
    }, ensure_ascii=False, indent=0), encoding="utf-8")
    print(f"快照 {len(dates)} 天（{dates[0] if dates else '-'}～{dates[-1] if dates else '-'}），trades.js 到 {since}，推算 {len(out)} 筆；"
          f"價差單 {len(by_spread)} 組、賣方腳 {len(short)} 腳；已平倉期權 {len(merged_rows)} 筆（closedPositions 期權 {sum(1 for c in closed if okey(c.get('name')))} 筆）")


if __name__ == "__main__":
    main()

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
"""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PATH = "portfolio-calendar/holdings.js"
OUT = ROOT / "data" / "app" / "trades_derived.json"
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
    out = []
    for prev_d, d in zip(dates, dates[1:]):
        if d <= since:
            continue
        pm, cm = merged(snaps[prev_d]), merged(snaps[d])
        for k in sorted(set(pm) | set(cm)):
            a, b = pm.get(k), cm.get(k)
            s0, s1 = (a or {}).get("shares") or 0, (b or {}).get("shares") or 0
            if abs(s1 - s0) < 1e-9:
                continue
            ref = b or a
            row = {"date": d, "symbol": ref["symbol"], "type": "option" if ref.get("type") == "option" else "stock",
                   "name": ref.get("name") if ref.get("type") == "option" else None, "qty": round(abs(s1 - s0), 4), "est": True}
            if s1 > s0:
                di = ((b or {}).get("invested") or 0) - ((a or {}).get("invested") or 0)
                row.update(side="買進", price=round(di / USD_TWD / (s1 - s0), 4) if di > 0 else None)
            else:
                row.update(side="賣出", price=unit_price(b) or unit_price(a))
            out.append(row)
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "note": "從每日快照股數變化推算的買賣（est=true）；價格是估計值，日期是 Sheet 快照日期。trades.js 最後一天之前請用 trades.js。",
        "since": since, "first_snapshot": dates[0] if dates else None, "last_snapshot": dates[-1] if dates else None,
        "trades": out,
    }, ensure_ascii=False, indent=0), encoding="utf-8")
    print(f"快照 {len(dates)} 天（{dates[0] if dates else '-'}～{dates[-1] if dates else '-'}），trades.js 到 {since}，推算 {len(out)} 筆")


if __name__ == "__main__":
    main()

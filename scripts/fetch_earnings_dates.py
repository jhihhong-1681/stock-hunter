"""持股的下次財報日 → data/app/earnings_dates.json（App 日曆「關鍵日期」用，灰色顯示）。

GitHub Actions「Earnings Dates」每天跑（yfinance，免費、不吃 Claude 用量）。
代號 = portfolio-calendar/holdings.js 的所有部位（正股 + 期權標的），ETF 沒有財報會列在 none。
抓不到（Yahoo 限流等）時沿用上次還沒過期的日期，列在 failed。
"""
import json
import re
import time
from datetime import date, datetime, timezone
from pathlib import Path

import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "app" / "earnings_dates.json"


def load_symbols():
    src = (ROOT / "portfolio-calendar" / "holdings.js").read_text(encoding="utf8")
    body = src[src.index("window.HOLDINGS"):]
    body = body[body.index("{"):].rstrip().rstrip(";")
    body = re.sub(r"(\{|,)\s*([A-Za-z_]\w*)\s*:", r'\1 "\2":', body)
    data = json.loads(body)
    return sorted({p["symbol"].strip().upper() for p in data["positions"] if p.get("symbol")})


def to_date(v):
    if isinstance(v, datetime):
        return v.date()
    if isinstance(v, date):
        return v
    try:
        return datetime.fromisoformat(str(v)[:10]).date()
    except Exception:
        return None


def next_earnings(sym, today):
    t = yf.Ticker(sym)
    dates = []
    try:
        cal = t.calendar or {}
        ed = cal.get("Earnings Date") if isinstance(cal, dict) else None
        if ed is not None:
            dates += [to_date(x) for x in (ed if isinstance(ed, (list, tuple)) else [ed])]
    except Exception:
        pass
    if not any(d and d >= today for d in dates):
        try:
            df = t.get_earnings_dates(limit=8)
            if df is not None:
                dates += [to_date(x) for x in df.index]
        except Exception:
            pass
    fut = sorted(d for d in dates if d and d >= today)
    return fut[0] if fut else None


def main():
    today = datetime.now(timezone.utc).date()
    old = json.loads(OUT.read_text(encoding="utf8")) if OUT.exists() else {}
    old_map = {e["symbol"]: e["date"] for e in old.get("events", []) if e.get("date", "") >= today.isoformat()}
    events, none, failed = [], [], []
    for sym in load_symbols():
        d = None
        for attempt in range(2):
            try:
                d = next_earnings(sym, today)
                break
            except Exception as e:
                print(sym, "error", e)
                time.sleep(3)
        if d:
            events.append({"date": d.isoformat(), "symbol": sym, "event": "財報"})
        elif sym in old_map:
            events.append({"date": old_map[sym], "symbol": sym, "event": "財報"})
            failed.append(sym)
        else:
            none.append(sym)
        time.sleep(0.6)
    events.sort(key=lambda e: (e["date"], e["symbol"]))
    OUT.write_text(json.dumps({"updated": today.isoformat(), "source": "yfinance", "events": events, "none": none, "failed": failed},
                              ensure_ascii=False, indent=1) + "\n", encoding="utf8")
    print(f"財報日 {len(events)} 檔，沒有日期 {len(none)} 檔，沿用舊值 {len(failed)} 檔")


if __name__ == "__main__":
    main()

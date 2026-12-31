"""美股盤中每 15 分鐘更新 App「我的價位圖」的日 K（阿紘 2026-12-31 選的做法：GitHub Actions 排程，免費、不用金鑰）。

讀 data/app/prices/index.json 的代號（由 build_app_market.py 每天 07:10、16:20 寫兩年日 K），
用 yfinance 抓最近 5 天的日 K（盤中當天那根是「到目前為止」的開高低收），蓋掉檔案裡同日期的 K 線、補上新的一天，
並在每個檔和 index.json 寫 updated（UTC）。美股常規盤（美東 9:30–16:00，週一到週五）以外不做事，
除非加 --force（手動測試用）。報價本身是 Yahoo 的，會有約 15 分鐘延遲。
"""
from __future__ import annotations

import json
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import yfinance as yf

ROOT = Path(__file__).resolve().parent.parent
DIR = ROOT / "data" / "app" / "prices"


def r4(x):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if x != x else float(f"{x:.4g}")


def in_session(now: datetime) -> bool:
    et = now.astimezone(ZoneInfo("America/New_York"))
    if et.weekday() >= 5:
        return False
    m = et.hour * 60 + et.minute
    return 9 * 60 + 30 <= m <= 16 * 60 + 20      # 收盤後多抓一輪，拿到正式收盤價


def main() -> None:
    now = datetime.now(timezone.utc)
    if "--force" not in sys.argv and not in_session(now):
        print("不在美股盤中，跳過")
        return
    idx = json.loads((DIR / "index.json").read_text(encoding="utf-8"))
    syms = idx.get("symbols") or []
    stamp = now.isoformat(timespec="seconds")
    n = 0
    for i in range(0, len(syms), 50):
        part = syms[i:i + 50]
        df = None
        for _ in range(2):
            try:
                df = yf.download(part, period="5d", interval="1d", progress=False, threads=True, auto_adjust=False)
                if df is not None and not df.empty:
                    break
            except Exception as e:
                print(f"下載失敗：{e}", flush=True)
            time.sleep(8)
        if df is None or df.empty:
            continue
        if not isinstance(df.columns, pd.MultiIndex):
            df.columns = pd.MultiIndex.from_product([df.columns, part])
        for t in part:
            f = DIR / f"{t}.json"
            try:
                rec = json.loads(f.read_text(encoding="utf-8"))
                k = df[["Open", "High", "Low", "Close"]].xs(t, axis=1, level=1).dropna()
            except (OSError, KeyError, ValueError):
                continue
            if k.empty:
                continue
            rows = {d: (rec["o"][j], rec["h"][j], rec["l"][j], rec["c"][j]) for j, d in enumerate(rec["d"])}
            for ts, r in k.iterrows():
                rows[str(ts.date())] = (r4(r["Open"]), r4(r["High"]), r4(r["Low"]), r4(r["Close"]))
            ds = sorted(rows)[-520:]
            rec.update(d=ds, o=[rows[d][0] for d in ds], h=[rows[d][1] for d in ds], l=[rows[d][2] for d in ds],
                       c=[rows[d][3] for d in ds], updated=stamp)
            f.write_text(json.dumps(rec, separators=(",", ":")), encoding="utf-8")
            n += 1
        time.sleep(3)
    idx["updated"] = stamp
    (DIR / "index.json").write_text(json.dumps(idx, separators=(",", ":")), encoding="utf-8")
    print(f"盤中更新 {n}/{len(syms)} 檔，{stamp}")


if __name__ == "__main__":
    main()

"""模擬帳戶（紙上交易）v3：滾動式調整、依評分決定投入金額、每天如實記錄損益與每筆交易的理由。純函式，不依賴網路。

設定（阿紘 2026-10-22 定）：資金 NT$100 萬；成長型約 70%、成熟型約 30%；依選股雷達的排行買進，之後每天依價格、基本面、新聞滾動調整，不必死守 2/3/4 萬。

【成交假設（v3，比 v2 保守）】訊號都在收盤後產生，**隔個交易日開盤價成交**，買進加 0.3%、賣出減 0.3% 滑價（約略反映跳空與買賣價差），
不含手續費。止損也是收盤跌破才預約、隔日開盤出場，所以跳空時出場價可能比止損價差很多——這是刻意的，比較貼近實際。

【每天做什麼】（scripts/paper_trade.py 呼叫；價格規則會補算每個交易日，基本面／新聞／排行的判斷在最新一天做）
1. 當天開盤：執行前一個交易日收盤後預約的單（先賣後買）。
2. 當天收盤：止損（硬規則）：收盤 ≤ 首批價 × 50% → 預約全出；跌到「止損價再跌 30%」且基本面通過、無紅線 → 預約開新一輪。
3. 汰弱：基本面「排除」或新聞紅線 → 全出；體質分 < 45 → 全出；基本面「警示」且新聞偏空（新聞分 ≤ 30）→ 減碼一半（每檔一次）；
   單檔市值 > 總資產 30% → 減到 25%。非止損的全出，30 天內不買回。
4. 加碼：(a) 價格規則（上一批價再跌 20%，或上漲後回落 25%），基本面要「通過」才加；
   (b) 評分加碼：總分 ≥ 72、還有批數、現價不比上一批高 10% 以上（不追高）、距上次買進 ≥ 10 天 → 加下一批。
4b. 類型改判：持股在 data/company_profiles.json 的人工登記類型與買進時不同 → 全出（30 天內不買回），名額由新類型的排行補位。
5. 補位：成長型最多 7 檔、成熟型最多 3 檔；空出來的名額，由該類型排行（總分 ≥ 60、基本面通過、無紅線、**公司類型已確認**——人工登記，或自動推定且把握度高）由高到低補；
   **同一產業（Yahoo sector）最多 2 檔**（兩個類型合計，產業未知不限）。
6. 金額依評分：每類型預算 = 類型比重 × 目前總資產；各檔「目標總額」∝ max(總分 − 55, 5)，單檔不超過等權的 2 倍；
   每檔仍分三批（首批 60%、其餘 3:4 分 40%，2026-12-04 由 2:3:4 改），第一批 = 目標 × 60%。分數越高買越多，分數降了之後的加碼會變小。
   既有持股若已投入不到首批目標的 85%，滾動調整時一次補足到首批目標（基本面通過、無紅線、不追高）。
7. 止盈不做（阿紘自己判斷）。對照組：同一天 100 萬全買 SPY 不動。
8. 每天寫進 state：淨值與當日損益、每檔持股當日漲跌、每筆交易的理由（含訊號日與開盤價）、當天操作日誌。
"""
from __future__ import annotations

from datetime import date

from utils.scoring import score_news, total_score
from utils.trading_system import Rules

CAPITAL_NTD = 1_000_000
SLEEVES = {"成長型": 0.70, "成熟型": 0.30}
MAX_NAMES = {"成長型": 7, "成熟型": 3}
MAX_PER_SECTOR = 2
# 三批占「目標總額」的比例。2026-12-04 由 2:3:4（首批 22%）改成首批 60%，後兩批 3:4 分剩下的 40%：
# 舊版首批太小，加碼又要等再跌 20%，結果現金一直放著（約 67%）；新版讓首批就接近目標部位，部署率拉到 60% 以上。
RATIO = (0.60, 0.40 * 3 / 7, 0.40 * 4 / 7)
TOPUP_MIN_FRAC = 0.85            # 既有持股已投入 < 首批目標 × 85% → 補足到首批目標（一次性底倉補足，不算一批）
TYPE_OK = ("已登記", "高")       # 買進前公司類型要確認：人工登記，或自動推定且把握度「高」；其餘先跳過
BASE_SCORE, MIN_W = 55, 5        # 目標金額 ∝ max(總分 − 55, 5)
MIN_ENTRY_SCORE = 60
CONVICTION_ADD_SCORE = 72
EXIT_HEALTH = 45
CONC_TRIGGER, CONC_TARGET = 0.30, 0.25
SLIP = 0.003                     # 單邊滑價
COOLDOWN_DAYS = 30               # 非止損出清後多久不買回
MAX_WAIT = 5                     # 預約單等不到開盤價（停牌、資料缺）最多等幾個交易日
VERSION = 3


def new_state(start_date: str, spy_px: float, capital: float = CAPITAL_NTD) -> dict:
    return {"version": VERSION, "start_date": start_date, "capital": capital, "fx": Rules().usd_twd, "cash": capital,
            "positions": {}, "reentry": {}, "cooldown": {}, "pending": [], "trades": [], "equity": [], "daily": [], "journal": [],
            "spy_start": spy_px, "last_date": start_date}


def rank_candidates(cands: list, news_all: dict, today: date) -> list:
    """合併新聞分後的總分排序（跟頁面 enrich() 同一個算法）。"""
    out = []
    for c in cands:
        if "pillars" not in c:
            continue
        n = fresh_news(news_all, c["symbol"], today)
        pct, _, nveto = score_news(n)
        tot = total_score({**c["pillars"], "消息": pct})
        out.append({**c, "total": tot, "news_pct": pct, "news": n, "veto_final": c.get("veto") or nveto})
    out.sort(key=lambda c: (bool(c["veto_final"]), -c["total"]))
    return out


def fresh_news(news_all: dict, sym: str, today: date):
    n = (news_all.get("scores") or {}).get(sym)
    if n and n.get("asof") and (today - date.fromisoformat(n["asof"])).days > 14:
        return None
    return n


def health(fund: float | None, news_pct: float) -> float | None:
    """持股的體質分：基本面與消息面照原權重（40:20）重新正規化。"""
    return None if fund is None else round((0.4 * fund + 0.2 * news_pct) / 0.6, 1)


def weights(items: list, cap_mult: float = 2.0) -> dict:
    """items = [(代號, 總分)] → 各檔占該類型預算的比重；單檔不超過等權的 cap_mult 倍。"""
    if not items:
        return {}
    raw = {s: max(sc - BASE_SCORE, MIN_W) for s, sc in items}
    tot = sum(raw.values())
    cap = cap_mult / len(items)
    return {s: min(v / tot, cap) for s, v in raw.items()}


def tranche_ntd(p: dict, n: int) -> float:
    return p["target"] * RATIO[n] / sum(RATIO)


def n_batches(p: dict) -> int:
    """已買批數（補足底倉的那筆不算一批）。"""
    return sum(1 for t in p["tranches"] if not t.get("topup"))


def type_confirmed(c: dict) -> bool:
    """候選的公司類型是否已確認（避免買進後才被人工改判，白付滑價）。"""
    return (c.get("kind_source"), c.get("kind_conf")) == TYPE_OK or c.get("kind_source") == "已登記"


def equity_now(state: dict) -> float:
    return state["cash"] + sum(p["shares"] * (p.get("last_px") or p["tranches"][-1]["price"]) * state["fx"] for p in state["positions"].values())


# ── 買賣（實際成交） ───────────────────────────────────────
def _buy(state: dict, kind: str, sym: str, d: str, px: float, ntd: float, why: str, extra: dict | None = None) -> bool:
    fx = state["fx"]
    shares = int(ntd / fx / px)
    cost = shares * px * fx
    if shares <= 0 or cost > state["cash"] + 1e-6:
        return False
    state["cash"] -= cost
    p = state["positions"].setdefault(sym, {"kind": kind, "tranches": [], "shares": 0, "cost_ntd": 0.0})
    p["tranches"].append({"date": d, "price": px, "shares": shares})
    p["shares"] += shares
    p["cost_ntd"] += cost
    p["last_px"] = px
    state["trades"].append({"date": d, "symbol": sym, "side": "買", "price": round(px, 4), "shares": shares, "ntd": round(cost), "why": why, **(extra or {})})
    return True


def _sell(state: dict, sym: str, d: str, px: float, why: str, frac: float = 1.0, extra: dict | None = None) -> dict:
    p = state["positions"][sym]
    shares = p["shares"] if frac >= 1 else max(int(p["shares"] * frac), 1)
    cost_part = p["cost_ntd"] * shares / p["shares"]
    proceeds = shares * px * state["fx"]
    state["cash"] += proceeds
    state["trades"].append({"date": d, "symbol": sym, "side": "賣" if frac >= 1 or shares >= p["shares"] else "減碼", "price": round(px, 4), "shares": shares,
                            "ntd": round(proceeds), "why": why, "pnl": round(proceeds - cost_part), **(extra or {})})
    p["shares"] -= shares
    p["cost_ntd"] -= cost_part
    if p["shares"] <= 0:
        return state["positions"].pop(sym)
    return p


# ── 預約單（收盤後產生，隔個交易日開盤成交） ────────────────
def queue(state: dict, d: str, sym: str, kind: str, side: str, why: str, origin: str, ntd: float | None = None, frac: float = 1.0,
          meta: dict | None = None, lines: list | None = None) -> bool:
    """每檔同時最多一張預約單（有賣單等著就不再下加碼單）。"""
    if any(o["sym"] == sym for o in state["pending"]):
        return False
    state["pending"].append({"sym": sym, "kind": kind, "side": side, "ntd": ntd, "frac": frac, "why": why, "origin": origin, "created": d, "meta": meta or {}})
    if lines is not None:
        amt = f"NT${ntd:,.0f}" if side == "buy" else ("全部" if frac >= 1 else f"{frac:.0%}")
        lines.append(f"預約 {'買進' if side == 'buy' else '賣出'} {sym}（{amt}，隔日開盤）：{why}")
    return True


def execute_pending(state: dict, d: str, opens: dict, lines: list):
    """d 這個交易日開盤：成交 created < d 的預約單，先賣後買。價格 = 開盤價 ± 滑價。"""
    due = [o for o in state["pending"] if o["created"] < d]
    keep = [o for o in state["pending"] if o["created"] >= d]
    for o in sorted(due, key=lambda o: o["side"] != "sell"):
        op = opens.get(o["sym"])
        if op is None or op != op:
            o["wait"] = o.get("wait", 0) + 1
            if o["wait"] < MAX_WAIT:
                keep.append(o)
            else:
                lines.append(f"取消 {o['sym']} 預約單：等不到開盤價")
            continue
        sym, extra = o["sym"], {"signal": o["created"], "open": round(float(op), 4)}
        if o["side"] == "sell":
            if sym not in state["positions"]:
                continue
            px = op * (1 - SLIP)
            old = _sell(state, sym, d, px, o["why"], o["frac"], extra)
            if o["meta"].get("reentry"):
                state["reentry"][sym] = o["meta"]["reentry"]
            elif sym not in state["positions"]:
                state["cooldown"][sym] = d
            if o["meta"].get("mark_trimmed") and sym in state["positions"]:
                state["positions"][sym]["trimmed"] = True
            lines.append(f"成交 賣出 {sym} @ ${px:g}（開盤 ${op:g}）：{o['why']}")
        else:
            px = op * (1 + SLIP)
            new = sym not in state["positions"]
            if _buy(state, o["kind"], sym, d, px, o["ntd"], o["why"], extra):
                p = state["positions"][sym]
                if new:
                    p.update({k: v for k, v in o["meta"].items() if k != "reentry_sym"})
                    state["reentry"].pop(sym, None)
                p["peak"] = px
                if o["meta"].get("topup"):
                    p["tranches"][-1]["topup"] = True
                lines.append(f"成交 買進 {sym} @ ${px:g}（開盤 ${op:g}）：{o['why']}")
            else:
                lines.append(f"未成交 {sym}：現金不足或金額不足一股")
    state["pending"] = keep


# ── 每個交易日收盤的價格規則（止損、加碼） ───────────────────
def step_day(state: dict, d: str, closes: dict, rules: Rules, add_ok: set, lines: list):
    """closes = {代號: 收盤價}。止損一律預約；加碼只對 add_ok（基本面通過、無紅線）裡的代號。"""
    for sym in list(state["positions"]):
        px = closes.get(sym)
        if px is None:
            continue
        p = state["positions"][sym]
        p["last_px"] = px
        first, last = p["tranches"][0]["price"], p["tranches"][-1]["price"]
        p["peak"] = max(p.get("peak", last), px)
        avg = p["cost_ntd"] / state["fx"] / p["shares"]
        if px <= first * (1 - rules.stop_from_first):
            re_px = round(first * (1 - rules.stop_from_first) * (1 - rules.reentry_drop), 4)
            queue(state, d, sym, p["kind"], "sell", f"止損：收盤 ${px:g} ≤ 首批價 ${first:g} 的 50%", "close",
                  meta={"reentry": {"kind": p["kind"], "px": re_px, "stop_date": d}}, lines=lines)
            continue
        n = n_batches(p)
        if n < len(RATIO) and sym in add_ok and p.get("target"):
            by_step = px <= last * (1 - rules.add_step)
            by_rebound = p["peak"] >= avg * (1 + rules.rebound_min_gain) and px <= p["peak"] * (1 - rules.rebound_pullback)
            if by_step or by_rebound:
                why = (f"加碼第 {n + 1} 批：收盤 ${px:g} 較上一批價 ${last:g} 再跌 {1 - px / last:.0%}" if by_step
                       else f"加碼第 {n + 1} 批：上漲後從高點 ${p['peak']:g} 回落 {1 - px / p['peak']:.0%}")
                queue(state, d, sym, p["kind"], "buy", why, "close", ntd=tranche_ntd(p, n), lines=lines)


# ── 最新一天收盤後的滾動調整（產生預約單） ──────────────────
def rebalance(state: dict, d: str, ranked: list, info: dict, rules: Rules) -> list:
    """info = {持股代號: {verdict, veto, news_pct, fund, health, price}}。回傳操作日誌（以 [調整] 開頭）。"""
    lines = []
    by_sym = {c["symbol"]: c for c in ranked}
    # 1. 汰弱
    for sym, p in list(state["positions"].items()):
        h = info.get(sym)
        if not h:
            continue
        p["last_px"] = h["price"]
        if h.get("veto") or h["verdict"] == "排除":
            queue(state, d, sym, p["kind"], "sell", f"紅線出場：{h['veto']}" if h.get("veto") else "基本面判定「排除」，出清", "rebalance", lines=lines)
        elif h.get("kind_now") in SLEEVES and h["kind_now"] != p["kind"]:
            queue(state, d, sym, p["kind"], "sell", f"公司類型改判（{p['kind']}→{h['kind_now']}，人工登記），出清後由排行重新判斷", "rebalance", lines=lines)
        elif h.get("health") is not None and h["health"] < EXIT_HEALTH:
            queue(state, d, sym, p["kind"], "sell", f"體質分 {h['health']} < {EXIT_HEALTH}，出清", "rebalance", lines=lines)
        elif h["verdict"] == "警示" and h["news_pct"] <= 30 and not p.get("trimmed"):
            queue(state, d, sym, p["kind"], "sell", f"基本面警示且新聞偏空（新聞分 {h['news_pct']:.0f}），減碼一半", "rebalance",
                  frac=0.5, meta={"mark_trimmed": True}, lines=lines)
    exiting = {o["sym"] for o in state["pending"] if o["side"] == "sell" and o["frac"] >= 1}
    eq = equity_now(state)
    for sym, p in list(state["positions"].items()):                 # 集中度
        val = p["shares"] * p["last_px"] * state["fx"]
        if sym not in exiting and val > CONC_TRIGGER * eq:
            queue(state, d, sym, p["kind"], "sell", f"單檔占總資產 {val / eq:.0%} > {CONC_TRIGGER:.0%}，減到 {CONC_TARGET:.0%}", "rebalance",
                  frac=1 - CONC_TARGET * eq / val, lines=lines)
    # 2. 分數、目標金額、補位候選（每類型：留下的 + 補位）
    staying = {s: p for s, p in state["positions"].items() if s not in exiting}
    sectors: dict = {}
    for s, p in staying.items():
        if p.get("sector"):
            sectors[p["sector"]] = sectors.get(p["sector"], 0) + 1
    plan = {}
    for kind, w in SLEEVES.items():
        held = [s for s, p in staying.items() if p["kind"] == kind]
        for s in held:
            c = by_sym.get(s)
            if c:
                staying[s]["score"] = c["total"]
                staying[s]["name"] = c.get("name", s)
                staying[s].setdefault("sector", c.get("sector"))
        items = [(s, staying[s].get("score", 65.0)) for s in held]
        free = MAX_NAMES[kind] - len(items)
        picks, skipped, unconfirmed = [], [], []

        def ok_sector(c):
            sec = c.get("sector")
            return not sec or sectors.get(sec, 0) < MAX_PER_SECTOR

        def take(c):
            picks.append(c)
            if c.get("sector"):
                sectors[c["sector"]] = sectors.get(c["sector"], 0) + 1

        for s, r in list(state["reentry"].items()):              # 止損後再進場優先
            c = by_sym.get(s)
            if r["kind"] == kind and c and len(picks) < free and c["price"] <= r["px"] and c["verdict"] == "通過" and not c["veto_final"] \
                    and s not in state["positions"] and ok_sector(c):
                take({**c, "_reentry": True})
        for c in ranked:
            if len(picks) >= free:
                break
            if c["kind"] != kind or c["verdict"] != "通過" or c["veto_final"] or c["total"] < MIN_ENTRY_SCORE:
                continue
            if not type_confirmed(c):
                unconfirmed.append(c["symbol"])
                continue
            if c["symbol"] in state["positions"] or c["symbol"] in state["reentry"] or any(o["sym"] == c["symbol"] for o in state["pending"]):
                continue
            cd = state["cooldown"].get(c["symbol"])
            if cd and (date.fromisoformat(d) - date.fromisoformat(cd)).days < COOLDOWN_DAYS:
                continue
            if not ok_sector(c):
                skipped.append(f"{c['symbol']}（{c['sector']} 已滿 {MAX_PER_SECTOR} 檔）")
                continue
            take(c)
        if skipped:
            lines.append(f"[調整] {kind}跳過：" + "、".join(skipped[:6]))
        if unconfirmed and len(picks) < free:
            lines.append(f"[調整] {kind}類型未確認、先不買（請登記 data/company_profiles.json）：" + "、".join(unconfirmed[:6]))
        wts = weights(items + [(c["symbol"], c["total"]) for c in picks])
        for s, _ in items:
            staying[s]["target"] = round(w * eq * wts[s])
        plan[kind] = (picks, wts, w * eq)
    # 3. 評分加碼
    for sym, p in staying.items():
        c = by_sym.get(sym)
        n = n_batches(p)
        if not c or n >= len(RATIO) or c["verdict"] != "通過" or c["veto_final"] or c["total"] < CONVICTION_ADD_SCORE or not p.get("target"):
            continue
        last_buy = date.fromisoformat(p["tranches"][-1]["date"])
        if (date.fromisoformat(d) - last_buy).days < 10 or c["price"] > p["tranches"][-1]["price"] * 1.10:
            continue
        queue(state, d, sym, p["kind"], "buy", f"評分加碼第 {n + 1} 批：總分 {c['total']} ≥ {CONVICTION_ADD_SCORE}，現價未追高", "rebalance",
              ntd=tranche_ntd(p, n), lines=lines)
    # 3b. 補足底倉：已投入不到首批目標 85% 的持股，一次補到首批目標（用持股自己的基本面判定，不要求還在選股名單內）
    for sym, p in staying.items():
        h = info.get(sym)
        if not h or h["verdict"] != "通過" or h.get("veto") or not p.get("target"):
            continue
        if any(t.get("topup") for t in p["tranches"]) or h["price"] > p["tranches"][-1]["price"] * 1.10:
            continue
        want = p["target"] * RATIO[0]
        if p["cost_ntd"] < want * TOPUP_MIN_FRAC:
            queue(state, d, sym, p["kind"], "buy", f"補足底倉：已投入 NT${p['cost_ntd']:,.0f} < 首批目標 NT${want:,.0f} 的 {TOPUP_MIN_FRAC:.0%}，補足（2026-12-04 新規則）",
                  "rebalance", ntd=want - p["cost_ntd"], meta={"topup": True}, lines=lines)
    # 4. 補位
    for kind, (picks, wts, budget) in plan.items():
        for c in picks:
            target = round(budget * wts[c["symbol"]])
            why = (f"止損後再進場：價格 ${c['price']:g} 已到再進場價，基本面通過" if c.get("_reentry")
                   else f"依{kind}排行補位：總分 {c['total']}，目標總額 NT${target:,}（占{kind}預算 {wts[c['symbol']]:.0%}）")
            queue(state, d, c["symbol"], kind, "buy", why, "rebalance", ntd=tranche_ntd({"target": target}, 0),
                  meta={"name": c.get("name", c["symbol"]), "score": c["total"], "target": target, "sector": c.get("sector"), "opened": d}, lines=lines)
    return [l if l.startswith("[調整]") else "[調整] " + l for l in lines]


# ── 淨值與每日損益 ──────────────────────────────────────
def snapshot(state: dict, d: str, closes: dict, spy_px: float) -> dict:
    """當天收盤後的淨值、當日損益、每檔持股報酬。同一天重跑會覆蓋。"""
    fx = state["fx"]
    prev_eq = [r for r in state["equity"] if r["date"] < d]
    prev_daily = [r for r in state["daily"] if r["date"] < d]
    prev_px = {x["symbol"]: x["price"] for x in prev_daily[-1]["positions"]} if prev_daily else {}
    rows, val, cost = [], 0.0, 0.0
    for sym, p in state["positions"].items():
        px = closes.get(sym) or p.get("last_px") or p["tranches"][-1]["price"]
        p["last_px"] = px
        v = p["shares"] * px * fx
        val += v
        cost += p["cost_ntd"]
        rows.append({"symbol": sym, "kind": p["kind"], "shares": p["shares"], "price": px, "value": round(v),
                     "ret": round(v / p["cost_ntd"] - 1, 4), "day_ret": round(px / prev_px[sym] - 1, 4) if sym in prev_px else None})
    total = state["cash"] + val
    base = prev_eq[-1]["equity"] if prev_eq else state["capital"]
    spy_val = state["capital"] * spy_px / state["spy_start"]
    spy_prev = prev_eq[-1]["spy"] if prev_eq else state["capital"]
    realized = sum(t.get("pnl", 0) for t in state["trades"])
    row = {"date": d, "equity": round(total), "cash": round(state["cash"]), "invested": round(val),
           "day_pnl": round(total - base), "day_ret": round(total / base - 1, 5), "spy": round(spy_val), "spy_day_ret": round(spy_val / spy_prev - 1, 5),
           "unrealized": round(val - cost), "realized": round(realized)}
    state["equity"] = [r for r in state["equity"] if r["date"] != d] + [row]
    state["daily"] = [r for r in state["daily"] if r["date"] != d] + [{"date": d, "positions": rows}]
    state["last_date"] = d
    return row


def add_journal(state: dict, d: str, lines: list, row: dict):
    head = f"當日損益 NT${row['day_pnl']:+,}（{row['day_ret']:+.2%}），SPY {row['spy_day_ret']:+.2%}；淨值 NT${row['equity']:,}，持股 {len(state['positions'])} 檔"
    state["journal"] = [j for j in state["journal"] if j["date"] != d] + [{"date": d, "summary": head, "actions": lines or ["今天沒有調整"]}]


# ── 績效拆解（解讀績效用：現金拖累、集中度） ───────────────────────
def attribution(state: dict) -> dict:
    """1) 持股部位本身的近似報酬（日損益 ÷ 前一天持股市值，連乘）；
    2) 「同樣部署率下全買 SPY、其餘放現金」的對照；3) 各檔損益貢獻與「去掉最大贏家」的總報酬。"""
    eq = state["equity"]
    cap = state["capital"]
    hold = ref = act = 1.0
    for prev, cur in zip(eq, eq[1:]):
        dep = prev["invested"] / prev["equity"] if prev["equity"] else 0
        if prev["invested"] > 0:
            hold *= 1 + cur["day_pnl"] / prev["invested"]
        ref *= 1 + dep * cur["spy_day_ret"]
        act *= 1 + cur["day_ret"]
    contrib: dict = {}
    for t in state["trades"]:
        if "pnl" in t:
            contrib[t["symbol"]] = contrib.get(t["symbol"], 0) + t["pnl"]
    for sym, p in state["positions"].items():
        contrib[sym] = contrib.get(sym, 0) + p["shares"] * (p.get("last_px") or 0) * state["fx"] - p["cost_ntd"]
    rows = sorted(({"symbol": s, "pnl": round(v)} for s, v in contrib.items()), key=lambda r: -r["pnl"])
    total = sum(r["pnl"] for r in rows)
    top = rows[0] if rows else None
    last = eq[-1] if eq else None
    return {"asof": last["date"] if last else None,
            "account_ret": round(act - 1, 4),
            "holdings_ret": round(hold - 1, 4),
            "spy_ret": round(last["spy"] / cap - 1, 4) if last else None,
            "spy_same_deploy_ret": round(ref - 1, 4),
            "deploy_now": round(last["invested"] / last["equity"], 3) if last and last["equity"] else None,
            "deploy_avg": round(sum(e["invested"] / e["equity"] for e in eq) / len(eq), 3) if eq else None,
            "top_contrib": top, "total_pnl": total,
            "ret_ex_top": round((total - top["pnl"]) / cap, 4) if top else None,
            "contrib": rows}

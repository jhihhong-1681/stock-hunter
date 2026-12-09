import hmac
import html
from datetime import datetime, timedelta, timezone

import streamlit as st

st.set_page_config(page_title="尋找職缺 - 阿紘的股票儀表板", page_icon="💼", layout="wide")
from utils.styles import load_css
load_css()
import importlib
from utils import job_board as jobs
importlib.reload(jobs)   # Streamlit Cloud 部署後舊模組會留在快取裡（同交易系統頁的做法）
st.title("💼 尋找職缺")

# 阿紘桌機的本機排程（job-hunt-scan，每週一、四 08:30）搜尋近 14 天的股票／證券職缺，
# 結果寫在研究監控日誌的私人 Google Drive 資料夾（jobs__*.json），經同一支 Apps Script 中繼
# （scripts/research_log_relay.gs 的 action=jobs / jobStatus / setJobStatus）讀寫。
# repo 是公開的：網址、金鑰、密碼只在 Streamlit secrets，職缺資料不進 repo；沒輸入密碼前完全不讀資料。
API_URL = st.secrets.get("RESEARCH_API_URL", "")
API_KEY = st.secrets.get("RESEARCH_API_KEY", "")
PASSWORD = st.secrets.get("RESEARCH_PASSWORD", "")
TAIPEI = timezone(timedelta(hours=8))

if not (PASSWORD and API_URL and API_KEY):
    st.warning("尚未設定 RESEARCH_PASSWORD／RESEARCH_API_URL／RESEARCH_API_KEY（Streamlit Cloud → Settings → Secrets）。")
    st.stop()

if not st.session_state.get("research_unlocked"):
    with st.form("jobs_login"):
        pw = st.text_input("請輸入密碼（跟研究監控日誌同一組）", type="password")
        if st.form_submit_button("解鎖"):
            if hmac.compare_digest(pw, PASSWORD):
                st.session_state["research_unlocked"] = True
                st.rerun()
            else:
                st.error("密碼錯誤")
    st.stop()

from utils.research_log import _call

st.markdown("""
<style>
.jb-meta { font-family:monospace; font-size:0.76rem; color:rgba(250,250,250,0.6); }
.jb-reason { color:rgba(250,250,250,0.75); font-size:0.88rem; }
.jb-stars { color:#f0c37e; letter-spacing:1px; }
.jb-title a { color:#fafafa; text-decoration:none; } .jb-title a:hover { text-decoration:underline; }
</style>
""", unsafe_allow_html=True)


def esc(v) -> str:
    return html.escape("" if v is None else str(v))


def fmt_dt_taipei(iso: str, fmt: str = "%m/%d %H:%M") -> str:
    try:
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).astimezone(TAIPEI).strftime(fmt)
    except ValueError:
        return iso


@st.cache_data(ttl=600, show_spinner=False)
def load_job_files() -> list[dict]:
    return _call({"action": "jobs", "limit": 60})["files"]


@st.cache_data(ttl=30, show_spinner=False)
def load_job_statuses() -> dict[str, dict]:
    return _call({"action": "jobStatus"})["statuses"]


h1, h2 = st.columns([4, 1])
h1.markdown("每週一、四 08:30 自動搜尋近 14 天的職缺（104／LinkedIn／CakeResume／Yourator／指定公司官網），依條件打 1–5 星。")
if h2.button("🔄 重新整理"):
    st.cache_data.clear()
    st.rerun()

try:
    with st.spinner("讀取職缺中…"):
        files = load_job_files()
except Exception as e:
    st.error(f"讀取職缺失敗：{e}")
    st.stop()

ran, sources = jobs.latest_sources(files)
rows = jobs.merge_jobs(files)
if ran:
    src = "　".join(f"{'✅' if s.get('ok') else '⚠️'} {s.get('name')} {s.get('kept', 0)}/{s.get('found', 0)}" for s in sources)
    st.caption(f"最近一次搜尋：{fmt_dt_taipei(ran)} 台北　{src}")
if not rows:
    st.info("還沒有職缺資料。排程每週一、四早上執行一次。")
    st.stop()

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
            f"<span class='jb-stars'>{'★' * n}{'☆' * (5 - n)}</span>　"
            f"<b class='jb-title'><a href='{esc(j.get('url'))}' target='_blank'>{esc(j.get('title'))}</a></b>　{esc(j.get('company'))}<br>"
            f"<span class='jb-meta'>{esc(meta)}</span><br>"
            f"<span class='jb-reason'>{esc(j.get('reason'))}</span><br>"
            f"<span class='jb-meta'>{esc(j.get('source'))} · 刊登 {esc(j.get('postedAt') or '—')} · 找到 {esc(j.get('foundOn'))}</span>",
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

st.caption(f"職缺每 10 分鐘快取一次，要看最新請按「重新整理」 · 讀取時間 {datetime.now(TAIPEI):%H:%M} 台北")

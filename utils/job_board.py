"""「尋找職缺」頁（pages/13_尋找職缺.py）：本機排程（每週一、四）找到的職缺。

資料：排程用 Google Drive 連接器在研究監控日誌的私人資料夾寫 jobs__<日期>__<時間>.json，
經 scripts/research_log_relay.gs 的 action=jobs 讀取（網址、金鑰只在 Streamlit secrets）。
狀態（未處理／有興趣／已投遞／不要）：同一支中繼的 action=jobStatus / setJobStatus，
存在同資料夾的 _job_status.json，跟標的總表、Hunting 清單完全分開。
repo 是公開的：這裡只放程式，職缺資料一律不進 repo。
"""
from __future__ import annotations

STATUSES = ["未處理", "有興趣", "已投遞", "不要"]


def merge_jobs(files: list[dict]) -> list[dict]:
    """多次執行的檔案合併成一張表：同 id（或同網址）只留第一次出現的那筆，記下第一次被找到的日期。"""
    out, seen = {}, set()
    for f in sorted(files, key=lambda x: x.get("name") or ""):   # 舊到新，保留最早找到的
        found = (f.get("name") or "")[6:16]
        for j in (f.get("data") or {}).get("jobs") or []:
            ident = j.get("id") or j.get("url")
            if not ident or ident in seen or (j.get("url") and j["url"] in seen):
                continue
            seen.update({ident, j.get("url")} - {None})
            out[ident] = {**j, "id": ident, "foundOn": found}
    return list(out.values())


def latest_sources(files: list[dict]) -> tuple[str | None, list[dict]]:
    """最近一次執行的時間和各來源狀況。"""
    if not files:
        return None, []
    f = max(files, key=lambda x: x.get("name") or "")
    d = f.get("data") or {}
    return d.get("ranAtUtc"), d.get("sources") or []


def set_status(api_url: str, api_key: str, job_id: str, status: str) -> None:
    # 參數放網址 query：Apps Script 的 doPost 讀 JSON body 時中文會亂碼。
    import requests
    r = requests.post(api_url, params={"key": api_key, "action": "setJobStatus", "id": job_id, "status": status},
                      timeout=30)
    data = r.json()
    if not data.get("ok"):
        raise RuntimeError(data.get("error", "寫入失敗"))

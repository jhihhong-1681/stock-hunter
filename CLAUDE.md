# stock-hunter — 給 Claude 的專案說明

阿紘（jhihhong-1681）的個人股票儀表板 monorepo。**這個 repo 是公開的**：不要把任何帳密、API key、token、付費電子報內容寫進 repo（secrets 放 `.streamlit/secrets.toml`，已 gitignore）。回報一律用繁體中文。阿紘直接 push `main`，沒有 PR 流程。

## 組成

- **Streamlit 儀表板**：`1_抄底怪物.py` + `pages/` + `utils/`，push 到 main 會自動部署到 https://jhihhong-stock-hunter-v2.streamlit.app/ 。
- **報酬日曆網站**：`portfolio-calendar/`（靜態網站，GitHub Pages：https://jhihhong-1681.github.io/stock-hunter/portfolio-calendar/ ，Streamlit 的「報酬日曆」頁用 iframe 嵌入）。跟阿紘提到報酬日曆時，給 **https://jhihhong-stock-hunter-v2.streamlit.app/報酬日曆**，不要給 GitHub Pages 網址。
- 其他自動化（ETF 持股、法人資料、期貨）由 GitHub Actions 各自 commit 到 `data/`。

## 報酬日曆的資料流

- 資料來源：Google Sheet「輸輸贏贏 那也沒辦法」（file id `1eaUErkLJUOH7aaIKhDWM5vQwAbE2Zrl0w9jI3KK-9yU`，第一分頁「美股持有庫存(每日更新)」），阿紘每天手動更新。
- 每日快照：**雲端排程**照 [`portfolio-calendar/SNAPSHOT_TASK.md`](portfolio-calendar/SNAPSHOT_TASK.md) 寫 `data.js`、`indices.js`、`holdings.js`、`positions_history.js`。要改快照規則就改這個檔案。
- Firstrade 未成交訂單：**阿紘桌機的本機排程**照 [`portfolio-calendar/FIRSTRADE_TASK.md`](portfolio-calendar/FIRSTRADE_TASK.md) 寫 `pending_orders.js`（需要本機已登入的 Chrome；絕不代打密碼登入）。**未成交訂單不再顯示在報酬日曆**，改放 Streamlit「研究監控日誌 → 🎯 標的總表」右側的表（`utils/pending_orders.py`，對照 `holdings.js` 現價算距限價）；表格第一欄勾選「不追蹤」再按按鈕即可批次刪（不需密碼）：刪除清單經 `scripts/journal_relay.gs` 存進阿紘 Google Sheet 的「PendingRemoved」分頁，讀取時套在 `pending_orders.js` 上遮掉（key 格式沿用舊的，已刪過的不會復活）；資料源仍是這個檔案，清單只是遮罩。
- 期權自動補價：阿紘沒更新 Sheet 期權現值時，GitHub Actions「Option Prices」（`scripts/fetch_option_prices.py`，yfinance 成交價）每天寫 `data/option_prices.json`，快照排程只在 Sheet 現值沒變時才採用（規則見 SNAPSHOT_TASK.md 第 3 步）；Sheet 有更新一律以 Sheet 為準。
- 模擬帳戶 D 的期權報價（2026-12-30 阿紘同意）：同一個 workflow 接著跑 `scripts/fetch_option_chains.py` → `data/option_chains.json`：選股雷達總分（含 14 天內新聞）≥ 72、判定通過、無紅線的標的（最多 15 檔），抓 30–60 天到期、價平到約 10% 價外的 call 收盤成交價；出現過的合約到期前每天續抓（`tracked`），保留 10 個交易日。給 Duet「模擬帳戶」頻道的排程讀，網站本身沒用到；這一步失敗不影響 `option_prices.json`。
- Sheet 更新檢查（2026-12-23 阿紘要求，一律以 Sheet 為準）：每日快照第 4b 步檢查「期權現值整批跟上次一樣」和「有 Firstrade 成交確認信、但 Sheet 股數／現金／已實現損益沒動」，結果寫進 `holdings.js` 的 `sheetCheck`，摘要第一行提醒，App 總覽也會顯示。成交信只能看寄達時間（信裡沒有股數價格），檢查要快照排程能讀 Gmail。
- 資產淨值頁：`networth_data.js` 不是每日排程管的，只在阿紘說「同步資產淨值」時，讀 Sheet 底部月結表手動更新。
- 這個網站一律用「靜態資料檔 + 從 Sheet 同步」的模式。**不要再加 Firestore 之類的線上即時編輯**（試過兩次，都造成資料不同步）。唯一例外是「交易紀錄」頁（`portfolio-calendar/journal.html` + `pages/11_交易紀錄.py`）：阿紘手動輸入的交易紀錄，經 `scripts/journal_relay.gs`（Apps Script）存進他自己的 Google Sheet，跟快照資料完全分開，不要混用。交易紀錄頁上方的「新建倉位待補紀錄」（`utils/journal_drafts.py`）只**讀**快照檔偵測新部位、對照研究監控日誌（`utils/research_log.py`）預填來源，阿紘在頁面確認後才寫進他的 Sheet；沒對到推薦的一律標「自己買」。
- `app.js` 的 `THEME_MAP` 是持股「細分產業」分類（例如 太空-發射與太空基建、AI-記憶體、石油-油服、數位銀行…），`THEME_PARENT` 再把細分產業歸到大類（太空國防、AI與半導體、石油與能源…），主題曝險頁會兩層都顯示。新代號要分類時研究公司主業與未來布局後，歸入既有細分產業，真的沒有適合的才新增細分並同步補 `THEME_PARENT`。
- 網站漲跌色（報酬日曆、App）2026-12-31 阿紘改成國際慣例：**綠漲紅跌**（Streamlit 頁面沒改）。

## 處理 Sheet 資料的已知陷阱

- **已平倉區塊會被截斷**：Google Drive `read_file_content` 在 Sheet 變大時會靜默丟掉已平倉區塊尾端的列。closedPositions 變少不代表阿紘刪除，要用上一份 `holdings.js`（或 git history）補回。
- **已實現損益總額**直接照抄 Sheet 的公式格（`=SUM(N…)`），不要自己用加總或現金流恆等式反推去「修正」它。
- **期權列的「現價」欄是標的股價**（不是權利金），阿紘確認正確，直接用、不用上網查證。期權權利金用 `總投入或現值(NT$) ÷ 31 ÷ 股數` 反推（31 是阿紘固定匯率）。
- 滾倉時新開倉那列的已實現損益偶爾會殘留舊數字；換約的期權每一筆平倉都是獨立交易，同代號多筆都要保留。
- positions_history 用 symbol+name 逐日比對，**同一部位的 name 寫法（大小寫、"Call" vs "CALL"）要跟前一天完全一致**。
- `priceUnchangedDays` 警示（期權現值連續沒變）可能是假警報：如果前一份快照是排程漏跑後補跑或被手動修正過，比對基準會被污染，先查 `git log -- portfolio-calendar/holdings.js`。

## 開發環境備註

- 本機（阿紘桌機）Python 是 embeddable 版本；Node 可用。
- 預覽 `portfolio-calendar/` 要用 HTTP server，直接開 `file://` 不會跑 JS。

## 手機 App（`app/`）

- 可加到手機主畫面的網頁 App（PWA），GitHub Pages 自動部署：https://jhihhong-1681.github.io/stock-hunter/app/ 。跟阿紘提到 App 時給這個網址。2026-12-22 第一版。
- 純靜態（`index.html` + `app.js` + `app.css` + `sw.js` + `manifest.webmanifest`），只讀資料、不另外算規則：跟 Streamlit 共用同一批資料檔（`portfolio-calendar/*.js`、`data/trading_signals.json`、`data/screener.json`、`data/news_scores.json`）。交易系統的評分合併（消息面）是把 `pages/12_交易系統.py` 的 `enrich()` 照抄成 JS，**改 `utils/scoring.py` 的權重或規則時，`app/app.js` 的 `WEIGHTS`／`scoreNews` 要一起改**；期權檢查同 `utils/option_parse.py`、`check_option`。
- 日曆分頁直接用 iframe 嵌 `portfolio-calendar/index.html`、`networth.html`，交易紀錄嵌 `journal.html`（跟 Streamlit 一樣用 `#api=&key=` 帶金鑰）。
- 研究監控日誌、Hunting、待辦、未成交訂單「不追蹤」直接從瀏覽器呼叫阿紘的 Apps Script（`research_log_relay.gs`、`journal_relay.gs`）。網址和金鑰**不進 repo**：阿紘在 App 的「設定」貼一次 Streamlit secrets，只存那支手機的 localStorage（`jhihhong-1681.github.io` 這個網域共用，他其他 GitHub Pages 專案也讀得到）。Hunting／待辦的 key 格式跟 `utils/hunting.py` 完全一致，兩邊看到同一份。
- 價格：瀏覽器抓不到 Yahoo，所以 `scripts/screen_universe.py` 每天順便寫 `data/last_close.json`（全美股普通股最新收盤＋前一日收盤，公開資料），App 用它算未成交訂單距限價、研究推薦漲跌幅。沒持有的期權沒有報價。
- 市場分頁（2026-12-22 第二版）：行情（大盤＋S&P 500／台股上市櫃熱力圖）、產業輪動、法人籌碼、自選・對比、抄底怪物。資料由 GitHub Actions「App Market Data」（`.github/workflows/app_market.yml` → `scripts/build_app_market.py`，台北 07:10、16:20 週一到週五，避開選股掃描以免一起被 Yahoo 限流）寫 `data/app/market.json`、`data/app/bottom_tw.json`；美股抄底資料由選股掃描順便寫 `data/app/bottom_us.json`。產業 ETF 清單、熱力圖區間是從 `pages/7_產業輪動.py`、`pages/2_每日行情.py` 照抄的，**改那兩頁的清單時 `build_app_market.py` 要一起改**。法人籌碼直接讀 `data/institutional_latest.json`、`futures_latest.json`。
- 總覽的「美股收盤後估算」（2026-12-23）：阿紘不用更新 Sheet 也能早上就看到損益。同一支 `build_app_market.py` 拿最新 `holdings.js` 的持股 × 收盤價（正股），期權用 `data/option_prices.json` 當天的成交價，再加上 `holdings.js` asOf 之後 `trades.js` 的正股買賣（期權成交不算、只列出），算出總資產寫 `data/app/portfolio_est.json`。只在估算日期比 `data.js` 最後一天新時顯示；台北 13:30 快照進來後就以 Sheet 為準。股息、入金出金不算。Sheet 的正股現價本來就是 GOOGLEFINANCE，所以快照本身不靠阿紘手動更新股價。
- 日曆分頁「關鍵日期」（2026-12-31）：原生月曆格，每格只放代號＋兩字事件。Paradigm 催化劑日期在 `data/app/key_dates.json`（金色；Duet 的 Claude 排程從新文章補，人工也可改），持股下次財報日在 `data/app/earnings_dates.json`（灰色；GitHub Actions「Earnings Dates」`scripts/fetch_earnings_dates.py`，yfinance，台北 04:40 每天）。深連結 `#cal/kd/2027-01`。
- 看盤頁與個股頁（2026-12-31）：底部分頁 6 個，打開 App 預設是「看盤」（`#watch`）：持股★＋自選＋交易系統追蹤的代號橫滑，上面是 TradingView 官方免費 Advanced Chart 嵌入（報價來自 TradingView），下面兩行部位與下個日期。點任何代號（`.sym`、`data-sym`）進個股頁 `#stock/代號`：同一張官方圖＋「我的價位圖」（TradingView 開源 Lightweight Charts v4，jsDelivr 載入），畫均價（白）、下一批加碼價（金）、止損價（淺紫），記號：買／賣、財報、Paradigm 日期。日 K 由「App Market Data」的 `build_app_market.py` 寫 `data/app/prices/<代號>.json`（持股含期權標的、自選、交易系統追蹤、選股雷達 quant_score 前 40，兩年），美股盤中再由 GitHub Actions「Intraday Prices」（`scripts/intraday_prices.py`，cron 每 15 分鐘，盤外自動跳過）更新最後幾根，檔內 `updated` 是更新時間（UTC），App 圖下顯示。買賣點：`trades.js` 到它的最後一天，之後用 `data/app/trades_derived.json`（GitHub Actions「Derived Trades」`scripts/derive_trades.py`，holdings.js 推上就跑，比對每日快照股數變化推算，標「推算」，快照歷史從 2026-08-12 起）。**Sheet 的期權賣方腳（賣出開倉）股數、投入也是正數，快照分不出方向**：股數填負數的當賣方；否則 trades.js 之後同一天新開、同代號同到期同 Call/Put、股數相同、履約價不同的兩腳認成買方垂直價差（Put 低履約、Call 高履約是賣方），標 spread。
- 交易頁「期權成績」（2026-12-31）：`data/app/options_closed.json`（同一支 `derive_trades.py`，已平倉期權的開倉日、到期天數、投入、Sheet 已實現損益，價差單併成一筆），依來源、開倉時到期天數分組列筆數／勝率／平均報酬／損益。**來源是付費電子報內容，不進 repo**：App 在手機上用交易紀錄的「買進理由／來源」和研究監控日誌（開倉前 21 天內同代號買進推薦）比對，對不到算未分類。
- 還只在 Streamlit 的：「新建倉位待補紀錄」、研究推薦用 Yahoo 收盤驗證推薦價、只寫月份的期權合約查到期日、抄底怪物的 Rule of 30 基本面篩選、自選股清單的新增刪除、任意代號的個股對比、熱力圖放大看個股。

## 交易系統（`pages/12_交易系統.py` + `utils/trading_system.py` + `utils/fundamentals.py`）

阿紘的「下跌才買」交易系統：價格訊號 + 基本面。網址 https://jhihhong-stock-hunter-v2.streamlit.app/交易系統 。規則是阿紘定的，**改規則前先問他**；回測與判定只是輔助，買賣由他決定（止盈完全由他自己判斷，系統不替他決定）。

**正股規則**：距 26 週高點（130 個交易日，2026-10-22 由 52 週改）回檔 ≥ 20%（可依個股波動率自行判斷）進場 → 金字塔三批（NT$2 萬／3 萬／4 萬，最多 3 批）→ 下一批在上一批價再跌 20%（2026-10-22 由 12% 改 20%），或首批後上漲再從高點回落 20–30% → 首批價再跌 50% 全出（止損）→ 止損後從止損價再跌 30% 且基本面沒大變就開新一輪。檔數目標正股、期權各 5–10 檔；舊部位（批數超過 3 批的）不處理。
**期權規則**：獨立的短線工具，標的要在進場區、基本面不是「排除」；買進時距到期 ≥ 14 天；價外程度、單筆金額、總成本占比不設上限（價外樂透可以）；權利金虧損達 60% 出場；現有期權部位不處理。阿紘收到報牌會貼給 Claude 或填在「期權檢查」分頁對照規則。
**基本面**：成長型營收年增率至少 40%、成熟型不衰退且利益率不惡化；虧損中的公司另看毛利率、現金可撐月數、稀釋；實質程度「高/中」的巨頭合作可把「排除」降成「警示」；不看估值。

**資料來源與更新**
- 持股、現價：`portfolio-calendar/holdings.js`（雲端每日快照，見 SNAPSHOT_TASK.md）。首批價、已買批數**完全以成交紀錄 `trades.js` 為準**（桌機 Firstrade 排程），不要用 Sheet 的「第一筆建倉」；「一輪」= 上次全部賣光之後重新買進的第一批，同一天買進併成一批；`trades.js` 同一天沒有時間時要先算買再算賣。
- `data/company_profiles.json`（成長型/成熟型/ETF，新正股由每日快照自動登記）、`data/partnerships.json`（巨頭合作，附出處與實質程度，人工維護，只放公開資訊）、`data/conviction.json`（高信念，目前先不用）。
- 股價與財報（yfinance）只有 Streamlit Cloud 和 GitHub Actions 抓得到，**Claude 雲端環境連不到 Yahoo/SEC**。回測因此跑在 GitHub Actions：改 `data/backtest_request.json` 推上 main 就會觸發 `.github/workflows/run_backtest.yml` → `scripts/run_backtest.py` → `data/backtest_results*.json`。回測只測價格規則，有倖存者偏差，絕對報酬偏樂觀，只有相對比較（止損 vs 不止損、止盈寬度、進場深度）比較可信。
- 頁面開頭會 `importlib.reload` 兩個 utils 模組：Streamlit Cloud 部署後舊模組快取會造成 ImportError；若仍出現，請阿紘在 Manage app → Reboot app。

**選股雷達與評分（詳細說明見 [`docs/交易系統架構.md`](docs/交易系統架構.md)，改規則或討論前先讀它）**
- `scripts/screen_universe.py`（GitHub Actions，`screener.yml`，holdings.js 推上後自動跑）→ `data/screener.json`：NASDAQ Trader 名單 → 流動性（股價 ≥ \$3、日均成交額 ≥ \$500 萬）→ 距 26 週高點回檔 ≥ 20% → 財報／市值／產業 → 分類 → 基本面判定 → 評分。
- 評分 `utils/scoring.py`：基本面 40／價格位置與止跌 35／預期與資金 5／消息 20；判定「排除」或新聞紅線一票否決排最後；財報日只標示。權重是判斷值、無法回測，用 `data/score_history.json` 日後檢驗。
- 成長型／成熟型分兩個排行（`utils/classify.py`）：成長分（營收年增、連續季增…）減成熟分（市值、營收規模、防禦型產業）≥ 1 為成長型；市占無法自動化，龍頭請手動登記 `data/company_profiles.json`（登記優先）；把握度「低」沿用前次分類。
- 消息面 20% 由雲端 13:30 排程 step 12b（SNAPSHOT_TASK.md）寫 `data/news_scores.json`：WebSearch 一律 `mode: "extended"`、每檔至少 3 種查詢、只採近 14 天有出處的消息；頁面只採 14 天內的評分。
- **Actions 上 Yahoo `.info` 會回 401 "Invalid Crumb"**：`fetch_profile` 已降併發、重試、用 `fast_info` 備援；看 log 的「市值取得 N/總數」確認。
- **新增任何 workflow 輸出檔時，要同步加進該 workflow 的 `git add`**（歷史上漏過多次；screener 用 `data/*_cache.json`）。



**模擬帳戶已於 2026-12-17 停用並從網站移除**（阿紘改在 Duet 做模擬操作）：頁面分頁、`utils/paper_trading.py`、`scripts/paper_trade.py`、`scripts/backtest_paper.py`、相關 workflow 與 `data/paper_portfolio.json`、`data/backtest_paper.json` 都已刪除；沿革見 `docs/交易系統架構.md` 第 17 節。評分歷史 `data/score_history/` 仍由選股掃描產生。

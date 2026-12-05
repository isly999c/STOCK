# 台股籌碼監控與全市場量化雷達 v5.1（GitHub Pages ＋ GAS 雙軌版）

本專案已整合 **GitHub Actions 自動盤後爬蟲** 與 **Google Apps Script 雲端雙軌備援**，徹底解決瀏覽器 CORS 封鎖與免費 Proxy 失效導致「全市場 1,800+ 檔熱門主流 ＆ 首根剛突破雷達」抓不到股票的問題。

## 架構亮點
- **第一軌（0 秒極速、免設定）**：透過 `.github/workflows/update-market.yml` 於每個交易日 **15:25、17:15、21:30（台灣時間）** 自動向證交所（TWSE）與櫃買中心（TPEx）抓取最新上市櫃普通股收盤行情＋三大法人／投信買賣超，產出同網域 `market_snapshot.json`。任何裝置開啟 GitHub Pages 網址皆可 0 秒直讀，不受 CORS 限制。
- **第二軌（Google Apps Script 雲端同步＋即時備援）**：內建升級版 Google Apps Script（`?action=hot_market` 已補齊證交所 T86 與櫃買三大法人籌碼），同時支援跨裝置同步個人持股庫存、復盤日誌與美股總經指標。

---

## 三分鐘部署至 GitHub Pages 步驟

1. **建立 GitHub 倉庫並上傳本資料夾所有檔案**
   確保包含以下結構（注意隱藏資料夾 `.github` 與 `.nojekyll` 也要一併上傳）：
   - `index.html`（主系統網頁）
   - `market_snapshot.json`（全市場 1,800+ 檔預載最新盤後快照）
   - `scripts/update-market-snapshot.mjs`（官方行情與三大法人抓取腳本）
   - `.github/workflows/update-market.yml`（每日自動更新排程）
   - `.nojekyll`

2. **啟用 GitHub Pages**
   - 進入 GitHub 倉庫的 **Settings** → 左側 **Pages**。
   - 在 **Build and deployment** → **Source** 選擇 `Deploy from a branch`。
   - Branch 選擇 `main`（或 `master`）、資料夾選 `/ (root)`，點擊 **Save**。
   - 等待約 1 分鐘即可透過 `https://<您的帳號>.github.io/<倉庫名稱>/` 開啟系統！

3. **（選用）手動測試 GitHub Actions 排程**
   - 進入倉庫上方的 **Actions** 頁籤（若提示啟用 Workflows 請點選綠色按鈕啟用）。
   - 點選左側「**自動更新台股全市場盤後總表**」→ 右側 **Run workflow** 即可隨時手動更新。

4. **（選用）升級您的 Google Apps Script 雲端備份**
   - 開啟網頁右上角「☁️ 雲端與設定」，複製新版 Apps Script 程式碼貼入您的 Google 試算表擴充功能，點選「管理部署作業 → 編輯 → 建立新版本」即可支援跨裝置同步與 GAS 即時雙軌查詢。

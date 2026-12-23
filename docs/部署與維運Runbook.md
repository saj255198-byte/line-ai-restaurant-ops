# 台式小吃店 LINE 後台管理與智慧備料系統 — 部署與維運手冊 (Runbook)

- **文件版本**：v1.0
- **最後更新**：2026-12-23
- **適用對象**：系統部署工程師、店內技術維運人員
- **安全原則**：本文件不含任何真實金鑰或密碼；所有機密皆透過 `wrangler secret` 或本機未追蹤之 `.dev.vars`／`config.ini` 注入。

---

## 1. 環境需求與前置準備

- **本機開發**：Node.js `>= 22.5`（使用內建 `node:sqlite` 與 ES Modules）、Python `3.10+`（僅重訓 ML 模型時需要，執行 `ml/train_prep_model.py`）。
- **雲端部署**：Cloudflare 帳號（Workers + D1 免費層）、LINE Official Account（Messaging API Channel）、選用之 Azure 3×F0 免費層資源（Document Intelligence / Speech / Language）。

---

## 2. 本機開發啟動流程

```bash
# 1. 準備本機設定檔（切勿將 config.ini 提交至 Git）
cp config.ini.example config.ini
# 編輯 config.ini 填入測試用 ADMIN_PASSWORD、SESSION_SECRET 與各服務金鑰

# 2. 初始化本機 SQLite 資料庫（56 道菜單 + 5 年模擬帳務）
npm run seed

# 3. 執行自動化 QA 與資安回歸測試
npm test

# 4. 啟動本機同構開發伺服器（預設 http://127.0.0.1:8787）
npm run dev
```

---

## 3. 正式環境部署流程 (Cloudflare Workers + D1)

### 3.1 建立與初始化 D1 資料庫
```bash
npx wrangler login
npx wrangler d1 create snack-db
# 將產生的 database_id 更新至 wrangler.toml 的 [[d1_databases]]

# 執行 Schema 與初始菜單種子資料
npm run db:init
```

### 3.2 設定機密環境變數 (Secrets)
> 嚴禁將任何金鑰寫入 `wrangler.toml` 或前端檔案。

```bash
# 必要資安變數（缺一不可，否則系統 Fail-fast 回傳 503）
npx wrangler secret put ADMIN_PASSWORD   # 建議 >= 12 碼英數符號混合
npx wrangler secret put SESSION_SECRET   # 建議 >= 32 碼隨機字串（例：openssl rand -hex 32）

# LINE Messaging API
npx wrangler secret put LINE_CHANNEL_SECRET
npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN

# 選用：Azure 3×F0 免費層（未設定時系統自動保留本地規則降級）
npx wrangler secret put AZURE_DOC_ENDPOINT
npx wrangler secret put AZURE_DOC_KEY
npx wrangler secret put AZURE_SPEECH_REGION
npx wrangler secret put AZURE_SPEECH_KEY
npx wrangler secret put AZURE_LANG_ENDPOINT
npx wrangler secret put AZURE_LANG_KEY
```

### 3.3 部署與綁定 LINE Webhook
```bash
npm run deploy
```
1. 至 LINE Developers Console → Messaging API → **Webhook URL** 填入：
   `https://<your-worker-subdomain>.workers.dev/line/webhook`
2. 開啟 **Use webhook**，關閉自動回覆訊息（Auto-reply）以免干擾機器人對話。
3. **綁定第一位管理員**：登入網頁後台 `/admin.html` → 產生「LINE 一次性邀請碼」（6 碼、10 分鐘有效）→ 由老闆手機在 LINE 官方帳號輸入 `開通 <邀請碼>` 完成白名單綁定。

---

## 4. 正式上線前檢查清單 (Go-Live Checklist)

- [ ] **確認關閉展示模式**：`DEMO_MODE` 未設為 `"true"`（正式環境呼叫 `/api/admin/demo-login` 必須回傳 `403`）。
- [ ] **確認安全變數強度**：`ADMIN_PASSWORD` 非預設弱密碼、`SESSION_SECRET` ≥ 16 碼隨機字串。
- [ ] **確認 Git 未追蹤機密**：執行 `git status` 確認 `config.ini`、`.env`、`.dev.vars`、`db/*.db` 皆被 `.gitignore` 排除。
- [ ] **確認 Cron Trigger 啟用**：`wrangler.toml` 已設定 `crons = ["0 14 * * *"]`（台灣時間每日 22:00 記帳提醒與過期安全紀錄清理）。
- [ ] **驗證 HTTPS 安全標頭**：檢查首頁與 `/admin.html` 回應包含 `Strict-Transport-Security`、`Content-Security-Policy`、`X-Frame-Options: DENY`。

---

## 5. 日常維運與故障排除

### 5.1 資料庫備份與清理
- **手動匯出 D1 備份**（建議每週執行或重大異動前執行）：
  ```bash
  npx wrangler d1 export snack-db --remote --output=./backup_$(date +%Y%m%d).sql
  ```
  > 注意：備份檔含顧客聯絡資訊與帳務紀錄，請勿存放於 Git 倉庫內。
- **過期紀錄清理**：系統每日 22:00 Cron 會自動呼叫 `cleanupExpiredSecurityRows`，清理過期的 `admin_sessions`、`line_invite_codes`、`rate_limits`、`login_attempts` 與 `ctx`。

### 5.2 重訓 Python ML 備料模型
累積足夠真實營業日後，可將 D1 資料匯出至本機後重訓模型：
```bash
python3 ml/train_prep_model.py
# 產出更新後的 src/ml-model.json，同步更新 src/ml-model.js 後重新 deploy
```

### 5.3 常見異常排除
| 現象 | 可能原因 | 處理方式 |
| :--- | :--- | :--- |
| 登入或同步購物車回傳 `503` | 未設定 `ADMIN_PASSWORD` 或 `SESSION_SECRET` 長度不足 16 碼 | 透過 `wrangler secret put` 補齊必要環境變數 |
| 登入連續失敗被回傳 `429` | 觸發單 IP（5 次）或全域防暴力破解鎖定（15 分鐘） | 等待 15 分鐘自動解鎖，或檢視 `audit_logs` 確認是否遭異常試探 |
| 收據拍照／語音記帳無回應或提示限流 | Azure F0 達月上限（450 頁 / 240 則）或圖片非 JPEG/PNG/WebP/PDF | 至後台確認 Azure 配額狀態；確認檔案大小 ≤ 4 MB 且格式正確 |
| 無法在網頁取消外帶訂單 | 訂單已被店家接單進入 `製作中` 或超過 `track_token` 時效 | 屬正常防呆設計，請顧客直接聯繫店家電話處理 |

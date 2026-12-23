# 🍽 台式小吃店 LINE 後台管理與外帶預訂系統

以 **AI × LINE Messaging API × Cloudflare Workers + D1** 打造的傳統小吃店數位營運系統：
- **客人端（`/` 與 LINE 客人模式）**：無須登入即可瀏覽主廚精選與分類條列菜單（點進品項選大小份規格）、外帶預訂（免先綁支付、自動套用滿額打折、現場取餐付款）、即時查單與提交意見反饋；在 LINE 內可直接輸入多品項點餐（如 `乾意麵1、豆乾1`）或點分類看菜單。
- **管理員端（`/admin.html` 與 LINE 店家白名單）**：經強密碼認證（PBKDF2 加鹽雜湊＋伺服器端隨機 Session）後方可進入，支援細項記帳（12 類支出與多管道收入）、AI 自然語句記帳、外帶接單與取餐推播、菜單規格／售完管理、支出結構與雙軸趨勢圖表、未來 7 天備料預測、滿額打折方案編輯與顧客反饋管理。

---

## 📚 技術文件與工程規範

| 文件 | 說明 |
| :--- | :--- |
| [需求規格書 (PRD / SRS)](./docs/需求規格書_PRD_SRS.md) | 系統痛點、角色權限矩陣、功能性需求與可測試驗收標準（AC） |
| [技術規格書 (SDS)](./docs/技術規格書_SDS.md) | 技術選型、模組職責、完整 API 規格、資料模型與 ML 指標 |
| [系統架構圖 (Architecture)](./docs/系統架構圖_Architecture.md) | 系統總覽、安全防禦流程、訂單狀態機、ML 管線與 ERD（Mermaid） |
| [測試計畫與 QA 報告](./docs/測試計畫與QA報告.md) | 同構整合測試策略、9 項功能驗證與 13 項 OWASP 資安向量結果 |
| [部署與維運手冊 (Runbook)](./docs/部署與維運Runbook.md) | Cloudflare D1 建置、Secrets 設定、上線前檢核與異常排除 |
| [變更紀錄與資安補強歷程](./docs/變更紀錄與資安補強歷程.md) | v1.0 至 v2.0 資安加固與架構重構演進紀錄 |
| [安全政策 (SECURITY.md)](./SECURITY.md) | 安全設計摘要與私密漏洞通報流程 |
| [CI 自動化檢查 (ci.yml)](./.github/workflows/ci.yml) | GitHub Actions 自動執行 `seed`、`npm test` 與機密檔案檢查 |

---

## 本機啟動（需 Node.js 22+，零外部相依）

```bash
cp config.ini.example config.ini   # 填入 ADMIN_PASSWORD（至少 8 碼）與 SESSION_SECRET（至少 24 碼隨機字串）
node scripts/seed.mjs              # 建立本地 SQLite（56 道整併大小份菜單＋5 年模擬細項帳務）
node scripts/dev-server.mjs        # 啟動伺服器（http://127.0.0.1:8787）
```
- 客人外帶點餐與意見反饋：`http://127.0.0.1:8787/`
- 店家管理員後台（需登入，密碼請設定於 `config.ini` 或 `ADMIN_PASSWORD`）：`http://127.0.0.1:8787/admin.html`

執行自動化測試：
```bash
node tests/run-tests.mjs
```

---

## 部署到 Cloudflare Workers + D1 並串接真實 LINE 官方帳號

```bash
npx wrangler login
npx wrangler d1 create snack-db                  # 將 database_id 填入 wrangler.toml
npx wrangler d1 execute snack-db --remote --file=db/schema.sql
npx wrangler d1 execute snack-db --remote --file=db/seed.sql
npx wrangler secret put ADMIN_PASSWORD           # 設定至少 8 碼強密碼
npx wrangler secret put SESSION_SECRET           # 設定至少 24 碼隨機字串
npx wrangler secret put LINE_CHANNEL_SECRET
npx wrangler secret put LINE_CHANNEL_ACCESS_TOKEN
# （選用）npx wrangler secret put GEMINI_API_KEY
npx wrangler deploy
```
於 LINE Developers Console 將 Webhook URL 設為 `https://<你的網址>.workers.dev/line/webhook` 並開啟 Use webhook：
- **管理員開通（一次性邀請碼，不在聊天室留下密碼）**：先登入網頁管理後台 →「📖 操作說明」→ 點擊「🔑 產生 10 分鐘邀請碼」，再於 LINE 聊天室輸入 `開通 <邀請碼>` 即可啟用店家管理員模式（體驗完傳 `切換客人` 可切回顧客模式）。
- **一般客人**：加好友即自動為顧客身分，只能看菜單、點餐（如 `乾意麵1、豆乾1`）、查訂單與給予意見反饋，完全隔離後台資料。
- **既有資料庫升級**：若遠端 D1 已建立過舊版資料表，請執行 `npx wrangler d1 execute snack-db --remote --file=db/migrations/0001_security_audit.sql`。
- **安全打包交付**：分享或繳交專案前可執行 `npm run pack`，自動排除 `config.ini`、`.venv`、`.wrangler`、`db/local.db`、`.DS_Store` 等機密與大型暫存檔。

---

## ☁️ Azure 3×F0 永久免費 AI 整合（B 端專用 × C 端防爆量隔離）

本系統整合 3 項 Azure **F0 (Free) 永久免費層** AI 服務（超額僅限流回傳 429，不自動扣款），並實作 **B 端／C 端資源隔離與自動降級**：
1. **Azure AI Document Intelligence (F0, 500 頁/月)**：限白名單管理員使用（LINE 傳收據照片或後台上傳收據 → 自動辨識金額、品項與 12 類支出入帳）。
2. **Azure AI Speech (F0, 5 小時/月)**：限白名單管理員使用（LINE 語音記帳、語音改菜單與查報表）。客人傳圖片／語音不會呼叫 Azure，消耗為 0。
3. **Azure AI Language (F0, 5,000 筆/月)**：分析顧客意見反饋的情緒與關鍵詞，負評即時透過 LINE 推播告警管理員；內建每日 50 筆安全上限，超額或未填金鑰自動無縫降級為本地情緒規則。

### 啟用步驟（皆選擇 `F0 (Free)` 方案）
```bash
# 1. Azure AI Document Intelligence (F0)
npx wrangler secret put AZURE_DOC_ENDPOINT      # 例：https://<name>.cognitiveservices.azure.com
npx wrangler secret put AZURE_DOC_KEY

# 2. Azure AI Speech (F0)
npx wrangler secret put AZURE_SPEECH_REGION     # 例：eastasia
npx wrangler secret put AZURE_SPEECH_KEY

# 3. Azure AI Language (F0)
npx wrangler secret put AZURE_LANG_ENDPOINT     # 例：https://<name>.cognitiveservices.azure.com
npx wrangler secret put AZURE_LANG_KEY
```
設定完成後重新執行 `npx wrangler deploy`，即可在管理員後台「📖 操作說明」分頁查看即時連線狀態與配額使用量。

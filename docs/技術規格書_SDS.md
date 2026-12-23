# 台式小吃店 LINE 後台管理與智慧備料系統 — 技術規格書 (SDS)

- **文件版本**：v1.0（對應現行實作程式碼）
- **最後更新**：2026-12-23
- **執行環境**：Cloudflare Workers (ES Modules) + Cloudflare D1 (SQLite)／本機 Node.js ≥ 22.5 (`node:sqlite`)；離線訓練為 Python 3 + scikit-learn

---

## 1. 技術選型與設計理由

| 層級 | 選用技術 | 設計理由 |
| :--- | :--- | :--- |
| **運算平台** | Cloudflare Workers (`compatibility_date = "2025-01-01"`) | 邊緣無伺服器架構、免維運、支援 `ctx.waitUntil` 非同步背景推播與 Cron Triggers，免費方案可覆蓋單店日常流量 |
| **資料庫** | Cloudflare D1 (SQLite) | 與 Workers 原生低延遲整合；本機透過 `scripts/dev-server.mjs` 內建 `node:sqlite` 同構模擬，實現零外部相依開發 |
| **前端** | 原生 HTML5 / CSS3 / Vanilla JS + 本地 `chart.umd.min.js` | 零建置工具、極小化體積（利於 LINE 內建瀏覽器秒開）、本地打包 Chart.js 避免外部 CDN 風險且配合嚴格 CSP |
| **通訊與 AI** | LINE Messaging API + Azure 3×F0 + Open-Meteo | 以純 Web `fetch` 實作（無肥大 SDK），確保 Workers 相容性；Azure F0 配額硬上限＋本地規則降級 |
| **ML 管線** | Python (`pandas`, `scikit-learn`) 離線訓練 → JS 邊緣推論 | Workers 不執行 Python runtime，故將時間序列特徵工程與模型訓練放離線端，匯出標準化係數與權重於邊緣毫秒級推論 |

---

## 2. 專案目錄與模組職責

| 路徑 | 職責說明 |
| :--- | :--- |
| `src/index.js` | Worker 主入口；路由分層（`/line/webhook`、`/api/public/*`、`/api/admin/*`、靜態資源）、CSRF 同源檢查、Session 驗證、HSTS/安全標頭、Cron 入口 |
| `src/config.js` | 環境變數檢核（Fail-fast `requireSessionSecret`）、`PBKDF2-SHA256` 密碼雜湊與驗證、`DEMO_MODE` 判定 |
| `src/security.js` | 伺服器端 `admin_sessions` 管理、一次性 `line_invite_codes`、單 IP／全域登入鎖定、原子化 `rate_limits`、HMAC 簽章、Magic Bytes 檔案檢查、個資剝離 `sanitizePublicOrder`、`audit_logs`、過期紀錄清理 |
| `src/db.js` | 核心資料存取與商業邏輯：收支細項、營業狀態、年度／月度統計、菜單 CRUD、訂單建立與伺服端重算、LINE `push` / `multicast` |
| `src/line.js` & `src/line/` | LINE Webhook 驗簽（`HMAC-SHA256` Base64）、圖片／語音 B 端白名單隔離、邀請碼開通；拆分 `staff.js`（店家後台指令）與 `customer.js`（客人點餐／查單／負評告警） |
| `src/templates/flex.js` | LINE Flex Message 與 Quick Reply 純函式模板集中管理 |
| `src/azure.js` & `src/ai.js` | Azure Document Intelligence / Speech / Language 呼叫與配額守衛（`450/月`、`240/月`、`50/日`），以及自然語言記帳解析與本地情緒分析降級規則 |
| `src/ml.js`, `src/ml-model.js` | Open-Meteo 7 天天氣抓取與降級、昨日餘料係數推估、Ridge 邊緣推論、13 項食材採購換算與颱風／選舉情境調整 |
| `ml/train_prep_model.py` | Python 訓練管線：讀取 `db/local.db`，以時間序列 80/20 切分比較 4 模型並輸出 `src/ml-model.json` |
| `public/` | 客人端點餐（`index.html`）、反饋（`feedback.html`）、管理員後台（`admin.html`, `app.js`, `style.css`）、PWA 設定（`manifest.json`） |
| `scripts/` | `seed.mjs`（建立本地 DB 與 5 年模擬帳務）、`dev-server.mjs`（Node 同構開發伺服器）、`sync-secrets.mjs`、`pack.mjs` |
| `tests/run-tests.mjs` | 自動化 QA 與 13 大資安防禦向量測試套件 |

---

## 3. API 規格總覽

### 3.1 公開端點（`/api/public/*` 與 `/line/webhook`）
| 方法與路徑 | 驗證／防護機制 | 主要輸入／輸出與商業邏輯 |
| :--- | :--- | :--- |
| `POST /line/webhook` | `X-Line-Signature` HMAC-SHA256 驗簽（失敗回 `403`） | 接收 LINE 事件；依 `staff` 表分流至店家或顧客處理器；文字／圖片／語音分流 |
| `GET /api/public/version` | 公開唯讀 | 回傳 `data_version` 供前端輪詢資料變動 |
| `GET /api/public/meta` | 公開唯讀（不回傳會計分類） | 回傳 `shop_name`、`business_hours`、`weekly_closed` 及即時 `is_open_now` |
| `GET /api/public/menu` | 公開唯讀 | 回傳 `active=1` 之菜單分類與品項規格 |
| `GET /api/public/campaigns` | 公開唯讀 | 回傳進行中之滿額折扣活動 |
| `POST /api/public/discount/calc` | 限流 30 次/分/IP | 依 `subtotal` 與今日日期試算最佳滿額折扣 |
| `GET / POST /api/public/cart` | 限流（讀 30/分、寫 20/分）＋ HMAC `(lu, ls)` 簽章 | 雙向同步 LINE 與網頁購物車；寫入品項數量夾於 `1..50` |
| `POST /api/public/orders` | 限流 5 次/分/IP ＋ 同源檢查 | 伺服端重算金額、驗證未來取餐時間、寫入 `orders`/`order_items`，背景 `multicast` 通知管理員並回傳去識別化訂單與 `track_token` |
| `GET /api/public/orders/:id` | 限流 30 次/分/IP ＋ `track_token` | 驗證通過回傳 `sanitizePublicOrder(o)`（無姓名／電話／LINE ID） |
| `POST /api/public/orders/:id/cancel` | 限流 10 次/分/IP ＋ `track_token` ＋ 同源檢查 | 僅允許取消 `待店家確認`／`新訂單`；成功後背景通知管理員 |
| `POST /api/public/feedbacks` | 限流 5 次/分/IP ＋ **全域每日 50 筆上限** | 呼叫 `analyzeFeedbackSentiment`（Azure F0 或本地降級），負評時背景 LINE 告警店家 |

### 3.2 管理員端點（`/api/admin/*`）
> 所有寫入型端點皆受 `verifySameOrigin`（同源檢查）保護；除 `/me`、`/login`、`/demo-login`、`/logout` 外，其餘端點統一於路由入口執行 `verifyAdminSession`（未通過一律回傳 `401`）。

| 方法與路徑 | 權限／防護 | 功能說明 |
| :--- | :--- | :--- |
| `GET /api/admin/me` | 公開查狀態 | 回傳 `{ logged_in, demo_mode }` |
| `POST /api/admin/login` | 限 `application/json`（非 JSON 回 `415`）；單 IP 5 次／全域失敗鎖定 15 分鐘 | 驗證 PBKDF2 雜湊，成功後發放 64-hex 隨機 Session Cookie（`HttpOnly; SameSite=Strict; Secure`）並記 `audit_logs` |
| `POST /api/admin/demo-login` | 僅 `DEMO_MODE="true"` 開放，否則 `403` | 核發展示用 Session，寫入稽核紀錄 |
| `POST /api/admin/logout` | 同源檢查 | 於 `admin_sessions` 刪除該 Token 雜湊並清除 Cookie |
| `POST /api/admin/password` | Session＋同源；`DEMO_MODE` 禁止 (`403`) | 驗證舊密碼、新密碼 ≥ 8 碼、升級 PBKDF2 雜湊並**撤銷所有既有 Session** |
| `GET /api/admin/meta` | Session | 回傳店家設定與內部 `expense_cats`、`income_channels`、`order_statuses` |
| `GET /api/admin/ledger` | Session | 依 `date` 取得當日收支明細與公休狀態 |
| `POST /api/admin/ledger/{income,expense,delete,closed}` | Session＋同源 | 新增收支、刪除帳務、設定公休日，皆寫入 `audit_logs` |
| `POST /api/admin/ledger/receipt-scan` | Session＋同源＋≤4MB＋Magic Bytes 檢查 | 呼叫 Azure Document Intelligence 解析收據；若 `?save=1` 自動寫入 `expenses` |
| `GET /api/admin/analytics` | Session | 年度／月度收支聚合、支出結構、熱銷前 10、7 日簡易預測 |
| `GET /api/admin/ml/prep` | Session | 執行 Edge ML 備料推論（整合天氣、節日、餘料、情境） |
| `GET / POST /api/admin/menu` | Session（POST 含同源） | 查詢／新增修改／刪除菜單品項與規格，觸發 `bumpVersion` |
| `GET /api/admin/orders`、`POST /api/admin/orders/status` | Session | 訂單列表與狀態推進；轉 `已完成` 自動入帳，並背景推播 LINE 通知顧客 |
| `GET /api/admin/customers`、`GET /api/admin/feedbacks` | Session | 顧客消費排行統計與意見反饋列表 |
| `GET / POST /api/admin/campaigns` | Session | 促銷方案列表、增修、啟停與刪除 |
| `POST /api/admin/campaigns/broadcast`、`/api/admin/broadcast/custom` | Session＋同源 | 背景 `multicast` 推播給訂閱顧客；`DEMO_MODE` 下改為不帶 Token 模擬寫入 `outbox` |
| `GET /api/admin/azure/status` | Session | 回傳 3 項 Azure F0 服務設定狀態與當期配額使用量 |
| `POST /api/admin/line-invite` | Session＋同源 | 產生 6 碼大寫英數一次性邀請碼（10 分鐘有效、單次使用） |
| `GET /api/admin/audit-logs` | Session | 查詢近期 40 筆系統安全與操作稽核紀錄 |

---

## 4. 資料模型設計摘要（`db/schema.sql`）

系統共設計 **18 張資料表**（全數採用台灣時間字串 `YYYY-MM-DD` / `YYYY-MM-DD HH:MM:SS` 與整數元金額）：
- **核心營運表**：`settings`、`staff`、`customers`、`menu_categories`、`menu_items`、`orders`、`order_items`、`feedbacks`
- **財務與行銷表**：`incomes`、`expenses`、`closed_days`、`campaigns`、`broadcasts`
- **對話與非同步表**：`carts`、`ctx`、`undo_log`、`outbox`
- **資安與稽核表**：`admin_sessions`（存 `token_hash` 與過期時間）、`line_invite_codes`、`rate_limits`（原子計數）、`login_attempts`、`audit_logs`
- **索引設計**：針對高頻查詢建立 `idx_orders_pickup`、`idx_orders_status_created`、`idx_orders_customer`、`idx_order_items_order`、`idx_customers_line`、`idx_feedbacks_created`、`idx_incomes_date`、`idx_expenses_date`、`idx_campaigns_active_min`、`idx_admin_sessions_exp`、`idx_line_invite_exp`、`idx_rate_limits_reset`、`idx_audit_logs_created`。

---

## 5. ML 離線訓練與邊緣推論規格

- **資料集**（`src/ml-model.js` 實測匯出紀錄）：總計 1,526 個營業日（2022-01-08 至 2026-12-12），包含 603 天細項採購紀錄；採 **Chronological 80/20 Split**（1,220 天訓練 / 306 天測試）。
- **模型評估比較**：
  - Baseline（同星期 4 週移動平均）：MAE `1741.3` / MAPE `8.43%` / R² `0.7197`
  - Ridge Regression (L2)：MAE `1663.0` / MAPE `7.89%` / R² `0.7291`
  - Random Forest Regressor：MAE `1674.2` / MAPE `7.87%` / R² `0.7355`
  - **Gradient Boosting Regressor（最佳離線表現）**：MAE `1633.1` / MAPE `7.67%` / R² `0.7486`
- **邊緣推論設計**：Worker 端使用 `Ridge(alpha=15.0)` 標準化係數進行毫秒級線性預測，再疊加 Open-Meteo 氣溫降雨、台灣陽曆／農曆節日與前夕、昨日餘料係數（`0.78 ~ 1.08`）以及颱風／選舉領域規則，輸出 13 項每日食材建議採購量。

---

## 6. 環境變數與驗證方式

### 6.1 必要與選用 Secrets（`wrangler secret put`）
- **必要資安變數**：`ADMIN_PASSWORD`（≥ 8 碼）、`SESSION_SECRET`（≥ 16 碼隨機字串）
- **LINE 通訊**：`LINE_CHANNEL_SECRET`、`LINE_CHANNEL_ACCESS_TOKEN`
- **Azure 3×F0（選用）**：`AZURE_DOC_ENDPOINT` / `AZURE_DOC_KEY`、`AZURE_SPEECH_REGION` / `AZURE_SPEECH_KEY`、`AZURE_LANG_ENDPOINT` / `AZURE_LANG_KEY`
- **環境開關**：`DEMO_MODE`（本機／公開展示設 `"true"`，正式營運務必移除或設 `"false"`）

### 6.2 建置、測試與部署指令
```bash
npm run seed    # 建立本地 db/local.db（含 56 道菜單與 5 年模擬帳務）
npm test        # 執行 tests/run-tests.mjs（涵蓋核心業務與 13 項資安防禦向量）
npm run dev     # 啟動本機同構伺服器 http://127.0.0.1:8787
npm run db:init # 初始化遠端 Cloudflare D1 Schema 與種子資料
npm run deploy  # 部署至 Cloudflare Workers
```

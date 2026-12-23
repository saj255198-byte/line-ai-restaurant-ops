# 台式小吃店 LINE 後台管理與智慧備料系統 — 測試計畫與 QA 報告

- **文件版本**：v1.0
- **最後更新**：2026-12-23
- **測試程式**：`tests/run-tests.mjs`（執行指令：`npm test`）
- **測試執行環境**：Node.js `>= 22.5` + `node:sqlite`（無外部測試框架依賴，採 `node:assert/strict` 原生斷言）

---

## 1. 測試策略與範圍

本專案採用「**同構整合測試（Isomorphic Integration Testing）**」策略：測試腳本直接匯入 Cloudflare Worker 入口 `src/index.js`、`src/line.js`、`src/db.js`、`src/ml.js` 與 `src/security.js`，並將本機 `db/local.db` 複製至暫存資料庫執行真實 SQL 讀寫與 HTTP `Request`/`Response` 驗證，避免只測 Mock 而遺漏實際邏輯錯誤。

### 測試範圍涵蓋
1. **核心業務邏輯**：LINE 雙角色對話、多品項點餐、滿額自動折扣、審單狀態機、完成訂單自動入帳、雙向購物車同步。
2. **AI / ML 隔離與預測**：Python 匯出模型之邊緣推論、颱風／選舉情境係數、Azure C 端零消耗隔離、負評情緒偵測與告警。
3. **OWASP Top 10 資安防禦向量（13 大項）**：Fail-fast 環境檢核、PBKDF2 雜湊、隨機 Session 撤銷、CSRF、限流與防 IP 偽造、Magic Bytes 上傳驗證、IDOR 與個資剝離、全量 `/api/admin/*` 越權攔截、SQLi/XSS 耐受性、安全標頭與 `DEMO_MODE` 隔離。

### 不納入自動化測試之項目（改採手動／實機驗證）
- 真實 LINE Messaging API 網路傳輸與 LINE App 內建瀏覽器視覺排版（需真實 Channel Token 與手機實機）。
- Azure 3×F0 雲端 API 即時呼叫（避免 CI 產生外部配額消耗與金鑰依賴）。

---

## 2. 功能性測試案例矩陣 (Functional QA)

| 編號 | 測試項目 | 測試方法與預期結果 | 狀態 |
| :--- | :--- | :--- | :---: |
| `QA-01` | LINE 管理員自然語句記帳與調價 | 傳送 `買溫體豬肉 3200、青菜 850、紙碗 600` 寫入 3 筆 `expenses`；`乾意麵(小) 改 55` 更新規格價格 | ✅ Pass |
| `QA-02` | LINE 客人問候與個人化速點 | 未點餐 vs 已點餐回傳不同引導；新客顯示招牌推薦、常客顯示常點與「一鍵再點上次那套」 | ✅ Pass |
| `QA-03` | 口語點餐＋滿額 9 折＋審單入帳 | `乾意麵大1、豆乾1、肉羹湯1` 小計 `$195` 自動折 `$20` 實付 `$175`；接單後鎖定不可取消；完成取餐自動寫入 `incomes`（外帶 `$175`） | ✅ Pass |
| `QA-04` | LINE ↔ 網頁雙向購物車＋防竄改下單 | 帶 `(lu, ls)` 讀取購物車；送單故意將 `price` 改為 `1` 與偽造 `source`，伺服端強制重算為 `$95` 並設 `source='line_web'` | ✅ Pass |
| `QA-05` | 顧客自行取消待確認訂單 | 持有效 `track_token` 呼叫 `POST /api/public/orders/:id/cancel` 成功轉為 `已取消` | ✅ Pass |
| `QA-06` | Edge ML 智慧備料推論 | `normal` 回傳 13 項每日食材（不含包材）；`typhoon` 外送占比調為 `35%`；`election` 預估營收低於 `normal` | ✅ Pass |
| `QA-07` | Azure C 端隔離與負評偵測 | 一般顧客傳送圖片／語音回傳 `azure_called === false`；輸入負評文字寫入 `sentiment='negative'` | ✅ Pass |
| `QA-08` | LINE 一次性邀請碼綁定與切換 | 核發之邀請碼可開通管理員，重複使用遭拒；支援「切換客人」切回顧客視角 | ✅ Pass |
| `QA-09` | 年度統計報表完整性 | `getAnalytics` 回傳 ≥5 類支出結構與 7 日預測 | ✅ Pass |

---

## 3. 資安防禦測試向量矩陣 (Security QA — 13 Vectors)

| 編號 | 攻擊／風險向量 | 驗證方式與預期結果 | 狀態 |
| :--- | :--- | :--- | :---: |
| `SEC-01` | 缺少環境變數啟動 (`Fail-fast`) | 清空 `ADMIN_PASSWORD` 或 `SESSION_SECRET`，登入與購物車同步皆回傳 `503`（不回落預設值） | ✅ Pass |
| `SEC-02` | Session 隨機性、雜湊與撤銷 | 密碼自動升級 `pbkdf2$100000$`；兩次登入產生不同 64-hex Token；登出或改密碼立即撤銷舊 Session（`401`）；弱密碼（<8 碼）被拒（`400`） | ✅ Pass |
| `SEC-03` | CSRF 與 Content-Type 驗證 | 跨站 `Origin`／`Sec-Fetch-Site: cross-site` 回 `403`；`text/plain` 簡單請求打登入端點回 `415` | ✅ Pass |
| `SEC-04` | 過去取餐時間驗證 | 傳入 `2020-01-01 12:00` 建立訂單回傳 `400` | ✅ Pass |
| `SEC-05` | 輪換 `X-Forwarded-For` 繞過限流 | 無 `CF-Connecting-IP` 時統一歸類為 `local`，第 6 次送出反饋仍回 `429` | ✅ Pass |
| `SEC-06` | 上傳檔案偽造 MIME (Magic Bytes) | 夾帶 `<script>` 標記為 `image/jpeg` 打收據掃描端點，回傳 `400` 攔截 | ✅ Pass |
| `SEC-07` | 公開資訊最小化 | `GET /api/public/meta` 不含 `expense_cats` 與 `income_channels` | ✅ Pass |
| `SEC-08` | IDOR 查單越權與個資剝離 | 無／假 `track_token` 查單回 `403`；合法查單回傳不含 `name`、`phone`、`customer_line_id` | ✅ Pass |
| `SEC-09` | 偽造購物車與取消簽章 | 假 `ls` 或假 `track_token` 皆回 `403` | ✅ Pass |
| `SEC-10` | 網頁與 LINE 暴力破解鎖定 | 網頁連續 5 次錯誤鎖定 15 分鐘（`429`），期間輸入正確密碼仍擋下；LINE 連續輸錯邀請碼同樣觸發鎖定 | ✅ Pass |
| `SEC-11` | 全量管理端點未授權攔截 | 持偽造 Cookie 逐一呼叫全部 **23 個** `/api/admin/*` 端點，全數回傳 `401` | ✅ Pass |
| `SEC-12` | Webhook 驗簽、SQLi/XSS 與安全標頭 | 無效 LINE 簽章回 `403`；SQLi/XSS 字串不破壞資料表；回應包含 `CSP`、`HSTS`、`X-Frame-Options: DENY`；操作寫入 `audit_logs` | ✅ Pass |
| `SEC-13` | `DEMO_MODE` 雙模式權限邊界 | 正式模式拒絕 `/api/admin/demo-login`（`403`）與 LINE 無碼切換；展示模式允許體驗但禁止變更密碼（`403`） | ✅ Pass |

---

## 4. 最新自動化測試執行結果

- **執行時間**：2026-12-23
- **執行指令**：`npm test`
- **輸出結果**：
  ```text
  ALL_FINAL_QA_AND_SECURITY_TESTS_PASSED {
    checkedAdminEndpoints: 23,
    auditLogEntries: 16,
    mlIngredients: 13,
    orderTotal: 175
  }
  ```
- **結論**：所有核心業務流程與 13 項資安防禦向量全數通過，驗證無回歸異常。

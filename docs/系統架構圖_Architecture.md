# 台式小吃店 LINE 後台管理與智慧備料系統 — 系統架構圖

- **最後更新**：2026-12-23
- **說明**：以下架構圖皆與現行程式碼（`src/`、`db/schema.sql`、`ml/`、`wrangler.toml`）完全對齊，可直接用於 GitHub README、技術簡報與架構評審。

---

## 1. 系統總覽架構圖 (System Context & Deployment)

```mermaid
flowchart TB
    subgraph Clients["使用端 (Clients)"]
        CUST_LINE["顧客 LINE App"]
        CUST_WEB["顧客 PWA 點餐網頁<br/>(/, feedback.html)"]
        STAFF_LINE["店家 LINE App<br/>(白名單管理員)"]
        STAFF_WEB["管理員後台網頁<br/>(/admin.html + Chart.js)"]
    end

    subgraph CF["Cloudflare Edge (Workers + D1 + Assets)"]
        WORKER["Cloudflare Worker (src/index.js)<br/>• 安全標頭 (CSP / HSTS / DENY)<br/>• 同源 CSRF 與速率限制<br/>• /api/public/* 與 /api/admin/*"]
        ASSETS["Static Assets (public/)"]
        D1[("Cloudflare D1 / SQLite<br/>18 張資料表 (業務 + 資安稽核)")]
        CRON["Cron Trigger<br/>每日 22:00 台灣時間<br/>記帳提醒 + 過期安全列清理"]
        WORKER --- ASSETS
        WORKER <--> D1
        CRON --> WORKER
    end

    subgraph ExtAI["外部 API 與 Azure 3×F0 隔離層"]
        LINE_API["LINE Messaging API<br/>(Webhook 驗簽 / Multicast / Push)"]
        AZ_DOC["Azure Document Intelligence F0<br/>(450頁/月・僅管理員)"]
        AZ_SPEECH["Azure AI Speech F0<br/>(240則/月・僅管理員)"]
        AZ_LANG["Azure AI Language F0<br/>(50筆/日 + 本地降級)"]
        METEO["Open-Meteo API<br/>(7天預報 + 氣候降級)"]
    end

    subgraph OfflineML["離線訓練管線 (ml/)"]
        PY["ml/train_prep_model.py<br/>Pandas + Scikit-Learn (80/20切分)"]
        MODEL["src/ml-model.js<br/>Edge Ridge 權重 + 13項食材係數"]
        PY -->|"匯出權重"| MODEL --> WORKER
    end

    CUST_LINE <--> LINE_API
    STAFF_LINE <--> LINE_API
    LINE_API <-->|"POST /line/webhook"| WORKER
    CUST_WEB <-->|"HTTPS"| WORKER
    STAFF_WEB <-->|"HTTPS + HttpOnly Cookie"| WORKER

    WORKER -->|"B端圖片"| AZ_DOC
    WORKER -->|"B端語音"| AZ_SPEECH
    WORKER -->|"C端反饋情緒"| AZ_LANG
    WORKER -->|"備料查詢"| METEO
```

---

## 2. 雙角色權限隔離與安全防禦流程圖

```mermaid
flowchart LR
    REQ["HTTP / Webhook 請求"] --> ROUTE{"路由分層"}

    ROUTE -->|"/line/webhook"| SIG["verifyLineSignature<br/>HMAC-SHA256 Base64"]
    SIG -->|"失敗"| R403A["403 Forbidden"]
    SIG -->|"成功"| STAFF_CHK{"staff 白名單?"}
    STAFF_CHK -->|"否 (顧客)"| C_HANDLER["顧客對話與點餐<br/>圖片/語音直接擋下 (Azure=0)"]
    STAFF_CHK -->|"是 (管理員)"| B_HANDLER["多模態記帳 / 審單 / 調價<br/>允許呼叫 Azure Doc & Speech"]

    ROUTE -->|"/api/public/*"| RL["checkRateLimit (rate_limits)<br/>只信任 CF-Connecting-IP"]
    RL -->|"超過"| R429["429 Too Many Requests"]
    RL -->|"通過"| PUB_ACT["公開業務邏輯<br/>查單驗 track_token + 去識別化<br/>下單伺服端重算金額"]

    ROUTE -->|"/api/admin/*"| CSRF["非 GET 檢查 verifySameOrigin"]
    CSRF -->|"跨站"| R403B["403 Forbidden"]
    CSRF -->|"同源"| SESS["verifyAdminSession<br/>查 admin_sessions (SHA-256)"]
    SESS -->|"未登入"| R401["401 Unauthorized"]
    SESS -->|"已驗證"| ADM_ACT["管理員操作 + writeAuditLog"]
```

---

## 3. 外帶訂單狀態機與自動入帳流程圖

```mermaid
stateDiagram-v2
    [*] --> 待店家確認 : 顧客網頁/LINE送單\n(伺服端重算金額)
    待店家確認 --> 已取消 : 顧客持 track_token 自行取消\n(背景通知店家)
    待店家確認 --> 已婉拒 : 店家忙碌或食材不足\n(背景推播顧客)
    待店家確認 --> 製作中 : 店家確認收單\n(鎖定不可線上取消 + 推播顧客)
    製作中 --> 可取餐 : 餐點備妥\n(推播現場取餐與應付金額)
    可取餐 --> 已完成 : 顧客取餐付款\n(自動寫入 incomes 外帶收入 + 推播)
    已取消 --> [*]
    已婉拒 --> [*]
    已完成 --> [*]
```

---

## 4. Python 離線訓練與 Edge ML 推論管線

```mermaid
flowchart LR
    DB_HIST[("db/local.db<br/>1,526 營業日歷史帳務")] --> FEAT["特徵工程<br/>Lag7 / 滾動7&14日均值<br/>星期&季節 sin/cos / 節日 / 氣候"]
    FEAT --> SPLIT["Chronological 80/20 Split<br/>前1,220日訓練 / 後306日測試"]
    SPLIT --> COMP["4 模型比較<br/>Baseline / Ridge / RF / GBR<br/>(GBR MAPE 7.67%, R² 0.7486)"]
    COMP --> EXPORT["匯出 src/ml-model.json & .js<br/>Edge Ridge 係數 + 5大食材營收占比"]

    EXPORT --> EDGE["src/ml.js 邊緣推論"]
    WEATHER["Open-Meteo 7天預報<br/>(1.5s 逾時降級月均值)"] --> EDGE
    CARRY["前營業日實收 vs 同星期均值<br/>計算昨日餘料係數 (0.78~1.08)"] --> EDGE
    EVENT["情境參數<br/>normal / typhoon(葉菜-25%) / election"] --> EDGE
    EDGE --> OUT["13 項每日食材建議採購量<br/>(台斤 / 包 / 顆，排除週期包材)"]
```

---

## 5. 核心資料庫 ER 關聯圖 (ERD)

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : "places"
    ORDERS ||--|{ ORDER_ITEMS : "contains"
    MENU_ITEMS ||--o{ ORDER_ITEMS : "referenced_by"
    MENU_CATEGORIES ||--|{ MENU_ITEMS : "groups"
    CAMPAIGNS ||--o{ BROADCASTS : "triggers"
    CUSTOMERS ||--o| CARTS : "syncs"

    CUSTOMERS {
        int id PK
        text line_id UK
        text name
        text phone UK
        int subscribed
        int blocked
    }
    ORDERS {
        int id PK
        int customer_id FK
        text source
        text status
        text pickup_at
        int subtotal
        int discount
        int total
    }
    ORDER_ITEMS {
        int id PK
        int order_id FK
        int item_id FK
        text name
        int price
        int qty
    }
    MENU_ITEMS {
        int id PK
        text category FK
        text name UK
        int price
        text variants
        int active
        int sold_out
    }
    INCOMES {
        int id PK
        text date
        text channel
        int amount
    }
    EXPENSES {
        int id PK
        text date
        text category
        text item
        int amount
    }
    ADMIN_SESSIONS {
        text token_hash PK
        int expires_at
        text ip
    }
    AUDIT_LOGS {
        int id PK
        text actor
        text action
        text target
        text created_at
    }
```

---

## 6. 關鍵架構決策紀錄 (ADR 摘要)

1. **為何選用 Offline Python Training + Edge JS Inference，而非線上呼叫 Python API？**
   - 避免額外維護 Python 容器與冷啟動費用，讓所有推論都在 Cloudflare Workers 單次請求內以毫秒級完成，維持 $0 固定維運成本。
2. **為何將圖片與語音辨識嚴格鎖在 `staff` 白名單？**
   - Azure F0 免費層具有每月明確頁數／時數上限（500 頁／5 小時），將多模態入口隔離於 B 端白名單，可完全防止 C 端惡意洗流量耗盡額度。
3. **為何外帶訂單多一層「待店家確認」狀態？**
   - 傳統小吃店尖峰時段人手有限，若無條件接單容易造成久候客訴；審單制讓店家可依現場鍋爐與食材狀況一鍵接單或婉拒。

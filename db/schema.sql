-- 小吃店 LINE 後台管理系統 - 資料庫結構 (Cloudflare D1 / SQLite)
-- 日期一律用台灣時間字串：日期 YYYY-MM-DD、時間 YYYY-MM-DD HH:MM:SS

CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT);

-- 店家端使用者（老闆 owner / 店員 staff）；其餘加好友的人視為顧客
CREATE TABLE IF NOT EXISTS staff (
  line_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'staff',      -- owner | staff
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | active
  notify INTEGER NOT NULL DEFAULT 1,       -- 是否接收新訂單 / 記帳提醒推播
  created_at TEXT
);

-- 顧客（LINE 或網頁下單者）
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id TEXT UNIQUE,
  name TEXT,
  phone TEXT UNIQUE,
  points INTEGER NOT NULL DEFAULT 0,
  subscribed INTEGER NOT NULL DEFAULT 1,   -- 是否願意收到行銷推播
  blocked INTEGER NOT NULL DEFAULT 0,
  note TEXT DEFAULT '',
  created_at TEXT
);

-- 菜單
CREATE TABLE IF NOT EXISTS menu_categories (name TEXT PRIMARY KEY, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  price INTEGER NOT NULL,                  -- 單一價格或最低起跳價
  variants TEXT NOT NULL DEFAULT '[]',     -- JSON: [{"label":"小份","price":50},{"label":"大份","price":100}]
  featured INTEGER NOT NULL DEFAULT 0,     -- 1=主廚推薦
  sort INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,       -- 1=販售中 0=下架
  sold_out INTEGER NOT NULL DEFAULT 0      -- 1=今日售完
);

-- 顧客意見反饋（含 Azure AI Language 情緒分析與關鍵詞）
CREATE TABLE IF NOT EXISTS feedbacks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_name TEXT DEFAULT '匿名顧客',
  phone TEXT DEFAULT '',
  rating INTEGER NOT NULL DEFAULT 5,
  comment TEXT NOT NULL,
  sentiment TEXT NOT NULL DEFAULT 'neutral', -- positive | neutral | negative
  keywords TEXT DEFAULT '',
  ai_engine TEXT DEFAULT 'local-fallback',   -- azure-language-f0 | local-fallback
  source TEXT NOT NULL DEFAULT 'web',        -- web | line
  created_at TEXT
);

-- 訂單（外帶預訂）
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER,
  name TEXT,
  phone TEXT,
  source TEXT NOT NULL DEFAULT 'line',     -- line | web
  status TEXT NOT NULL DEFAULT '新訂單',   -- 新訂單 | 製作中 | 可取餐 | 已完成 | 已取消
  pickup_at TEXT,                          -- 預計取餐時間 YYYY-MM-DD HH:MM
  subtotal INTEGER NOT NULL DEFAULT 0,
  discount INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  coupon_code TEXT,
  note TEXT DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  item_id INTEGER,
  name TEXT NOT NULL,
  price INTEGER NOT NULL,
  qty INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_pickup ON orders(pickup_at);
CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_customers_line ON customers(line_id);
CREATE INDEX IF NOT EXISTS idx_feedbacks_created ON feedbacks(created_at);

-- 帳務：收入（現場營業、外送平台）與支出明細（類別 / 品項 / 廠商）
CREATE TABLE IF NOT EXISTS incomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  channel TEXT NOT NULL,                   -- 內用 | 外帶 | 現場 | UberEat | FoodPanda | 其他
  amount INTEGER NOT NULL,
  note TEXT DEFAULT '',
  created_by TEXT DEFAULT '',
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL,
  category TEXT NOT NULL,                  -- 肉品 蔬菜 麵米 調味乾貨 包材 人事 租金 水電瓦斯 維修 行銷 平台抽成 其他
  item TEXT NOT NULL,
  amount INTEGER NOT NULL,
  vendor TEXT DEFAULT '',
  note TEXT DEFAULT '',
  created_by TEXT DEFAULT '',
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_incomes_date ON incomes(date);
CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(date);
CREATE TABLE IF NOT EXISTS closed_days (date TEXT PRIMARY KEY, note TEXT DEFAULT '');

-- 行銷活動 / 優惠券
CREATE TABLE IF NOT EXISTS campaigns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'info',       -- percent(折扣%) | amount(折抵金額) | info(純公告)
  value INTEGER NOT NULL DEFAULT 0,        -- percent: 打幾折的折扣率(例 10 = 打9折)；amount: 折抵元
  code TEXT UNIQUE,
  min_amount INTEGER NOT NULL DEFAULT 0,
  start_date TEXT,
  end_date TEXT,
  usage_limit INTEGER NOT NULL DEFAULT 0,  -- 0 = 不限
  used_count INTEGER NOT NULL DEFAULT 0,
  description TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_campaigns_active_min ON campaigns(active, min_amount);
CREATE TABLE IF NOT EXISTS broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id INTEGER,
  segment TEXT,
  recipients INTEGER,
  created_by TEXT,
  created_at TEXT
);

-- LINE 對話暫存：購物車、等待輸入狀態、復原紀錄、模擬訊息匣
CREATE TABLE IF NOT EXISTS carts (line_id TEXT PRIMARY KEY, data TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS ctx (line_id TEXT PRIMARY KEY, data TEXT, exp INTEGER);
CREATE TABLE IF NOT EXISTS undo_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT, action TEXT, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_id TEXT, kind TEXT, messages TEXT, created_at TEXT
);

-- 資安與稽核資料表（拆分原 ctx 混用，支援伺服器端 Session、一次性邀請碼、原子限流與操作稽核）
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip TEXT DEFAULT '',
  ua TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_exp ON admin_sessions(expires_at);

CREATE TABLE IF NOT EXISTS line_invite_codes (
  code TEXT PRIMARY KEY,
  created_by TEXT DEFAULT 'admin',
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_line_invite_exp ON line_invite_codes(expires_at);

CREATE TABLE IF NOT EXISTS rate_limits (
  k TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  reset_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits(reset_at);

CREATE TABLE IF NOT EXISTS login_attempts (
  k TEXT PRIMARY KEY,
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT DEFAULT '',
  detail TEXT DEFAULT '',
  ip TEXT DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at);

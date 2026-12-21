#!/usr/bin/env node
/**
 * 專題初始化腳本（台式小吃店）：
 * 1. 建立本地 SQLite (db/local.db) 並輸出雲端匯入檔 (db/seed.sql)
 * 2. 匯入去識別化菜單（大小份合併為規格選項，僅保留菜品與價格）
 * 3. 產生 2022 ~ 2026 相近規模的模擬細項收支資料
 * 4. 建立示範顧客、外帶預訂訂單、滿額打折活動與顧客意見反饋
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_FILE = path.join(ROOT, 'db', 'local.db');
const SCHEMA_FILE = path.join(ROOT, 'db', 'schema.sql');
const SEED_SQL_FILE = path.join(ROOT, 'db', 'seed.sql');

let seed = 20261213;
function rand() {
  seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const round50 = n => Math.max(50, Math.round(n / 50) * 50);

const CATEGORIES = ['湯麵類', '肉羹類', '乾麵類', '飯類', '湯類', '小菜類', '青菜類'];
const V_NOODLE = [{ label: '小份', price: 50 }, { label: '大份', price: 100 }];
const V_THICK = [{ label: '小份', price: 60 }, { label: '大份', price: 120 }];

// [分類, 品名, 起跳/單價, 規格陣列, 是否主廚推薦(1/0)]
const MENU_ITEMS = [
  // 湯麵類
  ['湯麵類', '湯意麵', 50, V_NOODLE, 1],
  ['湯麵類', '湯油麵', 50, V_NOODLE, 0],
  ['湯麵類', '湯米粉', 50, V_NOODLE, 0],
  ['湯麵類', '湯粿仔', 50, V_NOODLE, 0],
  ['湯麵類', '湯陽春麵(粗)', 50, V_NOODLE, 0],
  ['湯麵類', '湯冬粉', 50, V_NOODLE, 0],
  // 肉羹類
  ['肉羹類', '肉羹意麵', 60, V_THICK, 1],
  ['肉羹類', '肉羹油麵', 60, V_THICK, 0],
  ['肉羹類', '肉羹米粉', 60, V_THICK, 0],
  ['肉羹類', '肉羹粿仔', 60, V_THICK, 0],
  ['肉羹類', '肉羹陽春麵(粗)', 60, V_THICK, 0],
  ['肉羹類', '肉羹冬粉', 60, V_THICK, 0],
  ['肉羹類', '肉羹飯', 60, V_THICK, 1],
  // 乾麵類
  ['乾麵類', '乾意麵', 50, V_NOODLE, 1],
  ['乾麵類', '乾油麵', 50, V_NOODLE, 0],
  ['乾麵類', '乾米粉', 50, V_NOODLE, 0],
  ['乾麵類', '乾粿仔', 50, V_NOODLE, 0],
  ['乾麵類', '乾陽春麵(粗)', 50, V_NOODLE, 0],
  ['乾麵類', '乾冬粉', 50, V_NOODLE, 0],
  // 飯類
  ['飯類', '滷肉飯', 35, [{ label: '小份', price: 35 }, { label: '中份', price: 55 }, { label: '大份', price: 75 }], 1],
  ['飯類', '白飯', 20, [], 0],
  // 湯類
  ['湯類', '大腸湯', 80, [], 1],
  ['湯類', '骨仔肉湯', 65, [], 0],
  ['湯類', '肝連湯', 65, [], 0],
  ['湯類', '嘴邊肉湯', 65, [], 0],
  ['湯類', '粉腸湯', 65, [], 0],
  ['湯類', '肉羹湯', 55, [], 1],
  ['湯類', '肉羹清湯', 55, [], 0],
  ['湯類', '菠菜湯', 40, [], 0],
  ['湯類', '大陸妹湯', 40, [], 0],
  ['湯類', '貢丸湯', 35, [], 0],
  // 小菜類
  ['小菜類', '冰鎮豬腳', 80, [{ label: '小份', price: 80 }, { label: '大份', price: 130 }], 1],
  ['小菜類', '滷大腸頭', 100, [], 1],
  ['小菜類', '滷三層肉', 90, [], 1],
  ['小菜類', '鯊魚醃', 90, [], 0],
  ['小菜類', '大腸頭', 80, [], 0],
  ['小菜類', '三層肉', 80, [], 0],
  ['小菜類', '豬舌頭', 65, [], 0],
  ['小菜類', '骨仔肉', 65, [], 0],
  ['小菜類', '嘴邊肉', 65, [], 0],
  ['小菜類', '肝連', 65, [], 0],
  ['小菜類', '粉腸', 65, [], 0],
  ['小菜類', '豬耳朵', 65, [], 0],
  ['小菜類', '豬頭皮', 50, [], 0],
  ['小菜類', '皮蛋豆腐', 45, [], 0],
  ['小菜類', '油豆腐二塊', 35, [], 0],
  ['小菜類', '豬皮', 35, [], 0],
  ['小菜類', '豆干', 40, [], 1],
  ['小菜類', '海帶', 40, [], 0],
  ['小菜類', '素雞', 40, [], 0],
  ['小菜類', '皮蛋一個', 15, [], 0],
  ['小菜類', '滷蛋一個', 15, [], 0],
  ['小菜類', '冰箱涼拌小菜', 40, [{ label: '小份', price: 40 }, { label: '大份', price: 60 }], 0],
  // 青菜類
  ['青菜類', '燙豆芽菜', 40, [], 0],
  ['青菜類', '燙大陸妹', 40, [], 0],
  ['青菜類', '燙菠菜', 40, [], 0]
];

if (fs.existsSync(DB_FILE)) fs.unlinkSync(DB_FILE);
const db = new DatabaseSync(DB_FILE);
db.exec(fs.readFileSync(SCHEMA_FILE, 'utf8'));

const sqlLog = [];
const q = v => v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`;
function runSql(table, cols, vals) {
  const stmt = `INSERT OR REPLACE INTO ${table}(${cols.join(',')}) VALUES(${vals.map(q).join(',')});`;
  db.exec(stmt);
  sqlLog.push(stmt);
}

// 1. Settings
runSql('settings', ['k', 'v'], ['shop_name', '台式小吃店']);
runSql('settings', ['k', 'v'], ['weekly_closed', '[0]']);
runSql('settings', ['k', 'v'], ['business_hours', '11:00 - 20:30（每週一公休）']);
runSql('settings', ['k', 'v'], ['data_version', String(Date.now())]);

// 2. Staff
runSql('staff', ['line_id', 'name', 'role', 'status', 'notify', 'created_at'], ['U_OWNER_DEMO', '店長', 'owner', 'active', 1, '2026-01-01 09:00:00']);

// 3. Menu categories & items
CATEGORIES.forEach((c, i) => runSql('menu_categories', ['name', 'sort'], [c, i + 1]));
MENU_ITEMS.forEach(([cat, name, price, variants, featured], i) => {
  const soldOut = name === '鯊魚醃' ? 1 : 0;
  runSql('menu_items', ['category', 'name', 'price', 'variants', 'featured', 'sort', 'active', 'sold_out'],
    [cat, name, price, JSON.stringify(variants), featured, i + 1, 1, soldOut]);
});

// 4. 2022 ~ 2026 模擬細項收支
const YEAR_BASE = { 2022: 14800, 2023: 16400, 2024: 18200, 2025: 17900, 2026: 19100 };
const MONTH_FACTOR = [1.05, 0.92, 1.06, 1.03, 1.01, 0.97, 1.08, 1.05, 0.98, 1.02, 0.96, 1.00];
const WD_FACTOR = [0, 0.96, 0.94, 0.92, 0.98, 1.24, 1.40];
const pad = n => String(n).padStart(2, '0');
const parseD = s => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const fmtD = d => d.toISOString().slice(0, 10);

db.exec('BEGIN');
for (let d = parseD('2022-01-01'); d <= parseD('2026-12-12'); d.setUTCDate(d.getUTCDate() + 1)) {
  const ds = fmtD(d), y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  const wd = (d.getUTCDay() + 6) % 7;
  if (wd === 0 || (m === 1 && day >= 10 && day <= 13)) {
    if (m === 1 && day >= 10 && day <= 13) runSql('closed_days', ['date', 'note'], [ds, '春節公休']);
    continue;
  }
  const base = YEAR_BASE[y] * MONTH_FACTOR[m] * WD_FACTOR[wd];
  const totalStore = round50(base * (0.86 + rand() * 0.28));
  const dine = round50(totalStore * (0.56 + rand() * 0.14));
  const takeout = Math.max(50, totalStore - dine);

  runSql('incomes', ['date', 'channel', 'amount', 'note', 'created_by', 'created_at'], [ds, '內用', dine, '', 'system', `${ds} 21:00:00`]);
  runSql('incomes', ['date', 'channel', 'amount', 'note', 'created_by', 'created_at'], [ds, '外帶', takeout, '', 'system', `${ds} 21:00:00`]);

  const dailyFood = round50(totalStore * (0.34 + rand() * 0.09));
  const meat = round50(dailyFood * (0.46 + rand() * 0.06));
  const veg = round50(dailyFood * (0.22 + rand() * 0.05));
  const noodle = Math.max(100, dailyFood - meat - veg);

  // 2025~2026 近兩年：產生對應真實菜單的「每日細項採購紀錄」，供 ML 智慧備料模型學習
  if (y >= 2025) {
    // 模擬夏季颱風豪雨週（7~9月偶發菜價飆漲、主動控量）
    const isTyphoonVeg = (m >= 6 && m <= 8) && rand() < 0.08;
    const vegMult = isTyphoonVeg ? 0.78 : 1.0;

    // 🥩 黑白切／肉品細項（建國肉舖）
    const meatItems = [
      ['溫體豬肉（肉燥／肉羹）', 0.30],
      ['嘴邊肉', 0.16],
      ['肝連', 0.16],
      ['大腸頭', 0.16],
      ['粉腸', 0.11],
      ['三層肉', 0.11]
    ];
    for (const [mName, share] of meatItems) {
      const amt = Math.max(150, round50(meat * share * (0.88 + rand() * 0.24)));
      runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
        [ds, '肉品', mName, amt, '建國肉舖', '', 'system', `${ds} 08:30:00`]);
    }

    // 🥬 當日青菜細項（果菜批發行）
    const vegItems = [
      ['大陸妹', 0.38 * vegMult, isTyphoonVeg ? '颱風菜價偏高減量' : ''],
      ['空心菜／菠菜', 0.36 * vegMult, isTyphoonVeg ? '颱風菜價偏高減量' : ''],
      ['豆芽菜與蔥蒜', isTyphoonVeg ? 0.34 : 0.26, isTyphoonVeg ? '平價配菜替代' : '']
    ];
    for (const [vName, share, vNote] of vegItems) {
      const amt = Math.max(100, round50(veg * share * (0.88 + rand() * 0.24)));
      runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
        [ds, '蔬菜', vName, amt, '果菜批發行', vNote, 'system', `${ds} 07:45:00`]);
    }

    // 🍜 麵食類細項（永順製麵廠，1 包 = 20 顆）
    const noodleItems = [
      ['意麵', 0.36],
      ['油麵', 0.26],
      ['陽春麵', 0.22],
      ['米粉與粿仔條', 0.16]
    ];
    for (const [nName, share] of noodleItems) {
      const amt = Math.max(120, round50(noodle * share * (0.88 + rand() * 0.24)));
      runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
        [ds, '麵米', nName, amt, '永順製麵廠', '20顆/包', 'system', `${ds} 09:00:00`]);
    }
  } else {
    runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
      [ds, '肉品', '溫體豬肉與大腸頭進貨', meat, '建國肉舖', '', 'system', `${ds} 08:30:00`]);
    runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
      [ds, '蔬菜', '當日青菜、豆芽與蔥蒜', veg, '果菜批發行', '', 'system', `${ds} 07:45:00`]);
    runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
      [ds, '麵米', '意麵、油麵、米粉與白米', noodle, '永順製麵廠', '', 'system', `${ds} 09:00:00`]);
  }

  if (wd === 1) {
    runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
      [ds, '調味乾貨', '醬油、油蔥酥、滷包與米酒', round50(2400 + rand() * 1400), '南北雜貨行', '每週補貨', 'system', `${ds} 10:00:00`]);
    runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
      [ds, '包材', '外帶紙碗、湯杯與免洗筷', round50(1500 + rand() * 900), '聯成包材', '', 'system', `${ds} 14:00:00`]);
  }
  if (day === 1 || (day === 2 && ((new Date(Date.UTC(y, m, 1)).getUTCDay() + 6) % 7) === 0)) {
    runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
      [ds, '租金', `${y}-${pad(m + 1)} 店面租金`, y >= 2024 ? 38000 : 35000, '房東林先生', '月結固定', 'system', `${ds} 10:00:00`]);
  }
  if (day === 5 || (day === 6 && ((new Date(Date.UTC(y, m, 5)).getUTCDay() + 6) % 7) === 0)) {
    runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
      [ds, '人事', `${y}-${pad(m + 1)} 兼職與外場薪資`, y >= 2024 ? 62000 : 54000, '店內員工', '月結薪資', 'system', `${ds} 12:00:00`]);
  }
  if (day === 15 || (day === 16 && ((new Date(Date.UTC(y, m, 15)).getUTCDay() + 6) % 7) === 0)) {
    runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
      [ds, '水電瓦斯', '營業用電、桶裝瓦斯與水費', round50(16500 + (m >= 5 && m <= 8 ? 4500 : 0) + rand() * 2500), '瓦斯行/台電', '', 'system', `${ds} 15:00:00`]);
  }
  if (day === 28 || (day === 29 && ((new Date(Date.UTC(y, m, 28)).getUTCDay() + 6) % 7) === 0)) {
    const ue = round50((y >= 2024 ? 33000 : 24000) * (0.85 + rand() * 0.35));
    const fp = round50((y >= 2024 ? 16000 : 32000) * (0.85 + rand() * 0.35));
    runSql('incomes', ['date', 'channel', 'amount', 'note', 'created_by', 'created_at'], [ds, 'UberEat', ue, `${y}-${pad(m + 1)} 結算入帳`, 'system', `${ds} 18:00:00`]);
    runSql('incomes', ['date', 'channel', 'amount', 'note', 'created_by', 'created_at'], [ds, 'FoodPanda', fp, `${y}-${pad(m + 1)} 結算入帳`, 'system', `${ds} 18:00:00`]);
    if (rand() < 0.35) {
      runSql('expenses', ['date', 'category', 'item', 'amount', 'vendor', 'note', 'created_by', 'created_at'],
        [ds, '維修', '煮麵爐/冰箱保養維修', round50(1800 + rand() * 2500), '宏達餐飲設備', '', 'system', `${ds} 16:00:00`]);
    }
  }
}

// 5. 顧客
[
  ['U_CUST_DEMO', '王小明', '0912-345-678', 85, 1, '常客，乾意麵不加蔥'],
  ['U_CUST_02', '陳美玲', '0928-111-222', 140, 1, '午休常揪團外帶'],
  ['U_CUST_03', '林志豪', '0933-555-888', 45, 1, '愛點肉羹油麵大碗'],
  ['U_CUST_04', '張雅婷', '0955-777-999', 210, 1, 'VIP 熟客，喜歡冰鎮豬腳'],
  ['U_CUST_05', '黃建國', '0966-222-333', 20, 0, '不收推播通知']
].forEach(([lid, name, phone, pts, sub, note]) => {
  runSql('customers', ['line_id', 'name', 'phone', 'points', 'subscribed', 'blocked', 'note', 'created_at'],
    [lid, name, phone, pts, sub, 0, note, '2026-06-01 12:00:00']);
});

// 6. 簡化行銷活動（僅滿額打折）
runSql('campaigns', ['title', 'type', 'value', 'code', 'min_amount', 'start_date', 'end_date', 'usage_limit', 'used_count', 'description', 'active', 'created_at'],
  ['外帶滿 150 打 9 折', 'percent', 10, 'SAVE90', 150, '2026-12-01', '2026-12-31', 0, 14, '線上外帶預訂滿 $150 享 9 折優惠，自動折抵免輸碼！', 1, '2026-12-01 09:00:00']);
runSql('campaigns', ['title', 'type', 'value', 'code', 'min_amount', 'start_date', 'end_date', 'usage_limit', 'used_count', 'description', 'active', 'created_at'],
  ['揪團滿 400 打 85 折', 'percent', 15, 'GROUP85', 400, '2026-12-01', '2027-01-31', 0, 6, '多人聚餐滿 $400 享 85 折，歡迎提早預訂！', 1, '2026-12-01 09:00:00']);

// 7. 示範外帶訂單
[
  [1, '王小明', '0912-345-678', 'line', '新訂單', '2026-12-13 17:30', [['乾意麵(大份)', 100, 1], ['肉羹湯', 55, 1], ['滷大腸頭', 100, 1]], 'SAVE90', 26, '乾意麵不要蔥'],
  [2, '陳美玲', '0928-111-222', 'web', '製作中', '2026-12-13 17:45', [['肉羹油麵(小份)', 60, 2], ['滷肉飯(大份)', 75, 1], ['燙大陸妹', 40, 1]], 'SAVE90', 24, '湯麵分開裝'],
  [4, '張雅婷', '0955-777-999', 'line', '可取餐', '2026-12-13 17:15', [['冰鎮豬腳(大份)', 130, 1], ['滷肉飯(中份)', 55, 2], ['大腸湯', 80, 1]], 'SAVE90', 32, '多附兩包辣油'],
  [3, '林志豪', '0933-555-888', 'line', '已完成', '2026-12-12 18:20', [['肉羹陽春麵(粗)(大份)', 120, 1], ['肝連', 65, 1], ['滷蛋一個', 15, 2]], 'SAVE90', 22, '']
].forEach(([cid, name, phone, src, status, pickup, items, code, disc, note], idx) => {
  const oid = idx + 1;
  const sub = items.reduce((s, [, p, qty]) => s + p * qty, 0);
  const tot = Math.max(0, sub - disc);
  runSql('orders', ['id', 'customer_id', 'name', 'phone', 'source', 'status', 'pickup_at', 'subtotal', 'discount', 'total', 'coupon_code', 'note', 'created_at', 'updated_at'],
    [oid, cid, name, phone, src, status, pickup, sub, disc, tot, code, note, '2026-12-13 15:00:00', '2026-12-13 15:05:00']);
  items.forEach(([iname, price, qty]) => runSql('order_items', ['order_id', 'item_id', 'name', 'price', 'qty'], [oid, null, iname, price, qty]));
});

// 8. 示範顧客意見反饋（含情緒分析欄位）
runSql('feedbacks', ['customer_name', 'phone', 'rating', 'comment', 'sentiment', 'keywords', 'ai_engine', 'source', 'created_at'],
  ['王小明', '0912-345-678', 5, '乾意麵很Q彈，外帶用 LINE 先點不用現場等超方便！', 'positive', 'Q彈、方便', 'local-fallback', 'line', '2026-12-12 19:10:00']);
runSql('feedbacks', ['customer_name', 'phone', 'rating', 'comment', 'sentiment', 'keywords', 'ai_engine', 'source', 'created_at'],
  ['陳美玲', '0928-111-222', 5, '冰鎮豬腳跟滷大腸頭非常入味，希望以後週末也能提前預訂。', 'positive', '入味', 'local-fallback', 'web', '2026-12-13 12:40:00']);

db.exec('COMMIT');
fs.writeFileSync(SEED_SQL_FILE, sqlLog.join('\n') + '\n', 'utf8');
console.log('Seed 完成:', {
  menu: db.prepare('SELECT COUNT(*) n FROM menu_items').get().n,
  incomes: db.prepare('SELECT COUNT(*) n FROM incomes').get().n,
  expenses: db.prepare('SELECT COUNT(*) n FROM expenses').get().n,
  campaigns: db.prepare('SELECT COUNT(*) n FROM campaigns').get().n,
  feedbacks: db.prepare('SELECT COUNT(*) n FROM feedbacks').get().n
});

// AI 自然語言指令解析引擎：
// 1. 若有設定 GEMINI_API_KEY，優先呼叫 Gemini 產生結構化動作 JSON
// 2. 無 API Key 或離線時，自動由內建語意規則引擎即時解析（0 延遲、100% 離線可用）
import { normalizeText, parseDateToken } from './util.js';
import { EXPENSE_CATS } from './db.js';

const CAT_KEYWORDS = [
  ['肉品', ['豬肉', '肉', '大腸', '三層', '肝連', '嘴邊', '骨仔', '豬腳', '鯊魚', '肉羹', '豬皮', '豬耳', '豬舌', '貢丸', '肉舖']],
  ['蔬菜', ['青菜', '菜', '菠菜', '大陸妹', '豆芽', '蔥', '蒜', '香菜', '蘿蔔', '果菜']],
  ['麵米', ['意麵', '油麵', '米粉', '粿仔', '陽春麵', '冬粉', '麵', '白米', '米', '製麵']],
  ['調味乾貨', ['醬油', '油蔥', '滷包', '米酒', '油', '鹽', '糖', '味精', '胡椒', '辣椒', '香油', '豆干', '海帶', '皮蛋', '滷蛋', '豆腐', '素雞', '雜貨']],
  ['包材', ['紙碗', '湯杯', '塑膠袋', '袋子', '免洗', '筷子', '湯匙', '包材', '餐盒']],
  ['人事', ['薪資', '薪水', '工讀', '兼職', '員工', '獎金', '勞健保']],
  ['租金', ['房租', '租金', '店租']],
  ['水電瓦斯', ['電費', '水費', '瓦斯', '桶裝瓦斯', '天然氣']],
  ['平台抽成', ['抽成', '手續費', '平台費']],
  ['維修', ['維修', '修理', '保養', '冰箱', '爐具', '水電工', '冷氣']],
  ['行銷', ['廣告', '傳單', '行銷', '折價', '優惠', '招牌']]
];

export function guessExpenseCategory(text) {
  for (const [cat, kws] of CAT_KEYWORDS) {
    if (kws.some(k => text.includes(k))) return cat;
  }
  return '其他';
}

const CHANNEL_ALIAS = {
  內用: '內用', 外帶: '外帶', 現場: '現場', 店內: '現場',
  ue: 'UberEat', uber: 'UberEat', ubereat: 'UberEat', ubereats: 'UberEat',
  fp: 'FoodPanda', panda: 'FoodPanda', foodpanda: 'FoodPanda', 熊貓: 'FoodPanda'
};

/** 離線語意解析：把老闆口語轉成標準 intent 物件 */
export function parseMerchantLocal(rawText, today) {
  const t = normalizeText(rawText);
  if (!t) return null;

  // 1. 訂單狀態指令：接單 1 / 確認收單 1 / 製作中 #1 / 可取餐 1 / 完成 1 / 婉拒 1 / 取消訂單 1
  let m = /^(接單|確認收單|收單|製作中|可取餐|取餐通知|完成|已完成|婉拒|拒單|不接|取消訂單)\s*#?(\d+)$/.exec(t);
  if (m) {
    const map = {
      接單: '製作中', 確認收單: '製作中', 收單: '製作中', 製作中: '製作中',
      可取餐: '可取餐', 取餐通知: '可取餐',
      完成: '已完成', 已完成: '已完成',
      婉拒: '已婉拒', 拒單: '已婉拒', 不接: '已婉拒',
      取消訂單: '已取消'
    };
    return { intent: 'order_status', id: +m[2], status: map[m[1]], engine: 'rule' };
  }

  // 2. 菜單改價 / 售完 / 補貨 / 上下架 / 新增菜品
  m = /^(?:改價|調價|把)?\s*([^\s\d]+)\s*(?:改價|改成|調成|改為|調為|改)?\s*(\d+)\s*元?$/.exec(t);
  if (m && !/^(收入|支出|買|進貨|內用|外帶|現場|外送|ue|fp|昨天|今天|明天|\d)/i.test(m[1]) && (t.includes('改') || t.includes('調') || t.includes('元'))) {
    return { intent: 'menu_price', name: m[1], price: +m[2], engine: 'rule' };
  }
  m = /^(售完|賣完|缺貨|補貨|恢復販售|有貨|下架|上架)\s+(.+)$/.exec(t) || /^(.+?)\s*(售完|賣完|缺貨|補貨|恢復販售|下架|上架)$/.exec(t);
  if (m) {
    const isPrefix = /^(售完|賣完|缺貨|補貨|恢復販售|有貨|下架|上架)$/.test(m[1]);
    const act = isPrefix ? m[1] : m[2], name = (isPrefix ? m[2] : m[1]).trim();
    if (name && name.length <= 20) {
      return { intent: 'menu_toggle', act, name, engine: 'rule' };
    }
  }
  m = /^新增菜(?:品|單)?\s+(\S+)\s+(\S+)\s+(\d+)$/.exec(t);
  if (m) return { intent: 'menu_add', category: m[1], name: m[2], price: +m[3], engine: 'rule' };

  // 3. 公休
  m = /^(?:(\S+?)\s*)?公休(?:\s+(.+))?$/.exec(t);
  if (m) {
    const dt = m[1] ? parseDateToken(m[1], today) : today;
    if (dt) return { intent: 'closed', date: dt, note: m[2] || '', engine: 'rule' };
  }

  // 4. 細項支出：買豬肉 3200 / 支出 蔬菜 青菜 1200 果菜行 / 房租 38000 / 水電瓦斯 18000
  let rest = t, dt = today;
  const toks = t.split(' ');
  const pd = parseDateToken(toks[0], today);
  if (pd && toks.length >= 2) { dt = pd; rest = toks.slice(1).join(' '); }

  // 明確收入指令：收入 內用 12000 / 外送 UE 28000 / 內用 12000 / 18000 9500
  m = /^(?:收入|進帳)\s+(?:(內用|外帶|現場|店內|ue|uber|ubereat|fp|panda|foodpanda|熊貓|其他)\s+)?(\d+)(?:\s+(.+))?$/i.exec(rest);
  if (m) {
    const ch = m[1] ? (CHANNEL_ALIAS[m[1].toLowerCase()] || '現場') : '現場';
    return { intent: 'add_income', date: dt, channel: ch, amount: +m[2], note: m[3] || '', engine: 'rule' };
  }
  m = /^(?:外送)\s+(\S+)\s+(\d+)(?:\s+(.+))?$/i.exec(rest);
  if (m) {
    const ch = CHANNEL_ALIAS[m[1].toLowerCase()] || '其他';
    return { intent: 'add_income', date: dt, channel: ch, amount: +m[2], note: m[3] || m[1], engine: 'rule' };
  }
  m = /^(內用|外帶|現場)\s+(\d+)(?:\s+(.+))?$/.exec(rest);
  if (m) return { intent: 'add_income', date: dt, channel: m[1], amount: +m[2], note: m[3] || '', engine: 'rule' };

  // 快速兩數字：收18000 支9500 或 18000 9500
  m = /^(?:收(?:入)?\s*(\d+))\s+(?:支(?:出)?\s*(\d+))(?:\s+(.+))?$/.exec(rest) || /^(\d+)\s+(\d+)(?:\s+(.+))?$/.exec(rest);
  if (m) return { intent: 'quick_daily', date: dt, income: +m[1], expense: +m[2], note: m[3] || '', engine: 'rule' };

  // 細項支出（支援單筆或多筆以頓號/空白分隔，例如「買豬肉3200、青菜1200」或「支出 肉品 豬肉 3200 建國肉舖」）
  m = /^(?:支出|花費|成本)\s+(\S+)\s+(\S+)\s+(\d+)(?:\s+(.+))?$/.exec(rest);
  if (m && EXPENSE_CATS.includes(m[1])) {
    return { intent: 'add_expenses', date: dt, items: [{ category: m[1], item: m[2], amount: +m[3], vendor: m[4] || '' }], engine: 'rule' };
  }

  // 口語買東西/進貨：「買豬肉3200 青菜1200」「進貨 意麵 2500」「付房租 38000」
  const stripped = rest.replace(/^(?:今天|昨天|剛才|幫我)?(?:支出|買了?|進貨|付了?|繳了?)\s*/, '');
  const expMatches = [...stripped.matchAll(/([^\d\s、，,]+?)\s*(\d{2,6})\s*元?/g)];
  if (expMatches.length && (rest !== stripped || expMatches.some(x => guessExpenseCategory(x[1]) !== '其他'))) {
    const items = expMatches.map(x => {
      const item = x[1].replace(/^(?:跟|和|還有|以及)/, '').trim();
      return { category: guessExpenseCategory(item), item, amount: +x[2], vendor: '' };
    }).filter(x => x.item && x.amount > 0);
    if (items.length) return { intent: 'add_expenses', date: dt, items, engine: 'rule' };
  }

  return null;
}

/** 若環境變數有 GEMINI_API_KEY，嘗試用 Gemini 做進階口語意圖解析 */
export async function parseMerchantWithAI(rawText, today, env) {
  const local = parseMerchantLocal(rawText, today);
  if (local) return local;
  if (!env?.GEMINI_API_KEY) return null;

  try {
    const prompt = `你是台灣小吃店後台指令解析器。今天是 ${today}。
將老闆的口語轉成 JSON（只回傳純 JSON，不要 markdown）。支援的 intent：
1. {"intent":"add_expenses","date":"YYYY-MM-DD","items":[{"category":"${EXPENSE_CATS.join('|')}","item":"品項","amount":數字,"vendor":""}]}
2. {"intent":"add_income","date":"YYYY-MM-DD","channel":"內用|外帶|現場|UberEat|FoodPanda|其他","amount":數字,"note":""}
3. {"intent":"menu_price","name":"菜名","price":數字}
4. {"intent":"menu_toggle","act":"售完|補貨|下架|上架","name":"菜名"}
5. {"intent":"order_status","id":數字,"status":"製作中|可取餐|已完成|已取消"}
6. {"intent":"unknown"}
老闆說：${rawText}`;
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${env.GEMINI_API_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0 } })
    });
    if (!res.ok) return null;
    const j = await res.json();
    const txt = j?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const cleaned = txt.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    const parsed = JSON.parse(cleaned);
    if (parsed && parsed.intent && parsed.intent !== 'unknown') return { ...parsed, engine: 'gemini' };
  } catch { /* fallback */ }
  return null;
}

// ---------- 客人端：自然口語多品項點餐解析（支援中文數字、別名、大小份、備註、無數量預設1） ----------
const CN_NUM = { 零: 0, 一: 1, 兩: 2, 兩份: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const DISH_ALIASES = [
  ['肉燥飯', '滷肉飯'], ['魯肉飯', '滷肉飯'], ['豆乾', '豆干'],
  ['魯蛋', '滷蛋一個'], ['滷蛋', '滷蛋一個'], ['皮蛋', '皮蛋一個'],
  ['油豆腐', '油豆腐二塊'], ['豬腳', '冰鎮豬腳'], ['涼拌小菜', '冰箱涼拌小菜'],
  ['大腸頭', '大腸頭'], ['滷大腸', '滷大腸頭'], ['三層', '三層肉'],
  ['豆芽菜', '燙豆芽菜'], ['豆芽', '燙豆芽菜'], ['燙青菜', '燙大陸妹']
];
const NOTE_TAGS = ['不要蔥', '不加蔥', '去蔥', '不要香菜', '不加香菜', '去香菜', '不要蒜', '不加蒜', '不要油蔥', '湯麵分開', '分開裝', '加辣', '小辣', '中辣', '大辣', '不要辣', '不辣', '麵硬', '麵軟', '少油', '少鹽', '清淡'];

function normForMatch(s) {
  return String(s || '').replace(/乾/g, '干').replace(/魯/g, '滷').replace(/[\s()（）]/g, '');
}

/** 將客人自由口語拆成餐點清單：[{ item, variant, unitPrice, displayName, qty, note }] */
export function parseCustomerOrderLocal(rawText, menuItems) {
  let s = normalizeText(rawText)
    .replace(/(?:老闆|你好|哈囉|請問|幫我|我要|我想點|想點|來一份|給我來|給我|麻煩|外帶|加點|再點|點餐|加入)/g, ' ')
    .replace(/(?:謝謝|感謝|喔|哦|耶|唷|啊|呢|吧|了|！|!|。)/g, ' ');

  // 統一中文數字 + 量詞為阿拉伯數字（例：兩碗 -> 2碗、一顆 -> 1個）
  s = s.replace(/([一兩二三四五六七八九十])\s*(?=[碗份個盤塊顆支])/g, (_, c) => String(CN_NUM[c] || 1));
  s = s.replace(/([一兩二三四五六七八九十])(?=\s*(?:$|[,，、+＋跟和與及還有]))/g, (_, c) => String(CN_NUM[c] || 1));

  // 用常見連接詞切成片段
  const segs = s.split(/(?:、|，|,|\+|＋|\s+(?:跟|和|與|及|還有|再加|以及|加)\s*|\s+)/).map(x => x.trim()).filter(Boolean);
  // 合併相鄰的「純數量/純規格/純備註」到鄰近品項片段
  const merged = [];
  for (const seg of segs) {
    const isQtyOnly = /^[×xX*]?\d{1,2}[碗份個盤塊顆]?$/.test(seg);
    const isSizeOnly = /^(大|中|小)[碗份]?$/.test(seg);
    const isNoteOnly = NOTE_TAGS.some(n => seg.includes(n));
    if ((isQtyOnly || isSizeOnly || isNoteOnly) && merged.length) {
      merged[merged.length - 1] += ' ' + seg;
    } else if (/^\d{1,2}[碗份個盤塊顆]$/.test(seg)) {
      merged.push(seg); // 前置數量，下一個循環會合併
    } else if (merged.length && /^\d{1,2}[碗份個盤塊顆]?$/.test(merged[merged.length - 1])) {
      merged[merged.length - 1] = seg + ' ' + merged[merged.length - 1];
    } else {
      merged.push(seg);
    }
  }

  // 把較長的菜名排前面避免短詞誤吃（例如「皮蛋豆腐」要優先於「皮蛋」）
  const activeMenu = menuItems.filter(x => x.active).slice().sort((a, b) => b.name.length - a.name.length);
  const found = [], soldOut = [];

  for (let seg of merged) {
    // 1. 抽出客製備註
    const notes = [];
    for (const tag of NOTE_TAGS) {
      if (seg.includes(tag)) { notes.push(tag); seg = seg.replace(tag, ' '); }
    }
    // 2. 抽出數量（前置或後置，沒寫預設 1）
    let qty = 1;
    let qm = /(?:[×xX*]\s*(\d{1,2})|(\d{1,2})\s*[碗份個盤塊顆]?)$/.exec(seg.trim());
    if (qm) { qty = Math.max(1, Math.min(20, +(qm[1] || qm[2]))); seg = seg.slice(0, qm.index).trim(); }
    else {
      qm = /^(\d{1,2})\s*[碗份個盤塊顆]?\s*(.+)$/.exec(seg.trim());
      if (qm) { qty = Math.max(1, Math.min(20, +qm[1])); seg = qm[2].trim(); }
    }
    // 3. 抽出大小中規格
    let sizeHint = '';
    const sm = /^(大|中|小)[碗份]?\s*(.+)$/.exec(seg) || /^(.+?)\s*[(（]?(大|中|小)[碗份]?[)）]?$/.exec(seg);
    if (sm) {
      if (/^(大|中|小)$/.test(sm[1])) { sizeHint = sm[1]; seg = sm[2].trim(); }
      else if (sm[1].length >= 2) { seg = sm[1].trim(); sizeHint = sm[2]; }
    }
    if (!seg || seg.length < 2) continue;

    // 4. 別名替換與比對菜單
    let target = seg;
    for (const [alias, real] of DISH_ALIASES) {
      if (normForMatch(target) === normForMatch(alias)) { target = real; break; }
    }
    const nt = normForMatch(target);
    const item = activeMenu.find(x => normForMatch(x.name) === nt)
      || activeMenu.find(x => normForMatch(x.name).includes(nt))
      || activeMenu.find(x => nt.includes(normForMatch(x.name)));
    if (!item) continue;

    if (item.sold_out) { soldOut.push(item.name); continue; }
    const vars = item.variants || [];
    const chosenVar = vars.length ? ((sizeHint ? vars.find(v => v.label.includes(sizeHint)) : null) || vars[0]) : null;
    found.push({
      item_id: item.id,
      name: chosenVar ? `${item.name}(${chosenVar.label})` : item.name,
      variant: chosenVar ? chosenVar.label : '',
      price: chosenVar ? chosenVar.price : item.price,
      qty,
      note: notes.join('、')
    });
  }
  return { found, soldOut };
}

/** 選用 Gemini AI 解析複雜客人長句（若沒設 GEMINI_API_KEY 自動回 null） */
export async function parseCustomerWithAI(rawText, menuItems, env) {
  if (!env?.GEMINI_API_KEY) return null;
  try {
    const names = menuItems.filter(x => x.active && !x.sold_out).map(x => x.variants?.length ? `${x.name}(${x.variants.map(v => v.label).join('/')})` : x.name).join('、');
    const prompt = `你是台灣小吃店 LINE 點餐助手。菜單有：${names}。
將客人說的話解析成 JSON（只回純 JSON）：
- 若在點餐：{"intent":"order","items":[{"name":"菜名","variant":"小份|中份|大份|","qty":數量,"note":"客製備註"}]}
- 若在問營業時間/公休：{"intent":"hours"}
- 若在留意見/評價：{"intent":"feedback","comment":"內容"}
- 其他：{"intent":"unknown"}
客人說：${rawText}`;
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${env.GEMINI_API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0 } })
    });
    if (!res.ok) return null;
    const j = await res.json();
    const txt = (j?.candidates?.[0]?.content?.parts?.[0]?.text || '').replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    const p = JSON.parse(txt);
    return p && p.intent !== 'unknown' ? p : null;
  } catch { return null; }
}

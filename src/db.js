// 核心資料庫操作與商業邏輯（適用 Cloudflare D1 與本地 node:sqlite adapter）
import { todayTW, nowTW, addDays, wdOf, mean, sum, N, AppError } from './util.js';

export const EXPENSE_CATS = ['肉品', '蔬菜', '麵米', '調味乾貨', '包材', '人事', '租金', '水電瓦斯', '平台抽成', '維修', '行銷', '其他'];
export const INCOME_CHANNELS = ['內用', '外帶', '現場', 'UberEat', 'FoodPanda', '其他'];
export const ORDER_STATUSES = ['待店家確認', '新訂單', '製作中', '可取餐', '已完成', '已婉拒', '已取消'];

export async function getSetting(db, k, fallback = null) {
  const r = await db.prepare('SELECT v FROM settings WHERE k=?').bind(k).first();
  return r ? r.v : fallback;
}
export async function setSetting(db, k, v) {
  await db.prepare('INSERT OR REPLACE INTO settings(k,v) VALUES(?,?)').bind(k, String(v)).run();
}
export async function bumpVersion(db) {
  const v = String(Date.now());
  await setSetting(db, 'data_version', v);
  return v;
}

// ---------- 帳務（細項收支） ----------
export async function addIncome(db, { date, channel = '現場', amount, note = '', created_by = 'web' }, now = Date.now()) {
  const amt = Math.abs(Math.round(Number(amount) || 0));
  if (!amt) throw new AppError('金額必須大於 0', 400);
  const ch = INCOME_CHANNELS.includes(channel) ? channel : '其他';
  const res = await db.prepare(
    'INSERT INTO incomes(date,channel,amount,note,created_by,created_at) VALUES(?,?,?,?,?,?)'
  ).bind(date, ch, amt, String(note).slice(0, 200), created_by, nowTW(now)).run();
  await bumpVersion(db);
  return res.meta?.last_row_id;
}

export async function addExpense(db, { date, category = '其他', item, amount, vendor = '', note = '', created_by = 'web' }, now = Date.now()) {
  const amt = Math.abs(Math.round(Number(amount) || 0));
  if (!amt) throw new AppError('金額必須大於 0', 400);
  const cat = EXPENSE_CATS.includes(category) ? category : '其他';
  const it = String(item || cat).trim().slice(0, 60);
  const res = await db.prepare(
    'INSERT INTO expenses(date,category,item,amount,vendor,note,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)'
  ).bind(date, cat, it, amt, String(vendor).slice(0, 40), String(note).slice(0, 200), created_by, nowTW(now)).run();
  await bumpVersion(db);
  return res.meta?.last_row_id;
}

export async function deleteLedgerRow(db, type, id) {
  const tbl = type === 'income' ? 'incomes' : 'expenses';
  await db.prepare(`DELETE FROM ${tbl} WHERE id=?`).bind(Number(id)).run();
  await bumpVersion(db);
}

export async function setClosedDay(db, date, closed = true, note = '') {
  if (closed) {
    await db.prepare('INSERT OR REPLACE INTO closed_days(date,note) VALUES(?,?)').bind(date, String(note).slice(0, 100)).run();
  } else {
    await db.prepare('DELETE FROM closed_days WHERE date=?').bind(date).run();
  }
  await bumpVersion(db);
}

export async function getLedgerByDate(db, date) {
  const incomes = (await db.prepare('SELECT * FROM incomes WHERE date=? ORDER BY id DESC').bind(date).all()).results;
  const expenses = (await db.prepare('SELECT * FROM expenses WHERE date=? ORDER BY id DESC').bind(date).all()).results;
  const closed = !!(await db.prepare('SELECT 1 FROM closed_days WHERE date=?').bind(date).first());
  return { date, incomes, expenses, closed };
}

// ---------- 統計與預測（含支出結構分析） ----------
export async function getAnalytics(db, { year = 'all', now = Date.now() } = {}) {
  const incRows = (await db.prepare('SELECT date,channel,amount FROM incomes ORDER BY date').all()).results;
  const expRows = (await db.prepare('SELECT date,category,amount FROM expenses ORDER BY date').all()).results;

  const byMonth = {};
  const byDay = {};
  const catSum = {};
  const chanSum = {};
  const yearsSet = new Set();

  const gm = k => byMonth[k] || (byMonth[k] = { ym: k, inc: 0, store: 0, deliv: 0, exp: 0, days: new Set(), cats: {} });
  const gd = k => byDay[k] || (byDay[k] = { date: k, inc: 0, store: 0, exp: 0 });

  for (const r of incRows) {
    const y = r.date.slice(0, 4), ym = r.date.slice(0, 7);
    yearsSet.add(y);
    const m = gm(ym), d = gd(r.date);
    const isDeliv = r.channel === 'UberEat' || r.channel === 'FoodPanda';
    m.inc += r.amount;
    if (isDeliv) m.deliv += r.amount; else { m.store += r.amount; m.days.add(r.date); d.store += r.amount; }
    d.inc += r.amount;
    if (year === 'all' || y === year) chanSum[r.channel] = (chanSum[r.channel] || 0) + r.amount;
  }
  for (const r of expRows) {
    const y = r.date.slice(0, 4), ym = r.date.slice(0, 7);
    yearsSet.add(y);
    const m = gm(ym), d = gd(r.date);
    m.exp += r.amount;
    m.cats[r.category] = (m.cats[r.category] || 0) + r.amount;
    d.exp += r.amount;
    if (year === 'all' || y === year) catSum[r.category] = (catSum[r.category] || 0) + r.amount;
  }

  const years = [...yearsSet].sort();
  const months = Object.values(byMonth)
    .map(m => ({ ym: m.ym, inc: m.inc, store: m.store, deliv: m.deliv, exp: m.exp, profit: m.inc - m.exp, wd: m.days.size, cats: m.cats }))
    .sort((a, b) => a.ym.localeCompare(b.ym));

  const filteredMonths = months.filter(m => year === 'all' || m.ym.startsWith(year));
  const filteredDays = Object.values(byDay).filter(d => d.store > 0 && (year === 'all' || d.date.startsWith(year))).sort((a, b) => a.date.localeCompare(b.date));

  const totInc = sum(filteredMonths, m => m.inc);
  const totExp = sum(filteredMonths, m => m.exp);
  const totDel = sum(filteredMonths, m => m.deliv);
  const totWd = sum(filteredMonths, m => m.wd);
  const totProf = totInc - totExp;

  // 熱銷菜單品項（來自訂單）
  const topItems = (await db.prepare(
    `SELECT oi.name, SUM(oi.qty) qty, SUM(oi.price * oi.qty) revenue
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.status != '已取消' GROUP BY oi.name ORDER BY qty DESC LIMIT 10`
  ).all()).results;

  // 未來 7 天業績預估（同星期 × 季節性水準）
  const today = todayTW(now);
  const wcRaw = await getSetting(db, 'weekly_closed', '[0]');
  const wc = JSON.parse(wcRaw);
  const allDaysArr = Object.values(byDay).filter(d => d.store > 0).sort((a, b) => a.date.localeCompare(b.date));
  const lastDay = allDaysArr.length ? allDaysArr[allDaysArr.length - 1].date : today;
  const recentYearDays = allDaysArr.filter(d => d.date >= addDays(lastDay, -365));
  const wdAvg = Array.from({ length: 7 }, (_, i) => {
    const arr = recentYearDays.filter(d => wdOf(d.date) === i);
    return { wd: i, n: arr.length, inc: mean(arr.map(x => x.store)), exp: mean(arr.map(x => x.exp)) };
  });
  const forecast7 = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(today, i), w = wdOf(d);
    if (wc.includes(w)) { forecast7.push({ date: d, wd: w, off: true, inc: 0, exp: 0 }); continue; }
    const s = wdAvg[w];
    forecast7.push({ date: d, wd: w, off: false, inc: Math.round(s.inc), low: Math.round(s.inc * 0.88), high: Math.round(s.inc * 1.12), exp: Math.round(s.exp) });
  }

  return {
    year, years,
    kpi: {
      totInc, totExp, totProf, totDel, totWd,
      margin: totInc ? +(100 * totProf / totInc).toFixed(1) : 0,
      avgDayInc: totWd ? Math.round(totInc / totWd) : 0,
      avgMonthProf: filteredMonths.length ? Math.round(totProf / filteredMonths.length) : 0
    },
    months: filteredMonths,
    allMonths: months,
    days: filteredDays.slice(-60),
    expenseBreakdown: Object.entries(catSum).map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount),
    channelBreakdown: Object.entries(chanSum).map(([channel, amount]) => ({ channel, amount })).sort((a, b) => b.amount - a.amount),
    wdAvg,
    forecast7,
    topItems
  };
}

// ---------- 菜單管理 ----------
function parseItem(r) {
  if (!r) return null;
  let variants = [];
  try { variants = JSON.parse(r.variants || '[]'); } catch { variants = []; }
  return { ...r, variants: Array.isArray(variants) ? variants : [] };
}

export async function getMenu(db, { onlyActive = false } = {}) {
  const cats = (await db.prepare('SELECT name,sort FROM menu_categories ORDER BY sort,name').all()).results;
  const sql = onlyActive
    ? 'SELECT * FROM menu_items WHERE active=1 ORDER BY sort,id'
    : 'SELECT * FROM menu_items ORDER BY sort,id';
  const items = (await db.prepare(sql).all()).results.map(parseItem);
  return { categories: cats.map(c => c.name), items };
}

export async function upsertMenuItem(db, { id, category, name, price, variants = [], featured = 0, active = 1, sold_out = 0 }) {
  const cleanVars = (Array.isArray(variants) ? variants : [])
    .map(v => ({ label: String(v.label || '').trim().slice(0, 12), price: Math.abs(Math.round(Number(v.price) || 0)) }))
    .filter(v => v.label && v.price > 0);
  const p = cleanVars.length ? Math.min(...cleanVars.map(v => v.price)) : Math.abs(Math.round(Number(price) || 0));
  const nm = String(name || '').trim().slice(0, 40);
  const cat = String(category || '其他').trim().slice(0, 20);
  if (!nm || !p) throw new AppError('請填寫菜品名稱與價格', 400);
  await db.prepare('INSERT OR IGNORE INTO menu_categories(name,sort) VALUES(?,99)').bind(cat).run();
  const vJson = JSON.stringify(cleanVars);
  if (id) {
    await db.prepare('UPDATE menu_items SET category=?,name=?,price=?,variants=?,featured=?,active=?,sold_out=? WHERE id=?')
      .bind(cat, nm, p, vJson, featured ? 1 : 0, active ? 1 : 0, sold_out ? 1 : 0, Number(id)).run();
  } else {
    await db.prepare(`INSERT INTO menu_items(category,name,price,variants,featured,active,sold_out) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(name) DO UPDATE SET category=excluded.category,price=excluded.price,variants=excluded.variants,featured=excluded.featured,active=excluded.active,sold_out=excluded.sold_out`)
      .bind(cat, nm, p, vJson, featured ? 1 : 0, active ? 1 : 0, sold_out ? 1 : 0).run();
  }
  await bumpVersion(db);
}

const normDish = s => String(s || '')
  .replace(/乾/g, '干')
  .replace(/魯/g, '滷')
  .replace(/[\s()（）碗份個塊]/g, '')
  .trim();

export async function findMenuItem(db, query) {
  const raw = String(query || '').trim();
  if (!raw) return null;
  const all = (await db.prepare('SELECT * FROM menu_items ORDER BY sort,id').all()).results.map(parseItem);
  // 先抽出尾端可能的大小中規格（例如「乾意麵大」「滷肉飯(中)」）
  let sizeHint = '';
  let base = raw;
  const sm = /^(.+?)[(（]?(大|中|小)[碗份]?[)）]?$/.exec(raw);
  if (sm && sm[1].length >= 2) { base = sm[1].trim(); sizeHint = sm[2]; }

  const nb = normDish(base);
  const nr = normDish(raw);
  let item = all.find(x => normDish(x.name) === nr)
    || all.find(x => normDish(x.name) === nb)
    || all.find(x => normDish(x.name).includes(nb))
    || all.find(x => nb.includes(normDish(x.name)));
  if (!item) return null;

  let chosenVar = null;
  if (item.variants.length) {
    chosenVar = (sizeHint ? item.variants.find(v => v.label.includes(sizeHint)) : null) || item.variants[0];
  }
  return {
    ...item,
    chosenVariant: chosenVar,
    unitPrice: chosenVar ? chosenVar.price : item.price,
    displayName: chosenVar ? `${item.name}(${chosenVar.label})` : item.name
  };
}

// ---------- 外帶預訂訂單（自動套用最優滿額打折） ----------
export async function calcBestDiscount(db, subtotal, today, code = '') {
  const rows = (await db.prepare('SELECT * FROM campaigns WHERE active=1').all()).results
    .filter(c => (!c.start_date || today >= c.start_date) && (!c.end_date || today <= c.end_date) && (c.usage_limit === 0 || c.used_count < c.usage_limit));
  let best = { discount: 0, coupon: null };
  for (const c of rows) {
    if (subtotal < c.min_amount) continue;
    const disc = c.type === 'percent' ? Math.round(subtotal * (c.value / 100)) : Math.min(subtotal, c.value);
    if (disc > best.discount) best = { discount: disc, coupon: c };
  }
  return best;
}

export async function applyCoupon(db, code, subtotal, today) {
  return calcBestDiscount(db, subtotal, today, code);
}

export async function upsertCustomer(db, { line_id = null, name = '', phone = '' }, now = Date.now()) {
  let c = null;
  if (line_id) c = await db.prepare('SELECT * FROM customers WHERE line_id=?').bind(line_id).first();
  if (!c && phone) c = await db.prepare('SELECT * FROM customers WHERE phone=?').bind(phone).first();
  if (c) {
    const newName = name || c.name || '顧客';
    const newPhone = phone || c.phone || null;
    await db.prepare('UPDATE customers SET name=?,phone=? WHERE id=?').bind(newName, newPhone, c.id).run();
    return { ...c, name: newName, phone: newPhone };
  }
  const res = await db.prepare(
    'INSERT INTO customers(line_id,name,phone,points,subscribed,blocked,created_at) VALUES(?,?,?,0,1,0,?)'
  ).bind(line_id || null, name || '顧客', phone || null, nowTW(now)).run();
  return { id: res.meta?.last_row_id, line_id, name: name || '顧客', phone: phone || null, points: 0, subscribed: 1 };
}

export async function createOrder(db, { line_id = null, name, phone, source = 'web', pickup_at, items, coupon_code = '', note = '' }, now = Date.now()) {
  if (!Array.isArray(items) || !items.length) throw new AppError('請至少選擇一道餐點', 400);
  const resolved = [];
  for (const it of items) {
    const qty = Math.max(1, Math.min(50, Math.round(Number(it.qty) || 1)));
    let m = null;
    if (it.item_id) {
      const raw = parseItem(await db.prepare('SELECT * FROM menu_items WHERE id=?').bind(Number(it.item_id)).first());
      if (raw) {
        const v = (it.variant && raw.variants.length) ? (raw.variants.find(x => x.label === it.variant) || raw.variants[0]) : (raw.variants[0] || null);
        m = { ...raw, unitPrice: v ? v.price : raw.price, displayName: v ? `${raw.name}(${v.label})` : raw.name };
      }
    } else {
      m = await findMenuItem(db, it.variant ? `${it.name}(${it.variant})` : it.name);
    }
    if (!m || !m.active) throw new AppError(`找不到餐點：${it.name || it.item_id}`, 400);
    if (m.sold_out) throw new AppError(`「${m.name}」今日已售完`, 400);
    const itemNote = it.note ? ` [${String(it.note).trim().slice(0, 30)}]` : '';
    resolved.push({ item_id: m.id, name: m.displayName + itemNote, price: m.unitPrice, qty });
  }
  const subtotal = sum(resolved, r => r.price * r.qty);
  const today = todayTW(now);
  const maxDate = addDays(today, 14);
  const rawPickup = String(pickup_at || `${today} 立即取餐`).trim().slice(0, 40);
  const dm = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(rawPickup);
  if (dm) {
    const pDate = `${dm[1]}-${String(dm[2]).padStart(2, '0')}-${String(dm[3]).padStart(2, '0')}`;
    if (pDate < today) throw new AppError('取餐日期不可為過去時間，請重新選擇', 400);
    if (pDate > maxDate) throw new AppError('外帶預訂僅開放 14 天內之取餐日期', 400);
  }
  const cp = await calcBestDiscount(db, subtotal, today, coupon_code);
  const total = Math.max(0, subtotal - cp.discount);
  const cust = await upsertCustomer(db, { line_id, name: String(name || '外帶客人').trim().slice(0, 30), phone: String(phone || '').trim().slice(0, 20) }, now);
  const ts = nowTW(now);
  const res = await db.prepare(
    `INSERT INTO orders(customer_id,name,phone,source,status,pickup_at,subtotal,discount,total,coupon_code,note,created_at,updated_at)
     VALUES(?,?,?,?,'待店家確認',?,?,?,?,?,?,?,?)`
  ).bind(cust.id, cust.name, cust.phone, source, rawPickup, subtotal, cp.discount, total, cp.coupon ? (cp.coupon.code || cp.coupon.title) : null, String(note || '').slice(0, 200), ts, ts).run();
  const orderId = res.meta?.last_row_id;
  for (const r of resolved) {
    await db.prepare('INSERT INTO order_items(order_id,item_id,name,price,qty) VALUES(?,?,?,?,?)')
      .bind(orderId, r.item_id, r.name, r.price, r.qty).run();
  }
  if (cp.coupon) {
    await db.prepare('UPDATE campaigns SET used_count = used_count + 1 WHERE id=?').bind(cp.coupon.id).run();
  }
  await bumpVersion(db);
  return getOrderById(db, orderId);
}

// ---------- 顧客意見反饋（含 Azure AI Language 情緒與關鍵詞） ----------
export async function addFeedback(db, {
  customer_name = '匿名顧客', phone = '', rating = 5, comment = '', source = 'web',
  sentiment = 'neutral', keywords = '', ai_engine = 'local-fallback'
}, now = Date.now()) {
  const cmt = String(comment || '').trim().slice(0, 500);
  if (!cmt) throw new AppError('請輸入您的寶貴意見', 400);
  const rt = Math.min(5, Math.max(1, Math.round(Number(rating) || 5)));
  const kwStr = Array.isArray(keywords) ? keywords.join('、') : String(keywords || '');
  const ts = nowTW(now);
  const res = await db.prepare(
    'INSERT INTO feedbacks(customer_name,phone,rating,comment,sentiment,keywords,ai_engine,source,created_at) VALUES(?,?,?,?,?,?,?,?,?)'
  ).bind(
    String(customer_name || '匿名顧客').trim().slice(0, 30),
    String(phone || '').trim().slice(0, 20),
    rt, cmt, sentiment || 'neutral', kwStr.slice(0, 120), ai_engine || 'local-fallback', source, ts
  ).run();
  await bumpVersion(db);
  return {
    id: res.meta?.last_row_id,
    customer_name: String(customer_name || '匿名顧客').trim().slice(0, 30),
    phone: String(phone || '').trim().slice(0, 20),
    rating: rt, comment: cmt, sentiment: sentiment || 'neutral',
    keywords: kwStr.slice(0, 120), ai_engine: ai_engine || 'local-fallback', source, created_at: ts
  };
}

export async function listFeedbacks(db, limit = 50) {
  return (await db.prepare('SELECT * FROM feedbacks ORDER BY id DESC LIMIT ?').bind(limit).all()).results;
}

export async function getOrderById(db, id) {
  const o = await db.prepare('SELECT * FROM orders WHERE id=?').bind(Number(id)).first();
  if (!o) return null;
  o.items = (await db.prepare('SELECT * FROM order_items WHERE order_id=?').bind(o.id).all()).results;
  if (o.customer_id) {
    const c = await db.prepare('SELECT line_id,points FROM customers WHERE id=?').bind(o.customer_id).first();
    o.customer_line_id = c?.line_id || null;
  }
  return o;
}

export async function listOrders(db, { status = '', limit = 50 } = {}) {
  const sql = status
    ? 'SELECT * FROM orders WHERE status=? ORDER BY id DESC LIMIT ?'
    : 'SELECT * FROM orders ORDER BY id DESC LIMIT ?';
  const rows = (await (status ? db.prepare(sql).bind(status, limit) : db.prepare(sql).bind(limit)).all()).results;
  for (const o of rows) {
    o.items = (await db.prepare('SELECT * FROM order_items WHERE order_id=?').bind(o.id).all()).results;
  }
  return rows;
}

export async function updateOrderStatus(db, orderId, newStatus, now = Date.now()) {
  if (!ORDER_STATUSES.includes(newStatus)) throw new AppError('無效的訂單狀態', 400);
  const prev = await getOrderById(db, orderId);
  if (!prev) throw new AppError(`找不到訂單 #${orderId}`, 404);
  await db.prepare('UPDATE orders SET status=?,updated_at=? WHERE id=?').bind(newStatus, nowTW(now), Number(orderId)).run();
  // 完成訂單時：自動累計顧客點數（每 $20 得 1 點）並自動寫入一筆「外帶」收入！
  if (newStatus === '已完成' && prev.status !== '已完成') {
    if (prev.customer_id) {
      const pts = Math.max(1, Math.floor(prev.total / 20));
      await db.prepare('UPDATE customers SET points = points + ? WHERE id=?').bind(pts, prev.customer_id).run();
    }
    await addIncome(db, {
      date: todayTW(now), channel: '外帶', amount: prev.total,
      note: `外帶預訂 #${prev.id} (${prev.name})`, created_by: 'order_auto'
    }, now);
  }
  await bumpVersion(db);
  return getOrderById(db, orderId);
}

// ---------- 推播與模擬訊息匣（支援單發 push 與批次 multicast，一次最多 500 人） ----------
export async function pushLineMessage(db, env, toId, messages, kind = 'push', now = Date.now()) {
  const arr = Array.isArray(messages) ? messages : [messages];
  await db.prepare('INSERT INTO outbox(to_id,kind,messages,created_at) VALUES(?,?,?,?)')
    .bind(toId, kind, JSON.stringify(arr), nowTW(now)).run();
  if (env?.LINE_CHANNEL_ACCESS_TOKEN && toId && !toId.startsWith('U_')) {
    try {
      await fetch('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
        body: JSON.stringify({ to: toId, messages: arr })
      });
    } catch { /* ignore network failure in offline/demo */ }
  }
}

export async function multicastLineMessage(db, env, toIds, messages, kind = 'multicast', now = Date.now()) {
  const uniqueIds = [...new Set((toIds || []).filter(Boolean))];
  if (!uniqueIds.length) return 0;
  const arr = Array.isArray(messages) ? messages : [messages];
  const ts = nowTW(now);
  // 記錄到 outbox 以便稽核與離線驗證
  for (const id of uniqueIds) {
    await db.prepare('INSERT INTO outbox(to_id,kind,messages,created_at) VALUES(?,?,?,?)')
      .bind(id, kind, JSON.stringify(arr), ts).run();
  }
  const realIds = uniqueIds.filter(id => !id.startsWith('U_'));
  if (env?.LINE_CHANNEL_ACCESS_TOKEN && realIds.length) {
    for (let i = 0; i < realIds.length; i += 500) {
      const batch = realIds.slice(i, i + 500);
      try {
        await fetch('https://api.line.me/v2/bot/message/multicast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
          body: JSON.stringify({ to: batch, messages: arr })
        });
      } catch { /* ignore network failure in offline/demo */ }
    }
  }
  return uniqueIds.length;
}

/** 計算目前營業狀態與預估等待時間（供客人端即時顯示） */
export async function getShopOpenStatus(db, now = Date.now()) {
  const today = todayTW(now);
  const hhmm = nowTW(now).slice(11, 16);
  const hours = await getSetting(db, 'business_hours', '11:00 - 20:30（每週一公休）');
  let weeklyClosed = [0];
  try { weeklyClosed = JSON.parse(await getSetting(db, 'weekly_closed', '[0]')); } catch { weeklyClosed = [0]; }
  const todayClosedRow = await db.prepare('SELECT note FROM closed_days WHERE date=?').bind(today).first();
  const pendingRow = await db.prepare(
    "SELECT COUNT(*) AS n FROM orders WHERE status IN ('待店家確認','新訂單','製作中')"
  ).first();
  const pendingCount = Number(pendingRow?.n || 0);
  const estWaitMins = Math.min(60, 15 + pendingCount * 5);

  if (todayClosedRow) {
    return {
      is_open_now: false,
      status_code: 'closed_special',
      status_text: todayClosedRow.note ? `今日臨時公休（${todayClosedRow.note}）` : '今日公休',
      pending_order_count: pendingCount,
      est_wait_mins: estWaitMins
    };
  }
  if (Array.isArray(weeklyClosed) && weeklyClosed.includes(wdOf(today))) {
    return {
      is_open_now: false,
      status_code: 'closed_weekly',
      status_text: '今日為固定公休日',
      pending_order_count: pendingCount,
      est_wait_mins: estWaitMins
    };
  }
  const m = /(\d{2}:\d{2})\s*[-~～]\s*(\d{2}:\d{2})/.exec(hours);
  if (m) {
    const [, openAt, closeAt] = m;
    if (hhmm < openAt || hhmm > closeAt) {
      return {
        is_open_now: false,
        status_code: 'off_hours',
        status_text: `目前非營業時間（營業時段 ${openAt} - ${closeAt}）`,
        pending_order_count: pendingCount,
        est_wait_mins: estWaitMins
      };
    }
  }
  return {
    is_open_now: true,
    status_code: 'open',
    status_text: pendingCount >= 5 ? `營業中（現場較忙，預計等待約 ${estWaitMins} 分鐘）` : `營業中（預計等待約 ${estWaitMins} 分鐘）`,
    pending_order_count: pendingCount,
    est_wait_mins: estWaitMins
  };
}

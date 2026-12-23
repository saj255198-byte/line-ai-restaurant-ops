// 台式小吃店 LINE 後台管理系統 - 統一 Worker 入口
// API 清楚分層：/api/public/*（公開客人端）與 /api/admin/*（管理員認證後台，統一路由層強制驗證 Session + CSRF）
import { json, todayTW, nowTW, N, AppError, HSTS_HEADER } from './util.js';
import {
  EXPENSE_CATS, INCOME_CHANNELS, ORDER_STATUSES,
  getSetting, bumpVersion,
  addIncome, addExpense, deleteLedgerRow, setClosedDay, getLedgerByDate,
  getAnalytics, getMenu, upsertMenuItem,
  createOrder, listOrders, getOrderById, updateOrderStatus,
  calcBestDiscount, addFeedback, listFeedbacks,
  pushLineMessage, multicastLineMessage, getShopOpenStatus
} from './db.js';
import { handleLineWebhook, handleScheduledReminder, notifyNegativeFeedback } from './line.js';
import { getAzureStatus, analyzeReceiptWithAzure, analyzeFeedbackSentiment } from './azure.js';
import { getMlPrepForecast } from './ml.js';
import { requireSessionSecret, verifyAdminPassword, setAdminPassword, isDemoMode } from './config.js';
import {
  LOGIN_MAX_FAILS, GLOBAL_LOGIN_MAX_FAILS, SESSION_ABS_MS,
  getClientIp, verifySameOrigin, extractSessionCookie,
  createAdminSession, verifyAdminSession, revokeAdminSession, revokeAllAdminSessions,
  createLineInviteCode, checkLoginLock, recordLoginFail, clearLoginFail,
  checkRateLimit, orderTrackToken, verifyOrderTrackToken, verifyLineUserLink,
  detectAllowedReceiptMime, sanitizePublicOrder, writeAuditLog, listAuditLogs,
  applySecurityHeaders
} from './security.js';
import {
  newOrderOwnerCard, orderReceiptCard, orderStatusCard,
  campaignBroadcastCard, customBroadcastCard
} from './templates/flex.js';

const DAILY_FEEDBACK_CAP = 50;

function withHsts(res, isHttps) {
  if (!isHttps) return res;
  const h = new Headers(res.headers);
  if (!h.has('Strict-Transport-Security')) h.set('Strict-Transport-Security', HSTS_HEADER);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

function sessionCookieHeader(token, maxAgeSec, isHttps) {
  const secFlag = isHttps ? '; Secure' : '';
  return `admin_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secFlag}`;
}

function runBg(ctx, promise) {
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(promise.catch(() => {}));
  else return promise.catch(() => {});
}

async function handlePublicApi(req, env, ctx, url, p) {
  const db = env.DB;
  const ip = getClientIp(req);

  if (p === '/api/public/version' && req.method === 'GET') {
    return json({ v: await getSetting(db, 'data_version', '1') });
  }

  if (p === '/api/public/meta' && req.method === 'GET') {
    const open = await getShopOpenStatus(db);
    return json({
      shop_name: await getSetting(db, 'shop_name', env.SHOP_NAME || '台式小吃店'),
      business_hours: await getSetting(db, 'business_hours', '11:00 - 20:30（每週一公休）'),
      weekly_closed: JSON.parse(await getSetting(db, 'weekly_closed', '[0]')),
      ...open
    });
  }

  if (p === '/api/public/menu' && req.method === 'GET') {
    return json(await getMenu(db, { onlyActive: true }));
  }

  if (p === '/api/public/campaigns' && req.method === 'GET') {
    const rows = (await db.prepare(
      'SELECT id,title,type,value,code,min_amount,start_date,end_date,description FROM campaigns WHERE active=1 ORDER BY min_amount ASC'
    ).all()).results;
    return json({ campaigns: rows });
  }

  if (p === '/api/public/discount/calc' && req.method === 'POST') {
    const rl = await checkRateLimit(db, `disc:${ip}`, 30, 60_000);
    if (!rl.allowed) return json({ error: '查詢過於頻繁，請稍候再試' }, 429, { 'Retry-After': String(rl.retryAfterSec) });
    const d = await req.json().catch(() => ({}));
    return json(await calcBestDiscount(db, Number(d.subtotal || 0), todayTW()));
  }

  // LINE ↔ 網頁雙向購物車同步（含限流 + 時效性 HMAC 簽章）
  if (p === '/api/public/cart' && req.method === 'GET') {
    const rl = await checkRateLimit(db, `cart_r:${ip}`, 30, 60_000);
    if (!rl.allowed) return json({ error: '請求過於頻繁，請稍候再試' }, 429, { 'Retry-After': String(rl.retryAfterSec) });
    const lu = url.searchParams.get('lu') || '', ls = url.searchParams.get('ls') || '';
    const sec = requireSessionSecret(env);
    if (!lu || !ls || !(await verifyLineUserLink(sec, lu, ls))) {
      return json({ error: '無效或已過期的同步簽章' }, 403);
    }
    const r = await db.prepare('SELECT data FROM carts WHERE line_id=?').bind(lu).first();
    let items = [];
    if (r?.data) { try { items = JSON.parse(r.data).items || []; } catch { items = []; } }
    return json({ items });
  }

  if (p === '/api/public/cart' && req.method === 'POST') {
    const rl = await checkRateLimit(db, `cart_w:${ip}`, 20, 60_000);
    if (!rl.allowed) return json({ error: '購物車同步過於頻繁，請稍候再試' }, 429, { 'Retry-After': String(rl.retryAfterSec) });
    const d = await req.json().catch(() => ({}));
    const sec = requireSessionSecret(env);
    if (!d.lu || !d.ls || !(await verifyLineUserLink(sec, d.lu, d.ls))) {
      return json({ error: '無效或已過期的同步簽章' }, 403);
    }
    const items = Array.isArray(d.items) ? d.items.slice(0, 50).map(x => ({
      item_id: Number(x.item_id) || 0,
      name: String(x.name || '').slice(0, 60),
      variant: String(x.variant || '').slice(0, 20),
      price: Math.max(0, Math.round(Number(x.price) || 0)),
      qty: Math.max(1, Math.min(50, Math.round(Number(x.qty) || 1))),
      note: String(x.note || '').slice(0, 40)
    })) : [];
    await db.prepare('INSERT OR REPLACE INTO carts(line_id,data,updated_at) VALUES(?,?,?)')
      .bind(String(d.lu), JSON.stringify({ items, coupon: '', pickup: '' }), nowTW()).run();
    return json({ ok: true, count: items.length });
  }

  // 外帶下單（伺服端強制依 DB 價格重算、不信任 client 的 source/price、非同步 multicast 推播）
  if (p === '/api/public/orders' && req.method === 'POST') {
    const rl = await checkRateLimit(db, `order:${ip}`, 5, 60_000);
    if (!rl.allowed) return json({ error: '送單過於頻繁，請稍候再試' }, 429, { 'Retry-After': String(rl.retryAfterSec) });
    const d = await req.json().catch(() => { throw new AppError('請求格式錯誤', 400); });
    const sec = requireSessionSecret(env);
    let verifiedLineId = null;
    if (d.lu && d.ls && await verifyLineUserLink(sec, d.lu, d.ls)) {
      verifiedLineId = String(d.lu);
    }
    const order = await createOrder(db, {
      name: d.name,
      phone: d.phone,
      pickup_at: d.pickup_at,
      items: d.items,
      coupon_code: d.coupon_code || '',
      note: d.note || '',
      line_id: verifiedLineId,
      source: verifiedLineId ? 'line_web' : 'web'
    });
    const staffs = (await db.prepare("SELECT line_id FROM staff WHERE status='active' AND notify=1").all()).results;
    const notifyTask = (async () => {
      await multicastLineMessage(db, env, staffs.map(s => s.line_id), newOrderOwnerCard(order), 'new_order');
      if (verifiedLineId) {
        await db.prepare('INSERT OR REPLACE INTO carts(line_id,data,updated_at) VALUES(?,?,?)')
          .bind(verifiedLineId, JSON.stringify({ items: [], coupon: '', pickup: '' }), nowTW()).run();
        await pushLineMessage(db, env, verifiedLineId, orderReceiptCard(order), 'order_receipt');
      }
    })();
    await runBg(ctx, notifyTask);
    const track_token = await orderTrackToken(sec, order.id);
    return json({ order: sanitizePublicOrder(order), track_token, line_linked: !!verifiedLineId }, 201);
  }

  // 客人自行取消訂單（限流 + 時效性 track_token）
  if (p.startsWith('/api/public/orders/') && p.endsWith('/cancel') && req.method === 'POST') {
    const rl = await checkRateLimit(db, `ord_cancel:${ip}`, 10, 60_000);
    if (!rl.allowed) return json({ error: '操作過於頻繁，請稍候再試' }, 429, { 'Retry-After': String(rl.retryAfterSec) });
    const parts = p.split('/');
    const id = Number(parts[4]);
    if (!Number.isInteger(id) || id <= 0) return json({ error: '無效的訂單編號' }, 400);
    const d = await req.json().catch(() => ({}));
    const token = url.searchParams.get('t') || d.track_token || '';
    const sec = requireSessionSecret(env);
    if (!(await verifyOrderTrackToken(sec, id, token))) {
      return json({ error: '無效或已過期的訂單驗證碼，無法取消' }, 403);
    }
    const o = await getOrderById(db, id);
    if (!o) return json({ error: '找不到訂單' }, 404);
    if (!['待店家確認', '新訂單'].includes(o.status)) {
      return json({ error: `訂單目前為「${o.status}」，無法線上取消，請直接聯繫店家` }, 400);
    }
    const updated = await updateOrderStatus(db, id, '已取消');
    const staffs = (await db.prepare("SELECT line_id FROM staff WHERE status='active' AND notify=1").all()).results;
    const cancelMsg = { type: 'text', text: `❌ 顧客已自行取消外帶申請 #${id}（${o.name}｜$${N(o.total)}），無須製作。` };
    await runBg(ctx, multicastLineMessage(db, env, staffs.map(s => s.line_id), cancelMsg, 'order_cancel'));
    return json({ ok: true, order: sanitizePublicOrder(updated) });
  }

  // 公開查單（限流 + 時效性 track_token + 去識別化）
  if (p.startsWith('/api/public/orders/') && req.method === 'GET') {
    const rl = await checkRateLimit(db, `ord_get:${ip}`, 30, 60_000);
    if (!rl.allowed) return json({ error: '查詢過於頻繁，請稍候再試' }, 429, { 'Retry-After': String(rl.retryAfterSec) });
    const id = Number(p.split('/').pop());
    if (!Number.isInteger(id) || id <= 0) return json({ error: '無效的訂單編號' }, 400);
    const token = url.searchParams.get('t') || '';
    const sec = requireSessionSecret(env);
    if (!(await verifyOrderTrackToken(sec, id, token))) {
      return json({ error: '無效或缺少查單驗證碼' }, 403);
    }
    const o = await getOrderById(db, id);
    if (!o) return json({ error: '找不到訂單' }, 404);
    return json({ order: sanitizePublicOrder(o) });
  }

  // 顧客意見反饋（每分鐘 IP 限流 + 全域每日上限 50 筆防止刷 Azure 成本與騷擾）
  if (p === '/api/public/feedbacks' && req.method === 'POST') {
    const rl = await checkRateLimit(db, `fb:${ip}`, 5, 60_000);
    if (!rl.allowed) return json({ error: '送出反饋過於頻繁，請稍候再試' }, 429, { 'Retry-After': String(rl.retryAfterSec) });
    const dayKey = `fb_daily:${todayTW()}`;
    const dailyRl = await checkRateLimit(db, dayKey, DAILY_FEEDBACK_CAP, 24 * 60 * 60_000);
    if (!dailyRl.allowed) return json({ error: '今日意見反饋已達上限，請明日再試' }, 429);
    const d = await req.json().catch(() => { throw new AppError('請求格式錯誤', 400); });
    const ai = await analyzeFeedbackSentiment(d.comment, d.rating, db, env);
    const fb = await addFeedback(db, {
      customer_name: d.customer_name,
      phone: d.phone,
      rating: d.rating,
      comment: d.comment,
      source: 'web',
      sentiment: ai.sentiment,
      keywords: ai.keywords,
      ai_engine: ai.engine
    });
    if (fb.sentiment === 'negative') {
      await runBg(ctx, notifyNegativeFeedback(db, env, fb, url.origin));
    }
    return json({ ok: true, feedback: { id: fb.id, sentiment: fb.sentiment, keywords: fb.keywords } }, 201);
  }

  return json({ error: '找不到此公開端點' }, 404);
}

async function handleAdminApi(req, env, ctx, url, p, isHttps) {
  const db = env.DB;
  const ip = getClientIp(req);
  const ua = req.headers.get('User-Agent') || '';
  const sessionToken = extractSessionCookie(req);

  // 登入狀態檢查
  if (p === '/api/admin/me' && req.method === 'GET') {
    const loggedIn = await verifyAdminSession(db, sessionToken);
    return json({ logged_in: loggedIn, demo_mode: isDemoMode(env) });
  }

  // 展示模式一鍵體驗登入（僅在 DEMO_MODE="true" 時開放，正式環境回傳 403）
  if (p === '/api/admin/demo-login' && req.method === 'POST') {
    if (!isDemoMode(env)) {
      return json({ error: '目前為正式營運模式，請使用管理員密碼登入' }, 403);
    }
    const sess = await createAdminSession(db, { ip, ua });
    await writeAuditLog(db, { actor: 'demo_guest', action: 'admin_demo_login', ip });
    return json({ logged_in: true, demo_mode: true }, 200, {
      'Set-Cookie': sessionCookieHeader(sess.token, Math.floor(SESSION_ABS_MS / 1000), isHttps)
    });
  }

  // 管理員登入（防單 IP + 全域暴力破解，驗證 PBKDF2 雜湊，發放伺服器端隨機 Session）
  if (p === '/api/admin/login' && req.method === 'POST') {
    const ipLock = await checkLoginLock(db, `web:${ip}`, Date.now(), LOGIN_MAX_FAILS);
    const globalLock = await checkLoginLock(db, 'global:web', Date.now(), GLOBAL_LOGIN_MAX_FAILS);
    if (ipLock.locked || globalLock.locked) {
      const retrySec = Math.max(ipLock.retryAfterSec, globalLock.retryAfterSec);
      return json(
        { error: `密碼錯誤次數過多，請於 ${Math.ceil(retrySec / 60)} 分鐘後再試`, retry_after_sec: retrySec },
        429,
        { 'Retry-After': String(retrySec) }
      );
    }
    const d = await req.json().catch(() => ({}));
    const v = await verifyAdminPassword(db, env, d.password);
    if (!v.configured) {
      return json({ error: '系統尚未設定管理員密碼（請設定環境變數 ADMIN_PASSWORD）' }, 503);
    }
    if (v.ok) {
      await clearLoginFail(db, `web:${ip}`);
      const sess = await createAdminSession(db, { ip, ua });
      await writeAuditLog(db, { actor: 'admin', action: 'admin_login', ip });
      return json({ logged_in: true }, 200, {
        'Set-Cookie': sessionCookieHeader(sess.token, Math.floor(SESSION_ABS_MS / 1000), isHttps)
      });
    }
    const st = await recordLoginFail(db, `web:${ip}`, Date.now(), LOGIN_MAX_FAILS);
    await recordLoginFail(db, 'global:web', Date.now(), GLOBAL_LOGIN_MAX_FAILS);
    await writeAuditLog(db, { actor: 'anonymous', action: 'admin_login_fail', detail: `fails=${st.fails}`, ip });
    const msg = st.locked
      ? '密碼連續錯誤 5 次，已暫時鎖定 15 分鐘'
      : `管理員密碼錯誤（剩餘 ${LOGIN_MAX_FAILS - st.fails} 次嘗試）`;
    return json(
      { error: msg, ...(st.locked ? { retry_after_sec: st.retryAfterSec } : {}) },
      st.locked ? 429 : 401,
      st.locked ? { 'Retry-After': String(st.retryAfterSec) } : {}
    );
  }

  // 管理員登出（立即於伺服器端撤銷 Session）
  if (p === '/api/admin/logout' && req.method === 'POST') {
    if (sessionToken) {
      await revokeAdminSession(db, sessionToken);
      await writeAuditLog(db, { actor: 'admin', action: 'admin_logout', ip });
    }
    return json({ logged_in: false }, 200, {
      'Set-Cookie': sessionCookieHeader('', 0, isHttps)
    });
  }

  // ---------- 以下所有 /api/admin/* 皆必須通過伺服器端 Session 驗證 ----------
  if (!(await verifyAdminSession(db, sessionToken))) {
    return json({ error: '請先登入管理員帳號' }, 401);
  }

  if (p === '/api/admin/meta' && req.method === 'GET') {
    return json({
      shop_name: await getSetting(db, 'shop_name', env.SHOP_NAME || '台式小吃店'),
      business_hours: await getSetting(db, 'business_hours', '11:00 - 20:30（每週一公休）'),
      weekly_closed: JSON.parse(await getSetting(db, 'weekly_closed', '[0]')),
      expense_cats: EXPENSE_CATS,
      income_channels: INCOME_CHANNELS,
      order_statuses: ORDER_STATUSES
    });
  }

  if (p === '/api/admin/ledger' && req.method === 'GET') {
    return json(await getLedgerByDate(db, url.searchParams.get('date') || todayTW()));
  }
  if (p === '/api/admin/ledger/income' && req.method === 'POST') {
    const d = await req.json().catch(() => { throw new AppError('請求格式錯誤', 400); });
    const id = await addIncome(db, d);
    await writeAuditLog(db, { actor: 'admin', action: 'add_income', target: `income#${id}`, detail: `${d.channel} $${d.amount}`, ip });
    return json(await getLedgerByDate(db, d.date || todayTW()));
  }
  if (p === '/api/admin/ledger/expense' && req.method === 'POST') {
    const d = await req.json().catch(() => { throw new AppError('請求格式錯誤', 400); });
    const id = await addExpense(db, d);
    await writeAuditLog(db, { actor: 'admin', action: 'add_expense', target: `expense#${id}`, detail: `${d.category}/${d.item} $${d.amount}`, ip });
    return json(await getLedgerByDate(db, d.date || todayTW()));
  }
  if (p === '/api/admin/ledger/delete' && req.method === 'POST') {
    const d = await req.json().catch(() => ({}));
    await deleteLedgerRow(db, d.type, d.id);
    await writeAuditLog(db, { actor: 'admin', action: 'delete_ledger', target: `${d.type}#${d.id}`, ip });
    return json(await getLedgerByDate(db, d.date || todayTW()));
  }
  if (p === '/api/admin/ledger/closed' && req.method === 'POST') {
    const d = await req.json().catch(() => ({}));
    await setClosedDay(db, d.date || todayTW(), !!d.closed, d.note || '');
    await writeAuditLog(db, { actor: 'admin', action: 'set_closed_day', target: d.date || todayTW(), detail: String(!!d.closed), ip });
    return json(await getLedgerByDate(db, d.date || todayTW()));
  }
  if (p === '/api/admin/ledger/receipt-scan' && req.method === 'POST') {
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (!bytes.length) return json({ error: '請選擇收據圖片檔案' }, 400);
    if (bytes.length > 4 * 1024 * 1024) return json({ error: 'Azure F0 單檔上限為 4 MB，請縮小圖片後重試' }, 400);
    const detectedMime = detectAllowedReceiptMime(bytes);
    if (!detectedMime) {
      return json({ error: '不支援的檔案格式，僅接受 JPEG、PNG、WebP 圖片或 PDF 收據' }, 400);
    }
    const res = await analyzeReceiptWithAzure(bytes, detectedMime, db, env);
    if (!res.ok) return json(res, res.configured ? 422 : 503);
    const autoSave = url.searchParams.get('save') === '1';
    if (autoSave) {
      for (const e of res.expenses) {
        await addExpense(db, { ...e, note: `Azure後台拍照記帳(${res.merchant || '收據'})`, created_by: 'admin' });
      }
      await writeAuditLog(db, { actor: 'admin', action: 'receipt_scan_save', detail: `items=${res.expenses.length}`, ip });
    }
    return json({ ...res, saved: autoSave });
  }

  if (p === '/api/admin/analytics' && req.method === 'GET') {
    return json(await getAnalytics(db, { year: url.searchParams.get('year') || todayTW().slice(0, 4) }));
  }
  if (p === '/api/admin/ml/prep' && req.method === 'GET') {
    return json(await getMlPrepForecast(db, {
      targetDate: url.searchParams.get('date') || '',
      event: url.searchParams.get('event') || 'normal'
    }));
  }

  if (p === '/api/admin/menu' && req.method === 'GET') {
    return json(await getMenu(db));
  }
  if (p === '/api/admin/menu' && req.method === 'POST') {
    const d = await req.json().catch(() => { throw new AppError('請求格式錯誤', 400); });
    if (d.delete && d.id) {
      await db.prepare('DELETE FROM menu_items WHERE id=?').bind(Number(d.id)).run();
      await writeAuditLog(db, { actor: 'admin', action: 'menu_delete', target: `menu#${d.id}`, ip });
      await bumpVersion(db);
    } else {
      await upsertMenuItem(db, d);
      await writeAuditLog(db, { actor: 'admin', action: 'menu_upsert', target: String(d.name || d.id || ''), detail: `price=${d.price}`, ip });
    }
    return json(await getMenu(db));
  }

  if (p === '/api/admin/orders' && req.method === 'GET') {
    return json({ orders: await listOrders(db, { status: url.searchParams.get('status') || '', limit: 60 }) });
  }
  if (p === '/api/admin/orders/status' && req.method === 'POST') {
    const d = await req.json().catch(() => { throw new AppError('請求格式錯誤', 400); });
    const o = await updateOrderStatus(db, d.id, d.status);
    await writeAuditLog(db, { actor: 'admin', action: 'order_status', target: `order#${o.id}`, detail: o.status, ip });
    if (o.customer_line_id) {
      await runBg(ctx, pushLineMessage(db, env, o.customer_line_id, orderStatusCard(o), 'order_status'));
    }
    return json({ order: o });
  }

  if (p === '/api/admin/customers' && req.method === 'GET') {
    const rows = (await db.prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM orders o WHERE o.customer_id=c.id AND o.status!='已取消') order_count,
              (SELECT COALESCE(SUM(total),0) FROM orders o WHERE o.customer_id=c.id AND o.status!='已取消') total_spent
       FROM customers c ORDER BY total_spent DESC, c.id DESC`
    ).all()).results;
    return json({ customers: rows });
  }
  if (p === '/api/admin/feedbacks' && req.method === 'GET') {
    return json({ feedbacks: await listFeedbacks(db) });
  }

  if (p === '/api/admin/campaigns' && req.method === 'GET') {
    const campaigns = (await db.prepare('SELECT * FROM campaigns ORDER BY min_amount ASC, id DESC').all()).results;
    return json({ campaigns });
  }
  if (p === '/api/admin/campaigns' && req.method === 'POST') {
    const d = await req.json().catch(() => ({}));
    if (d.delete && d.id) {
      await db.prepare('DELETE FROM campaigns WHERE id=?').bind(Number(d.id)).run();
      await writeAuditLog(db, { actor: 'admin', action: 'campaign_delete', target: `campaign#${d.id}`, ip });
    } else if (d.toggle && d.id) {
      await db.prepare('UPDATE campaigns SET active = CASE WHEN active=1 THEN 0 ELSE 1 END WHERE id=?').bind(Number(d.id)).run();
      await writeAuditLog(db, { actor: 'admin', action: 'campaign_toggle', target: `campaign#${d.id}`, ip });
    } else {
      const title = String(d.title || '').trim();
      const minAmt = Math.max(0, Math.round(Number(d.min_amount) || 0));
      const val = Math.min(80, Math.max(1, Math.round(Number(d.value) || 10)));
      if (!title) return json({ error: '請填寫方案名稱' }, 400);
      const code = String(d.code || '').trim().toUpperCase() || null;
      if (d.id) {
        await db.prepare(
          `UPDATE campaigns SET title=?,type='percent',value=?,code=?,min_amount=?,start_date=?,end_date=?,description=? WHERE id=?`
        ).bind(title, val, code, minAmt, d.start_date || todayTW(), d.end_date || '2027-12-31', String(d.description || '').slice(0, 300), Number(d.id)).run();
      } else {
        await db.prepare(
          `INSERT INTO campaigns(title,type,value,code,min_amount,start_date,end_date,usage_limit,description,active,created_at)
           VALUES(?,'percent',?,?,?,?,?,0,?,1,?)`
        ).bind(title, val, code, minAmt, d.start_date || todayTW(), d.end_date || '2027-12-31', String(d.description || '').slice(0, 300), nowTW()).run();
      }
      await writeAuditLog(db, { actor: 'admin', action: 'campaign_upsert', target: title, ip });
    }
    await bumpVersion(db);
    const campaigns = (await db.prepare('SELECT * FROM campaigns ORDER BY min_amount ASC, id DESC').all()).results;
    return json({ campaigns });
  }

  if (p === '/api/admin/campaigns/broadcast' && req.method === 'POST') {
    const d = await req.json().catch(() => ({}));
    const camp = await db.prepare('SELECT * FROM campaigns WHERE id=?').bind(Number(d.campaign_id)).first();
    if (!camp) return json({ error: '找不到方案' }, 404);
    const targets = (await db.prepare('SELECT line_id FROM customers WHERE subscribed=1 AND blocked=0 AND line_id IS NOT NULL').all()).results;
    const msg = campaignBroadcastCard(camp, url.origin);
    const demo = isDemoMode(env);
    const bcEnv = demo ? { ...env, LINE_CHANNEL_ACCESS_TOKEN: '' } : env;
    await runBg(ctx, multicastLineMessage(db, bcEnv, targets.map(c => c.line_id), msg, 'marketing'));
    await db.prepare('INSERT INTO broadcasts(campaign_id,segment,recipients,created_by,created_at) VALUES(?,?,?,?,?)')
      .bind(camp.id, 'subscribed', targets.length, demo ? 'demo' : 'admin', nowTW()).run();
    await writeAuditLog(db, { actor: demo ? 'demo' : 'admin', action: 'campaign_broadcast', target: `campaign#${camp.id}`, detail: `sent=${targets.length}${demo ? ' (demo)' : ''}`, ip });
    await bumpVersion(db);
    return json({ sent: targets.length, demo_simulated: demo });
  }

  if (p === '/api/admin/broadcast/custom' && req.method === 'POST') {
    const d = await req.json().catch(() => ({}));
    const title = String(d.title || '').trim().slice(0, 40);
    const body = String(d.body || '').trim().slice(0, 400);
    const includeOrderBtn = d.include_order_btn !== false;
    if (!title || !body) return json({ error: '請填寫推播標題與內容' }, 400);
    const targets = (await db.prepare('SELECT line_id FROM customers WHERE subscribed=1 AND blocked=0 AND line_id IS NOT NULL').all()).results;
    const shop = await getSetting(db, 'shop_name', env.SHOP_NAME || '台式小吃店');
    const msg = customBroadcastCard({ title, body, shop, includeOrderBtn });
    const demo = isDemoMode(env);
    const bcEnv = demo ? { ...env, LINE_CHANNEL_ACCESS_TOKEN: '' } : env;
    await runBg(ctx, multicastLineMessage(db, bcEnv, targets.map(c => c.line_id), msg, 'custom_broadcast'));
    await db.prepare('INSERT INTO broadcasts(campaign_id,segment,recipients,created_by,created_at) VALUES(NULL,?,?,?,?)')
      .bind(`custom:${title}`, targets.length, demo ? 'demo' : 'admin', nowTW()).run();
    await writeAuditLog(db, { actor: demo ? 'demo' : 'admin', action: 'custom_broadcast', target: title, detail: `sent=${targets.length}${demo ? ' (demo)' : ''}`, ip });
    await bumpVersion(db);
    return json({ ok: true, sent: targets.length, demo_simulated: demo });
  }

  if (p === '/api/admin/azure/status' && req.method === 'GET') {
    return json(await getAzureStatus(db, env));
  }

  // 一鍵產生 LINE 管理員一次性邀請碼（10 分鐘有效、單次使用）
  if (p === '/api/admin/line-invite' && req.method === 'POST') {
    const inv = await createLineInviteCode(db, 'admin');
    await writeAuditLog(db, { actor: 'admin', action: 'create_line_invite', target: inv.code, ip });
    return json({
      code: inv.code,
      ttl_minutes: inv.ttlMinutes,
      command: `開通 ${inv.code}`
    });
  }

  // 檢視近期系統安全與操作稽核紀錄
  if (p === '/api/admin/audit-logs' && req.method === 'GET') {
    return json({ logs: await listAuditLogs(db, 40) });
  }

  // 變更管理員密碼（PBKDF2 雜湊、最低 8 碼、撤銷所有其他裝置的 Session；展示模式禁止變更）
  if (p === '/api/admin/password' && req.method === 'POST') {
    if (isDemoMode(env)) {
      return json({ error: '展示模式下不可變更管理員密碼，以免影響其他訪客體驗' }, 403);
    }
    const d = await req.json().catch(() => ({}));
    const v = await verifyAdminPassword(db, env, d.old_password);
    if (!v.ok) return json({ error: '舊密碼錯誤' }, 403);
    await setAdminPassword(db, d.new_password);
    await revokeAllAdminSessions(db);
    const newSess = await createAdminSession(db, { ip, ua });
    await writeAuditLog(db, { actor: 'admin', action: 'change_password', detail: 'all_other_sessions_revoked', ip });
    return json({ ok: true }, 200, {
      'Set-Cookie': sessionCookieHeader(newSess.token, Math.floor(SESSION_ABS_MS / 1000), isHttps)
    });
  }

  return json({ error: '找不到此管理端點' }, 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), p = url.pathname;
    const isHttps = url.protocol === 'https:' || req.headers.get('X-Forwarded-Proto') === 'https';

    try {
      // 1. LINE 官方帳號 Webhook（使用 LINE 簽章驗證，不走同源 Origin）
      if (p === '/line/webhook' && req.method === 'POST') {
        return withHsts(await handleLineWebhook(req, env), isHttps);
      }

      // 2. 所有 /api/* 非讀取請求統一進行 CSRF 同源檢查與 Content-Type 檢查（防止 text/plain 簡單跨站請求）
      if (p.startsWith('/api/')) {
        if (!verifySameOrigin(req)) {
          return withHsts(json({ error: '拒絕跨站請求（CSRF 防護）' }, 403), isHttps);
        }
        if (req.method === 'POST' && p !== '/api/admin/ledger/receipt-scan') {
          const ct = (req.headers.get('Content-Type') || '').toLowerCase();
          const cl = Number(req.headers.get('Content-Length') || 0);
          if ((ct && !ct.includes('application/json')) || (cl > 0 && !ct.includes('application/json'))) {
            return withHsts(json({ error: '僅接受 application/json 請求格式' }, 415), isHttps);
          }
        }
        if (p.startsWith('/api/public/')) {
          return withHsts(await handlePublicApi(req, env, ctx, url, p), isHttps);
        }
        if (p.startsWith('/api/admin/')) {
          return withHsts(await handleAdminApi(req, env, ctx, url, p, isHttps), isHttps);
        }
        return withHsts(json({ error: 'not found' }, 404), isHttps);
      }

      // 3. 靜態檔（附加 CSP、HSTS、nosniff 等 HTTP 安全標頭）
      return applySecurityHeaders(await env.ASSETS.fetch(req), isHttps);
    } catch (e) {
      if (e instanceof AppError) {
        return withHsts(json({ error: e.message }, e.status), isHttps);
      }
      console.error('[worker_error]', p, e?.message || e);
      return withHsts(json({ error: '系統發生未預期錯誤，請稍後再試' }, 500), isHttps);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduledReminder(env));
  }
};

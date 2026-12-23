#!/usr/bin/env node
/**
 * 台式小吃店 LINE 後台管理系統 — 完整自動化 QA 與資安防禦回歸測試套件
 * 執行：npm test（或 node tests/run-tests.mjs）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { processLineEvent, handleScheduledReminder } from '../src/line.js';
import { getAnalytics, getMenu, getLedgerByDate, getOrderById, listFeedbacks } from '../src/db.js';
import { getMlPrepForecast } from '../src/ml.js';
import { signLineUserLink, createLineInviteCode, listAuditLogs } from '../src/security.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_DB = '/tmp/capstone_full_qa.db';
fs.copyFileSync(path.join(ROOT, 'db', 'local.db'), TMP_DB);
const testSqlite = new DatabaseSync(TMP_DB);

const db = {
  prepare(sql) {
    let args = [];
    const s = {
      bind(...a) { args = a; return s; },
      async all() { return { results: testSqlite.prepare(sql).all(...args).map(r => ({ ...r })), success: true }; },
      async first() { const r = testSqlite.prepare(sql).get(...args); return r ? { ...r } : null; },
      async run() { const info = testSqlite.prepare(sql).run(...args); return { success: true, meta: { last_row_id: Number(info.lastInsertRowid || 0), changes: info.changes } }; }
    };
    return s;
  }
};

const env = {
  DB: db,
  ADMIN_PASSWORD: 'StrongDemoPassword!2026',
  SESSION_SECRET: 'qa-strong-session-secret-20261218-abcdef',
  LINE_CHANNEL_SECRET: 'qa-line-secret-xyz',
  LINE_CHANNEL_ACCESS_TOKEN: 'qa-line-token-xyz',
  SHOP_NAME: '台式小吃店',
  ASSETS: { async fetch() { return new Response('<html>ok</html>', { headers: { 'Content-Type': 'text/html' } }); } }
};
const origin = 'https://snack-line-backoffice.fugeleo.workers.dev';
const now = Date.parse('2026-12-13T07:30:00Z');
const send = (uid, text) => processLineEvent({ type: 'message', source: { userId: uid }, message: { type: 'text', text } }, db, env, origin, now);

function extractCookieValue(res) {
  const sc = res.headers.get('Set-Cookie') || '';
  const m = /admin_session=([a-f0-9]{64})/.exec(sc);
  return m ? m[1] : '';
}

try {
  // =========================================================================
  // 第一部分：核心業務、LINE 雙角色、雙向同步、ML 備料與 Azure 隔離 QA
  // =========================================================================

  // 1. 管理員自然語言多筆細項記帳與菜單調價
  let r = await send('U_OWNER_DEMO', '買溫體豬肉 3200、青菜 850、紙碗 600');
  assert.equal(r.role, 'staff');
  assert.ok(r.message.altText.includes('支出明細'));
  const L = await getLedgerByDate(db, '2026-12-13');
  assert.equal(L.expenses.length, 3);

  r = await send('U_OWNER_DEMO', '乾意麵(小) 改 55');
  assert.ok(r.message.altText.includes('調價完成'));
  const menu = await getMenu(db);
  assert.equal(menu.items.find(x => x.name === '乾意麵').variants[0].price, 55);

  // 2. 客人端指令外統一問候（未點餐 vs 已點餐）＋ 個人化快速點餐（新客 vs 常客）
  const rOutEmpty = await send('U_BRAND_NEW', '隨便聊聊今天天氣');
  assert.ok(JSON.stringify(rOutEmpty.message).includes('今天想吃什麼'));
  const rQuickNew = await send('U_BRAND_NEW', '點餐');
  assert.ok(JSON.stringify(rQuickNew.message).includes('招牌推薦速點'));
  const rQuickReg = await send('U_CUST_DEMO', '點餐');
  assert.ok(JSON.stringify(rQuickReg.message).includes('您的常點速點') && JSON.stringify(rQuickReg.message).includes('一鍵再點上次那套'));

  // 3. 口語多品項點餐 + 自動滿額 9 折 + 待店家確認審單制 + 自動入帳
  await send('U_CUST_DEMO', '清空購物車');
  r = await send('U_CUST_DEMO', '乾意麵大1、豆乾1、肉羹湯1');
  assert.ok(r.message.altText.includes('已加入 3 項'));
  const rOutHasCart = await send('U_CUST_DEMO', '嗯嗯');
  assert.ok(JSON.stringify(rOutHasCart.message).includes('還需要加點什麼'));

  r = await send('U_CUST_DEMO', '送出訂單 15分鐘後');
  assert.ok(r.message.altText.includes('已送出外帶申請') && r.message.altText.includes('待店家確認'));
  const orderId = Number(/#(\d+)/.exec(r.message.altText)[1]);
  const ord = await getOrderById(db, orderId);
  assert.equal(ord.status, '待店家確認');
  assert.equal(ord.subtotal, 195);
  assert.equal(ord.discount, 20);
  assert.equal(ord.total, 175);

  // 店家接單 → 客人此時不可線上取消 → 店家通知可取餐 → 完成取餐（自動寫入外帶收入）
  await send('U_OWNER_DEMO', `接單 ${orderId}`);
  const rBlockedCancel = await send('U_CUST_DEMO', `取消訂單 ${orderId}`);
  assert.ok(JSON.stringify(rBlockedCancel.message).includes('無法線上取消'));
  await send('U_OWNER_DEMO', `可取餐 ${orderId}`);
  await send('U_OWNER_DEMO', `完成 ${orderId}`);
  const L2 = await getLedgerByDate(db, '2026-12-13');
  assert.ok(L2.incomes.some(x => x.channel === '外帶' && x.amount === 175));

  // 4. LINE ↔ 網頁雙向購物車同步 + 網頁下單（含防價格竄改）+ 客人取消待確認訂單
  await send('U_SYNC_QA', '乾意麵1、豆乾1');
  const lsSync = await signLineUserLink(env.SESSION_SECRET, 'U_SYNC_QA');
  const rCartGet = await worker.fetch(new Request(`${origin}/api/public/cart?lu=U_SYNC_QA&ls=${encodeURIComponent(lsSync)}`, {
    headers: { 'CF-Connecting-IP': '198.51.100.11' }
  }), env);
  assert.equal(rCartGet.status, 200);
  const cartItems = (await rCartGet.json()).items;
  assert.equal(cartItems.length, 2);

  // 嘗試竄改客戶端傳入的 price 為 1 元與偽造 source，伺服端必須以 DB 價格重算並強制設定 source='line_web'
  const tamperedItems = cartItems.map(it => ({ ...it, price: 1 }));
  const rWebOrd = await worker.fetch(new Request(`${origin}/api/public/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '198.51.100.11' },
    body: JSON.stringify({ name: '雙向測試客', phone: '0911000999', source: 'forged_source', items: tamperedItems, lu: 'U_SYNC_QA', ls: lsSync })
  }), env);
  assert.equal(rWebOrd.status, 201);
  const jWebOrd = await rWebOrd.json();
  assert.equal(jWebOrd.line_linked, true);
  assert.equal(jWebOrd.order.status, '待店家確認');
  assert.equal(jWebOrd.order.subtotal, 95, '伺服端必須以 DB 價格重算（55 + 40 = 95），不可信任 client 傳入的 price: 1');
  const dbWebOrd = await getOrderById(db, jWebOrd.order.id);
  assert.equal(dbWebOrd.source, 'line_web', '不可信任 client 偽造的 source');

  const rCancelOk = await worker.fetch(new Request(`${origin}/api/public/orders/${jWebOrd.order.id}/cancel?t=${encodeURIComponent(jWebOrd.track_token)}`, {
    method: 'POST', headers: { Origin: origin, 'CF-Connecting-IP': '198.51.100.11' }
  }), env);
  assert.equal(rCancelOk.status, 200);
  assert.equal((await rCancelOk.json()).order.status, '已取消');

  // 5. Python ML 智慧備料
  const mlNorm = await getMlPrepForecast(db, { targetDate: '2026-12-15', event: 'normal' }, now);
  const mlTy = await getMlPrepForecast(db, { targetDate: '2026-12-15', event: 'typhoon' }, now);
  const mlElec = await getMlPrepForecast(db, { targetDate: '2026-12-15', event: 'election' }, now);
  assert.equal(mlNorm.selected.ingredients.length, 13);
  assert.ok(!mlNorm.selected.ingredients.some(i => i.item.includes('包材')));
  assert.ok(mlElec.selected.predicted_revenue < mlNorm.selected.predicted_revenue);
  assert.equal(mlTy.selected.delivery.share_pct, 35);
  const rPrepCmd = await send('U_OWNER_DEMO', '明天備料');
  assert.equal(rPrepCmd.message.type, 'flex');

  // 6. Azure C 端零消耗隔離 + 負評即時告警
  const rCustImg = await processLineEvent({ type: 'message', source: { userId: 'U_BRAND_NEW' }, message: { type: 'image', id: 'img1' } }, db, env, origin, now);
  assert.equal(rCustImg.azure_called, false);
  const rCustAud = await processLineEvent({ type: 'message', source: { userId: 'U_BRAND_NEW' }, message: { type: 'audio', id: 'aud1' } }, db, env, origin, now);
  assert.equal(rCustAud.azure_called, false);

  await send('U_BRAND_NEW', '意見 今天湯太鹹而且等太久');
  const fbs = await listFeedbacks(db);
  assert.equal(fbs[0].sentiment, 'negative');

  // 7. LINE 一次性邀請碼開通管理員（單次使用、用完即失效）+ 切換客人
  const inv = await createLineInviteCode(db, 'admin', now);
  const rSw1 = await send('U_SWITCH_QA', `開通 ${inv.code}`);
  assert.equal(rSw1.role, 'staff');
  // 重複使用同一邀請碼必須失敗
  const rReuse = await send('U_ANOTHER_USER', `開通 ${inv.code}`);
  assert.equal(rReuse.role, 'customer');
  assert.ok(rReuse.message.text.includes('已被使用'));
  // 切回客人模式
  const rSw2 = await send('U_SWITCH_QA', '切換客人');
  assert.equal(rSw2.role, 'customer');

  // 8. 統計圖表 API 資料完整性
  const an = await getAnalytics(db, { year: '2026', now });
  assert.ok(an.expenseBreakdown.length >= 5 && an.forecast7.length === 7);

  // =========================================================================
  // 第二部分：全面資安防禦向量測試（12 大向量）
  // =========================================================================

  // Sec 1. Fail-fast：未設定 SESSION_SECRET / ADMIN_PASSWORD 不可回落硬編碼預設值
  const rNoPw = await worker.fetch(new Request(`${origin}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '198.51.100.1' },
    body: JSON.stringify({ password: '1234' })
  }), { ...env, ADMIN_PASSWORD: '' });
  assert.equal(rNoPw.status, 503, '未設定 ADMIN_PASSWORD 時不可回落為 1234');

  const rNoSec = await worker.fetch(new Request(`${origin}/api/public/cart?lu=U_SYNC_QA&ls=anything`), { ...env, SESSION_SECRET: '' });
  assert.equal(rNoSec.status, 503, '未設定 SESSION_SECRET 時不可回落為硬編碼 secret');

  // Sec 2. 登入發放隨機 Session + SameSite=Strict + HSTS + 登出立即撤銷 + 改密碼撤銷舊 Session + PBKDF2 雜湊升級
  const rLogin1 = await worker.fetch(new Request(`${origin}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '198.51.100.2' },
    body: JSON.stringify({ password: env.ADMIN_PASSWORD })
  }), env);
  assert.equal(rLogin1.status, 200);
  const sc1 = rLogin1.headers.get('Set-Cookie') || '';
  assert.ok(sc1.includes('HttpOnly') && sc1.includes('SameSite=Strict') && sc1.includes('Secure'));
  assert.ok((rLogin1.headers.get('Strict-Transport-Security') || '').includes('max-age='));
  const tok1 = extractCookieValue(rLogin1);
  assert.equal(tok1.length, 64);

  // 驗證密碼已自動升級為 PBKDF2 加鹽雜湊存入 D1，且不留明文
  const hashRow = testSqlite.prepare("SELECT v FROM settings WHERE k='admin_password_hash'").get();
  assert.ok(hashRow && hashRow.v.startsWith('pbkdf2$100000$'));

  // 第二個裝置登入應拿到不同隨機 Session Token
  const rLogin2 = await worker.fetch(new Request(`${origin}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '198.51.100.3' },
    body: JSON.stringify({ password: env.ADMIN_PASSWORD })
  }), env);
  const tok2 = extractCookieValue(rLogin2);
  assert.notEqual(tok1, tok2, '每次登入必須產生全新隨機 Session Token');

  // 裝置 1 登出後，原 Cookie 必須立刻失效（401）
  const rLogout1 = await worker.fetch(new Request(`${origin}/api/admin/logout`, {
    method: 'POST', headers: { Origin: origin, Cookie: `admin_session=${tok1}` }
  }), env);
  assert.equal(rLogout1.status, 200);
  const rAfterLogout = await worker.fetch(new Request(`${origin}/api/admin/ledger`, {
    headers: { Cookie: `admin_session=${tok1}` }
  }), env);
  assert.equal(rAfterLogout.status, 401, '登出後舊 Session 必須立即撤銷');

  // 裝置 2 產生 LINE 邀請碼（API 測試）
  const rGenInv = await worker.fetch(new Request(`${origin}/api/admin/line-invite`, {
    method: 'POST', headers: { Origin: origin, Cookie: `admin_session=${tok2}` }
  }), env);
  assert.equal(rGenInv.status, 200);
  const jInv = await rGenInv.json();
  assert.match(jInv.code, /^[A-Z0-9]{6}$/);

  // 裝置 2 修改密碼（低於 8 碼必擋；合法新密碼會撤銷 tok2 並核發 tok3）
  const rWeakPw = await worker.fetch(new Request(`${origin}/api/admin/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: `admin_session=${tok2}` },
    body: JSON.stringify({ old_password: env.ADMIN_PASSWORD, new_password: 'short' })
  }), env);
  assert.equal(rWeakPw.status, 400);

  const rChangePw = await worker.fetch(new Request(`${origin}/api/admin/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: `admin_session=${tok2}` },
    body: JSON.stringify({ old_password: env.ADMIN_PASSWORD, new_password: 'NewStrongPass#2026' })
  }), env);
  assert.equal(rChangePw.status, 200);
  const tok3 = extractCookieValue(rChangePw);
  assert.notEqual(tok3, tok2);
  const rOldTok2 = await worker.fetch(new Request(`${origin}/api/admin/ledger`, {
    headers: { Cookie: `admin_session=${tok2}` }
  }), env);
  assert.equal(rOldTok2.status, 401, '改密碼後所有既有 Session 必須全部撤銷');

  // Sec 3. CSRF 同源檢查（跨站 Origin / Sec-Fetch-Site: cross-site 必須 403；text/plain 簡單請求必須 415）
  const rCsrf1 = await worker.fetch(new Request(`${origin}/api/admin/ledger/income`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', Cookie: `admin_session=${tok3}` },
    body: JSON.stringify({ amount: 999 })
  }), env);
  assert.equal(rCsrf1.status, 403);
  const rCsrf2 = await worker.fetch(new Request(`${origin}/api/admin/logout`, {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'cross-site', Cookie: `admin_session=${tok3}` }
  }), env);
  assert.equal(rCsrf2.status, 403);
  const rTextPlain = await worker.fetch(new Request(`${origin}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: origin, 'CF-Connecting-IP': '198.51.100.77' },
    body: JSON.stringify({ password: 'any' })
  }), env);
  assert.equal(rTextPlain.status, 415, 'F3: 非 application/json 的 POST 登入必須被 415 阻擋');

  // Sec 3.5 F4: 過去取餐日期（如 2020-01-01）必須被 400 拒絕
  const rPastPickup = await worker.fetch(new Request(`${origin}/api/public/orders`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '198.51.100.78' },
    body: JSON.stringify({ name: '時光客', phone: '0912345678', pickup_at: '2020-01-01 12:00', items: [{ name: '乾意麵', qty: 1 }] })
  }), env);
  assert.equal(rPastPickup.status, 400, 'F4: 不可接受過去的取餐時間');

  // Sec 3.6 F1: 更換 X-Forwarded-For 不可繞過限流（無 CF-Connecting-IP 時一律視為 local）
  for (let i = 1; i <= 5; i++) {
    const rXff = await worker.fetch(new Request(`${origin}/api/public/feedbacks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Forwarded-For': `10.0.0.${i}` },
      body: JSON.stringify({ customer_name: 'XFF測試', rating: 5, comment: '測試' + i })
    }), env);
    assert.equal(rXff.status, 201);
  }
  const rXffBlocked = await worker.fetch(new Request(`${origin}/api/public/feedbacks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Forwarded-For': '10.0.0.99' },
    body: JSON.stringify({ customer_name: 'XFF測試', rating: 5, comment: '第6次換IP' })
  }), env);
  assert.equal(rXffBlocked.status, 429, 'F1: 不可透過輪換 X-Forwarded-For 繞過限流');

  // Sec 4. 上傳收據 Magic Bytes 驗證（非圖片/PDF 內容必回 400）
  const rBadReceipt = await worker.fetch(new Request(`${origin}/api/admin/ledger/receipt-scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg', Origin: origin, Cookie: `admin_session=${tok3}` },
    body: new TextEncoder().encode('<script>alert(1)</script>')
  }), env);
  assert.equal(rBadReceipt.status, 400);

  // Sec 5. 公開 /api/public/meta 不應洩漏內部會計分類
  const rPubMeta = await worker.fetch(new Request(`${origin}/api/public/meta`), env);
  const jPubMeta = await rPubMeta.json();
  assert.equal(jPubMeta.expense_cats, undefined);
  assert.equal(jPubMeta.income_channels, undefined);
  assert.equal(typeof jPubMeta.is_open_now, 'boolean');

  // Sec 6. IDOR 與個資剝離（無 Token / 假 Token 必 403；真 Token 回傳 0 個資）
  assert.equal((await worker.fetch(new Request(`${origin}/api/public/orders/1`), env)).status, 403);
  assert.equal((await worker.fetch(new Request(`${origin}/api/public/orders/1?t=forged`), env)).status, 403);
  assert.equal(jWebOrd.order.phone, undefined);
  assert.equal(jWebOrd.order.name, undefined);
  assert.equal(jWebOrd.order.customer_line_id, undefined);

  // Sec 7. 購物車同步與取消訂單防偽造簽章
  assert.equal((await worker.fetch(new Request(`${origin}/api/public/cart?lu=U_SYNC_QA&ls=forged`), env)).status, 403);
  assert.equal((await worker.fetch(new Request(`${origin}/api/public/orders/1/cancel?t=forged`, { method: 'POST', headers: { Origin: origin } }), env)).status, 403);

  // Sec 8. 網頁登入暴力破解鎖定（連續 5 次錯誤鎖 15 分鐘，第 6 次正確密碼亦擋下）
  for (let i = 1; i <= 5; i++) {
    const rl = await worker.fetch(new Request(`${origin}/api/admin/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '203.0.113.55' },
      body: JSON.stringify({ password: 'bad' + i })
    }), env);
    assert.equal(rl.status, i < 5 ? 401 : 429);
  }
  const rlLocked = await worker.fetch(new Request(`${origin}/api/admin/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '203.0.113.55' },
    body: JSON.stringify({ password: 'NewStrongPass#2026' })
  }), env);
  assert.equal(rlLocked.status, 429);

  // Sec 9. LINE 邀請碼暴力破解鎖定
  for (let i = 1; i <= 5; i++) await send('U_ATTACKER_LINE', '開通 BAD00' + i);
  const invAfterLock = await createLineInviteCode(db, 'admin', now);
  const rLineLock = await send('U_ATTACKER_LINE', `開通 ${invAfterLock.code}`);
  assert.equal(rLineLock.role, 'customer');
  assert.ok(rLineLock.message.text.includes('鎖定') || rLineLock.message.text.includes('過多'));

  // Sec 10. 公開寫入洗版限流（同 IP 每分鐘限 5 筆）
  for (let i = 1; i <= 5; i++) {
    const rf = await worker.fetch(new Request(`${origin}/api/public/feedbacks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '198.51.100.200' },
      body: JSON.stringify({ customer_name: '限流客', rating: 5, comment: '讚' + i })
    }), env);
    assert.equal(rf.status, 201);
  }
  const rf429 = await worker.fetch(new Request(`${origin}/api/public/feedbacks`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '198.51.100.200' },
    body: JSON.stringify({ customer_name: '限流客', rating: 5, comment: '第6次' })
  }), env);
  assert.equal(rf429.status, 429);

  // Sec 11. 全部 /api/admin/* 端點偽造 Cookie / 未登入越權攔截
  const adminEndpoints = [
    ['GET', '/api/admin/meta'], ['GET', '/api/admin/ledger'], ['POST', '/api/admin/ledger/income'],
    ['POST', '/api/admin/ledger/expense'], ['POST', '/api/admin/ledger/delete'], ['POST', '/api/admin/ledger/closed'],
    ['POST', '/api/admin/ledger/receipt-scan'], ['GET', '/api/admin/analytics'], ['GET', '/api/admin/ml/prep'],
    ['GET', '/api/admin/menu'], ['POST', '/api/admin/menu'], ['GET', '/api/admin/orders'],
    ['POST', '/api/admin/orders/status'], ['GET', '/api/admin/customers'], ['GET', '/api/admin/feedbacks'],
    ['GET', '/api/admin/campaigns'], ['POST', '/api/admin/campaigns'], ['POST', '/api/admin/campaigns/broadcast'],
    ['POST', '/api/admin/broadcast/custom'], ['GET', '/api/admin/azure/status'], ['POST', '/api/admin/line-invite'],
    ['GET', '/api/admin/audit-logs'], ['POST', '/api/admin/password']
  ];
  for (const [method, ep] of adminEndpoints) {
    const res = await worker.fetch(new Request(origin + ep, {
      method,
      headers: {
        Origin: origin,
        Cookie: 'admin_session=00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff'
      }
    }), env);
    assert.equal(res.status, 401, `${method} ${ep} 必須阻擋偽造 Cookie`);
  }

  // Sec 12. LINE Webhook 偽造簽章攔截 + SQLi/XSS 耐受性 + CSP/HSTS 安全標頭 + 稽核日誌 + 排程清理
  const rBadWebhook = await worker.fetch(new Request(`${origin}/line/webhook`, {
    method: 'POST', headers: { 'X-Line-Signature': 'forged==' }, body: '{"events":[]}'
  }), env);
  assert.equal(rBadWebhook.status, 403);

  const rInj = await worker.fetch(new Request(`${origin}/api/public/feedbacks`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, 'CF-Connecting-IP': '198.51.100.201' },
    body: JSON.stringify({ customer_name: "'; DROP TABLE orders; --", rating: 5, comment: '<img src=x onerror=alert(1)> 好吃' })
  }), env);
  assert.equal(rInj.status, 201);
  assert.ok(testSqlite.prepare('SELECT COUNT(*) c FROM orders').get().c >= 4);

  const rHome = await worker.fetch(new Request(`${origin}/`), env);
  assert.equal(rHome.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(rHome.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(rHome.headers.get('Referrer-Policy'), 'no-referrer');
  assert.ok((rHome.headers.get('Content-Security-Policy') || '').includes("script-src 'self'"));
  assert.ok((rHome.headers.get('Strict-Transport-Security') || '').includes('max-age='));

  const audits = await listAuditLogs(db, 20);
  assert.ok(audits.some(a => a.action === 'admin_login'));
  assert.ok(audits.some(a => a.action === 'change_password'));
  assert.ok(audits.some(a => a.action === 'create_line_invite'));

  // Sec 13. DEMO_MODE 雙模式切換驗證：
  // (a) 正式模式（DEMO_MODE 未開）必須拒絕 demo-login 且 LINE 不可無碼切換管理員
  const rDemoDenied = await worker.fetch(new Request(`${origin}/api/admin/demo-login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }
  }), env);
  assert.equal(rDemoDenied.status, 403, '正式模式不可開放免密碼 demo-login');
  const rLineNoCodeStrict = await processLineEvent(
    { type: 'message', source: { userId: 'U_STRICT_TEST' }, message: { type: 'text', text: '切換管理員' } },
    db, env, origin, now
  );
  assert.equal(rLineNoCodeStrict.role, 'customer', '正式模式 LINE 不可無碼直接切換管理員');

  // (b) 展示模式（DEMO_MODE="true"）允許一鍵體驗，但禁止變更管理員密碼
  const demoEnv = { ...env, DEMO_MODE: 'true' };
  const rDemoOk = await worker.fetch(new Request(`${origin}/api/admin/demo-login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }
  }), demoEnv);
  assert.equal(rDemoOk.status, 200);
  const demoTok = extractCookieValue(rDemoOk);
  assert.equal(demoTok.length, 64);
  const rDemoNoPwChange = await worker.fetch(new Request(`${origin}/api/admin/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: `admin_session=${demoTok}` },
    body: JSON.stringify({ old_password: 'any', new_password: 'AnotherPass#2026' })
  }), demoEnv);
  assert.equal(rDemoNoPwChange.status, 403, '展示模式不可讓訪客更改管理員密碼');
  const rLineDemoSwitch = await processLineEvent(
    { type: 'message', source: { userId: 'U_DEMO_LINE_GUEST' }, message: { type: 'text', text: '切換管理員' } },
    db, demoEnv, origin, now
  );
  assert.equal(rLineDemoSwitch.role, 'staff', '展示模式 LINE 應可一鍵切換體驗管理員');

  await handleScheduledReminder(env, now);

  console.log('ALL_FINAL_QA_AND_SECURITY_TESTS_PASSED', {
    checkedAdminEndpoints: adminEndpoints.length,
    auditLogEntries: audits.length,
    mlIngredients: mlNorm.selected.ingredients.length,
    orderTotal: ord.total
  });
} finally {
  if (fs.existsSync(TMP_DB)) fs.unlinkSync(TMP_DB);
}

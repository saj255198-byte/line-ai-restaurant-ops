// LINE Webhook 入口、一次性邀請碼綁定管理員、圖片/語音權限隔離、排程提醒與過期資料清理
import { N, todayTW, nowTW, wdOf, normalizeText, hmacB64, safeEq } from './util.js';
import { addExpense, getLedgerByDate, multicastLineMessage, getSetting, bumpVersion } from './db.js';
import { isDemoMode } from './config.js';
import { analyzeReceiptWithAzure, transcribeAudioWithAzure } from './azure.js';
import {
  LOGIN_MAX_FAILS, GLOBAL_LOGIN_MAX_FAILS,
  checkLoginLock, recordLoginFail, clearLoginFail,
  consumeLineInviteCode, writeAuditLog, cleanupExpiredSecurityRows
} from './security.js';
import {
  card, kv, sep, btnMsg, btnUri, rowBtns,
  staffQuick, custQuick, dailyReminderCard
} from './templates/flex.js';
import { handleStaff } from './line/staff.js';
import { handleCustomer, notifyNegativeFeedback } from './line/customer.js';

export { notifyNegativeFeedback };

export async function verifyLineSignature(rawBody, sig, secret) {
  if (!secret || !sig) return false;
  return safeEq(await hmacB64(secret, rawBody), sig);
}

async function downloadLineMedia(messageId, env) {
  if (!env?.LINE_CHANNEL_ACCESS_TOKEN) throw new Error('尚未設定 LINE_CHANNEL_ACCESS_TOKEN');
  const res = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
    headers: { Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` }
  });
  if (!res.ok) throw new Error(`下載 LINE 媒體失敗 (HTTP ${res.status})`);
  return { bytes: new Uint8Array(await res.arrayBuffer()), contentType: res.headers.get('content-type') || 'application/octet-stream' };
}

/** 統一入口（文字、管理員拍照記帳、管理員語音指令；嚴格隔離客人端避免耗盡 Azure F0 配額） */
export async function processLineEvent(ev, db, env, origin, now = Date.now()) {
  if (ev.type !== 'message') return null;
  const mType = ev.message?.type;
  const uid = ev.source?.userId || 'U_GUEST';
  const staff = await db.prepare("SELECT * FROM staff WHERE line_id=? AND status='active'").bind(uid).first();

  // A. 圖片訊息 → Azure AI Document Intelligence (F0) 拍照記帳（僅限管理員白名單）
  if (mType === 'image') {
    if (!staff) {
      const msg = { type: 'text', text: '📸 外帶點餐與客服目前僅支援文字訊息喔！\n請直接輸入想吃的餐點（例：乾意麵1、豆乾1），或點下方按鈕看菜單 👇', quickReply: custQuick() };
      return { role: 'customer', message: msg, azure_called: false };
    }
    try {
      const media = ev.mockImageBytes
        ? { bytes: ev.mockImageBytes, contentType: ev.mockContentType || 'image/jpeg' }
        : await downloadLineMedia(ev.message.id, env);
      const parsed = ev.mockAzureReceipt
        ? ev.mockAzureReceipt
        : await analyzeReceiptWithAzure(media.bytes, media.contentType, db, env, now);
      if (!parsed.ok) {
        return {
          role: 'staff',
          message: card('📸 拍照記帳提示', '📸 Azure 收據辨識 (F0)', parsed.configured ? '辨識未完成' : '尚未設定金鑰', [
            { type: 'text', text: parsed.error, size: 'sm', color: '#4b5563', wrap: true },
            { type: 'text', text: '您也可直接打字記帳，例：「買豬肉 3200、青菜 850」', size: 'xs', color: '#6b7280', wrap: true }
          ], [btnUri('⚙️ 查看 Azure 設定說明', `${origin}/admin.html?tab=guide`)], '#78716c')
        };
      }
      for (const e of parsed.expenses) {
        await addExpense(db, { ...e, note: `Azure拍照記帳(${parsed.merchant || '收據'})`, created_by: staff.name }, now);
      }
      const msg = card(`📸 已入帳 $${N(parsed.total)}`, '📸 Azure 拍照記帳成功', `${parsed.date}｜引擎：Azure Document Intelligence (F0)`, [
        ...(parsed.merchant ? [kv('廠商 / 店家', parsed.merchant)] : []),
        ...parsed.expenses.slice(0, 6).map(e => kv(`[${e.category}] ${e.item}`, `$${N(e.amount)}`, '#b91c1c')),
        sep(),
        kv('本次辨識總計', `$${N(parsed.total)}`, '#8B1E24', true)
      ], [rowBtns(btnMsg('📊 本日統計', '本日'), btnUri('📝 查看細項帳本', `${origin}/admin.html?tab=ledger`))], '#166534');
      msg.quickReply = staffQuick();
      return { role: 'staff', message: msg, azure_called: true };
    } catch (e) {
      return { role: 'staff', message: { type: 'text', text: `❌ 拍照記帳發生錯誤：${e.message}`, quickReply: staffQuick() } };
    }
  }

  // B. 語音訊息 → Azure AI Speech (F0) 語音轉文字（僅限管理員白名單）
  if (mType === 'audio') {
    if (!staff) {
      const msg = { type: 'text', text: '🎙 外帶點餐與客服目前僅支援文字訊息喔！\n請直接輸入想吃的餐點（例：乾意麵1、豆乾1），或點下方按鈕看菜單 👇', quickReply: custQuick() };
      return { role: 'customer', message: msg, azure_called: false };
    }
    try {
      let tr;
      if (ev.mockTranscript) {
        tr = { ok: true, engine: 'azure-speech-f0', text: ev.mockTranscript };
      } else {
        const media = ev.mockAudioBytes
          ? { bytes: ev.mockAudioBytes, contentType: ev.mockContentType || 'audio/wav' }
          : await downloadLineMedia(ev.message.id, env);
        tr = await transcribeAudioWithAzure(media.bytes, media.contentType, db, env, now);
      }
      if (!tr.ok) {
        return {
          role: 'staff',
          message: card('🎙 語音記帳提示', '🎙 Azure 語音辨識 (F0)', tr.configured ? '辨識未完成' : '尚未設定金鑰', [
            { type: 'text', text: tr.error, size: 'sm', color: '#4b5563', wrap: true }
          ], [btnUri('⚙️ 查看 Azure 設定說明', `${origin}/admin.html?tab=guide`)], '#78716c')
        };
      }
      const staffMsg = await handleStaff(normalizeText(tr.text), staff, db, env, origin, now);
      if (staffMsg) staffMsg.quickReply = staffQuick();
      return {
        role: 'staff',
        transcript: tr.text,
        azure_called: true,
        message: [
          { type: 'text', text: `🎙 Azure 語音辨識 (F0)：「${tr.text}」` },
          ...(staffMsg ? [staffMsg] : [])
        ]
      };
    } catch (e) {
      return { role: 'staff', message: { type: 'text', text: `❌ 語音處理失敗：${e.message}`, quickReply: staffQuick() } };
    }
  }

  if (mType !== 'text') return null;
  const t = normalizeText(ev.message.text);

  // 切換回客人模式（方便同一支手機體驗顧客端）
  if (/^(?:切換客人|客人模式|退出管理員|切回客人)$/.test(t)) {
    await db.prepare("UPDATE staff SET status='inactive' WHERE line_id=?").bind(uid).run();
    await writeAuditLog(db, { actor: `line:${uid}`, action: 'line_switch_customer', target: uid }, now);
    await bumpVersion(db);
    const msg = await handleCustomer('選單', uid, db, env, origin, now);
    if (msg) msg.quickReply = custQuick();
    const backHint = isDemoMode(env)
      ? '🙋 已切換回「客人外帶點餐模式」！若想再次體驗店家後台，點下方「🔐 開通管理員」或輸入「切換管理員」即可。'
      : '🙋 已切換回「客人外帶點餐模式」！若需再次進入管理員模式，請於網頁後台產生一次性邀請碼後傳送「開通 邀請碼」。';
    return {
      role: 'customer',
      message: [
        { type: 'text', text: backHint },
        ...(msg ? [msg] : [])
      ]
    };
  }

  // 導引切換管理員（展示模式直接一鍵開通；正式模式須於後台產生 10 分鐘一次性邀請碼）
  if (/^(?:切換管理員|管理員模式|體驗管理員|進入後台|管理員|開通)$/.test(t)) {
    if (isDemoMode(env)) {
      await db.prepare(`INSERT INTO staff(line_id,name,role,status,notify,created_at) VALUES(?,?,'owner','active',1,?)
        ON CONFLICT(line_id) DO UPDATE SET status='active',role='owner'`).bind(uid, '展示體驗管理員', nowTW(now)).run();
      await writeAuditLog(db, { actor: `line:${uid}`, action: 'line_demo_staff_bind', target: uid }, now);
      await bumpVersion(db);
      const demoStaff = { line_id: uid, name: '展示體驗管理員', role: 'owner', status: 'active' };
      const msg = await handleStaff('選單', demoStaff, db, env, origin, now);
      msg.quickReply = staffQuick();
      return {
        role: 'staff',
        message: [
          { type: 'text', text: '🎭 【展示版一鍵體驗】已為您切換為「店家管理員模式」！\n（正式營運版將改為須於網頁後台取得 10 分鐘一次性邀請碼才可開通；體驗完傳「切換客人」即可切回顧客模式）' },
          msg
        ]
      };
    }
    const msg = card('🔐 開通店家管理員模式', '🔐 開通店家管理員模式', '採一次性邀請碼驗證（10 分鐘有效、單次使用）', [
      { type: 'text', text: '為保護帳務安全，LINE 管理員改用「一次性邀請碼」開通（不在聊天紀錄留下密碼）：', size: 'sm', color: '#1f2937', wrap: true },
      { type: 'text', text: '1. 登入網頁管理後台 → 點「📖 操作說明」\n2. 點擊「🔑 產生 LINE 一次性邀請碼」\n3. 回到這裡輸入「開通 <邀請碼>」即可啟用！', size: 'xs', color: '#4b5563', wrap: true, margin: 'sm' },
      { type: 'text', text: '體驗完傳「切換客人」即可隨時切回顧客模式。', size: 'xs', color: '#6b7280', wrap: true, margin: 'sm' }
    ], [btnUri('🔑 前往後台取得邀請碼', `${origin}/admin.html?tab=guide`, 'primary', '#8B1E24')], '#1C1917');
    msg.quickReply = custQuick();
    return { role: 'customer', message: msg };
  }

  // 一次性邀請碼開通管理員（支援加或不加空格：開通 ABC234 / 切換管理員 ABC234）
  const mBind = /^(?:開通|切換管理員|管理員模式|管理員)\s*(\S+)$/.exec(t);
  if (mBind) {
    const userLock = await checkLoginLock(db, `line:${uid}`, now, LOGIN_MAX_FAILS);
    const globalLock = await checkLoginLock(db, 'global:line', now, GLOBAL_LOGIN_MAX_FAILS);
    if (userLock.locked || globalLock.locked) {
      const waitMin = Math.ceil(Math.max(userLock.retryAfterSec, globalLock.retryAfterSec) / 60);
      return { role: 'customer', message: { type: 'text', text: `🔒 驗證錯誤次數過多，請於 ${waitMin} 分鐘後再試。` } };
    }

    const res = await consumeLineInviteCode(db, mBind[1], uid, now);
    if (res.ok) {
      await clearLoginFail(db, `line:${uid}`);
      const existingStaffs = (await db.prepare("SELECT line_id FROM staff WHERE status='active' AND notify=1 AND line_id != ?").bind(uid).all()).results;
      await db.prepare(`INSERT INTO staff(line_id,name,role,status,notify,created_at) VALUES(?,?,'owner','active',1,?)
        ON CONFLICT(line_id) DO UPDATE SET status='active',role='owner'`).bind(uid, '店家管理員', nowTW(now)).run();
      await writeAuditLog(db, { actor: `line:${uid}`, action: 'line_staff_bind', target: uid, detail: `code=${res.code}` }, now);
      await bumpVersion(db);
      // 通知其他現有管理員有新裝置開通權限
      if (existingStaffs.length) {
        await multicastLineMessage(
          db, env, existingStaffs.map(s => s.line_id),
          { type: 'text', text: `🔐 安全通知：已有 LINE 帳號使用一次性邀請碼（${res.code}）開通店家管理員權限。如非本人操作請立即登入網頁後台確認。` },
          'security_alert', now
        );
      }
      const newStaff = { line_id: uid, name: '店家管理員', role: 'owner', status: 'active' };
      const msg = await handleStaff('選單', newStaff, db, env, origin, now);
      msg.quickReply = staffQuick();
      return { role: 'staff', message: msg };
    }

    const st = await recordLoginFail(db, `line:${uid}`, now, LOGIN_MAX_FAILS);
    await recordLoginFail(db, 'global:line', now, GLOBAL_LOGIN_MAX_FAILS);
    const reasonHint = res.reason === 'expired' ? '邀請碼已過期' : (res.reason === 'used' ? '邀請碼已被使用' : '邀請碼無效');
    const errTxt = st.locked
      ? '🔒 邀請碼連續驗證錯誤 5 次，已暫時鎖定 15 分鐘。'
      : `❌ ${reasonHint}（剩餘 ${LOGIN_MAX_FAILS - st.fails} 次嘗試）。請於管理後台產生新的一次性邀請碼。`;
    return { role: 'customer', message: { type: 'text', text: errTxt } };
  }

  if (staff) {
    const msg = await handleStaff(t, staff, db, env, origin, now);
    if (msg) msg.quickReply = staffQuick();
    return { role: 'staff', message: msg };
  } else {
    const msg = await handleCustomer(t, uid, db, env, origin, now);
    if (msg) msg.quickReply = custQuick();
    return { role: 'customer', message: msg };
  }
}

export async function handleLineWebhook(req, env) {
  if (!env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN) {
    return new Response('LINE 尚未設定環境變數', { status: 500 });
  }
  const raw = await req.text();
  if (!(await verifyLineSignature(raw, req.headers.get('X-Line-Signature') || '', env.LINE_CHANNEL_SECRET))) {
    return new Response('invalid signature', { status: 403 });
  }
  let body; try { body = JSON.parse(raw); } catch { return new Response('bad json', { status: 400 }); }
  const origin = new URL(req.url).origin;
  for (const ev of (body.events || [])) {
    if (!ev.replyToken) continue;
    let msgs;
    try {
      const res = await processLineEvent(ev, env.DB, env, origin);
      if (!res?.message) continue;
      msgs = (Array.isArray(res.message) ? res.message : [res.message]).slice(0, 5);
    } catch {
      msgs = [{ type: 'text', text: '⚠️ 系統忙碌中，請稍後再試一次，或傳「選單」重新開始。' }];
    }
    const rr = await fetch('https://api.line.me/v2/bot/message/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
      body: JSON.stringify({ replyToken: ev.replyToken, messages: msgs })
    });
    if (!rr.ok) {
      const fallbackTxt = msgs.map(m => m.altText || m.text || '系統訊息').join('\n').slice(0, 1000);
      await fetch('https://api.line.me/v2/bot/message/reply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}` },
        body: JSON.stringify({ replyToken: ev.replyToken, messages: [{ type: 'text', text: fallbackTxt || '請再試一次，或傳「選單」重新開始。' }] })
      }).catch(() => {});
    }
  }
  return new Response('ok');
}

export async function handleScheduledReminder(env, now = Date.now()) {
  const db = env.DB, today = todayTW(now);
  // 定期清理過期的 Session、邀請碼、限流計數與登入鎖定紀錄
  await cleanupExpiredSecurityRows(db, now);

  const wc = JSON.parse(await getSetting(db, 'weekly_closed', '[0]'));
  if (wc.includes(wdOf(today))) return { skipped: 'weekly_closed' };
  const L = await getLedgerByDate(db, today);
  if (L.closed || L.incomes.length) return { skipped: 'already_recorded_or_closed' };
  const staffs = (await db.prepare("SELECT line_id FROM staff WHERE status='active' AND notify=1").all()).results;
  const msg = dailyReminderCard(today, wdOf(today));
  const sent = await multicastLineMessage(db, env, staffs.map(s => s.line_id), msg, 'reminder', now);
  return { sent, today };
}

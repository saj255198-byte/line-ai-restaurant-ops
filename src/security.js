// 資安防護模組：伺服器端隨機 Session、一次性 LINE 邀請碼、原子限流、暴力破解鎖定、時效簽章、CSRF、Magic Bytes、稽核日誌
import { hmacHex, sha256Hex, randomHex, safeEq, nowTW, SEC_HEADERS, HSTS_HEADER } from './util.js';

export const LOGIN_MAX_FAILS = 5;
export const LOGIN_LOCK_MS = 15 * 60 * 1000;          // 單一 IP / LINE 帳號鎖定 15 分鐘
export const GLOBAL_LOGIN_MAX_FAILS = 20;             // 全域 15 分鐘內錯誤超過 20 次啟動保護
export const SESSION_IDLE_MS = 30 * 60 * 1000;        // Session 閒置 30 分鐘過期
export const SESSION_ABS_MS = 12 * 60 * 60 * 1000;    // Session 絕對 12 小時過期
export const INVITE_TTL_MS = 10 * 60 * 1000;          // LINE 一次性邀請碼 10 分鐘有效
export const ORDER_TOKEN_TTL_MS = 72 * 60 * 60 * 1000;// 訂單查單簽章 72 小時有效
export const LINE_LINK_TTL_MS = 24 * 60 * 60 * 1000;  // LINE→網頁購物車簽章 24 小時有效

/** 僅信任 Cloudflare 注入的 CF-Connecting-IP，拒絕不可信的 X-Forwarded-For */
export function getClientIp(req) {
  const cf = req.headers.get('CF-Connecting-IP');
  if (cf) return cf.trim().slice(0, 64);
  return 'local';
}

// ---------- CSRF 同源檢查 ----------
export function verifySameOrigin(req) {
  const method = (req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const url = new URL(req.url);
  const origin = req.headers.get('Origin');
  if (origin && origin !== url.origin) return false;
  const sfs = req.headers.get('Sec-Fetch-Site');
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
  return true;
}

// ---------- 伺服器端隨機 Session（存於 D1 admin_sessions） ----------
export function extractSessionCookie(req) {
  const cookie = req.headers.get('Cookie') || '';
  const m = /(?:^|;\s*)admin_session=([a-f0-9]{64})/.exec(cookie);
  return m ? m[1] : '';
}

export async function createAdminSession(db, { ip = '', ua = '' } = {}, now = Date.now()) {
  const token = randomHex(32); // 64 hex chars (256 bits)
  const tokenHash = await sha256Hex(token);
  const expiresAt = now + SESSION_ABS_MS;
  await db.prepare(
    'INSERT INTO admin_sessions(token_hash,created_at,last_seen,expires_at,ip,ua) VALUES(?,?,?,?,?,?)'
  ).bind(tokenHash, now, now, expiresAt, String(ip).slice(0, 64), String(ua).slice(0, 160)).run();
  return { token, expiresAt };
}

export async function verifyAdminSession(db, token, now = Date.now()) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return false;
  const tokenHash = await sha256Hex(token);
  const row = await db.prepare('SELECT token_hash,last_seen,expires_at FROM admin_sessions WHERE token_hash=?')
    .bind(tokenHash).first();
  if (!row) return false;
  if (Number(row.expires_at) <= now || now - Number(row.last_seen) > SESSION_IDLE_MS) {
    await db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').bind(tokenHash).run();
    return false;
  }
  await db.prepare('UPDATE admin_sessions SET last_seen=? WHERE token_hash=?').bind(now, tokenHash).run();
  return true;
}

export async function revokeAdminSession(db, token) {
  if (!token) return;
  const tokenHash = await sha256Hex(token);
  await db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').bind(tokenHash).run();
}

export async function revokeAllAdminSessions(db, exceptToken = '') {
  if (exceptToken) {
    const keepHash = await sha256Hex(exceptToken);
    await db.prepare('DELETE FROM admin_sessions WHERE token_hash != ?').bind(keepHash).run();
  } else {
    await db.prepare('DELETE FROM admin_sessions').run();
  }
}

// ---------- LINE 管理員一次性邀請碼（10 分鐘有效、單次使用） ----------
const INVITE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 排除 0/O/1/I/L 避免肉眼混淆
export async function createLineInviteCode(db, createdBy = 'admin', now = Date.now()) {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < 6; i++) code += INVITE_ALPHABET[bytes[i] % INVITE_ALPHABET.length];
  const expiresAt = now + INVITE_TTL_MS;
  await db.prepare('DELETE FROM line_invite_codes WHERE expires_at <= ?').bind(now).run();
  await db.prepare(
    'INSERT OR REPLACE INTO line_invite_codes(code,created_by,expires_at,used_at,used_by) VALUES(?,?,?,NULL,NULL)'
  ).bind(code, String(createdBy).slice(0, 40), expiresAt).run();
  return { code, expiresAt, ttlMinutes: Math.round(INVITE_TTL_MS / 60_000) };
}

export async function consumeLineInviteCode(db, rawCode, lineId, now = Date.now()) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,12}$/.test(code)) return { ok: false, reason: 'invalid' };
  const row = await db.prepare('SELECT * FROM line_invite_codes WHERE code=?').bind(code).first();
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.used_at) return { ok: false, reason: 'used' };
  if (Number(row.expires_at) <= now) {
    await db.prepare('DELETE FROM line_invite_codes WHERE code=?').bind(code).run();
    return { ok: false, reason: 'expired' };
  }
  const res = await db.prepare(
    'UPDATE line_invite_codes SET used_at=?, used_by=? WHERE code=? AND used_at IS NULL AND expires_at > ?'
  ).bind(now, String(lineId).slice(0, 64), code, now).run();
  if (!res.meta?.changes) return { ok: false, reason: 'used' };
  return { ok: true, code };
}

// ---------- 防暴力破解鎖定（獨立 login_attempts 表 + 全域退避） ----------
export async function checkLoginLock(db, key, now = Date.now(), maxFails = LOGIN_MAX_FAILS) {
  const row = await db.prepare('SELECT fails,locked_until,updated_at FROM login_attempts WHERE k=?').bind(key).first();
  if (!row) return { locked: false, fails: 0, retryAfterSec: 0 };
  if (Number(row.locked_until) > now) {
    return { locked: true, fails: Number(row.fails) || maxFails, retryAfterSec: Math.max(1, Math.ceil((Number(row.locked_until) - now) / 1000)) };
  }
  if (now - Number(row.updated_at) > LOGIN_LOCK_MS) {
    await db.prepare('DELETE FROM login_attempts WHERE k=?').bind(key).run();
    return { locked: false, fails: 0, retryAfterSec: 0 };
  }
  return { locked: false, fails: Number(row.fails) || 0, retryAfterSec: 0 };
}

export async function recordLoginFail(db, key, now = Date.now(), maxFails = LOGIN_MAX_FAILS) {
  const st = await checkLoginLock(db, key, now, maxFails);
  const fails = st.fails + 1;
  const locked = fails >= maxFails;
  const lockedUntil = locked ? now + LOGIN_LOCK_MS : 0;
  await db.prepare(
    'INSERT OR REPLACE INTO login_attempts(k,fails,locked_until,updated_at) VALUES(?,?,?,?)'
  ).bind(key, fails, lockedUntil, now).run();
  return { fails, locked, retryAfterSec: locked ? Math.ceil(LOGIN_LOCK_MS / 1000) : 0 };
}

export async function clearLoginFail(db, key) {
  await db.prepare('DELETE FROM login_attempts WHERE k=?').bind(key).run();
}

// ---------- 原子化頻率限制（單一 UPSERT SQL，避免 read-modify-write 競態） ----------
export async function checkRateLimit(db, key, maxHits = 5, windowMs = 60_000, now = Date.now()) {
  const nextReset = now + windowMs;
  await db.prepare(
    `INSERT INTO rate_limits(k,count,reset_at) VALUES(?,1,?)
     ON CONFLICT(k) DO UPDATE SET
       count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
       reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END`
  ).bind(key, nextReset, now, now, nextReset).run();
  const row = await db.prepare('SELECT count,reset_at FROM rate_limits WHERE k=?').bind(key).first();
  const count = Number(row?.count || 1);
  const resetAt = Number(row?.reset_at || nextReset);
  if (count > maxHits) {
    return { allowed: false, count, retryAfterSec: Math.max(1, Math.ceil((resetAt - now) / 1000)) };
  }
  return { allowed: true, count, retryAfterSec: 0 };
}

// ---------- 時效性簽章（訂單查詢 Token / LINE→網頁連結簽章，統一使用 safeEq） ----------
export async function orderTrackToken(secret, orderId, issuedAt = Date.now()) {
  const ts = Math.floor(issuedAt / 1000).toString(36);
  const hex = await hmacHex(secret, `order_track:${Number(orderId)}:${ts}`);
  return `${ts}.${hex.slice(0, 32)}`;
}

export async function verifyOrderTrackToken(secret, orderId, token, now = Date.now()) {
  const raw = String(token || '');
  const parts = raw.split('.');
  if (parts.length !== 2) return false;
  const [tsStr, sig] = parts;
  const tsSec = parseInt(tsStr, 36);
  if (!Number.isFinite(tsSec) || tsSec <= 0) return false;
  const ageMs = now - tsSec * 1000;
  if (ageMs < -60_000 || ageMs > ORDER_TOKEN_TTL_MS) return false;
  const expected = (await hmacHex(secret, `order_track:${Number(orderId)}:${tsStr}`)).slice(0, 32);
  return safeEq(sig, expected);
}

/** LINE 連結到網頁點餐的時效性加密簽章（24 小時有效） */
export async function signLineUserLink(secret, lineId, issuedAt = Date.now()) {
  const ts = Math.floor(issuedAt / 1000).toString(36);
  const hex = await hmacHex(secret, `line_web:${String(lineId || '')}:${ts}`);
  return `${ts}.${hex.slice(0, 24)}`;
}

export async function verifyLineUserLink(secret, lineId, sig, now = Date.now()) {
  if (!lineId || !sig) return false;
  const parts = String(sig).split('.');
  if (parts.length !== 2) return false;
  const [tsStr, mac] = parts;
  const tsSec = parseInt(tsStr, 36);
  if (!Number.isFinite(tsSec) || tsSec <= 0) return false;
  const ageMs = now - tsSec * 1000;
  if (ageMs < -60_000 || ageMs > LINE_LINK_TTL_MS) return false;
  const expected = (await hmacHex(secret, `line_web:${String(lineId)}:${tsStr}`)).slice(0, 24);
  return safeEq(mac, expected);
}

// ---------- 上傳檔案 Magic Bytes 檢查 ----------
export function detectAllowedReceiptMime(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) return null;
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return null;
}

// ---------- 公開查單去識別化 ----------
export function sanitizePublicOrder(o) {
  if (!o) return null;
  return {
    id: o.id,
    status: o.status,
    pickup_at: o.pickup_at,
    subtotal: o.subtotal,
    discount: o.discount,
    total: o.total,
    items: (o.items || []).map(i => ({ name: i.name, price: i.price, qty: i.qty })),
    created_at: o.created_at,
    updated_at: o.updated_at
  };
}

// ---------- 稽核日誌與過期清理 ----------
export async function writeAuditLog(db, { actor = 'admin', action, target = '', detail = '', ip = '' }, now = Date.now()) {
  try {
    await db.prepare(
      'INSERT INTO audit_logs(actor,action,target,detail,ip,created_at) VALUES(?,?,?,?,?,?)'
    ).bind(
      String(actor).slice(0, 40),
      String(action).slice(0, 60),
      String(target).slice(0, 80),
      String(detail).slice(0, 300),
      String(ip).slice(0, 64),
      nowTW(now)
    ).run();
  } catch { /* 稽核寫入失敗不中斷主流程 */ }
}

export async function listAuditLogs(db, limit = 50) {
  return (await db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?').bind(limit).all()).results;
}

export async function cleanupExpiredSecurityRows(db, now = Date.now()) {
  await db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ? OR last_seen <= ?').bind(now, now - SESSION_IDLE_MS).run();
  await db.prepare('DELETE FROM line_invite_codes WHERE expires_at <= ?').bind(now).run();
  await db.prepare('DELETE FROM rate_limits WHERE reset_at <= ?').bind(now).run();
  await db.prepare('DELETE FROM login_attempts WHERE updated_at <= ? AND locked_until <= ?').bind(now - LOGIN_LOCK_MS, now).run();
  await db.prepare('DELETE FROM ctx WHERE exp IS NOT NULL AND exp <= ?').bind(now).run();
}

export function applySecurityHeaders(res, isHttps = false) {
  const h = new Headers(res.headers);
  for (const [k, v] of Object.entries(SEC_HEADERS)) {
    if (!h.has(k)) h.set(k, v);
  }
  if (isHttps && !h.has('Strict-Transport-Security')) {
    h.set('Strict-Transport-Security', HSTS_HEADER);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

// 共用小工具：日期（台灣時間）、金額格式、文字正規化、加密雜湊、安全標頭
export const WD = ['一', '二', '三', '四', '五', '六', '日'];
export const pad = n => String(n).padStart(2, '0');
export const N = n => Math.round(Number(n) || 0).toLocaleString('en-US');
export const mean = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
export const sum = (a, f = x => x) => a.reduce((s, x) => s + f(x), 0);

/** 可直接呈現給使用者的業務驗證錯誤（區隔未預期的內部錯誤） */
export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'AppError';
    this.status = status;
  }
}

/** 現在的台灣時間字串 "YYYY-MM-DD HH:MM:SS" */
export const nowTW = (now = Date.now()) => new Date(now + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
export const todayTW = now => nowTW(now).slice(0, 10);

const parseUTC = s => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
export const addDays = (s, n) => { const d = parseUTC(s); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const wdOf = s => (parseUTC(s).getUTCDay() + 6) % 7; // 週一 = 0
export const diffDays = (a, b) => Math.round((parseUTC(a) - parseUTC(b)) / 864e5);
export const monthEnd = ym => { const [y, m] = ym.split('-').map(Number); return `${ym}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`; };
export const addMonths = (ym, k) => { const [y, m] = ym.split('-').map(Number); const d = new Date(Date.UTC(y, m - 1 + k, 1)); return d.toISOString().slice(0, 7); };
export function* eachDay(from, to) { for (let d = from; d <= to; d = addDays(d, 1)) yield d; }
export const weekStart = d => addDays(d, -wdOf(d));

/** 全形數字/空白 → 半形，並壓縮空白 */
export function normalizeText(s) {
  return String(s ?? '')
    .replace(/[\uFF10-\uFF19]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, ' ')
    .replace(/[，,]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** "今天" "昨天" "12/05" "2026-12-05" → YYYY-MM-DD（無法解析回 null） */
export function parseDateToken(tok, today) {
  if (!tok) return null;
  if (tok === '今天' || tok === '今日') return today;
  if (tok === '昨天' || tok === '昨日') return addDays(today, -1);
  if (tok === '前天') return addDays(today, -2);
  if (tok === '明天' || tok === '明日') return addDays(today, 1);
  let m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(tok);
  if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = /^(\d{1,2})[-/](\d{1,2})$/.exec(tok);
  if (m) return `${today.slice(0, 4)}-${pad(m[1])}-${pad(m[2])}`;
  return null;
}

export const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'"
].join('; ');

export const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  'Content-Security-Policy': CSP_POLICY
};

export const HSTS_HEADER = 'max-age=31536000; includeSubDomains';

export const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
      ...SEC_HEADERS,
      ...headers
    }
  });

const enc = new TextEncoder();
const toHex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

export function randomHex(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return toHex(arr);
}

export async function sha256Hex(msg) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(msg)));
  return toHex(digest);
}

export async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return toHex(s);
}

export async function hmacB64(secret, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const s = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(s)));
}

/** 固定時間比較，避免時序攻擊 */
export function safeEq(a, b) {
  a = String(a ?? ''); b = String(b ?? '');
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export const clampInt = (v, lo, hi, dflt = lo) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

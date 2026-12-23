// 單一設定與密碼雜湊模組（移除所有硬編碼預設密碼與金鑰 fallback，缺值即 fail-fast）
import { AppError, randomHex, safeEq } from './util.js';
import { getSetting, setSetting } from './db.js';

export const MIN_ADMIN_PW_LEN = 8;
const PBKDF2_ITERATIONS = 100_000;
const enc = new TextEncoder();

export const isDemoMode = env => String(env?.DEMO_MODE || '').toLowerCase() === 'true';

const hexToBytes = hex => {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const bytesToHex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

/** 取得簽章用 SESSION_SECRET（嚴格要求環境變數，禁止回落硬編碼字串） */
export function requireSessionSecret(env) {
  const s = String(env?.SESSION_SECRET || '').trim();
  if (!s || s.length < 16) {
    throw new AppError('系統尚未正確設定 SESSION_SECRET（至少 16 碼隨機字串），請聯絡管理員設定環境變數', 503);
  }
  return s;
}

/** 使用 Web Crypto PBKDF2-SHA256 產生加鹽雜湊字串 */
export async function hashPassword(password, saltHex = randomHex(16), iterations = PBKDF2_ITERATIONS) {
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: hexToBytes(saltHex), iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return `pbkdf2$${iterations}$${saltHex}$${bytesToHex(bits)}`;
}

/** 驗證密碼是否符合 PBKDF2 雜湊 */
export async function verifyPasswordHash(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  const saltHex = parts[2];
  if (!Number.isInteger(iterations) || iterations < 10_000 || !/^[a-f0-9]{16,64}$/i.test(saltHex)) return false;
  const computed = await hashPassword(password, saltHex, iterations);
  return safeEq(computed, stored);
}

/**
 * 驗證管理員密碼：
 * 1. 優先比對 D1 `settings.admin_password_hash`（PBKDF2 加鹽雜湊）
 * 2. 若尚未升級，則比對舊版 `settings.admin_password` 或 `env.ADMIN_PASSWORD`（無硬編碼 1234 fallback）
 *    驗證成功後自動升級為 PBKDF2 雜湊並移除明文設定。
 */
export async function verifyAdminPassword(db, env, inputPassword) {
  const input = String(inputPassword || '');
  if (!input) return { ok: false, configured: true };

  const storedHash = await getSetting(db, 'admin_password_hash');
  if (storedHash) {
    const ok = await verifyPasswordHash(input, storedHash);
    return { ok, configured: true };
  }

  const legacyDbPw = await getSetting(db, 'admin_password');
  const envPw = String(env?.ADMIN_PASSWORD || '').trim();
  const fallbackPw = legacyDbPw || envPw;
  if (!fallbackPw) {
    return { ok: false, configured: false };
  }
  const ok = safeEq(input, fallbackPw);
  if (ok) {
    const hashed = await hashPassword(input);
    await setSetting(db, 'admin_password_hash', hashed);
    if (legacyDbPw) {
      await db.prepare('DELETE FROM settings WHERE k=?').bind('admin_password').run();
    }
  }
  return { ok, configured: true };
}

/** 設定新的管理員密碼（強制最低長度，存為 PBKDF2 雜湊並刪除任何明文紀錄） */
export async function setAdminPassword(db, newPassword) {
  const pw = String(newPassword || '').trim();
  if (pw.length < MIN_ADMIN_PW_LEN) {
    throw new AppError(`新密碼至少需要 ${MIN_ADMIN_PW_LEN} 碼`, 400);
  }
  const hashed = await hashPassword(pw);
  await setSetting(db, 'admin_password_hash', hashed);
  await db.prepare('DELETE FROM settings WHERE k=?').bind('admin_password').run();
  return true;
}

#!/usr/bin/env node
/**
 * 一鍵將本機 config.ini 內已填寫的金鑰加密同步至 Cloudflare Workers Secrets
 * 使用方式：node scripts/sync-secrets.mjs
 * 備註：透過 stdin 傳給 `npx wrangler secret bulk`，不在命令列或暫存檔留下明文金鑰。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadConfigIni } from './load-config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET_KEYS = [
  'ADMIN_PASSWORD',
  'SESSION_SECRET',
  'LINE_CHANNEL_SECRET',
  'LINE_CHANNEL_ACCESS_TOKEN',
  'AZURE_DOC_ENDPOINT',
  'AZURE_DOC_KEY',
  'AZURE_SPEECH_REGION',
  'AZURE_SPEECH_KEY',
  'AZURE_LANG_ENDPOINT',
  'AZURE_LANG_KEY',
  'GEMINI_API_KEY'
];

const cfg = loadConfigIni(ROOT);
if (!cfg.found) {
  console.error('❌ 找不到 config.ini，請先複製 config.ini.example 為 config.ini 並填入資料。');
  process.exit(1);
}

const payload = {};
for (const k of SECRET_KEYS) {
  const v = String(cfg.values[k] || '').trim();
  if (v) payload[k] = v;
}

const keys = Object.keys(payload);
if (!keys.length) {
  console.error('⚠️ config.ini 中尚未填寫任何金鑰，未執行同步。');
  process.exit(1);
}

console.log(`🔐 準備將以下 ${keys.length} 項設定安全同步至 Cloudflare Workers Secrets：`);
console.log('   ' + keys.join(', '));

const r = spawnSync('npx', ['wrangler', 'secret', 'bulk'], {
  cwd: ROOT,
  input: JSON.stringify(payload),
  stdio: ['pipe', 'inherit', 'inherit']
});

if (r.status !== 0) {
  console.error('❌ 同步失敗，請確認已執行過 `npx wrangler login` 且 wrangler.toml 已設定完成。');
  process.exit(r.status || 1);
}
console.log('✅ 所有設定已加密同步至 Cloudflare Workers！接著執行 `npx wrangler deploy` 即可生效。');

#!/usr/bin/env node
/**
 * 安全打包腳本：輸出乾淨的專題交付壓縮檔，自動排除機密金鑰、本機資料庫、虛擬環境與大型暫存檔
 * 執行：npm run pack
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outFile = path.join(ROOT, '..', `snack-line-backoffice-release-${new Date().toISOString().slice(0, 10)}.tar.gz`);

const excludes = [
  'config.ini',
  '.env',
  '.env.*',
  '.dev.vars',
  '.venv',
  '.wrangler',
  '.DS_Store',
  '*/.DS_Store',
  'node_modules',
  'db/local.db',
  'db/*.db',
  'db/*.sqlite',
  '*.jpeg',
  '*.jpg',
  '*.log'
];

const args = ['-czf', outFile, ...excludes.flatMap(e => ['--exclude', e]), '-C', ROOT, '.'];
const r = spawnSync('tar', args, { stdio: 'inherit' });
if (r.status !== 0) {
  console.error('❌ 打包失敗');
  process.exit(r.status || 1);
}
console.log(`✅ 安全交付包已建立（已自動排除 config.ini / .venv / .wrangler / local.db / .DS_Store）：\n   ${outFile}`);

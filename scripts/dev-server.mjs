#!/usr/bin/env node
/**
 * 本機開發與專題展示伺服器（零外部套件！使用 Node 22+ 內建 node:sqlite 模擬 Cloudflare D1）
 * 啟動：node scripts/dev-server.mjs   （預設 http://127.0.0.1:8787）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';
import { loadConfigIni } from './load-config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const INI = loadConfigIni(ROOT);
const cfg = (k, dflt = '') => process.env[k] || INI.values[k] || dflt;
const DB_FILE = process.env.DB_FILE || path.join(ROOT, 'db', 'local.db');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

if (!fs.existsSync(DB_FILE)) {
  console.error('找不到 db/local.db，請先執行：node scripts/seed.mjs');
  process.exit(1);
}

const sqlite = new DatabaseSync(DB_FILE);

/** 將 node:sqlite 包裝成與 Cloudflare D1 完全一致的 async API */
export function createD1Adapter(db) {
  return {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async all() {
          const rows = db.prepare(sql).all(...args).map(r => ({ ...r }));
          return { results: rows, success: true };
        },
        async first() {
          const row = db.prepare(sql).get(...args);
          return row ? { ...row } : null;
        },
        async run() {
          const info = db.prepare(sql).run(...args);
          return { success: true, meta: { last_row_id: Number(info.lastInsertRowid || 0), changes: info.changes } };
        }
      };
      return stmt;
    }
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

const devSessionSecret = cfg('SESSION_SECRET') || crypto.randomBytes(24).toString('hex');
const env = {
  DB: createD1Adapter(sqlite),
  SHOP_NAME: cfg('SHOP_NAME', '台式小吃店'),
  DEMO_MODE: cfg('DEMO_MODE', 'true'),
  ADMIN_PASSWORD: cfg('ADMIN_PASSWORD'),
  SESSION_SECRET: devSessionSecret,
  GEMINI_API_KEY: cfg('GEMINI_API_KEY'),
  LINE_CHANNEL_SECRET: cfg('LINE_CHANNEL_SECRET'),
  LINE_CHANNEL_ACCESS_TOKEN: cfg('LINE_CHANNEL_ACCESS_TOKEN'),
  AZURE_DOC_ENDPOINT: cfg('AZURE_DOC_ENDPOINT'),
  AZURE_DOC_KEY: cfg('AZURE_DOC_KEY'),
  AZURE_SPEECH_REGION: cfg('AZURE_SPEECH_REGION'),
  AZURE_SPEECH_KEY: cfg('AZURE_SPEECH_KEY'),
  AZURE_LANG_ENDPOINT: cfg('AZURE_LANG_ENDPOINT'),
  AZURE_LANG_KEY: cfg('AZURE_LANG_KEY'),
  ASSETS: {
    async fetch(req) {
      const u = new URL(req.url);
      let p = u.pathname === '/' ? '/index.html' : u.pathname;
      const fp = path.normalize(path.join(PUBLIC_DIR, p));
      if (!fp.startsWith(PUBLIC_DIR) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
        return new Response('Not Found', { status: 404 });
      }
      const ext = path.extname(fp);
      return new Response(fs.readFileSync(fp), {
        status: 200,
        headers: { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' }
      });
    }
  }
};

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const url = `http://${req.headers.host || `${HOST}:${PORT}`}${req.url}`;
    const webReq = new Request(url, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body
    });
    const webRes = await worker.fetch(webReq, env, { waitUntil(p) { Promise.resolve(p).catch(() => {}); } });
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers.entries()));
    const buf = Buffer.from(await webRes.arrayBuffer());
    res.end(buf);
  } catch (e) {
    console.error(e);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

server.listen(PORT, HOST, () => {
  const azCount = [
    env.AZURE_DOC_ENDPOINT && env.AZURE_DOC_KEY,
    env.AZURE_SPEECH_REGION && env.AZURE_SPEECH_KEY,
    env.AZURE_LANG_ENDPOINT && env.AZURE_LANG_KEY
  ].filter(Boolean).length;
  console.log(`🍽 台式小吃店 LINE 後台管理系統已啟動：`);
  console.log(`   • 客人外帶點餐與反饋： http://${HOST}:${PORT}/`);
  console.log(`   • 店家管理員後台：     http://${HOST}:${PORT}/admin.html`);
  console.log(`   • 設定檔狀態：         ${INI.found ? '已載入 config.ini' : '未找到 config.ini'}｜Azure F0 已啟用 ${azCount}/3`);
  if (!env.ADMIN_PASSWORD) {
    console.warn('   ⚠️ 尚未設定 ADMIN_PASSWORD：請在 config.ini 或環境變數設定至少 8 碼密碼後才能登入後台。');
  }
  if (!cfg('SESSION_SECRET')) {
    console.warn('   ℹ️ 本機開發模式已自動產生臨時 SESSION_SECRET（正式部署請設定 wrangler secret put SESSION_SECRET）。');
  }
});

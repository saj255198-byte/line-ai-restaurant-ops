// 零套件 INI 設定檔解析器：讀取專案根目錄的 config.ini（不印出任何機密值）
import fs from 'node:fs';
import path from 'node:path';

export function parseIniText(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';') || (line.startsWith('[') && line.endsWith(']'))) {
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    // 去除成對引號
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

export function loadConfigIni(rootDir) {
  const fp = path.join(rootDir, 'config.ini');
  if (!fs.existsSync(fp)) return { found: false, path: fp, values: {} };
  const values = parseIniText(fs.readFileSync(fp, 'utf8'));
  return { found: true, path: fp, values };
}

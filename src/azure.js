// Azure 3×F0 永久免費 AI 服務整合模組（零外部套件，純 Web Fetch，適用 Cloudflare Workers 與 Node 22+）
// 權限與防爆量架構：
// 1. Azure AI Document Intelligence (F0: 500 頁/月) → 僅限管理員白名單（LINE 拍照記帳 / 後台上傳收據）
// 2. Azure AI Speech (F0: 5 小時/月)                → 僅限管理員白名單（LINE 語音記帳 / 語音指令）
// 3. Azure AI Language (F0: 5,000 筆/月)            → 顧客反饋情緒分析與負評告警（每日上限 50 筆 + 自動本地降級）
import { todayTW } from './util.js';
import { getSetting, setSetting } from './db.js';
import { guessExpenseCategory } from './ai.js';

export const AZURE_LIMITS = {
  doc_monthly: 450,    // Azure F0 免費額度 500 頁/月，預留 50 頁安全緩衝
  speech_monthly: 240, // Azure F0 免費額度 5 小時/月，月限 240 則短語音
  lang_daily: 50       // Azure F0 免費額度 5,000 筆/月，日限 50 筆防止客人端刷爆
};

function cleanEndpoint(ep) {
  return String(ep || '').trim().replace(/\/+$/, '');
}

async function getQuotaCount(db, key) {
  return Number(await getSetting(db, key, '0')) || 0;
}

async function bumpQuota(db, key, limit) {
  const cur = await getQuotaCount(db, key);
  if (cur >= limit) return { allowed: false, used: cur, limit };
  await setSetting(db, key, String(cur + 1));
  return { allowed: true, used: cur + 1, limit };
}

/** 回傳 3 個 Azure F0 服務的即時連線狀態與配額使用量（供管理員後台顯示） */
export async function getAzureStatus(db, env, now = Date.now()) {
  const today = todayTW(now);
  const ym = today.slice(0, 7);
  const [docUsed, speechUsed, langUsed] = await Promise.all([
    getQuotaCount(db, `az_doc_${ym}`),
    getQuotaCount(db, `az_speech_${ym}`),
    getQuotaCount(db, `az_lang_${today}`)
  ]);
  return {
    isolation_policy: 'B端管理員白名單專用（Document Intelligence / Speech）；C端客人反饋採每日上限＋本地降級保護，客人點餐不消耗 Azure 配額',
    services: {
      document_intelligence: {
        name: 'Azure AI Document Intelligence (F0)',
        scope: '限管理員（LINE 拍照記帳 / 後台上傳收據）',
        configured: !!(cleanEndpoint(env?.AZURE_DOC_ENDPOINT) && env?.AZURE_DOC_KEY),
        used: docUsed,
        limit: AZURE_LIMITS.doc_monthly,
        period: ym
      },
      speech: {
        name: 'Azure AI Speech (F0)',
        scope: '限管理員（LINE 語音記帳 / 語音指令）',
        configured: !!(env?.AZURE_SPEECH_REGION && env?.AZURE_SPEECH_KEY),
        used: speechUsed,
        limit: AZURE_LIMITS.speech_monthly,
        period: ym
      },
      language: {
        name: 'Azure AI Language (F0)',
        scope: '顧客反饋情緒分析＋負評即時告警（超過日上限自動本地降級）',
        configured: !!(cleanEndpoint(env?.AZURE_LANG_ENDPOINT) && env?.AZURE_LANG_KEY),
        used: langUsed,
        limit: AZURE_LIMITS.lang_daily,
        period: today
      }
    }
  };
}

// =========================================================================
// 1. Azure AI Document Intelligence (F0) — 收據／進貨單拍照辨識（限管理員）
// =========================================================================
export async function analyzeReceiptWithAzure(imageBytes, contentType, db, env, now = Date.now()) {
  const ep = cleanEndpoint(env?.AZURE_DOC_ENDPOINT);
  const key = String(env?.AZURE_DOC_KEY || '').trim();
  if (!ep || !key) {
    return { ok: false, configured: false, error: '尚未設定 AZURE_DOC_ENDPOINT / AZURE_DOC_KEY（F0 免費層）' };
  }
  const ym = todayTW(now).slice(0, 7);
  const q = await bumpQuota(db, `az_doc_${ym}`, AZURE_LIMITS.doc_monthly);
  if (!q.allowed) {
    return { ok: false, configured: true, throttled: true, error: `本月拍照記帳安全上限已達 ${q.limit} 頁（保護 F0 免費額度）` };
  }

  const analyzeUrl = `${ep}/documentintelligence/documentModels/prebuilt-receipt:analyze?api-version=2024-11-30`;
  const postRes = await fetch(analyzeUrl, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Content-Type': contentType || 'image/jpeg'
    },
    body: imageBytes
  });
  if (postRes.status === 429) {
    return { ok: false, configured: true, throttled: true, error: 'Azure Document Intelligence F0 已達限流上限，請稍後再試' };
  }
  if (!postRes.ok) {
    return { ok: false, configured: true, error: `Azure 收據辨識呼叫失敗 (HTTP ${postRes.status})` };
  }

  const opLoc = postRes.headers.get('operation-location') || postRes.headers.get('Operation-Location');
  if (!opLoc) return { ok: false, configured: true, error: 'Azure 未回傳 Operation-Location 輪詢網址' };

  // 輪詢結果（最多 12 次 × 1 秒）
  let result = null;
  for (let i = 0; i < 12; i++) {
    await new Promise(r => setTimeout(r, 900));
    const pollRes = await fetch(opLoc, { headers: { 'Ocp-Apim-Subscription-Key': key } });
    if (!pollRes.ok) continue;
    const j = await pollRes.json();
    if (j.status === 'succeeded') { result = j.analyzeResult; break; }
    if (j.status === 'failed') return { ok: false, configured: true, error: 'Azure 收據解析失敗，請重拍較清晰的照片' };
  }
  if (!result) return { ok: false, configured: true, error: 'Azure 收據解析逾時，請稍後重試' };

  return parseReceiptAnalyzeResult(result, todayTW(now));
}

/** 將 Azure Document Intelligence prebuilt-receipt JSON 轉換為小吃店細項支出結構 */
export function parseReceiptAnalyzeResult(analyzeResult, fallbackDate) {
  const doc = analyzeResult?.documents?.[0];
  const f = doc?.fields || {};
  const merchant = f.MerchantName?.valueString || f.MerchantName?.content || '';
  const txDate = f.TransactionDate?.valueDate || fallbackDate;
  const totalVal = Number(f.Total?.valueCurrency?.amount ?? f.Total?.valueNumber ?? 0);
  const rawItems = Array.isArray(f.Items?.valueArray) ? f.Items.valueArray : [];

  const expenses = [];
  for (const it of rawItems) {
    const obj = it.valueObject || {};
    const desc = (obj.Description?.valueString || obj.Description?.content || '').trim();
    const amt = Math.round(Number(obj.TotalPrice?.valueCurrency?.amount ?? obj.TotalPrice?.valueNumber ?? obj.Price?.valueCurrency?.amount ?? 0));
    if (desc && amt > 0) {
      const descCat = guessExpenseCategory(desc);
      expenses.push({
        date: txDate,
        category: descCat !== '其他' ? descCat : guessExpenseCategory(merchant),
        item: desc.slice(0, 40),
        amount: amt,
        vendor: merchant.slice(0, 30)
      });
    }
  }
  // 若明細沒抓到但有總金額，整張收據記為一筆支出
  if (!expenses.length && totalVal > 0) {
    const label = merchant ? `${merchant} 採購` : '收據採購';
    expenses.push({
      date: txDate,
      category: guessExpenseCategory(label + ' ' + (analyzeResult?.content || '')),
      item: label.slice(0, 40),
      amount: Math.round(totalVal),
      vendor: merchant.slice(0, 30)
    });
  }
  if (!expenses.length) {
    return { ok: false, configured: true, error: '無法從照片中辨識出明確金額，請確認收據清晰且完整入鏡' };
  }
  return {
    ok: true,
    configured: true,
    engine: 'azure-doc-f0',
    merchant,
    date: txDate,
    total: Math.round(totalVal || expenses.reduce((s, e) => s + e.amount, 0)),
    expenses
  };
}

// =========================================================================
// 2. Azure AI Speech (F0) — 繁體中文語音轉文字（限管理員）
// =========================================================================
export async function transcribeAudioWithAzure(audioBytes, contentType, db, env, now = Date.now()) {
  const region = String(env?.AZURE_SPEECH_REGION || '').trim();
  const key = String(env?.AZURE_SPEECH_KEY || '').trim();
  if (!region || !key) {
    return { ok: false, configured: false, error: '尚未設定 AZURE_SPEECH_REGION / AZURE_SPEECH_KEY（F0 免費層）' };
  }
  const ym = todayTW(now).slice(0, 7);
  const q = await bumpQuota(db, `az_speech_${ym}`, AZURE_LIMITS.speech_monthly);
  if (!q.allowed) {
    return { ok: false, configured: true, throttled: true, error: `本月語音辨識安全上限已達 ${q.limit} 次（保護 F0 免費額度）` };
  }

  const url = `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=zh-TW&format=simple`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Content-Type': contentType || 'audio/wav; codecs=audio/pcm; samplerate=16000',
      Accept: 'application/json'
    },
    body: audioBytes
  });
  if (res.status === 429) {
    return { ok: false, configured: true, throttled: true, error: 'Azure Speech F0 已達限流上限，請稍後再試' };
  }
  if (!res.ok) {
    return { ok: false, configured: true, error: `Azure 語音辨識失敗 (HTTP ${res.status})，若為 LINE m4a 音檔請改用文字或 WAV/OGG 格式` };
  }
  const j = await res.json().catch(() => ({}));
  const text = String(j.DisplayText || '').trim();
  if (!text) return { ok: false, configured: true, error: '未能辨識出語音內容，請靠近麥克風再說一次' };
  return { ok: true, configured: true, engine: 'azure-speech-f0', text };
}

// =========================================================================
// 3. Azure AI Language (F0) — 顧客反饋情緒分析 + 關鍵詞擷取（日上限＋本地降級）
// =========================================================================
const POS_WORDS = ['好吃', '美味', '讚', '推', '推薦', '親切', '入味', 'Q彈', '便宜', '划算', '乾淨', '快', '香', '滿足', '滿意', '會再來', '回訪', '棒', '貼心', '新鮮'];
const NEG_WORDS = ['太鹹', '太淡', '太油', '油膩', '冷掉', '涼掉', '等太久', '太慢', '態度差', '口氣差', '太貴', '難吃', '不新鮮', '臭酸', '衛生', '頭髮', '漏給', '忘記', '送錯', '做錯', '失望', '雷', '踩雷', '太少', '縮水'];

/** 本地離線情緒與關鍵詞分析（0 成本、0 延遲，供未設金鑰或超過日上限時自動降級） */
export function analyzeSentimentLocal(text, rating = 5) {
  const s = String(text || '');
  const posHits = POS_WORDS.filter(w => s.includes(w));
  const negHits = NEG_WORDS.filter(w => s.includes(w));
  const keywords = [...new Set([...negHits, ...posHits])].slice(0, 5);

  let sentiment = 'neutral';
  if (Number(rating) <= 2 || (negHits.length > 0 && negHits.length >= posHits.length)) {
    sentiment = 'negative';
  } else if (Number(rating) >= 4 || posHits.length > negHits.length) {
    sentiment = 'positive';
  }
  return { sentiment, keywords, engine: 'local-fallback' };
}

export async function analyzeFeedbackSentiment(text, rating, db, env, now = Date.now()) {
  const ep = cleanEndpoint(env?.AZURE_LANG_ENDPOINT);
  const key = String(env?.AZURE_LANG_KEY || '').trim();
  const local = analyzeSentimentLocal(text, rating);

  if (!ep || !key) return local;

  const today = todayTW(now);
  const q = await bumpQuota(db, `az_lang_${today}`, AZURE_LIMITS.lang_daily);
  if (!q.allowed) return { ...local, engine: 'local-quota-guard' };

  try {
    const apiUrl = `${ep}/language/:analyze-text?api-version=2023-04-01`;
    const headers = { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': 'application/json' };
    const docBody = { documents: [{ id: '1', language: 'zh-hant', text: String(text || '').slice(0, 500) }] };

    const [sRes, kRes] = await Promise.all([
      fetch(apiUrl, { method: 'POST', headers, body: JSON.stringify({ kind: 'SentimentAnalysis', analysisInput: docBody }) }),
      fetch(apiUrl, { method: 'POST', headers, body: JSON.stringify({ kind: 'KeyPhraseExtraction', analysisInput: docBody }) })
    ]);
    if (!sRes.ok) return local;

    const sJson = await sRes.json();
    const doc = sJson?.results?.documents?.[0];
    let sentiment = doc?.sentiment || local.sentiment;
    if (sentiment === 'mixed') sentiment = Number(rating) <= 2 ? 'negative' : 'neutral';
    // 若顧客只給 1~2 顆星，強制視為負評確保告警不漏接
    if (Number(rating) <= 2) sentiment = 'negative';

    let keywords = local.keywords;
    if (kRes.ok) {
      const kJson = await kRes.json();
      const kp = kJson?.results?.documents?.[0]?.keyPhrases;
      if (Array.isArray(kp) && kp.length) keywords = kp.slice(0, 5);
    }
    return { sentiment, keywords, engine: 'azure-language-f0' };
  } catch {
    return local;
  }
}

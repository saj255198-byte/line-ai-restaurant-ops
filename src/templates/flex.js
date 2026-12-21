// 集中化 LINE Flex Message 元件與共用卡片模板（純函式，便於測試與跨模組共用）
import { N, WD } from '../util.js';

export const kv = (k, v, color = '#1f2937', bold = false) => ({
  type: 'box', layout: 'horizontal', margin: 'sm',
  contents: [
    { type: 'text', text: k, size: 'sm', color: '#6b7280', flex: 4 },
    { type: 'text', text: String(v), size: bold ? 'md' : 'sm', color, weight: bold ? 'bold' : 'regular', align: 'end', flex: 6, wrap: true }
  ]
});

export const sep = () => ({ type: 'separator', margin: 'md', color: '#f3f4f6' });

export const btnMsg = (label, text, style = 'secondary', color) => ({
  type: 'button', style, height: 'sm', ...(color ? { color } : {}),
  action: { type: 'message', label: label.slice(0, 20), text }
});

export const btnUri = (label, uri, style = 'primary', color = '#2563eb') => ({
  type: 'button', style, height: 'sm', color,
  action: { type: 'uri', label: label.slice(0, 20), uri }
});

export const rowBtns = (...btns) => ({ type: 'box', layout: 'horizontal', spacing: 'sm', contents: btns });

export function sanitizeFlex(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(sanitizeFlex).filter(Boolean);
  if (node.type === 'text' && (!node.text || !String(node.text).trim())) {
    return { ...node, text: ' ' };
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = sanitizeFlex(v);
  return out;
}

export function card(alt, title, sub, body, footer = [], headerColor = '#8B1E24') {
  const b = {
    type: 'bubble',
    header: {
      type: 'box', layout: 'vertical', backgroundColor: headerColor, paddingAll: '14px',
      contents: [
        { type: 'text', text: String(title || '通知'), color: '#ffffff', weight: 'bold', size: 'lg', wrap: true },
        ...(sub ? [{ type: 'text', text: String(sub), color: '#fde68a', size: 'xs', margin: 'xs', wrap: true }] : [])
      ]
    },
    body: { type: 'box', layout: 'vertical', spacing: 'xs', paddingAll: '14px', contents: body }
  };
  if (footer.length) b.footer = { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: footer };
  return { type: 'flex', altText: String(alt || title || '訊息').slice(0, 400), contents: sanitizeFlex(b) };
}

export const staffQuick = () => ({
  items: [
    { type: 'action', action: { type: 'message', label: '📊 本月統計', text: '本月' } },
    { type: 'action', action: { type: 'message', label: '📦 待處理訂單', text: '訂單' } },
    { type: 'action', action: { type: 'message', label: '🔮 7天預測', text: '預測' } },
    { type: 'action', action: { type: 'message', label: '🥬 今日備料', text: '備料' } },
    { type: 'action', action: { type: 'message', label: '🍜 改菜單說明', text: '改菜單' } },
    { type: 'action', action: { type: 'message', label: '📋 老闆選單', text: '選單' } },
    { type: 'action', action: { type: 'message', label: '🙋 切換客人模式', text: '切換客人' } }
  ]
});

export const custQuick = () => ({
  items: [
    { type: 'action', action: { type: 'message', label: '⚡ 快速點餐', text: '點餐' } },
    { type: 'action', action: { type: 'message', label: '🛒 購物車', text: '購物車' } },
    { type: 'action', action: { type: 'message', label: '📦 我的訂單', text: '我的訂單' } },
    { type: 'action', action: { type: 'message', label: '🎁 滿額優惠', text: '優惠' } },
    { type: 'action', action: { type: 'message', label: '💬 意見反饋', text: '反饋' } },
    { type: 'action', action: { type: 'message', label: '🔐 開通管理員', text: '切換管理員' } }
  ]
});

/** 推播給店家的「新外帶申請（待確認收單）」卡片 */
export function newOrderOwnerCard(order) {
  const itemsTxt = (order.items || []).map(i => `${i.name} ×${i.qty}`).join('、');
  return card(
    `🔔 新外帶申請 #${order.id}（待確認收單）`,
    `🔔 新外帶申請 #${order.id}`,
    `待店家確認收單｜取餐：${order.pickup_at}`,
    [
      kv('顧客', `${order.name} ${order.phone || ''}`.trim()),
      kv('餐點', itemsTxt),
      kv('預計現場付款', `$${N(order.total)}`, '#16a34a', true),
      ...(order.note ? [kv('備註', order.note, '#b45309')] : []),
      { type: 'text', text: '請決定是否收單（客人正等待確認中）：', size: 'xs', color: '#b45309', margin: 'sm' }
    ],
    [rowBtns(
      btnMsg(`✅ 確認收單 #${order.id}`, `接單 ${order.id}`, 'primary', '#16a34a'),
      btnMsg(`❌ 婉拒 #${order.id}`, `婉拒 ${order.id}`, 'secondary')
    )],
    '#D97706'
  );
}

/** 推播給客人的「已送出申請（待店家確認）」憑證卡片 */
export function orderReceiptCard(order) {
  const itemsTxt = (order.items || []).map(i => `${i.name} ×${i.qty}`).join('、');
  return card(
    `⏳ 已送出外帶申請 #${order.id}（待店家確認）`,
    `⏳ 已送出點餐申請 #${order.id}`,
    `狀態：待店家確認收單｜預計 ${order.pickup_at}`,
    [
      kv('餐點', itemsTxt),
      ...(order.discount ? [kv('滿額折抵', `-$${N(order.discount)}`, '#8B1E24')] : []),
      kv('預計現場付款', `$${N(order.total)}`, '#16a34a', true),
      { type: 'text', text: '⏳ 餐廳確認接單後會立即通知您，店家接單前可隨時取消。', size: 'xs', color: '#6b7280', wrap: true, margin: 'sm' }
    ],
    [rowBtns(
      btnMsg('📦 查詢進度', '我的訂單', 'primary', '#8B1E24'),
      btnMsg(`❌ 取消 #${order.id}`, `取消訂單 ${order.id}`)
    )],
    '#D97706'
  );
}

/** 訂單狀態變更通知客人卡片 */
export function orderStatusCard(o) {
  const msgMap = {
    製作中: `✅ 店家已確認收單！您的外帶訂單 #${o.id} 開始製作中，預計 ${o.pickup_at} 取餐。`,
    可取餐: `🔔 您的外帶餐點 #${o.id} 已經做好囉！請至店面取餐並現場付款 $${N(o.total)}。`,
    已完成: `✅ 感謝光臨！訂單 #${o.id} 已完成，已為您累積會員點數。`,
    已婉拒: `🙏 很抱歉！店內目前忙碌或部分食材不足，訂單 #${o.id} 暫無法接單，歡迎改天再光臨。`,
    已取消: `❌ 您的訂單 #${o.id} 已取消，如有疑問請洽店家。`
  };
  const hColor = o.status === '可取餐' ? '#16a34a' : (o.status === '已婉拒' || o.status === '已取消' ? '#b91c1c' : '#2563eb');
  return card(
    `訂單 #${o.id} ${o.status}`,
    `🔔 訂單狀態更新：${o.status}`,
    `訂單編號 #${o.id}`,
    [
      { type: 'text', text: msgMap[o.status] || `訂單狀態已更新為：${o.status}`, size: 'sm', wrap: true, color: '#374151' },
      kv('總金額（現場付款）', `$${N(o.total)}`, '#16a34a', true)
    ],
    [btnMsg('📦 查看我的訂單', '我的訂單')],
    hColor
  );
}

/** 行銷活動推播卡片（附退訂提示，符合 LINE 政策） */
export function campaignBroadcastCard(camp, origin = '') {
  const fold = (100 - camp.value) % 10 === 0 ? (100 - camp.value) / 10 : (100 - camp.value);
  const footer = [btnMsg('🍜 立即點餐', '點餐', 'primary', '#8B1E24')];
  if (origin) footer.push(btnUri('🌐 開啟網頁點餐', `${origin}/`));
  return card(
    `🎁 ${camp.title}`,
    `🎁 ${camp.title}`,
    `滿 $${N(camp.min_amount)} 自動打 ${fold} 折`,
    [
      { type: 'text', text: camp.description || '外帶預訂達門檻即自動折抵，歡迎提前下單！', size: 'sm', wrap: true, color: '#374151' },
      { type: 'text', text: '🔕 若不想再收到優惠通知，請回覆「退訂推播」。', size: 'xxs', color: '#9ca3af', wrap: true, margin: 'md' }
    ],
    footer,
    '#8B1E24'
  );
}

/** 店家自訂公告/問候推播卡片（附退訂提示） */
export function customBroadcastCard({ title, body, shop, includeOrderBtn = true }) {
  const footer = includeOrderBtn ? [btnMsg('🍜 立即看菜單點餐', '點餐', 'primary', '#8B1E24')] : [];
  return card(
    `📢 ${title}`,
    title,
    `${shop}｜店家最新消息`,
    [
      { type: 'text', text: body, size: 'sm', color: '#1f2937', wrap: true },
      { type: 'text', text: '🔕 若不想再收到優惠通知，請回覆「退訂推播」。', size: 'xxs', color: '#9ca3af', wrap: true, margin: 'md' }
    ],
    footer,
    '#8B1E24'
  );
}

/** 顧客負評即時告警卡片 */
export function negativeFeedbackCard(fb, origin = '') {
  const engLabel = fb.ai_engine === 'azure-language-f0' ? 'Azure AI Language (F0)' : '本地情緒偵測（降級模式）';
  return card(
    '🚨 顧客負評即時告警',
    '🚨 顧客負評即時告警',
    `${fb.customer_name}｜${'★'.repeat(fb.rating)}${'☆'.repeat(5 - fb.rating)}｜來源：${fb.source === 'line' ? 'LINE' : '網頁'}`,
    [
      { type: 'text', text: `留言內容：「${fb.comment}」`, size: 'sm', color: '#1f2937', wrap: true },
      ...(fb.keywords ? [kv('AI 關鍵詞', fb.keywords, '#b91c1c', true)] : []),
      kv('偵測引擎', engLabel, '#6b7280')
    ],
    origin ? [btnUri('💬 前往後台處理反饋', `${origin}/admin.html?tab=marketing`, 'primary', '#b91c1c')] : [],
    '#b91c1c'
  );
}

/** 晚間記帳提醒卡片 */
export function dailyReminderCard(today, wdIdx) {
  return card(
    '🔔 晚間記帳提醒',
    '🔔 晚間記帳提醒',
    `${today}（週${WD[wdIdx]}）尚未登錄今日營業收入`,
    [
      { type: 'text', text: '忙碌一天辛苦了！直接回覆「內用 14000」或「買豬肉 3200、青菜 800」即可完成細項記帳。', size: 'sm', wrap: true }
    ],
    [rowBtns(btnMsg('🏖 今天公休', '公休'), btnMsg('📋 老闆選單', '選單', 'primary', '#ea580c'))]
  );
}

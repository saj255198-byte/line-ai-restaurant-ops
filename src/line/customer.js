// LINE 客人端互動處理（口語多品項點餐、常客速點、購物車雙向同步、查單/取消、意見反饋、退訂推播）
import { N, todayTW, nowTW, sum } from '../util.js';
import {
  getMenu, findMenuItem, createOrder, updateOrderStatus,
  upsertCustomer, calcBestDiscount, addFeedback,
  multicastLineMessage, getSetting
} from '../db.js';
import { parseCustomerOrderLocal, parseCustomerWithAI } from '../ai.js';
import { analyzeFeedbackSentiment } from '../azure.js';
import { requireSessionSecret } from '../config.js';
import { signLineUserLink } from '../security.js';
import {
  card, kv, sep, btnMsg, btnUri, rowBtns,
  newOrderOwnerCard, orderReceiptCard, negativeFeedbackCard
} from '../templates/flex.js';

async function webOrderUrl(origin, userId, env, now = Date.now()) {
  const sec = requireSessionSecret(env);
  const ls = await signLineUserLink(sec, userId, now);
  return `${origin}/?lu=${encodeURIComponent(userId)}&ls=${encodeURIComponent(ls)}`;
}

async function getCustomerFavorites(db, customerId) {
  const favRows = (await db.prepare(
    `SELECT oi.name, SUM(oi.qty) AS total_qty, COUNT(DISTINCT oi.order_id) AS times
     FROM order_items oi JOIN orders o ON o.id = oi.order_id
     WHERE o.customer_id=? AND o.status NOT IN ('已取消','已婉拒')
     GROUP BY oi.name ORDER BY total_qty DESC, times DESC LIMIT 4`
  ).bind(customerId).all()).results;
  const lastOrder = await db.prepare(
    `SELECT id FROM orders WHERE customer_id=? AND status NOT IN ('已取消','已婉拒') ORDER BY id DESC LIMIT 1`
  ).bind(customerId).first();
  let lastItems = [];
  if (lastOrder) {
    lastItems = (await db.prepare('SELECT name, price, qty FROM order_items WHERE order_id=?').bind(lastOrder.id).all()).results;
  }
  const cleanName = s => String(s || '').replace(/\s*\[[^\]]*\]/g, '').trim();
  return {
    favorites: favRows.map(r => ({ name: cleanName(r.name), total_qty: Number(r.total_qty) || 1, times: Number(r.times) || 1 })),
    lastItems: lastItems.map(r => ({ name: cleanName(r.name), price: Number(r.price) || 0, qty: Number(r.qty) || 1 }))
  };
}

async function getCart(db, lineId) {
  const r = await db.prepare('SELECT data FROM carts WHERE line_id=?').bind(lineId).first();
  if (!r) return { items: [], coupon: '', pickup: '' };
  try { return JSON.parse(r.data); } catch { return { items: [], coupon: '', pickup: '' }; }
}
async function saveCart(db, lineId, cart, now) {
  await db.prepare('INSERT OR REPLACE INTO carts(line_id,data,updated_at) VALUES(?,?,?)')
    .bind(lineId, JSON.stringify(cart), nowTW(now)).run();
}

export async function notifyNegativeFeedback(db, env, fb, origin = '', now = Date.now()) {
  const staffs = (await db.prepare("SELECT line_id FROM staff WHERE status='active' AND notify=1").all()).results;
  if (!staffs.length) return 0;
  const msg = negativeFeedbackCard(fb, origin);
  return multicastLineMessage(db, env, staffs.map(s => s.line_id), msg, 'negative_feedback', now);
}

export async function handleCustomer(t, userId, db, env, origin, now) {
  const shop = await getSetting(db, 'shop_name', '台式小吃店');
  const hours = await getSetting(db, 'business_hours', '11:00 - 20:30（每週一公休）');
  const today = todayTW(now);
  const cust = await upsertCustomer(db, { line_id: userId, name: userId === 'U_CUST_DEMO' ? '王小明' : 'LINE 顧客' }, now);

  // 1. 營業時間 / 公休詢問
  if (/(?:幾點開|幾點關|營業|有開嗎|公休|禮拜幾休|星期幾休|幾點休息|開門|打烊)/.test(t)) {
    return card(`🕒 ${shop} 營業時間`, '🕒 營業時間與公休', shop, [
      kv('營業時間', hours, '#8B1E24', true),
      kv('取餐方式', '線上／LINE 預訂外帶，現場取餐付款')
    ], [rowBtns(btnMsg('🍜 看菜單點餐', '點餐', 'primary', '#8B1E24'), btnMsg('✦ 招牌推薦', '推薦'))]);
  }

  // 2. 付款方式詢問
  if (/(?:怎麼付|付款|刷卡|line\s*pay|街口|轉帳|行動支付|現金|線上付)/i.test(t)) {
    return card('💵 付款方式說明', '💵 外帶取餐付款方式', '免預先綁定任何支付工具', [
      { type: 'text', text: '本店外帶預訂無須線上刷卡或綁定支付，送出預訂後於約定時間到店取餐、現場現金付款即可！', size: 'sm', color: '#374151', wrap: true }
    ], [rowBtns(btnMsg('🍜 立即點餐', '點餐', 'primary', '#8B1E24'), btnMsg('🎁 看滿額折扣', '優惠'))]);
  }

  // 3. 主廚推薦 / 招牌詢問
  if (/^(?:推薦|招牌|必吃|有什麼好吃|好吃的|人氣|精選|點什麼好).*$/.test(t) || /(?:推薦什麼|什麼好吃|有什麼招牌)/.test(t)) {
    const { items } = await getMenu(db, { onlyActive: true });
    const rec = items.filter(x => x.featured && !x.sold_out).slice(0, 8);
    const priceTxt = it => it.variants?.length ? it.variants.map(v => `${v.label}$${v.price}`).join('/') : `$${it.price}`;
    return card('✦ 主廚精選推薦', `✦ ${shop}｜主廚招牌推薦`, '第一次來推薦點這些人氣品項',
      rec.map(it => kv(it.name, priceTxt(it), '#8B1E24', true)),
      [
        rowBtns(btnMsg('➕ 乾意麵 ×1', '乾意麵1'), btnMsg('➕ 滷肉飯 ×1', '滷肉飯1')),
        rowBtns(btnMsg('🍜 看全部菜單', '點餐', 'primary', '#8B1E24'), btnUri('🌐 網頁精緻點餐', await webOrderUrl(origin, userId, env, now), 'primary', '#1C1917'))
      ]
    );
  }

  // 3.5 常客「一鍵再點上次那套 / 照舊」
  if (/^(?:再點上次|跟上次一樣|照舊|再來一套|再點一次)$/.test(t)) {
    const { lastItems } = await getCustomerFavorites(db, cust.id);
    if (!lastItems.length) return handleCustomer('點餐', userId, db, env, origin, now);
    const cart = await getCart(db, userId);
    const added = [], soldOut = [];
    for (const it of lastItems) {
      const d = await findMenuItem(db, it.name);
      if (!d || !d.active) continue;
      if (d.sold_out) { soldOut.push(d.name); continue; }
      const f = { item_id: d.id, name: d.displayName, variant: d.chosenVariant?.label || '', price: d.unitPrice, qty: it.qty, note: '' };
      const ex = cart.items.find(x => x.item_id === f.item_id && x.name === f.name && !x.note);
      if (ex) ex.qty += f.qty; else cart.items.push(f);
      added.push(`${f.name} ×${f.qty}`);
    }
    if (added.length) await saveCart(db, userId, cart, now);
    const sub = sum(cart.items, x => x.price * x.qty);
    const cp = await calcBestDiscount(db, sub, today);
    const tot = Math.max(0, sub - cp.discount);
    if (!added.length) return { type: 'text', text: `抱歉！上次點的品項今日已售完（${soldOut.join('、')}），請點下方看招牌推薦。` };
    return card('⚡ 已加入上次點餐組合', '⚡ 已照舊加入購物車！', `共 ${sum(cart.items, x => x.qty)} 份｜預估 $${N(tot)}`, [
      ...added.map(a => ({ type: 'text', text: `• ${a}`, size: 'sm', color: '#1f2937', wrap: true })),
      ...(soldOut.length ? [{ type: 'text', text: `⚠️ 今日售完略過：${soldOut.join('、')}`, size: 'xs', color: '#b45309', wrap: true }] : []),
      sep(),
      ...(cp.discount ? [kv('自動滿額折抵', `-$${N(cp.discount)}`, '#8B1E24')] : []),
      kv('目前購物車總計', `$${N(tot)}`, '#16a34a', true)
    ], [
      btnMsg('✅ 送出申請（15分鐘後取）', '送出訂單 15分鐘後', 'primary', '#16a34a'),
      rowBtns(btnMsg('🛒 查看購物車', '購物車'), btnUri('🌐 網頁微調／加點', await webOrderUrl(origin, userId, env, now), 'primary', '#1C1917'))
    ], '#16a34a');
  }

  // 4. 快速點餐（常客 vs 新客）
  if (/^(?:選單|菜單|價目表|點餐|快速點餐|點菜|我要點餐|我要外帶|開始點餐|買飯|外帶|有賣什麼|賣什麼|menu|hi|hello|哈囉|你好|安安|在嗎)$/i.test(t)) {
    const webUrl = await webOrderUrl(origin, userId, env, now);
    const { favorites, lastItems } = await getCustomerFavorites(db, cust.id);
    if (favorites.length) {
      const lastTxt = lastItems.map(x => `${x.name}×${x.qty}`).join('、');
      const favBtns = favorites.slice(0, 2).map(f => btnMsg(`➕ ${f.name.slice(0, 12)}`, `${f.name} 1`));
      return card(`⭐ ${cust.name} 常點速點`, '⭐ 歡迎回來！您的常點速點', `${hours}｜會員點數 ${cust.points} 點`, [
        { type: 'text', text: '您最常點的私房愛菜（點按鈕 1 秒加入購物車）：', size: 'xs', color: '#6b7280', wrap: true },
        ...favorites.map(f => kv(f.name, `累計點過 ${f.total_qty} 份`, '#8B1E24', true)),
        ...(lastTxt ? [sep(), { type: 'text', text: `上次點餐：${lastTxt}`, size: 'xs', color: '#4b5563', wrap: true }] : [])
      ], [
        ...(lastItems.length ? [btnMsg('⚡ 一鍵再點上次那套', '再點上次', 'primary', '#16a34a')] : []),
        ...(favBtns.length === 2 ? [rowBtns(favBtns[0], favBtns[1])] : favBtns),
        rowBtns(btnMsg('🛒 查看購物車', '購物車', 'primary', '#8B1E24'), btnUri('🌐 完整網頁菜單', webUrl, 'primary', '#1C1917'))
      ]);
    }
    const { items } = await getMenu(db, { onlyActive: true });
    const rec = items.filter(x => x.featured && !x.sold_out).slice(0, 6);
    const priceTxt = it => it.variants?.length ? it.variants.map(v => `${v.label}$${v.price}`).join('/') : `$${it.price}`;
    const quickBtns = rec.slice(0, 4).map(it => btnMsg(`➕ ${it.name.slice(0, 11)} ×1`, `${it.name}1`));
    const btnRows = [];
    for (let i = 0; i < quickBtns.length; i += 2) {
      btnRows.push(quickBtns[i + 1] ? rowBtns(quickBtns[i], quickBtns[i + 1]) : quickBtns[i]);
    }
    return card(`✦ ${shop} 招牌速點`, `✦ ${shop}｜招牌推薦速點`, `${hours}｜免預付・現場取餐付款`, [
      { type: 'text', text: '首次光臨推薦點這些招牌菜（點按鈕 1 秒加入，或直接打菜名）：', size: 'xs', color: '#6b7280', wrap: true },
      ...rec.map(it => kv(it.name, priceTxt(it), '#8B1E24', true))
    ], [
      ...btnRows,
      rowBtns(btnMsg('🛒 查看購物車', '購物車', 'primary', '#8B1E24'), btnUri('🌐 完整網頁菜單(56道)', webUrl, 'primary', '#1C1917'))
    ]);
  }

  // 5. 意見反饋
  if (/^(?:反饋|意見|意見反饋|評價|給評價|建議|投訴)$/.test(t)) {
    return card('💬 顧客意見反饋', '💬 歡迎給予我們建議', '您的每一份回饋都是我們進步的動力', [
      { type: 'text', text: '請直接回覆「意見 您的建議內容」\n例如：意見 乾意麵很香很好吃！', size: 'sm', color: '#374151', wrap: true }
    ], [
      btnUri('💬 到網頁填寫星等評分', `${origin}/feedback.html`, 'primary', '#8B1E24'),
      btnMsg('🍜 返回看菜單', '點餐')
    ]);
  }
  let m = /^(?:意見|反饋|建議|反映|評價|回饋|我想反映)\s*[:：]?\s*(.+)$/.exec(t);
  if (m && m[1].length >= 2) {
    const ai = await analyzeFeedbackSentiment(m[1], 3, db, env, now);
    const fb = await addFeedback(db, {
      customer_name: cust.name, phone: cust.phone || '', rating: ai.sentiment === 'negative' ? 2 : (ai.sentiment === 'positive' ? 5 : 4),
      comment: m[1], sentiment: ai.sentiment, keywords: ai.keywords, ai_engine: ai.engine, source: 'line'
    }, now);
    if (fb.sentiment === 'negative') await notifyNegativeFeedback(db, env, fb, origin, now);
    return card('🙏 感謝您的反饋', '🙏 感謝您的寶貴意見！', '我們已收到並轉交店長', [
      { type: 'text', text: `您的留言：${m[1]}`, size: 'sm', color: '#374151', wrap: true }
    ], [btnMsg('🍜 返回主選單', '點餐')], '#16a34a');
  }

  // 6. 分類菜單
  m = /^(?:看菜單|看)\s*(.+)$/.exec(t);
  if (m) {
    const cat = m[1].trim();
    const { categories, items } = await getMenu(db, { onlyActive: true });
    const matchCat = categories.find(c => c === cat || c.includes(cat));
    if (matchCat) {
      const list = items.filter(x => x.category === matchCat);
      const top = list.slice(0, 10);
      const priceTxt = it => it.sold_out ? '今日售完' : (it.variants.length ? it.variants.map(v => `${v.label}$${v.price}`).join(' / ') : `$${it.price}`);
      const body = top.map(it => kv(it.name, priceTxt(it), it.sold_out ? '#9ca3af' : '#8B1E24', !it.sold_out));
      const btns = top.filter(it => !it.sold_out).slice(0, 3).map(it => btnMsg(`➕ ${it.name} ×1`, `${it.name}1`));
      btns.push(rowBtns(btnMsg('🛒 查看購物車', '購物車', 'primary', '#8B1E24'), btnMsg('📋 看其他分類', '點餐')));
      btns.push(btnUri('🌐 網頁選大小份', await webOrderUrl(origin, userId, env, now), 'primary', '#1C1917'));
      return card(`🍜 ${matchCat}`, `🍜 ${matchCat}`, '直接打菜名與數量即可點餐，例：乾意麵大1 豆乾1', body, btns);
    }
  }

  // 7. 清空購物車 / 移除單項
  if (/^(?:清空購物車|清除購物車|清空|全部不要|重來|重新點|算了不點了)$/.test(t)) {
    await saveCart(db, userId, { items: [], coupon: '', pickup: '' }, now);
    return { type: 'text', text: '🗑 購物車已清空，想重選時隨時傳「點餐」或直接打菜名即可。' };
  }
  m = /^(?:不要|取消|刪掉|刪除|移除|退掉)\s*(.+?)(?:了)?$/.exec(t);
  if (m) {
    const cart = await getCart(db, userId);
    if (cart.items.length) {
      const kw = m[1].replace(/乾/g, '干').replace(/魯/g, '滷').trim();
      const before = cart.items.length;
      cart.items = cart.items.filter(x => !x.name.replace(/乾/g, '干').includes(kw));
      if (cart.items.length < before) {
        await saveCart(db, userId, cart, now);
        return card('🗑 已移除餐點', `🗑 已從購物車移除「${m[1]}」`, `剩餘 ${sum(cart.items, x => x.qty)} 份餐點`, [
          { type: 'text', text: cart.items.length ? cart.items.map(x => `• ${x.name} ×${x.qty}`).join('\n') : '購物車目前已空。', size: 'sm', wrap: true }
        ], [rowBtns(btnMsg('🛒 查看購物車', '購物車', 'primary', '#8B1E24'), btnMsg('🍜 繼續點餐', '點餐'))]);
      }
    }
  }

  // 8. 查看購物車
  if (/^(?:購物車|看購物車|點了什麼|目前點了什麼|多少錢)$/.test(t)) {
    const cart = await getCart(db, userId);
    if (!cart.items.length) {
      return card('🛒 購物車是空的', '🛒 您的購物車目前是空的', '快來挑選想吃的台式小吃吧！', [
        { type: 'text', text: '可直接打「乾意麵1、豆乾1」點餐，或打開網頁菜單瀏覽。', size: 'sm', color: '#6b7280', wrap: true }
      ], [rowBtns(btnMsg('🍜 看菜單', '點餐', 'primary', '#8B1E24'), btnUri('🌐 網頁點餐', await webOrderUrl(origin, userId, env, now)))]);
    }
    const sub = sum(cart.items, x => x.price * x.qty);
    const cp = await calcBestDiscount(db, sub, today);
    const tot = Math.max(0, sub - cp.discount);
    return card('🛒 外帶購物車', '🛒 外帶預訂購物車', '免線上支付，到店取餐現場付款', [
      ...cart.items.map(x => kv(`${x.name}${x.note ? `(${x.note})` : ''} ×${x.qty}`, `$${N(x.price * x.qty)}`)),
      sep(),
      kv('小計', `$${N(sub)}`),
      ...(cp.discount ? [kv(`滿額優惠（${cp.coupon.title}）`, `-$${N(cp.discount)}`, '#8B1E24')] : []),
      kv('現場應付總額', `$${N(tot)}`, '#16a34a', true)
    ], [
      btnMsg('✅ 送出預訂（15分鐘後取）', '送出訂單 15分鐘後', 'primary', '#16a34a'),
      rowBtns(btnMsg('🍜 繼續加點', '點餐', 'primary', '#8B1E24'), btnMsg('🕒 30分鐘後取', '送出訂單 30分鐘後')),
      btnMsg('🗑 清空購物車', '清空購物車')
    ]);
  }

  // 9. 送出訂單
  const isSubmit = /^(?:送出訂單|送出|下單|結帳|好了|就這樣|確認|確定|幫我做|可以了)(?:\s+(.+))?$/.exec(t)
    || /^(\d{1,2}[:：]\d{2}|\d{1,2}點半?|\d{1,2}分鐘後|半小時後)\s*(?:拿|取|取餐|去拿|自取)?$/.exec(t);
  if (isSubmit) {
    const cart = await getCart(db, userId);
    if (!cart.items.length) return { type: 'text', text: '購物車目前是空的喔！請先輸入想吃的餐點（例：乾意麵1、豆乾1）或傳「點餐」看菜單。' };
    try {
      const timeRaw = (isSubmit[1] || '15分鐘後').trim();
      const pickup = `${today} ${timeRaw}`;
      const order = await createOrder(db, {
        line_id: userId, name: cust.name, phone: cust.phone || '', source: 'line',
        pickup_at: pickup, items: cart.items, note: ''
      }, now);
      await saveCart(db, userId, { items: [], coupon: '', pickup: '' }, now);

      const staffs = (await db.prepare("SELECT line_id FROM staff WHERE status='active' AND notify=1").all()).results;
      await multicastLineMessage(db, env, staffs.map(s => s.line_id), newOrderOwnerCard(order), 'new_order', now);
      return orderReceiptCard(order);
    } catch (e) {
      return { type: 'text', text: `❌ 下單失敗：${e.message}` };
    }
  }

  // 9.5 客人自行取消訂單
  const mCustCancel = /^(?:取消訂單|取消預訂|取消點餐|我要取消)(?:\s*#?(\d+))?$/.exec(t);
  if (mCustCancel) {
    const reqId = mCustCancel[1] ? Number(mCustCancel[1]) : 0;
    const target = reqId
      ? await db.prepare('SELECT * FROM orders WHERE id=? AND customer_id=?').bind(reqId, cust.id).first()
      : await db.prepare("SELECT * FROM orders WHERE customer_id=? AND status IN ('待店家確認','新訂單') ORDER BY id DESC LIMIT 1").bind(cust.id).first();
    if (!target) return { type: 'text', text: '目前沒有可取消的待確認訂單喔！（若訂單已開始製作，請直接聯繫店家）' };
    if (!['待店家確認', '新訂單'].includes(target.status)) {
      return { type: 'text', text: `訂單 #${target.id} 目前已進入「${target.status}」，無法線上取消，請直接聯繫店家協助！` };
    }
    await updateOrderStatus(db, target.id, '已取消', now);
    const staffs = (await db.prepare("SELECT line_id FROM staff WHERE status='active' AND notify=1").all()).results;
    await multicastLineMessage(
      db, env, staffs.map(s => s.line_id),
      { type: 'text', text: `❌ 顧客已自行取消外帶申請 #${target.id}（${target.name}｜$${N(target.total)}），無須製作。` },
      'order_cancel', now
    );
    return card(`❌ 已取消訂單 #${target.id}`, `❌ 已取消外帶申請 #${target.id}`, '已同步通知店家無須製作', [
      { type: 'text', text: '若想重新挑選其他料理，隨時可以再點餐喔！', size: 'sm', color: '#4b5563', wrap: true }
    ], [btnMsg('🍜 重新點餐', '點餐', 'primary', '#8B1E24')], '#78716c');
  }

  // 10. 查單與點數
  if (/(?:我的訂單|查訂單|查單|好了嗎|好了沒|做好了沒|做完了沒|還要多久|進度|點數|會員)/.test(t)) {
    const orders = (await db.prepare('SELECT * FROM orders WHERE customer_id=? ORDER BY id DESC LIMIT 3').bind(cust.id).all()).results;
    const body = [kv('目前累積點數', `${cust.points} 點`, '#8B1E24', true), sep()];
    if (!orders.length) body.push({ type: 'text', text: '您還沒有外帶預訂紀錄喔！', size: 'sm', color: '#6b7280' });
    else orders.forEach(o => body.push(kv(`#${o.id}（${o.status}）`, `$${N(o.total)}｜${o.pickup_at}`)));
    const cancelable = orders.find(o => o.status === '待店家確認' || o.status === '新訂單');
    const footer = [rowBtns(btnMsg('🍜 再點一單', '點餐', 'primary', '#8B1E24'), btnMsg('💬 意見反饋', '反饋'))];
    if (cancelable) footer.unshift(btnMsg(`❌ 取消待確認單 #${cancelable.id}`, `取消訂單 ${cancelable.id}`));
    return card('📦 我的訂單與點數', `📦 ${cust.name} 的訂單`, `會員點數：${cust.points} 點`, body, footer);
  }

  // 11. 問優惠 / 退訂推播
  if (/(?:優惠|打折|折扣|活動|滿額|折價|便宜)/.test(t)) {
    const camps = (await db.prepare('SELECT * FROM campaigns WHERE active=1 ORDER BY min_amount ASC').all()).results;
    if (!camps.length) return { type: 'text', text: '目前沒有進行中的滿額折扣活動。' };
    const body = camps.flatMap(c => {
      const fold = (100 - c.value) % 10 === 0 ? (100 - c.value) / 10 : (100 - c.value);
      return [
        kv(c.title, `滿$${N(c.min_amount)} 打${fold}折`, '#8B1E24', true),
        { type: 'text', text: c.description || '結帳達門檻自動享折扣！', size: 'xs', color: '#6b7280', wrap: true }
      ];
    });
    return card('🎁 滿額打折優惠', '🎁 本店滿額優惠方案', '外帶預訂達門檻系統自動折抵，免輸優惠碼', body, [
      rowBtns(btnMsg('🍜 立即點餐', '點餐', 'primary', '#8B1E24'), btnUri('🌐 網頁點餐', await webOrderUrl(origin, userId, env, now)))
    ]);
  }
  if (/(?:退訂推播|取消推播|不要通知|關閉通知)/.test(t)) {
    await db.prepare('UPDATE customers SET subscribed=0 WHERE id=?').bind(cust.id).run();
    return { type: 'text', text: '🔕 已關閉優惠推播（訂單取餐通知不受影響）。若想重新開啟請傳「開啟推播」。' };
  }
  if (/(?:開啟推播|訂閱推播|開啟通知)/.test(t)) {
    await db.prepare('UPDATE customers SET subscribed=1 WHERE id=?').bind(cust.id).run();
    return { type: 'text', text: '🔔 已重新開啟優惠活動通知！' };
  }

  // 12. 高容錯自然口語多品項點餐
  const { items: allMenu } = await getMenu(db, { onlyActive: true });
  let { found, soldOut } = parseCustomerOrderLocal(t, allMenu);
  if (!found.length && !soldOut.length) {
    const aiRes = await parseCustomerWithAI(t, allMenu, env);
    if (aiRes?.intent === 'hours') return handleCustomer('營業時間', userId, db, env, origin, now);
    if (aiRes?.intent === 'feedback' && aiRes.comment) return handleCustomer(`意見 ${aiRes.comment}`, userId, db, env, origin, now);
    if (aiRes?.intent === 'order' && Array.isArray(aiRes.items)) {
      for (const it of aiRes.items) {
        const d = await findMenuItem(db, it.variant ? `${it.name}(${it.variant})` : it.name);
        if (d && d.active && !d.sold_out) found.push({ item_id: d.id, name: d.displayName, variant: d.chosenVariant?.label || '', price: d.unitPrice, qty: Math.max(1, +it.qty || 1), note: it.note || '' });
      }
    }
  }

  if (found.length || soldOut.length) {
    const cart = await getCart(db, userId);
    const addedTxt = [];
    for (const f of found) {
      const ex = cart.items.find(x => x.item_id === f.item_id && x.name === f.name && (x.note || '') === (f.note || ''));
      if (ex) ex.qty += f.qty; else cart.items.push(f);
      addedTxt.push(`${f.name}${f.note ? ` [${f.note}]` : ''} ×${f.qty} ($${N(f.price * f.qty)})`);
    }
    if (found.length) await saveCart(db, userId, cart, now);
    const sub = sum(cart.items, x => x.price * x.qty);
    const cp = await calcBestDiscount(db, sub, today);
    const tot = Math.max(0, sub - cp.discount);
    if (!found.length) return { type: 'text', text: `抱歉！「${soldOut.join('、')}」今日已售完，請傳「點餐」或「推薦」改選其他料理。` };
    return card(`🛒 已加入 ${found.length} 項餐點`, '🛒 已加入購物車', `共 ${sum(cart.items, x => x.qty)} 份｜預估應付 $${N(tot)}`, [
      ...addedTxt.map(a => ({ type: 'text', text: `• ${a}`, size: 'sm', color: '#1f2937', wrap: true })),
      ...(soldOut.length ? [{ type: 'text', text: `⚠️ 今日售完未加入：${soldOut.join('、')}`, size: 'xs', color: '#b45309', wrap: true }] : []),
      sep(),
      ...(cp.discount ? [kv('自動滿額折抵', `-$${N(cp.discount)}`, '#8B1E24')] : []),
      kv('目前購物車總計', `$${N(tot)}`, '#16a34a', true)
    ], [
      btnMsg('✅ 就這樣，15分鐘後取餐', '送出訂單 15分鐘後', 'primary', '#16a34a'),
      rowBtns(btnMsg('🍜 繼續加點', '點餐'), btnMsg('🛒 查看購物車', '購物車'))
    ], '#16a34a');
  }

  // 指令之外的統一通用引導卡片
  const curCart = await getCart(db, userId);
  const webUrl = await webOrderUrl(origin, userId, env, now);
  if (curCart.items.length) {
    const cnt = sum(curCart.items, x => x.qty);
    const sub = sum(curCart.items, x => x.price * x.qty);
    return card('您好，還需要點什麼嗎？', '您好！還需要加點什麼嗎？😊', `購物車已有 ${cnt} 份餐點（小計 $${N(sub)}）`, [
      { type: 'text', text: '您可以直接輸入想加點的菜名（例：豆乾1、燙大陸妹1），或直接送出訂單：', size: 'xs', color: '#4b5563', wrap: true }
    ], [
      btnMsg('✅ 就這樣，15分鐘後取餐', '送出訂單 15分鐘後', 'primary', '#16a34a'),
      rowBtns(btnMsg('🛒 查看購物車', '購物車'), btnMsg('🍜 繼續看菜單', '點餐'))
    ], '#8B1E24');
  }
  const activeOrder = await db.prepare(
    "SELECT id,status FROM orders WHERE customer_id=? AND status IN ('待店家確認','新訂單','製作中','可取餐') ORDER BY id DESC LIMIT 1"
  ).bind(cust.id).first();
  if (activeOrder) {
    return card('您好，還需要點什麼嗎？', '您好！還需要加點什麼嗎？😊', `您有一筆外帶單 #${activeOrder.id}（${activeOrder.status}）`, [
      { type: 'text', text: '如需加點請直接打菜名（例：乾意麵1），或點下方按鈕查看訂單進度：', size: 'xs', color: '#4b5563', wrap: true }
    ], [
      rowBtns(btnMsg('📦 查看訂單進度', '我的訂單', 'primary', '#8B1E24'), btnMsg('🍜 再加點一單', '點餐')),
      btnUri('🌐 開啟網頁精緻菜單', webUrl, 'secondary')
    ], '#8B1E24');
  }
  return card('您好，今天想吃什麼？', '您好！今天想吃什麼呢？😊', `${shop}｜現點現煮・外帶免排隊`, [
    { type: 'text', text: '直接輸入餐點與數量即可點餐（例：乾意麵1、豆乾1），或點下方按鈕挑選：', size: 'xs', color: '#4b5563', wrap: true }
  ], [
    rowBtns(btnMsg('🍜 看菜單點餐', '點餐', 'primary', '#8B1E24'), btnMsg('✦ 招牌推薦', '推薦')),
    btnUri('🌐 開啟網頁精緻菜單', webUrl, 'primary', '#1C1917')
  ], '#8B1E24');
}

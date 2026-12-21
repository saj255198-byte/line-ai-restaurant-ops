// LINE 店家管理員端指令處理（記帳、備料、菜單、訂單、統計、行銷群發）
import { WD, N, todayTW, nowTW, addDays, sum } from '../util.js';
import {
  addIncome, addExpense, setClosedDay, getLedgerByDate, getAnalytics,
  getMenu, upsertMenuItem, findMenuItem, listOrders,
  updateOrderStatus, pushLineMessage, multicastLineMessage, getSetting, bumpVersion
} from '../db.js';
import { parseMerchantWithAI } from '../ai.js';
import { getMlPrepForecast } from '../ml.js';
import { writeAuditLog } from '../security.js';
import {
  card, kv, sep, btnMsg, btnUri, rowBtns,
  orderStatusCard, campaignBroadcastCard
} from '../templates/flex.js';

export async function handleStaff(t, staff, db, env, origin, now) {
  const today = todayTW(now);
  const shop = await getSetting(db, 'shop_name', '台式小吃店');

  if (/^(選單|菜單選單|menu|說明|幫助|help|\?|？)$/i.test(t)) {
    return card('👨‍🍳 店家 LINE 後台', `👨‍🍳 ${shop}｜管理員後台`, `登入身分：${staff.name}`, [
      { type: 'text', text: '直接用自然口語下指令（支援 AI 解析）：', size: 'sm', weight: 'bold', color: '#374151' },
      { type: 'text', text: '• 細項記帳：「買豬肉 3200、青菜 1200」\n• 記收入：「內用 14000」或「外送 UE 28000」\n• 改菜單：「乾意麵(小) 改 55」「鯊魚醃 售完」\n• 控訂單：「接單 1」「可取餐 1」「完成 1」', size: 'xs', color: '#6b7280', wrap: true }
    ], [
      rowBtns(btnMsg('📊 本月統計', '本月', 'primary', '#8B1E24'), btnMsg('📦 待處理訂單', '訂單', 'primary', '#8B1E24')),
      rowBtns(btnMsg('🔮 7天預測', '預測'), btnMsg('📣 行銷推播', '行銷')),
      rowBtns(btnMsg('🍜 改菜單範例', '改菜單'), btnUri('🌐 開啟管理員後台', `${origin}/admin.html`, 'primary', '#1C1917'))
    ]);
  }

  if (t === '改菜單') {
    const { items } = await getMenu(db);
    const sold = items.filter(x => x.sold_out).map(x => x.name);
    return card('🍜 LINE 改菜單指令', '🍜 LINE 即時改菜單', `目前共 ${items.length} 道品項｜售完：${sold.length ? sold.join('、') : '無'}`, [
      { type: 'text', text: '直接輸入指令即可同步更新 LINE 與網頁點餐：', size: 'sm', weight: 'bold' },
      { type: 'text', text: '• 調價：「乾意麵(小) 改 55」\n• 售完：「滷大腸頭 售完」\n• 補貨：「鯊魚醃 補貨」\n• 新增：「新增菜品 小菜類 滷鴨蛋 20」\n• 下架：「素雞 下架」', size: 'xs', color: '#4b5563', wrap: true }
    ], [btnUri('🍜 到網頁管理全部菜單', `${origin}/admin.html?tab=menu`)]);
  }

  // ML 智慧備料預測
  if (/(?:今日|今天|明天|明日|看|查)?備料/.test(t)) {
    const isTmr = /(?:明天|明日)/.test(t);
    const dt = isTmr ? addDays(today, 1) : today;
    const evKey = /颱|菜價|大雨/.test(t) ? 'typhoon' : (/股|跌|景氣/.test(t) ? 'stock_drop' : (/選|造勢|活動/.test(t) ? 'election' : 'normal'));
    const ml = await getMlPrepForecast(db, { targetDate: dt, event: evKey }, now);
    const s = ml.selected;
    if (s.off) {
      return card(`🥬 ${s.date} 公休無須備料`, `🥬 智慧備料｜${s.date}（${s.wd_label}）`, '本日排定公休，無須採購食材', [
        { type: 'text', text: '今天排定公休！點下方按鈕可直接查看明天營業日的建議備料清單。', size: 'sm', color: '#6b7280', wrap: true }
      ], [btnMsg('🥬 看明天備料', '明天備料', 'primary', '#8B1E24')]);
    }
    const wTxt = `${s.weather.temp_c}°C｜降雨 ${s.weather.rain_prob}%`;
    const fmtGrp = g => s.ingredients.filter(x => x.group === g).map(x => `${x.item} ${x.qty}${x.unit}(約${x.est_servings}${x.serving_unit})`).join('、') || '無';
    const del = s.delivery || { share_pct: 18, est_commission: 0 };
    const body = [
      kv('天氣與節日', `${wTxt}${s.holiday.is_holiday ? `｜🎉 ${s.holiday.holiday_name}` : ''}`, '#2563eb'),
      kv('預估出餐營收', `$${N(s.predicted_revenue)}（${N(s.range_low)}~${N(s.range_high)}）`, '#16a34a', true),
      kv('預估外送占比／抽成', `${del.share_pct}%｜抽成約 -$${N(del.est_commission)}`, '#b45309'),
      { type: 'text', text: s.carryover?.note || '依標準量補貨', size: 'xs', color: '#4b5563', wrap: true },
      ...(s.veg_price_alert ? [{ type: 'text', text: '⚠️ 菜價波動警示：葉菜已自動控量 -25%，豆芽菜 +15% 替代', size: 'xs', color: '#b91c1c', weight: 'bold', wrap: true }] : []),
      sep(),
      { type: 'text', text: `🥩 黑白切／肉品：\n${fmtGrp('黑白切／肉品')}`, size: 'xs', color: '#1f2937', wrap: true },
      { type: 'text', text: `🥬 當日青菜：\n${fmtGrp('當日青菜')}`, size: 'xs', color: '#166534', wrap: true, margin: 'sm' },
      { type: 'text', text: `🍜 麵食（20顆/包）：\n${fmtGrp('麵食（20顆/包）')}`, size: 'xs', color: '#8B1E24', wrap: true, margin: 'sm' }
    ];
    return card(`🥬 ${s.date} 智慧備料參考`, `🥬 ML 智慧備料｜${s.date.slice(5)} ${s.wd_label}`, `情境：${ml.event.label}｜模擬歷史資料推估`, body, [
      rowBtns(btnMsg('🥬 看明天備料', '明天備料', 'primary', '#8B1E24'), btnMsg('🌀 颱風菜價控量', '備料 颱風')),
      btnUri('📝 開啟細項記帳對照', `${origin}/admin.html`, 'primary', '#1C1917')
    ], '#166534');
  }

  // 待處理訂單看板
  if (/^(訂單|待處理訂單|查訂單)$/.test(t)) {
    const all = await listOrders(db, { limit: 20 });
    const active = all.filter(o => ['待店家確認', '新訂單', '製作中', '可取餐'].includes(o.status));
    if (!active.length) {
      return card('📦 目前沒有待處理訂單', '📦 外帶訂單看板', '目前沒有未完成的外帶預訂', [
        { type: 'text', text: '有新客人下單時會自動推播通知你！', size: 'sm', color: '#6b7280' }
      ], [btnUri('📦 開啟網頁訂單看板', `${origin}/admin.html?tab=orders`)]);
    }
    const o = active[0];
    const itemsTxt = o.items.map(i => `${i.name} ×${i.qty}`).join('、');
    const isPending = o.status === '待店家確認' || o.status === '新訂單';
    const nextBtn = isPending
      ? btnMsg(`✅ 確認收單 #${o.id}`, `接單 ${o.id}`, 'primary', '#16a34a')
      : o.status === '製作中'
        ? btnMsg(`🔔 通知可取餐 #${o.id}`, `可取餐 ${o.id}`, 'primary', '#16a34a')
        : btnMsg(`✅ 完成取餐 #${o.id}`, `完成 ${o.id}`, 'primary', '#2563eb');
    const rejectBtn = isPending
      ? btnMsg(`❌ 婉拒接單 #${o.id}`, `婉拒 ${o.id}`)
      : btnMsg(`❌ 取消 #${o.id}`, `取消訂單 ${o.id}`);
    const others = active.slice(1, 4).map(x => `• #${x.id} [${x.status}] ${x.name} $${N(x.total)}（${x.pickup_at}）`).join('\n');
    return card(`📦 訂單 #${o.id}`, `📦 待處理訂單（共 ${active.length} 筆）`, `最新：#${o.id}｜${o.status}｜取餐 ${o.pickup_at}`, [
      kv('訂購人', `${o.name} ${o.phone || ''}`),
      kv('餐點', itemsTxt),
      kv('應收金額', `$${N(o.total)}${o.discount ? `（已折 $${N(o.discount)}）` : ''}`, '#16a34a', true),
      ...(o.note ? [kv('備註', o.note, '#b45309')] : []),
      ...(others ? [sep(), { type: 'text', text: `其他待處理：\n${others}`, size: 'xs', color: '#6b7280', wrap: true }] : [])
    ], [
      rowBtns(nextBtn, rejectBtn),
      btnUri('📦 開啟完整訂單看板', `${origin}/admin.html?tab=orders`)
    ]);
  }

  // 本日統計
  if (/^(本日|今天|今日)(?:統計)?$/.test(t)) {
    const L = await getLedgerByDate(db, today);
    const inc = sum(L.incomes, r => r.amount), exp = sum(L.expenses, r => r.amount), prof = inc - exp;
    const expTxt = L.expenses.slice(0, 5).map(e => `• [${e.category}] ${e.item} $${N(e.amount)}`).join('\n') || '尚無支出明細';
    return card(`📊 ${today} 本日統計`, `📊 本日收支（${today}）`, L.closed ? '狀態：本日公休' : `收入 ${L.incomes.length} 筆｜支出 ${L.expenses.length} 筆`, [
      kv('本日總收入', `$${N(inc)}`, '#16a34a', true),
      kv('本日總支出', `$${N(exp)}`, '#dc2626', true),
      sep(),
      kv('本日毛利', `$${N(prof)}`, prof >= 0 ? '#16a34a' : '#dc2626', true),
      sep(),
      { type: 'text', text: `支出明細：\n${expTxt}`, size: 'xs', color: '#4b5563', wrap: true }
    ], [rowBtns(btnMsg('📈 本月統計', '本月'), btnUri('📊 看圖表', `${origin}/admin.html?tab=stats`))]);
  }

  // 本月 / 今年統計
  if (/^(本月|統計|今年)$/.test(t)) {
    const yr = today.slice(0, 4), ym = today.slice(0, 7);
    const an = await getAnalytics(db, { year: yr, now });
    const isMonth = t !== '今年';
    const curM = an.months.find(m => m.ym === ym) || { inc: 0, store: 0, deliv: 0, exp: 0, profit: 0, wd: 0, cats: {} };
    const inc = isMonth ? curM.inc : an.kpi.totInc;
    const exp = isMonth ? curM.exp : an.kpi.totExp;
    const prof = inc - exp;
    const rate = inc ? (100 * prof / inc).toFixed(1) + '%' : '-';
    const catEntries = isMonth
      ? Object.entries(curM.cats).map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount)
      : an.expenseBreakdown;
    const topCats = catEntries.slice(0, 4).map(c => `• ${c.category}：$${N(c.amount)}（${exp ? (100 * c.amount / exp).toFixed(0) : 0}%）`).join('\n') || '尚無支出';
    return card(`📊 ${isMonth ? ym : yr} 統計`, `📊 ${isMonth ? ym + ' 月' : yr + ' 年'} 營運報表`, `營業 ${isMonth ? curM.wd : an.kpi.totWd} 天`, [
      kv('總收入', `$${N(inc)}`, '#16a34a', true),
      kv('總支出', `$${N(exp)}`, '#dc2626', true),
      sep(),
      kv('毛利（毛利率）', `$${N(prof)}（${rate}）`, prof >= 0 ? '#16a34a' : '#dc2626', true),
      sep(),
      { type: 'text', text: `主要支出結構：\n${topCats}`, size: 'xs', color: '#4b5563', wrap: true }
    ], [
      rowBtns(btnMsg('🔮 7天預測', '預測'), btnMsg('📊 本日統計', '本日')),
      btnUri('📊 開啟支出結構與趨勢圖表', `${origin}/admin.html?tab=stats`, 'primary', '#2563eb')
    ]);
  }

  // 未來 7 天業績預測
  if (/^(預測|未來7天)$/.test(t)) {
    const an = await getAnalytics(db, { year: today.slice(0, 4), now });
    const rows = an.forecast7.map(d =>
      kv(`${d.date.slice(5)} 週${WD[d.wd]}`, d.off ? '公休' : `$${N(d.inc)}（${N(d.low)}~${N(d.high)}）`, d.off ? '#9ca3af' : '#1f2937')
    );
    const hot = an.topItems.slice(0, 3).map((x, i) => `${i + 1}. ${x.name}（${x.qty}份）`).join('、') || '尚無';
    return card('🔮 未來 7 天業績預測', '🔮 未來 7 天業績與備料參考', `熱門餐點：${hot}`, rows, [
      btnUri('🔮 到網頁看詳細分析與圖表', `${origin}/admin.html?tab=stats`, 'primary', '#7c3aed')
    ], '#7c3aed');
  }

  // 行銷推播列表與發送（改用 multicast 批次推播 + 寫入稽核）
  if (/^(行銷|行銷推播|優惠管理)$/.test(t)) {
    const camps = (await db.prepare('SELECT * FROM campaigns WHERE active=1 ORDER BY id DESC LIMIT 5').all()).results;
    const subCnt = (await db.prepare('SELECT COUNT(*) n FROM customers WHERE subscribed=1 AND blocked=0').first())?.n || 0;
    const body = camps.length
      ? camps.map(c => kv(`${c.title}`, c.code ? `碼 ${c.code}` : `滿$${N(c.min_amount)}`))
      : [{ type: 'text', text: '目前沒有進行中的活動', size: 'sm', color: '#6b7280' }];
    const btns = camps.slice(0, 2).map(c => btnMsg(`📣 推播「${c.title.slice(0, 10)}」`, `推播活動 ${c.id}`, 'primary', '#ea580c'));
    btns.push(btnUri('📣 到網頁新增/管理行銷活動', `${origin}/admin.html?tab=marketing`));
    return card('📣 行銷活動推播', '📣 行銷活動管理', `可推播訂閱顧客：${subCnt} 人`, body, btns, '#0891b2');
  }

  let m = /^推播活動\s+#?(\d+)$/.exec(t);
  if (m) {
    const camp = await db.prepare('SELECT * FROM campaigns WHERE id=?').bind(+m[1]).first();
    if (!camp) return { type: 'text', text: '找不到這個行銷活動。' };
    const targets = (await db.prepare('SELECT line_id FROM customers WHERE subscribed=1 AND blocked=0 AND line_id IS NOT NULL').all()).results;
    const promoMsg = campaignBroadcastCard(camp, origin);
    await multicastLineMessage(db, env, targets.map(c => c.line_id), promoMsg, 'marketing', now);
    await db.prepare('INSERT INTO broadcasts(campaign_id,segment,recipients,created_by,created_at) VALUES(?,?,?,?,?)')
      .bind(camp.id, 'subscribed', targets.length, staff.name, nowTW(now)).run();
    await writeAuditLog(db, { actor: `line:${staff.line_id}`, action: 'campaign_broadcast', target: `campaign#${camp.id}`, detail: `sent=${targets.length}` }, now);
    await bumpVersion(db);
    return card('📣 推播完成', '📣 行銷活動已推播！', `活動：${camp.title}`, [
      kv('已發送人數', `${targets.length} 位訂閱顧客`, '#16a34a', true),
      { type: 'text', text: '已排除退訂推播的客人，並於訊息附上退訂說明。', size: 'xs', color: '#6b7280', wrap: true }
    ], [btnUri('📣 查看行銷報表', `${origin}/admin.html?tab=marketing`)], '#16a34a');
  }

  // AI / 規則自然語言解析（細項記帳、改菜單、接單等）
  const parsed = await parseMerchantWithAI(t, today, env);
  if (parsed) {
    const tag = parsed.engine === 'gemini' ? '🧠 Gemini AI 解析' : '⚡ 智慧語意解析';
    if (parsed.intent === 'add_expenses') {
      const saved = [];
      for (const it of parsed.items) {
        await addExpense(db, { date: parsed.date || today, category: it.category, item: it.item, amount: it.amount, vendor: it.vendor || '', created_by: staff.name }, now);
        saved.push(it);
      }
      const tot = sum(saved, x => x.amount);
      return card('✅ 已記錄支出明細', `✅ 已記錄 ${saved.length} 筆支出`, `${parsed.date || today}｜${tag}`, [
        ...saved.map(x => kv(`[${x.category}] ${x.item}`, `$${N(x.amount)}`, '#dc2626', true)),
        sep(),
        kv('本次支出合計', `$${N(tot)}`, '#dc2626', true)
      ], [rowBtns(btnMsg('📊 看本日統計', '本日'), btnUri('📝 後台明細', `${origin}/admin.html`))], '#16a34a');
    }
    if (parsed.intent === 'add_income') {
      await addIncome(db, { date: parsed.date || today, channel: parsed.channel, amount: parsed.amount, note: parsed.note, created_by: staff.name }, now);
      return card('✅ 已記錄收入', `✅ 已記錄 ${parsed.channel} 收入`, `${parsed.date || today}｜${tag}`, [
        kv('收入管道', parsed.channel),
        kv('金額', `$${N(parsed.amount)}`, '#16a34a', true),
        ...(parsed.note ? [kv('備註', parsed.note)] : [])
      ], [rowBtns(btnMsg('📊 看本日統計', '本日'), btnMsg('📈 看本月統計', '本月'))], '#16a34a');
    }
    if (parsed.intent === 'quick_daily') {
      await addIncome(db, { date: parsed.date || today, channel: '現場', amount: parsed.income, note: parsed.note, created_by: staff.name }, now);
      if (parsed.expense > 0) await addExpense(db, { date: parsed.date || today, category: '其他', item: parsed.note || '當日綜合支出', amount: parsed.expense, created_by: staff.name }, now);
      return card('✅ 快速記帳完成', `✅ 已記帳 ${parsed.date || today}`, tag, [
        kv('現場收入', `$${N(parsed.income)}`, '#16a34a', true),
        kv('當日支出', `$${N(parsed.expense)}`, '#dc2626', true),
        sep(),
        kv('當日毛利', `$${N(parsed.income - parsed.expense)}`, parsed.income >= parsed.expense ? '#16a34a' : '#dc2626', true)
      ], [btnMsg('📊 看本日統計', '本日')], '#16a34a');
    }
    if (parsed.intent === 'closed') {
      await setClosedDay(db, parsed.date, true, parsed.note);
      return card('🏖 已標記公休', `🏖 ${parsed.date} 已標記公休`, parsed.note || '已同步至系統', [
        { type: 'text', text: '當晚 10 點系統將自動略過記帳提醒。', size: 'xs', color: '#6b7280' }
      ], [btnMsg('📋 回主選單', '選單')], '#6b7280');
    }
    if (parsed.intent === 'menu_price') {
      const item = await findMenuItem(db, parsed.name);
      if (!item) return { type: 'text', text: `找不到菜品「${parsed.name}」，請確認名稱（例如：乾意麵(小) 改 55）。` };
      let newVars = item.variants || [];
      const oldPrice = item.unitPrice;
      if (newVars.length && item.chosenVariant) {
        newVars = newVars.map(v => v.label === item.chosenVariant.label ? { ...v, price: parsed.price } : v);
      }
      await upsertMenuItem(db, { ...item, price: newVars.length ? Math.min(...newVars.map(v => v.price)) : parsed.price, variants: newVars });
      await writeAuditLog(db, { actor: `line:${staff.line_id}`, action: 'menu_price', target: item.displayName, detail: `${oldPrice} -> ${parsed.price}` }, now);
      return card('🍜 菜單調價完成', '🍜 菜單價格已更新', tag, [
        kv('品項', item.displayName),
        kv('原價 → 新價', `$${N(oldPrice)} → $${N(parsed.price)}`, '#8B1E24', true),
        { type: 'text', text: 'LINE 客人點餐選單與網頁點餐頁已即時同步！', size: 'xs', color: '#6b7280', wrap: true }
      ], [btnUri('🍜 查看菜單管理', `${origin}/admin.html?tab=menu`)], '#16a34a');
    }
    if (parsed.intent === 'menu_toggle') {
      const item = await findMenuItem(db, parsed.name);
      if (!item) return { type: 'text', text: `找不到菜品「${parsed.name}」。` };
      let active = item.active, sold_out = item.sold_out, label = '';
      if (/售完|賣完|缺貨/.test(parsed.act)) { sold_out = 1; label = '已標記【今日售完】'; }
      else if (/補貨|恢復|有貨/.test(parsed.act)) { sold_out = 0; active = 1; label = '已恢復【正常販售】'; }
      else if (parsed.act === '下架') { active = 0; label = '已【下架隱藏】'; }
      else if (parsed.act === '上架') { active = 1; sold_out = 0; label = '已【重新上架】'; }
      await upsertMenuItem(db, { ...item, active, sold_out });
      await writeAuditLog(db, { actor: `line:${staff.line_id}`, action: 'menu_toggle', target: item.name, detail: label }, now);
      return card(`🍜 ${item.name} ${label}`, '🍜 菜單狀態已更新', tag, [
        kv('品項', item.name),
        kv('最新狀態', label, '#ea580c', true)
      ], [btnUri('🍜 查看菜單管理', `${origin}/admin.html?tab=menu`)], '#16a34a');
    }
    if (parsed.intent === 'menu_add') {
      await upsertMenuItem(db, { category: parsed.category, name: parsed.name, price: parsed.price, active: 1, sold_out: 0 });
      await writeAuditLog(db, { actor: `line:${staff.line_id}`, action: 'menu_add', target: parsed.name, detail: `${parsed.category} $${parsed.price}` }, now);
      return card('🍜 新增菜品成功', '🍜 已新增菜品至菜單', tag, [
        kv('分類', parsed.category),
        kv('品項', parsed.name),
        kv('售價', `$${N(parsed.price)}`, '#16a34a', true)
      ], [btnUri('🍜 查看菜單管理', `${origin}/admin.html?tab=menu`)], '#16a34a');
    }
    if (parsed.intent === 'order_status') {
      try {
        const o = await updateOrderStatus(db, parsed.id, parsed.status, now);
        await writeAuditLog(db, { actor: `line:${staff.line_id}`, action: 'order_status', target: `order#${o.id}`, detail: o.status }, now);
        if (o.customer_line_id) {
          await pushLineMessage(db, env, o.customer_line_id, orderStatusCard(o), 'order_status', now);
        }
        return card(`📦 訂單 #${o.id} → ${o.status}`, `✅ 訂單 #${o.id} 已更新為「${o.status}」`, o.status === '已完成' ? '已自動記入「外帶」收入並給客人加點數' : '已同步通知顧客 LINE', [
          kv('訂購人', o.name),
          kv('金額', `$${N(o.total)}`, '#16a34a', true)
        ], [btnMsg('📦 看其他待處理訂單', '訂單')], '#16a34a');
      } catch (e) {
        return { type: 'text', text: `❌ ${e.message}` };
      }
    }
  }

  return card('🤔 沒聽懂這個指令', '🤔 請試試這些說法', '可直接點按鈕或打口語指令', [
    { type: 'text', text: '• 記支出：「買豬肉 3200、青菜 800」\n• 記收入：「內用 15000」\n• 改菜單：「乾意麵(小) 改 55」「滷大腸頭 售完」\n• 處理訂單：「訂單」「可取餐 1」', size: 'xs', color: '#4b5563', wrap: true }
  ], [btnMsg('📋 開啟老闆選單', '選單', 'primary', '#ea580c')]);
}

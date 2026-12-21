// 客人端線上外帶點餐腳本（嚴格符合 CSP script-src 'self'，支援 LINE 雙向同步、營業狀態、手機驗證與無障礙彈窗）
const $ = s => document.querySelector(s);
const N = n => Math.round(n || 0).toLocaleString('en-US');
const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const todayS = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

function toast(t) {
  const e = $('#toast');
  e.textContent = t;
  e.style.display = 'block';
  clearTimeout(toast._tm);
  toast._tm = setTimeout(() => { e.style.display = 'none'; }, 2400);
}

let META = {}, MENU = { categories: [], items: [] }, CAMPS = [], cart = [];
let activeItem = null, selVarIdx = 0, shQty = 1, fbRating = 5, trackingId = null, trackingToken = '';
const LS_ORDERS_KEY = 'snack_my_orders_v1';

const urlP = new URLSearchParams(location.search);
if (urlP.get('lu') && urlP.get('ls')) {
  sessionStorage.setItem('line_lu', urlP.get('lu'));
  sessionStorage.setItem('line_ls', urlP.get('ls'));
}

function loadSavedOrders() {
  try { return JSON.parse(localStorage.getItem(LS_ORDERS_KEY) || '[]'); } catch { return []; }
}
function saveOrderRecord(id, track_token) {
  const list = loadSavedOrders().filter(x => x.id !== id);
  list.unshift({ id, track_token });
  localStorage.setItem(LS_ORDERS_KEY, JSON.stringify(list.slice(0, 10)));
}

// 台灣手機（09 開頭 10 碼）或市話（0 開頭 9-10 碼）格式檢查
function isValidTWPhone(raw) {
  const digits = String(raw || '').replace(/[\s\-()]/g, '');
  return /^09\d{8}$/.test(digits) || /^0[2-8]\d{7,8}$/.test(digits);
}

// 統一管理彈窗開關與無障礙焦點 / ESC 鍵關閉
function openSheet(sel) {
  const bg = $(sel);
  if (!bg) return;
  bg.classList.add('open');
  const firstBtn = bg.querySelector('button, input, select, textarea');
  if (firstBtn) firstBtn.focus();
}
function closeAllSheets() {
  document.querySelectorAll('.sheet-bg.open').forEach(el => el.classList.remove('open'));
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeAllSheets();
});

function bestDiscount(sub) {
  let best = { discount: 0, camp: null };
  for (const c of CAMPS) {
    if (sub < c.min_amount) continue;
    const d = Math.round(sub * (c.value / 100));
    if (d > best.discount) best = { discount: d, camp: c };
  }
  return best;
}

function itemCartQty(id) {
  return cart.filter(x => x.item_id === id).reduce((s, x) => s + x.qty, 0);
}

function renderRow(it) {
  const q = itemCartQty(it.id);
  const hasVar = it.variants && it.variants.length > 0;
  const priceStr = hasVar ? `$${it.price} 起` : `$${it.price}`;
  const metaStr = hasVar ? `可選規格：${it.variants.map(v => `${v.label} $${v.price}`).join(' ／ ')}` : '單一規格';
  return `<div class="dish-row ${it.sold_out ? 'sold' : ''}" data-open="${it.id}" role="button" tabindex="${it.sold_out ? '-1' : '0'}" aria-disabled="${it.sold_out ? 'true' : 'false'}">
    <div class="dish-info">
      <div class="dish-name">${esc(it.name)}${it.featured ? '<span class="badge b-gold">推薦</span>' : ''}${q ? `<span class="dish-qty-tag">${q}</span>` : ''}</div>
      <div class="dish-meta">${metaStr}</div>
    </div>
    <div class="dish-right">
      <span class="dish-price">${priceStr}</span>
      ${it.sold_out ? '<span class="badge b-sold">售完</span>' : '<span class="dish-add" aria-hidden="true">+</span>'}
    </div>
  </div>`;
}

function renderMenu() {
  const featured = MENU.items.filter(x => x.featured && !x.sold_out);
  let html = '';
  if (featured.length) {
    html += `<div id="sec-rec"><div class="sec-title"><span class="dot">✦</span> 主廚精選推薦</div><div class="dish-list">${featured.map(renderRow).join('')}</div></div>`;
  }
  MENU.categories.forEach((cat, idx) => {
    const list = MENU.items.filter(x => x.category === cat);
    if (!list.length) return;
    html += `<div id="sec-${idx}"><div class="sec-title">${esc(cat)}</div><div class="dish-list">${list.map(renderRow).join('')}</div></div>`;
  });
  $('#menuSections').innerHTML = html;
  $('#menuSections').querySelectorAll('.dish-row[data-open]').forEach(el => {
    const trigger = () => {
      const it = MENU.items.find(x => x.id === +el.dataset.open);
      if (!it || it.sold_out) return;
      openItemSheet(it);
    };
    el.onclick = trigger;
    el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); trigger(); } };
  });
}

function openItemSheet(it) {
  activeItem = it; selVarIdx = 0; shQty = 1;
  $('#shCat').textContent = it.category;
  $('#shName').textContent = it.name;
  $('#shQty').textContent = '1';
  $('#shNote').value = '';
  renderSheetVars();
  openSheet('#itemSheet');
}

function renderSheetVars() {
  const vars = activeItem.variants || [];
  if (!vars.length) {
    $('#shVarBox').innerHTML = `<div style="margin:10px 0;color:var(--brand);font-family:var(--serif);font-size:18px;font-weight:700">單價 $${activeItem.price}</div>`;
  } else {
    $('#shVarBox').innerHTML = `<div style="font-size:13px;font-weight:600;color:var(--muted);margin-top:12px">選擇份量</div><div class="var-list">` +
      vars.map((v, i) => `<div class="var-opt ${i === selVarIdx ? 'sel' : ''}" data-vi="${i}" role="radio" tabindex="0" aria-checked="${i === selVarIdx}"><span>${esc(v.label)}</span><b>$${v.price}</b></div>`).join('') + '</div>';
    $('#shVarBox').querySelectorAll('[data-vi]').forEach(el => {
      const pick = () => { selVarIdx = +el.dataset.vi; renderSheetVars(); };
      el.onclick = pick;
      el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } };
    });
  }
  const unit = vars.length ? vars[selVarIdx].price : activeItem.price;
  $('#shAddBtn').textContent = `加入購物車 · $${N(unit * shQty)}`;
}

$('#shMinus').onclick = () => { shQty = Math.max(1, shQty - 1); $('#shQty').textContent = shQty; renderSheetVars(); };
$('#shPlus').onclick = () => { shQty = Math.min(20, shQty + 1); $('#shQty').textContent = shQty; renderSheetVars(); };
$('#shClose').onclick = () => $('#itemSheet').classList.remove('open');
$('#itemSheet').onclick = e => { if (e.target.id === 'itemSheet') $('#itemSheet').classList.remove('open'); };

$('#shAddBtn').onclick = () => {
  const vars = activeItem.variants || [];
  const v = vars.length ? vars[selVarIdx] : null;
  const note = $('#shNote').value.trim();
  const label = v ? v.label : '';
  const unitPrice = v ? v.price : activeItem.price;
  const displayName = v ? `${activeItem.name}(${v.label})` : activeItem.name;
  const ex = cart.find(x => x.item_id === activeItem.id && x.variant === label && x.note === note);
  if (ex) ex.qty += shQty;
  else cart.push({ item_id: activeItem.id, name: displayName, variant: label, price: unitPrice, qty: shQty, note });
  $('#itemSheet').classList.remove('open');
  toast(`已加入 ${displayName} ×${shQty}`);
  updateCartUI();
};

function syncCartToLine() {
  const lu = sessionStorage.getItem('line_lu') || '';
  const ls = sessionStorage.getItem('line_ls') || '';
  if (!lu || !ls) return;
  fetch('/api/public/cart', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ lu, ls, items: cart })
  }).catch(() => {});
}

function updateCartUI(skipSync = false) {
  renderMenu();
  if (!skipSync) syncCartToLine();
  const cnt = cart.reduce((s, x) => s + x.qty, 0);
  const sub = cart.reduce((s, x) => s + x.price * x.qty, 0);
  const bd = bestDiscount(sub);
  const tot = Math.max(0, sub - bd.discount);
  $('#cartBar').hidden = cnt === 0;
  $('#cartSub').textContent = `已選 ${cnt} 份` + (bd.discount ? ` · 已享「${bd.camp.title}」折 $${N(bd.discount)}` : '');
  $('#cartTot').textContent = `$${N(tot)}`;

  $('#csItems').innerHTML = cart.map((x, idx) => `<div class="row" style="justify-content:space-between;padding:10px 0;border-bottom:1px solid #F3EDE4">
    <div style="min-width:0;flex:1"><b>${esc(x.name)}</b>${x.note ? `<div class="hint" style="margin:0">備註：${esc(x.note)}</div>` : ''}</div>
    <div class="row" style="gap:6px;flex-shrink:0">
      <button class="s sm" type="button" style="width:42px;padding:0" data-dec="${idx}" aria-label="減少數量">−</button>
      <b style="min-width:20px;text-align:center">${x.qty}</b>
      <button class="s sm" type="button" style="width:42px;padding:0" data-inc="${idx}" aria-label="增加數量">+</button>
      <b style="min-width:52px;text-align:right">$${N(x.price * x.qty)}</b>
      <button class="d sm" type="button" data-rm="${idx}">刪</button>
    </div>
  </div>`).join('') || '<p class="hint">購物車是空的</p>';
  $('#csItems').querySelectorAll('[data-dec]').forEach(b => b.onclick = () => {
    const it = cart[+b.dataset.dec];
    if (!it) return;
    if (it.qty > 1) it.qty -= 1; else cart.splice(+b.dataset.dec, 1);
    updateCartUI(); if (!cart.length) $('#cartSheet').classList.remove('open');
  });
  $('#csItems').querySelectorAll('[data-inc]').forEach(b => b.onclick = () => {
    const it = cart[+b.dataset.inc];
    if (it) { it.qty = Math.min(20, it.qty + 1); updateCartUI(); }
  });
  $('#csItems').querySelectorAll('[data-rm]').forEach(b => b.onclick = () => {
    cart.splice(+b.dataset.rm, 1); updateCartUI(); if (!cart.length) $('#cartSheet').classList.remove('open');
  });

  $('#csPrice').innerHTML = `<div class="row" style="justify-content:space-between"><span>餐點小計</span><span>$${N(sub)}</span></div>` +
    (bd.discount ? `<div class="row" style="justify-content:space-between;color:var(--brand)"><span>滿額優惠（${esc(bd.camp.title)}）</span><b>-$${N(bd.discount)}</b></div>` : '') +
    `<div class="row" style="justify-content:space-between;margin-top:6px;padding-top:6px;border-top:1px solid var(--line);font-size:17px"><b>現場付款總計</b><b class="pos">$${N(tot)}</b></div>`;
}

$('#btnOpenCart').onclick = () => { updateCartUI(); openSheet('#cartSheet'); };
$('#csClose').onclick = () => $('#cartSheet').classList.remove('open');
$('#btnKeepShopping').onclick = () => $('#cartSheet').classList.remove('open');
$('#cartSheet').onclick = e => { if (e.target.id === 'cartSheet') $('#cartSheet').classList.remove('open'); };

// 自動帶入上次填寫過的取餐人姓名與電話
try {
  const prof = JSON.parse(localStorage.getItem('snack_cust_profile_v1') || '{}');
  if (prof.name) { $('#oName').value = prof.name; $('#fbName').value = prof.name; }
  if (prof.phone) { $('#oPhone').value = prof.phone; $('#fbPhone').value = prof.phone; }
} catch {}

$('#oPhone').oninput = () => {
  const v = $('#oPhone').value.trim();
  $('#oPhoneErr').textContent = v && !isValidTWPhone(v) ? '請輸入正確的台灣手機（如 0912-345-678）或市話' : '';
};

$('#btnSubmitOrder').onclick = async () => {
  const name = $('#oName').value.trim(), phone = $('#oPhone').value.trim();
  if (!name) return toast('請填寫取餐人稱呼');
  if (!phone || !isValidTWPhone(phone)) {
    $('#oPhoneErr').textContent = '請輸入正確的台灣手機（如 0912-345-678）或市話';
    $('#oPhone').focus();
    return toast('請填寫正確的聯絡電話');
  }
  if (!$('#oPrivacy').checked) return toast('請先勾選同意個資使用說明');
  try { localStorage.setItem('snack_cust_profile_v1', JSON.stringify({ name, phone })); } catch {}

  const btn = $('#btnSubmitOrder');
  btn.disabled = true; btn.textContent = '送出中...';
  try {
    const lu = sessionStorage.getItem('line_lu') || '';
    const ls = sessionStorage.getItem('line_ls') || '';
    const r = await fetch('/api/public/orders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, phone, pickup_at: `${todayS} ${$('#oPickup').value}`, items: cart, note: $('#oNote').value.trim(), lu, ls })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return toast(j.error || '送單失敗，請稍後再試');
    cart = []; $('#cartSheet').classList.remove('open');
    trackingId = j.order.id; trackingToken = j.track_token || '';
    saveOrderRecord(trackingId, trackingToken);
    renderTrack(j.order); updateCartUI();
    toast(j.line_linked ? `已送出申請 #${j.order.id}（已同步至 LINE，等待店家確認收單）` : `已送出申請 #${j.order.id}，請等待店家確認收單`);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  } catch {
    toast('網路連線不穩定，請稍後重試');
  } finally {
    btn.disabled = false; btn.textContent = '送出外帶申請';
  }
};

function statusBanner(st) {
  if (st === '待店家確認' || st === '新訂單') return { icon: '⏳', color: '#D97706', label: '等待店家確認收單中…', hint: '餐廳正在確認是否收單，畫面每 5 秒自動更新（訂單紀錄已自動保存於本機）。' };
  if (st === '製作中') return { icon: '🍳', color: '#2563EB', label: '店家已確認收單，製作中', hint: '您的餐點正在現煮製作，完成後會立刻更新狀態！' };
  if (st === '可取餐') return { icon: '🔔', color: '#166534', label: '餐點已備妥，請至現場取餐！', hint: '請直接至櫃檯報單號取餐並現場付款。' };
  if (st === '已完成') return { icon: '✅', color: '#57534E', label: '已完成取餐，感謝光臨！', hint: '歡迎點擊右上角「💬 反饋」給予我們建議。' };
  if (st === '已婉拒') return { icon: '❌', color: '#B91C1C', label: '很抱歉，店家目前忙碌已婉拒此單', hint: '因現場單量較多或食材不足，暫無法接單，歡迎改天再光臨。' };
  return { icon: '❌', color: '#B91C1C', label: st, hint: '如有疑問請洽店家。' };
}

function renderTrack(o) {
  const c = $('#trackCard'); c.hidden = false;
  const b = statusBanner(o.status);
  const canCancel = o.status === '待店家確認' || o.status === '新訂單';
  c.innerHTML = `<div class="row" style="justify-content:space-between;align-items:center;margin-bottom:6px">
      <h2 style="color:${b.color};margin:0">${b.icon} 訂單 #${o.id}｜${esc(b.label)}</h2>
      <div class="row">
        <button type="button" class="s sm" id="btnCopyOrderId">📋 複製單號</button>
        ${canCancel ? `<button type="button" class="d sm" id="btnCancelTrack">❌ 取消訂單</button>` : ''}
      </div>
    </div>
    <div style="font-size:14px">${(o.items || []).map(i => `${esc(i.name)} ×${i.qty}`).join('、')}</div>
    <div style="margin-top:6px;font-size:14px">預計取餐：<b>${esc(o.pickup_at)}</b>｜現場付款：<b class="pos">$${N(o.total)}</b></div>
    <p class="hint">${esc(b.hint)}</p>`;
  const copyBtn = $('#btnCopyOrderId');
  if (copyBtn) copyBtn.onclick = () => {
    navigator.clipboard?.writeText(`#${o.id}`).then(() => toast(`已複製訂單編號 #${o.id}`)).catch(() => toast(`訂單編號：#${o.id}`));
  };
  const cb = $('#btnCancelTrack');
  if (cb) cb.onclick = () => cancelCustomerOrder(o.id, trackingToken);
}

async function cancelCustomerOrder(id, tok) {
  if (!confirm(`確定要取消外帶訂單 #${id} 嗎？`)) return;
  const r = await fetch(`/api/public/orders/${id}/cancel?t=${encodeURIComponent(tok)}`, { method: 'POST' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return toast(j.error || '取消失敗，請稍後再試');
  toast(`已取消訂單 #${id}`);
  if (trackingId === id && j.order) renderTrack(j.order);
  if ($('#myOrdersSheet').classList.contains('open')) openMyOrders();
}

setInterval(async () => {
  if (!trackingId || !trackingToken) return;
  try {
    const r = await fetch(`/api/public/orders/${trackingId}?t=${encodeURIComponent(trackingToken)}`);
    if (r.ok) { const j = await r.json(); if (j.order) renderTrack(j.order); }
  } catch { /* ignore transient network error */ }
}, 5000);

async function openMyOrders() {
  openSheet('#myOrdersSheet');
  const saved = loadSavedOrders();
  if (!saved.length) {
    $('#myOrdersList').innerHTML = '<p class="hint">您目前還沒有外帶點餐紀錄喔！選好餐點送出後，紀錄會自動儲存在這裡。</p>';
    return;
  }
  $('#myOrdersList').innerHTML = '<p class="hint">正在更新訂單最新狀態...</p>';
  const results = await Promise.all(saved.map(async s => {
    try {
      const r = await fetch(`/api/public/orders/${s.id}?t=${encodeURIComponent(s.track_token)}`);
      if (!r.ok) return null;
      const j = await r.json();
      return j.order ? { ...j.order, _tok: s.track_token } : null;
    } catch { return null; }
  }));
  const valid = results.filter(Boolean);
  $('#myOrdersList').innerHTML = valid.map(o => {
    const b = statusBanner(o.status);
    const canCancel = o.status === '待店家確認' || o.status === '新訂單';
    return `<div style="border:1px solid var(--line);border-left:4px solid ${b.color};border-radius:12px;padding:12px;margin-bottom:10px">
      <div class="row" style="justify-content:space-between">
        <b>#${o.id}｜${esc(o.pickup_at)}</b>
        <span class="badge" style="background:#FBF6EC;color:${b.color}">${b.icon} ${esc(o.status)}</span>
      </div>
      <div style="font-size:13px;margin:6px 0">${(o.items || []).map(i => `${esc(i.name)} ×${i.qty}`).join('、')}</div>
      <div class="row" style="justify-content:space-between;font-size:13px">
        <span class="hint" style="margin:0">${esc((o.created_at || '').slice(0, 16))}</span>
        <div class="row">
          <b class="pos">$${N(o.total)}</b>
          ${canCancel ? `<button type="button" class="d sm" data-co="${o.id}" data-ct="${esc(o._tok)}">取消</button>` : ''}
        </div>
      </div>
    </div>`;
  }).join('') || '<p class="hint">查無有效訂單紀錄（或紀錄已超過 72 小時查詢期限）。</p>';
  $('#myOrdersList').querySelectorAll('[data-co]').forEach(btn => {
    btn.onclick = () => cancelCustomerOrder(+btn.dataset.co, btn.dataset.ct);
  });
}

$('#btnMyOrders').onclick = openMyOrders;
$('#moClose').onclick = () => $('#myOrdersSheet').classList.remove('open');
$('#moBackMenu').onclick = () => $('#myOrdersSheet').classList.remove('open');
$('#myOrdersSheet').onclick = e => { if (e.target.id === 'myOrdersSheet') $('#myOrdersSheet').classList.remove('open'); };

// 顧客意見反饋彈窗
$('#btnOpenFb').onclick = () => openSheet('#fbSheet');
$('#fbClose').onclick = () => $('#fbSheet').classList.remove('open');
$('#fbSheet').onclick = e => { if (e.target.id === 'fbSheet') $('#fbSheet').classList.remove('open'); };
$('#starBar').querySelectorAll('span').forEach(sp => {
  const setStar = () => {
    fbRating = +sp.dataset.v;
    $('#starBar').querySelectorAll('span').forEach(x => x.classList.toggle('on', +x.dataset.v <= fbRating));
  };
  sp.onclick = setStar;
  sp.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setStar(); } };
});
$('#btnSendFb').onclick = async () => {
  const comment = $('#fbComment').value.trim();
  if (!comment) return toast('請輸入您的意見內容');
  try {
    const r = await fetch('/api/public/feedbacks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ customer_name: $('#fbName').value.trim() || '匿名顧客', phone: $('#fbPhone').value.trim(), rating: fbRating, comment })
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) { $('#fbComment').value = ''; $('#fbSheet').classList.remove('open'); toast('感謝您的寶貴意見，我們已收到！🙏'); }
    else toast(j.error || '送出失敗，請稍後再試');
  } catch {
    toast('網路連線不穩定，請稍後重試');
  }
};

// 初始化載入
(async () => {
  try {
    const [meta, menu, camps] = await Promise.all([
      fetch('/api/public/meta').then(r => r.json()),
      fetch('/api/public/menu').then(r => r.json()),
      fetch('/api/public/campaigns').then(r => r.json())
    ]);
    META = meta;
    $('#shopName').textContent = meta.shop_name || '台式小吃店';
    $('#shopHours').textContent = `營業時間：${meta.business_hours}｜免預先支付，到店取餐現場付款`;
    const pill = $('#openStatusPill');
    if (pill && meta.status_text) {
      pill.hidden = false;
      pill.className = `open-pill ${meta.is_open_now ? 'is-open' : 'is-closed'}`;
      pill.textContent = `${meta.is_open_now ? '🟢' : '🔴'} ${meta.status_text}`;
    }
    if (!meta.is_open_now && meta.status_text) {
      const n = $('#csClosedNotice');
      n.hidden = false;
      n.textContent = `⚠️ ${meta.status_text}，送出後將由店家於營業時段確認是否接單。`;
    }
    if (meta.est_wait_mins && $('#oPickup').options[0]) {
      $('#oPickup').options[0].textContent = `最快約 ${meta.est_wait_mins} 分鐘後取餐`;
      $('#oPickup').options[0].value = `${meta.est_wait_mins}分鐘後`;
    }

    MENU = menu; CAMPS = camps.campaigns || [];
    if (CAMPS.length) {
      $('#promoBar').hidden = false;
      $('#promoBar').innerHTML = '<b class="promo-tag">✦ 滿額自動折扣：</b>' + CAMPS.map(c => {
        const fold = (100 - c.value) % 10 === 0 ? (100 - c.value) / 10 : (100 - c.value);
        return `<span class="promo-tag">滿 $${N(c.min_amount)} 打 ${fold} 折</span>`;
      }).join('<span aria-hidden="true">｜</span>');
    }
    const pills = [{ id: 'sec-rec', label: '✦ 精選推薦' }, ...MENU.categories.map((c, i) => ({ id: `sec-${i}`, label: c }))];
    $('#catBar').innerHTML = pills.map((p, i) => `<button type="button" class="pill ${i === 0 ? 'on' : ''}" data-to="${p.id}">${esc(p.label)}</button>`).join('');
    $('#catBar').querySelectorAll('.pill').forEach(b => b.onclick = () => {
      $('#catBar').querySelectorAll('.pill').forEach(x => x.classList.toggle('on', x === b));
      const el = document.getElementById(b.dataset.to);
      if (el) el.scrollIntoView({ behavior: 'smooth' });
    });
    renderMenu();
  } catch {
    toast('無法載入菜單，請重新整理頁面');
  }

  // 若從 LINE 開啟網頁，自動延續並載入在 LINE 已挑選的購物車餐點
  const lu = sessionStorage.getItem('line_lu') || '';
  const ls = sessionStorage.getItem('line_ls') || '';
  if (lu && ls) {
    fetch(`/api/public/cart?lu=${encodeURIComponent(lu)}&ls=${encodeURIComponent(ls)}`)
      .then(r => r.ok ? r.json() : null)
      .then(j => {
        if (Array.isArray(j?.items) && j.items.length) {
          cart = j.items;
          updateCartUI(true);
          const totalQty = cart.reduce((s, x) => s + (x.qty || 1), 0);
          toast(`🛒 已同步您在 LINE 挑選的 ${totalQty} 份餐點 ✓`);
        }
      }).catch(() => {});
  }

  const saved = loadSavedOrders();
  if (saved.length) {
    const latest = saved[0];
    fetch(`/api/public/orders/${latest.id}?t=${encodeURIComponent(latest.track_token)}`)
      .then(r => r.ok ? r.json() : null)
      .then(j => {
        if (j?.order && ['待店家確認', '新訂單', '製作中', '可取餐'].includes(j.order.status)) {
          trackingId = latest.id; trackingToken = latest.track_token; renderTrack(j.order);
        }
      }).catch(() => {});
  }
})();

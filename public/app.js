// 管理員後台前端腳本（使用 /api/admin/* 與 /api/public/version，含即時新單提醒、LINE 邀請碼、密碼管理與稽核紀錄）
const $ = s => document.querySelector(s);
const N = n => Math.round(Number(n) || 0).toLocaleString('en-US');
const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const WD = ['一', '二', '三', '四', '五', '六', '日'];
const COL = ['#8B1E24', '#B08A48', '#166534', '#2563eb', '#7c3aed', '#0891b2', '#d97706', '#db2777', '#57534e', '#65a30d', '#0d9488', '#6366f1'];
const todayS = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

let META = {}, MENU = { categories: [], items: [] }, CAMPS = [], SUB_COUNT = 0, IS_DEMO = false;
let curOrderStatus = '', curMenuCat = '', charts = [];
let pollTimer = null, lastDataVersion = '', lastPendingConfirm = 0, lockCountdownTimer = null;

function toast(msg) {
  const e = $('#toast');
  e.textContent = msg;
  e.style.display = 'block';
  clearTimeout(toast._tm);
  toast._tm = setTimeout(() => { e.style.display = 'none'; }, 2400);
}

/** 輕微提示音（Web Audio API，免外部音檔） */
function playNewOrderBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
  } catch { /* 瀏覽器未互動前可能限制音效 */ }
}

async function api(url, body) {
  const r = await fetch(url, body ? {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  } : {});
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && !url.includes('/api/admin/login')) {
    showLogin();
    throw new Error('unauthorized');
  }
  if (!r.ok) {
    toast(j.error || '操作失敗');
    const err = new Error(j.error || 'err');
    err.data = j;
    err.status = r.status;
    throw err;
  }
  return j;
}

function showLogin() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  document.title = '台式小吃店｜管理員後台';
  $('#loginGate').hidden = false;
  $('#adminApp').hidden = true;
  $('#btnLogout').hidden = true;
}

function startLockCountdown(seconds) {
  clearInterval(lockCountdownTimer);
  let rem = Math.max(1, Math.round(seconds || 0));
  const hint = $('#loginLockHint');
  const btn = $('#btnLogin');
  hint.hidden = false;
  btn.disabled = true;
  const tick = () => {
    const m = Math.floor(rem / 60), s = rem % 60;
    hint.textContent = `🔒 帳號已暫時鎖定，請於 ${m} 分 ${String(s).padStart(2, '0')} 秒後再試`;
    if (rem <= 0) {
      clearInterval(lockCountdownTimer);
      hint.hidden = true;
      btn.disabled = false;
    }
    rem -= 1;
  };
  tick();
  lockCountdownTimer = setInterval(tick, 1000);
}

function startVersionPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    try {
      const r = await fetch('/api/public/version');
      if (!r.ok) return;
      const { v } = await r.json();
      if (lastDataVersion && v && v !== lastDataVersion) {
        lastDataVersion = v;
        await loadOrders(true);
      } else if (!lastDataVersion && v) {
        lastDataVersion = v;
      }
    } catch { /* ignore transient error */ }
  }, 12000);
}

async function enterAdmin() {
  $('#loginGate').hidden = true;
  $('#adminApp').hidden = false;
  $('#btnLogout').hidden = false;
  $('#demoBanner').hidden = !IS_DEMO;
  META = await api('/api/admin/meta');
  $('#shopTitle').textContent = META.shop_name || '台式小吃店';
  $('#incChan').innerHTML = META.income_channels.map(c => `<option>${esc(c)}</option>`).join('');
  $('#expCat').innerHTML = META.expense_cats.map(c => `<option>${esc(c)}</option>`).join('');
  // 記住上次選擇的支出類別，減少重複操作
  try {
    const lastCat = localStorage.getItem('snack_last_exp_cat');
    if (lastCat && META.expense_cats.includes(lastCat)) $('#expCat').value = lastCat;
  } catch {}
  $('#lDate').value = todayS;
  await Promise.all([loadLedger(), loadOrders(false), loadMlPrep()]);
  const vRes = await fetch('/api/public/version').then(r => r.json()).catch(() => ({ v: '' }));
  lastDataVersion = vRes.v || '';
  startVersionPolling();

  const tab = new URLSearchParams(location.search).get('tab');
  if (tab && document.querySelector(`#navTabs button[data-t="${tab}"]`)) {
    document.querySelector(`#navTabs button[data-t="${tab}"]`).click();
  }
}

async function doLogin() {
  const pw = $('#loginPw').value;
  if (!pw) return toast('請輸入管理員密碼');
  try {
    await api('/api/admin/login', { password: pw });
    $('#loginPw').value = '';
    $('#loginLockHint').hidden = true;
    toast('管理員登入成功 ✓');
    await enterAdmin();
  } catch (e) {
    if (e.status === 429 && e.data?.retry_after_sec) {
      startLockCountdown(e.data.retry_after_sec);
    } else if (e.message && e.message !== 'err') {
      const hint = $('#loginLockHint');
      hint.hidden = false;
      hint.textContent = `⚠️ ${e.message}`;
    }
  }
}
$('#btnLogin').onclick = doLogin;
$('#btnDemoLogin').onclick = async () => {
  try {
    await api('/api/admin/demo-login', {});
    toast('已進入展示版管理員後台 ✓');
    await enterAdmin();
  } catch { /* toast already shown */ }
};
$('#loginPw').onkeydown = e => { if (e.key === 'Enter') doLogin(); };
$('#btnTogglePw').onclick = () => {
  const inp = $('#loginPw');
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  $('#btnTogglePw').textContent = show ? '隱藏' : '顯示';
};
$('#btnLogout').onclick = async () => {
  await api('/api/admin/logout', {});
  toast('已登出管理員');
  showLogin();
};

// ---------- 分頁切換 ----------
document.querySelectorAll('#navTabs button').forEach(b => b.onclick = () => {
  document.querySelectorAll('#navTabs button').forEach(x => x.classList.toggle('on', x === b));
  ['ledger', 'orders', 'menu', 'stats', 'marketing', 'guide'].forEach(t => $('#' + t).hidden = t !== b.dataset.t);
  if (b.dataset.t === 'orders') loadOrders(false);
  if (b.dataset.t === 'menu') loadMenu();
  if (b.dataset.t === 'stats') loadStats();
  if (b.dataset.t === 'marketing') loadMarketing();
  if (b.dataset.t === 'guide') { loadAzureStatus(); loadAuditLogs(); }
});

// ---------- 1. 細項記帳 ----------
async function loadLedger() {
  const dt = $('#lDate').value || todayS;
  const L = await api(`/api/admin/ledger?date=${dt}`);
  const inc = L.incomes.reduce((s, x) => s + x.amount, 0);
  const exp = L.expenses.reduce((s, x) => s + x.amount, 0);
  const prof = inc - exp;
  $('#dayKpis').innerHTML = [
    ['當日總收入', `$${N(inc)}`, 'pos'],
    ['當日總支出', `$${N(exp)}`, 'neg'],
    ['當日毛利', `$${N(prof)}`, prof >= 0 ? 'pos' : 'neg'],
    ['營業狀態', L.closed ? '🏖 公休' : (inc || exp ? '✅ 已記帳' : '⏳ 尚未記帳'), '']
  ].map(([k, v, c]) => `<div class="kpi"><small>${k}</small><b class="${c}">${v}</b></div>`).join('');
  $('#btnToggleClose').textContent = L.closed ? '取消公休' : '標記本日公休';
  $('#btnToggleClose').dataset.closed = L.closed ? '1' : '0';

  $('#incTable').innerHTML = '<tr><th>管道</th><th>備註</th><th class="num">金額</th><th></th></tr>' +
    (L.incomes.map(r => `<tr><td><span class="badge b-ready">${esc(r.channel)}</span></td><td>${esc(r.note)}</td><td class="num pos">$${N(r.amount)}</td><td><button class="d sm" data-di="${r.id}">刪</button></td></tr>`).join('') ||
      '<tr><td colspan=4 class="hint">本日尚無收入記錄</td></tr>');
  $('#expTable').innerHTML = '<tr><th>類別</th><th>品項 / 廠商</th><th class="num">金額</th><th></th></tr>' +
    (L.expenses.map(r => `<tr><td><span class="badge b-gold">${esc(r.category)}</span></td><td>${esc(r.item)}${r.vendor ? ` <small style="color:var(--muted)">(${esc(r.vendor)})</small>` : ''}</td><td class="num neg">$${N(r.amount)}</td><td><button class="d sm" data-de="${r.id}">刪</button></td></tr>`).join('') ||
      '<tr><td colspan=4 class="hint">本日尚無支出明細</td></tr>');

  $('#incTable').querySelectorAll('[data-di]').forEach(b => b.onclick = async () => {
    if (!confirm('確定刪除此筆收入？')) return;
    await api('/api/admin/ledger/delete', { type: 'income', id: b.dataset.di, date: dt });
    toast('已刪除'); loadLedger();
  });
  $('#expTable').querySelectorAll('[data-de]').forEach(b => b.onclick = async () => {
    if (!confirm('確定刪除此筆支出？')) return;
    await api('/api/admin/ledger/delete', { type: 'expense', id: b.dataset.de, date: dt });
    toast('已刪除'); loadLedger();
  });
}
$('#lDate').onchange = loadLedger;
$('#btnToggleClose').onclick = async () => {
  const closed = $('#btnToggleClose').dataset.closed !== '1';
  await api('/api/admin/ledger/closed', { date: $('#lDate').value, closed });
  toast(closed ? '已標記公休' : '已取消公休'); loadLedger();
};
async function submitIncome() {
  const amt = +$('#incAmt').value; if (!amt) return toast('請輸入收入金額');
  await api('/api/admin/ledger/income', { date: $('#lDate').value, channel: $('#incChan').value, amount: amt, note: $('#incNote').value });
  $('#incAmt').value = ''; $('#incNote').value = ''; toast('收入已記錄 ✓'); loadLedger();
}
$('#btnAddInc').onclick = submitIncome;
$('#incAmt').onkeydown = e => { if (e.key === 'Enter') submitIncome(); };

$('#btnReceiptScan').onclick = () => $('#receiptFile').click();
$('#receiptFile').onchange = async e => {
  const file = e.target.files?.[0];
  if (!file) return;
  toast('📸 正在透過 Azure Document Intelligence (F0) 辨識收據...');
  try {
    const r = await fetch('/api/admin/ledger/receipt-scan', {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'image/jpeg' },
      body: file
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { showLogin(); return; }
    if (!r.ok) { toast(j.error || '收據辨識失敗'); return; }
    const first = j.expenses?.[0];
    if (first) {
      $('#lDate').value = first.date || $('#lDate').value;
      $('#expCat').value = first.category || '其他';
      $('#expItem').value = first.item || '';
      $('#expAmt').value = first.amount || '';
      $('#expVendor').value = first.vendor || '';
      toast(`已辨識 ${j.expenses.length} 項（總計 $${N(j.total)}），請確認後點「記錄支出明細」✓`);
    }
  } finally {
    e.target.value = '';
  }
};

async function submitExpense() {
  const amt = +$('#expAmt').value, item = $('#expItem').value.trim(); if (!amt) return toast('請輸入支出金額');
  const cat = $('#expCat').value;
  try { localStorage.setItem('snack_last_exp_cat', cat); } catch {}
  await api('/api/admin/ledger/expense', { date: $('#lDate').value, category: cat, item: item || cat, amount: amt, vendor: $('#expVendor').value });
  $('#expAmt').value = ''; $('#expItem').value = ''; $('#expVendor').value = ''; toast('支出明細已記錄 ✓'); loadLedger();
}
$('#btnAddExp').onclick = submitExpense;
$('#expAmt').onkeydown = e => { if (e.key === 'Enter') submitExpense(); };

// ---------- 2. 外帶訂單（含自動輪詢新單提示音與分頁標題徽章） ----------
async function loadOrders(fromPoll = false) {
  const { orders } = await api(`/api/admin/orders${curOrderStatus ? `?status=${encodeURIComponent(curOrderStatus)}` : ''}`);
  const pendingConfirm = orders.filter(o => ['待店家確認', '新訂單'].includes(o.status)).length;
  const pendingAll = orders.filter(o => ['待店家確認', '新訂單', '製作中'].includes(o.status)).length;
  const badge = $('#orderBadge');
  badge.hidden = !pendingAll;
  badge.textContent = pendingAll;
  const shopName = META.shop_name || '台式小吃店';
  document.title = pendingConfirm > 0 ? `🔔 (${pendingConfirm}) 新外帶申請｜${shopName}` : `${shopName}｜管理員後台`;
  if (fromPoll && pendingConfirm > lastPendingConfirm) {
    playNewOrderBeep();
    toast(`🔔 收到新的外帶訂單申請！（目前 ${pendingConfirm} 筆待確認）`);
  }
  lastPendingConfirm = pendingConfirm;

  const stCls = { 待店家確認: 'b-new', 新訂單: 'b-new', 製作中: 'b-make', 可取餐: 'b-ready', 已完成: 'b-done', 已婉拒: 'b-cancel', 已取消: 'b-cancel' };
  const srcLabel = s => s === 'line' ? '💬 LINE' : (s === 'line_web' ? '💬 LINE→網頁' : '🌐 網頁');
  $('#orderList').innerHTML = orders.map(o => {
    const items = (o.items || []).map(i => `${esc(i.name)} ×${i.qty}`).join('、');
    const totalQty = (o.items || []).reduce((s, i) => s + (Number(i.qty) || 0), 0);
    const isLargeOrder = totalQty >= 15 || (o.items || []).some(i => Number(i.qty) >= 10);
    const btns = [];
    if (o.status === '待店家確認' || o.status === '新訂單') {
      btns.push(`<button class="g sm" data-os="${o.id}|製作中">✅ 確認收單（開始製作）</button>`);
      btns.push(`<button class="d sm" data-os="${o.id}|已婉拒">❌ 婉拒接單</button>`);
    }
    if (o.status === '製作中') btns.push(`<button class="g sm" data-os="${o.id}|可取餐">🔔 通知可取餐</button>`);
    if (o.status === '可取餐') btns.push(`<button class="p sm" style="background:#1C1917;border-color:#1C1917" data-os="${o.id}|已完成">✅ 完成取餐(自動入帳)</button>`);
    if (['製作中', '可取餐'].includes(o.status)) btns.push(`<button class="d sm" data-os="${o.id}|已取消">取消</button>`);
    return `<div class="order-card st-${esc(o.status)}">
      <div class="row" style="justify-content:space-between">
        <div><b>#${o.id} ${esc(o.name)}</b> ${isLargeOrder ? '<span class="badge b-sold">⚠️ 大單</span>' : ''} <small style="color:var(--muted)">${esc(o.phone || '')}｜${srcLabel(o.source)}</small></div>
        <span class="badge ${stCls[o.status] || ''}">${esc(o.status)}</span>
      </div>
      <div style="margin:6px 0">${items}</div>
      <div class="row" style="justify-content:space-between;font-size:13px;color:var(--muted)">
        <span>🕒 取餐：<b>${esc(o.pickup_at)}</b>${o.note ? `｜📝 ${esc(o.note)}` : ''}</span>
        <b class="pos" style="font-size:16px">$${N(o.total)}${o.discount ? ` <small style="color:var(--brand)">(已折$${N(o.discount)})</small>` : ''}</b>
      </div>
      ${btns.length ? `<div class="row" style="margin-top:8px">${btns.join('')}</div>` : ''}
    </div>`;
  }).join('') || '<p class="hint">目前沒有符合條件的訂單。</p>';
  $('#orderList').querySelectorAll('[data-os]').forEach(b => b.onclick = async () => {
    const [id, status] = b.dataset.os.split('|');
    if ((status === '已婉拒' || status === '已取消') && !confirm(`確定將訂單 #${id} 設為「${status}」？`)) return;
    await api('/api/admin/orders/status', { id: +id, status });
    toast(`訂單 #${id} 已更新為「${status}」✓`);
    loadOrders(false);
  });
}
$('#orderFilter').querySelectorAll('.pill').forEach(p => p.onclick = () => {
  $('#orderFilter').querySelectorAll('.pill').forEach(x => x.classList.toggle('on', x === p));
  curOrderStatus = p.dataset.s; loadOrders(false);
});
$('#btnRefOrders').onclick = () => loadOrders(false);

// ---------- 3. 菜單管理 ----------
async function loadMenu() {
  MENU = await api('/api/admin/menu');
  $('#mCatList').innerHTML = MENU.categories.map(c => `<option value="${esc(c)}">`).join('');
  $('#menuCatFilter').innerHTML = ['全部', ...MENU.categories].map(c =>
    `<button class="pill ${(c === '全部' && !curMenuCat) || curMenuCat === c ? 'on' : ''}" data-mc="${c === '全部' ? '' : esc(c)}">${esc(c)}</button>`
  ).join('');
  $('#menuCatFilter').querySelectorAll('.pill').forEach(p => p.onclick = () => { curMenuCat = p.dataset.mc; renderMenuTable(); });
  renderMenuTable();
}
function renderMenuTable() {
  const kw = ($('#mSearch').value || '').trim();
  const rows = MENU.items.filter(x => (!curMenuCat || x.category === curMenuCat) && (!kw || x.name.includes(kw) || x.category.includes(kw)));
  $('#menuTable').innerHTML = '<tr><th>分類</th><th>品項</th><th>價格 / 規格</th><th>狀態</th><th>操作</th></tr>' +
    rows.map(r => {
      const pTxt = r.variants?.length ? r.variants.map(v => `${v.label} $${v.price}`).join(' / ') : `$${N(r.price)}`;
      return `<tr>
        <td>${esc(r.category)}</td>
        <td><b>${esc(r.name)}</b> ${r.featured ? '<span class="badge b-gold">推薦</span>' : ''}</td>
        <td>${esc(pTxt)}</td>
        <td>${!r.active ? '<span class="badge b-done">已下架</span>' : r.sold_out ? '<span class="badge b-sold">今日售完</span>' : '<span class="badge b-ready">販售中</span>'}</td>
        <td class="row">
          <button class="s sm" data-me="${r.id}">編輯</button>
          <button class="s sm" data-ms="${r.id}">${r.sold_out ? '恢復販售' : '設售完'}</button>
          <button class="d sm" data-ma="${r.id}">${r.active ? '下架' : '上架'}</button>
        </td>
      </tr>`;
    }).join('');
  $('#menuTable').querySelectorAll('[data-me]').forEach(b => b.onclick = () => {
    const it = MENU.items.find(x => x.id === +b.dataset.me);
    $('#mId').value = it.id; $('#mCat').value = it.category; $('#mName').value = it.name;
    $('#mPrice').value = it.price; $('#mFeat').value = it.featured ? '1' : '0';
    $('#mVars').value = (it.variants || []).map(v => `${v.label}:${v.price}`).join(', ');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  $('#menuTable').querySelectorAll('[data-ms]').forEach(b => b.onclick = async () => {
    const it = MENU.items.find(x => x.id === +b.dataset.ms);
    await api('/api/admin/menu', { ...it, sold_out: it.sold_out ? 0 : 1 });
    toast(`${it.name} 狀態已更新 ✓`); loadMenu();
  });
  $('#menuTable').querySelectorAll('[data-ma]').forEach(b => b.onclick = async () => {
    const it = MENU.items.find(x => x.id === +b.dataset.ma);
    if (it.active && !confirm(`確定將「${it.name}」下架隱藏？`)) return;
    await api('/api/admin/menu', { ...it, active: it.active ? 0 : 1 });
    toast(`${it.name} 已${it.active ? '下架' : '上架'} ✓`); loadMenu();
  });
}
$('#mSearch').oninput = renderMenuTable;
$('#btnClearMenu').onclick = () => { $('#mId').value = ''; $('#mCat').value = ''; $('#mName').value = ''; $('#mPrice').value = ''; $('#mVars').value = ''; $('#mFeat').value = '0'; };
$('#btnSaveMenu').onclick = async () => {
  const vars = ($('#mVars').value || '').split(/[,，]/).map(s => s.trim()).filter(Boolean).map(s => {
    const [label, pr] = s.split(/[:：]/); return { label: (label || '').trim(), price: Number(pr) };
  }).filter(v => v.label && v.price > 0);
  await api('/api/admin/menu', { id: $('#mId').value || undefined, category: $('#mCat').value, name: $('#mName').value, price: +$('#mPrice').value, variants: vars, featured: $('#mFeat').value === '1' ? 1 : 0 });
  $('#btnClearMenu').click(); toast('菜單已儲存並同步 ✓'); loadMenu();
};

// ---------- 4. 統計與預測 ----------
async function loadStats() {
  const sel = $('#sYear'); const yr = sel.value || todayS.slice(0, 4);
  const an = await api(`/api/admin/analytics?year=${yr}`);
  if (!sel.options.length) {
    sel.innerHTML = '<option value="all">全部年份</option>' + an.years.slice().reverse().map(y => `<option value="${y}">${y} 年</option>`).join('');
    sel.value = an.years.includes(yr) ? yr : 'all'; sel.onchange = loadStats;
  }
  const k = an.kpi;
  $('#statKpis').innerHTML = [
    ['總收入', `$${N(k.totInc)}`, 'pos'], ['總支出', `$${N(k.totExp)}`, 'neg'],
    ['總毛利', `$${N(k.totProf)}`, k.totProf >= 0 ? 'pos' : 'neg'], ['毛利率', `${k.margin}%`, ''],
    ['營業天數', `${k.totWd} 天`, ''], ['日均收入', `$${N(k.avgDayInc)}`, '']
  ].map(([a, v, c]) => `<div class="kpi"><small>${a}</small><b class="${c}">${v}</b></div>`).join('');

  charts.forEach(c => c.destroy()); charts = [];
  const tickW = v => Math.abs(v) >= 10000 ? v / 10000 + '萬' : v;
  const baseOpt = { responsive: true, maintainAspectRatio: false, scales: { y: { ticks: { callback: tickW } } } };

  charts.push(new Chart($('#chTrend'), {
    type: 'line',
    data: {
      labels: an.months.map(m => m.ym),
      datasets: [
        { label: '總收入', data: an.months.map(m => m.inc), borderColor: '#8B1E24', tension: .25 },
        { label: '總支出', data: an.months.map(m => m.exp), borderColor: '#B08A48', tension: .25 },
        { label: '毛利', data: an.months.map(m => m.profit), borderColor: '#166534', borderWidth: 3, tension: .25 }
      ]
    }, options: baseOpt
  }));
  charts.push(new Chart($('#chExpCat'), {
    type: 'doughnut',
    data: { labels: an.expenseBreakdown.map(x => x.category), datasets: [{ data: an.expenseBreakdown.map(x => x.amount), backgroundColor: COL }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'right' } } }
  }));
  charts.push(new Chart($('#chChan'), {
    type: 'doughnut',
    data: { labels: an.channelBreakdown.map(x => x.channel), datasets: [{ data: an.channelBreakdown.map(x => x.amount), backgroundColor: ['#8B1E24', '#166534', '#B08A48', '#2563eb', '#7c3aed', '#78716c'] }] },
    options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { position: 'right' } } }
  }));
  const yrAgg = an.years.map(y => {
    const ms = an.allMonths.filter(m => m.ym.startsWith(y));
    const prof = ms.reduce((s, m) => s + m.profit, 0);
    return { y, avg: ms.length ? prof / ms.length : 0, tot: prof };
  });
  charts.push(new Chart($('#chYearDual'), {
    type: 'bar',
    data: {
      labels: yrAgg.map(a => a.y),
      datasets: [
        { label: '月均毛利(左軸)', data: yrAgg.map(a => a.avg), backgroundColor: '#B08A48cc', yAxisID: 'y' },
        { label: '全年總毛利(右軸)', data: yrAgg.map(a => a.tot), backgroundColor: '#8B1E24cc', yAxisID: 'y1' }
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      scales: {
        y: { position: 'left', title: { display: true, text: '月均' }, ticks: { callback: tickW } },
        y1: { position: 'right', title: { display: true, text: '全年合計' }, grid: { drawOnChartArea: false }, ticks: { callback: tickW } }
      }
    }
  }));

  $('#fcTable').innerHTML = '<tr><th>日期</th><th class="num">預估收入</th><th class="num">區間</th><th class="num">預估毛利</th></tr>' +
    an.forecast7.map(d => d.off
      ? `<tr><td>${d.date.slice(5)} 週${WD[d.wd]}</td><td colspan=3 style="color:#9ca3af">公休</td></tr>`
      : `<tr><td>${d.date.slice(5)} 週${WD[d.wd]}</td><td class="num"><b>$${N(d.inc)}</b></td><td class="num">$${N(d.low)} ~ $${N(d.high)}</td><td class="num pos">$${N(d.inc - d.exp)}</td></tr>`
    ).join('');
  $('#topTable').innerHTML = '<tr><th>名次</th><th>菜品</th><th class="num">銷量</th><th class="num">金額</th></tr>' +
    (an.topItems.map((x, i) => `<tr><td>#${i + 1}</td><td><b>${esc(x.name)}</b></td><td class="num">${x.qty} 份</td><td class="num">$${N(x.revenue)}</td></tr>`).join('') ||
      '<tr><td colspan=4 class="hint">尚無訂單銷量資料</td></tr>');
  await loadMlPrep();
}

async function loadMlPrep() {
  const dt = $('#mlDate')?.value || '';
  const ev = $('#mlEvent')?.value || 'normal';
  const d = await api(`/api/admin/ml/prep?date=${encodeURIComponent(dt)}&event=${encodeURIComponent(ev)}`);
  const dSel = $('#mlDate');
  if (dSel && !dSel.options.length) {
    dSel.innerHTML = d.days7.map(x => `<option value="${x.date}">${x.date.slice(5)} ${x.wd_label}${x.off ? ' (公休)' : ''}</option>`).join('');
    dSel.value = d.selected.date;
    dSel.onchange = loadMlPrep;
    $('#mlEvent').onchange = loadMlPrep;
  }
  const s = d.selected;
  const wBadge = d.weather_live ? 'Open-Meteo 即時預報' : '台北季節氣候均值';
  if (s.off) {
    $('#mlSummary').innerHTML = `<b>${s.date}（${s.wd_label}）</b>排定公休，無須採購食材（可切換上方日期查看明日備料）。`;
    $('#mlPrepTable').innerHTML = '<tr><td class="hint">本日公休</td></tr>';
  } else {
    const del = s.delivery || { share_pct: 18, est_revenue: 0, est_commission: 0, commission_rate: 32 };
    $('#mlSummary').innerHTML =
      `<span class="badge b-gold">模擬資料模型參考</span> <b>${s.date}（${s.wd_label}）</b>｜🌡 ${s.weather.temp_c}°C、降雨機率 ${s.weather.rain_prob}%（${wBadge}）｜` +
      `ML 預估出餐營收：<b class="pos">$${N(s.predicted_revenue)}</b>（區間 $${N(s.range_low)} ~ $${N(s.range_high)}）` +
      `<br>🛵 外送占比預估：<b>${del.share_pct}%</b>（約 $${N(del.est_revenue)}）｜預估平台抽成（${del.commission_rate}%）：<b class="neg">-$${N(del.est_commission)}</b>` +
      `<br>📌 外部因子：${s.factors.map(esc).join(' ／ ')}` +
      `<br>📦 昨日餘料推估：<b>${esc(s.carryover?.note || '')}</b>`;
    const tipBadge = t => t.includes('控量')
      ? `<span class="badge b-sold">${esc(t)}</span>`
      : (t.includes('替代') || t.includes('熱湯') ? `<span class="badge b-new">${esc(t)}</span>` : `<span class="hint">${esc(t)}</span>`);
    $('#mlPrepTable').innerHTML = '<tr><th>分類</th><th>菜單對應食材</th><th class="num">預估賣出量</th><th class="num">建議補貨量</th><th class="num">參考成本</th><th>備料提醒（餘料／菜價控量）</th></tr>' +
      s.ingredients.map(i => `<tr>
        <td><span class="badge b-gold">${esc(i.group)}</span></td>
        <td><b>${esc(i.item)}</b>${i.pack_spec ? ` <small style="color:var(--muted)">(${esc(i.pack_spec)})</small>` : ''}</td>
        <td class="num">約 ${i.est_servings} ${esc(i.serving_unit)}</td>
        <td class="num"><b style="color:var(--brand);font-size:15px">${i.qty} ${esc(i.unit)}</b></td>
        <td class="num">$${N(i.est_cost)}</td>
        <td>${tipBadge(i.tip)}</td>
      </tr>`).join('');
  }
  const rep = d.model_report;
  $('#mlDatasetInfo').textContent = `資料期間：${rep.dataset.date_from} ~ ${rep.dataset.date_to}（共 ${rep.dataset.total_open_days} 個營業日；訓練 ${rep.dataset.train_days} / 驗證 ${rep.dataset.test_days}，已排除月結外送彙總）`;
  $('#mlModelTable').innerHTML = '<tr><th>模型</th><th class="num">MAE</th><th class="num">MAPE</th><th class="num">R²</th></tr>' +
    rep.models.map(m => `<tr>
      <td><b>${esc(m.name)}</b> ${m.is_best ? '<span class="badge b-ready">★ 最佳</span>' : ''}</td>
      <td class="num">$${N(m.mae)}</td>
      <td class="num">${m.mape}%</td>
      <td class="num"><b>${m.r2}</b></td>
    </tr>`).join('');
  const maxImp = Math.max(...rep.feature_importance.map(f => f.importance), 1);
  $('#mlFeatBars').innerHTML = rep.feature_importance.map(f => `
    <div>
      <div class="row" style="justify-content:space-between;font-size:13px;margin-bottom:3px">
        <span>${esc(f.label)}</span><b>${f.importance}%</b>
      </div>
      <div style="height:8px;background:#F3EDE4;border-radius:999px;overflow:hidden">
        <div style="height:100%;width:${Math.max(4, Math.round((f.importance / maxImp) * 100))}%;background:var(--brand);border-radius:999px"></div>
      </div>
    </div>`).join('');
}

// ---------- 5. 行銷方案、顧客反饋與名單 ----------
async function loadMarketing() {
  const [cRes, custRes, fbRes] = await Promise.all([
    api('/api/admin/campaigns'),
    api('/api/admin/customers'),
    api('/api/admin/feedbacks')
  ]);
  CAMPS = cRes.campaigns || [];
  SUB_COUNT = (custRes.customers || []).filter(c => c.subscribed && !c.blocked && c.line_id).length;

  $('#campTable').innerHTML = '<tr><th>方案名稱</th><th>滿額打折規則</th><th>狀態</th><th>操作</th></tr>' +
    CAMPS.map(c => {
      const fold = (100 - c.value) % 10 === 0 ? (100 - c.value) / 10 : (100 - c.value);
      return `<tr>
        <td><b>${esc(c.title)}</b><div class="hint">${esc(c.description)}</div></td>
        <td>滿 <b>$${N(c.min_amount)}</b> 打 <b>${fold} 折</b><div class="hint">截止：${esc(c.end_date || '不限')}｜已用 ${c.used_count} 次</div></td>
        <td>${c.active ? '<span class="badge b-ready">啟用中</span>' : '<span class="badge b-done">已停用</span>'}</td>
        <td class="row">
          <button class="s sm" data-ce="${c.id}">✏️ 編輯</button>
          <button class="p sm" data-bc="${c.id}">📣 LINE推播</button>
          <button class="s sm" data-ct="${c.id}">${c.active ? '停用' : '啟用'}</button>
          <button class="d sm" data-cd="${c.id}">刪</button>
        </td>
      </tr>`;
    }).join('');
  $('#campTable').querySelectorAll('[data-ce]').forEach(b => b.onclick = () => {
    const c = CAMPS.find(x => x.id === +b.dataset.ce);
    $('#cId').value = c.id; $('#cTitle').value = c.title; $('#cMin').value = c.min_amount;
    $('#cVal').value = c.value; $('#cEnd').value = c.end_date || '2027-01-31'; $('#cDesc').value = c.description || '';
    $('#campFormTitle').textContent = `✏️ 修改滿額方案：${c.title}`;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  $('#campTable').querySelectorAll('[data-bc]').forEach(b => b.onclick = async () => {
    const c = CAMPS.find(x => x.id === +b.dataset.bc);
    if (!confirm(`確定將優惠方案「${c?.title || ''}」透過 LINE 推播給目前 ${SUB_COUNT} 位訂閱顧客？`)) return;
    const r = await api('/api/admin/campaigns/broadcast', { campaign_id: +b.dataset.bc });
    toast(`已透過 LINE 推播給 ${r.sent} 位訂閱顧客 ✓`);
  });
  $('#campTable').querySelectorAll('[data-ct]').forEach(b => b.onclick = async () => {
    await api('/api/admin/campaigns', { toggle: true, id: +b.dataset.ct }); loadMarketing();
  });
  $('#campTable').querySelectorAll('[data-cd]').forEach(b => b.onclick = async () => {
    if (!confirm('確定刪除此優惠方案？')) return;
    await api('/api/admin/campaigns', { delete: true, id: +b.dataset.cd }); loadMarketing();
  });

  const sentBadge = s => s === 'negative'
    ? '<span class="badge b-sold">🚨 負評告警</span>'
    : (s === 'positive' ? '<span class="badge b-ready">😊 正向</span>' : '<span class="badge b-done">😐 中立</span>');
  $('#fbTable').innerHTML = '<tr><th>時間</th><th>顧客</th><th>評分</th><th>意見內容與 AI 關鍵詞</th><th>情緒 / 來源</th></tr>' +
    ((fbRes.feedbacks || []).map(f => `<tr>
      <td>${esc((f.created_at || '').slice(0, 16))}</td>
      <td><b>${esc(f.customer_name)}</b><div class="hint">${esc(f.phone || '')}</div></td>
      <td style="color:#D97706">${'★'.repeat(f.rating)}${'☆'.repeat(5 - f.rating)}</td>
      <td>${esc(f.comment)}${f.keywords ? `<div class="hint">🏷 關鍵詞：${esc(f.keywords)}</div>` : ''}</td>
      <td>${sentBadge(f.sentiment)} <span class="badge b-gold">${f.source === 'line' ? 'LINE' : '網頁'}</span><div class="hint">${f.ai_engine === 'azure-language-f0' ? 'Azure F0' : '本地降級'}</div></td>
    </tr>`).join('') || '<tr><td colspan=5 class="hint">尚無顧客意見反饋</td></tr>');

  $('#custTable').innerHTML = '<tr><th>姓名</th><th>電話</th><th class="num">訂單數</th><th class="num">累積消費</th><th class="num">點數</th><th>推播</th></tr>' +
    (custRes.customers || []).map(c => `<tr>
      <td><b>${esc(c.name)}</b>${c.note ? `<div class="hint">${esc(c.note)}</div>` : ''}</td>
      <td>${esc(c.phone || '-')}</td>
      <td class="num">${c.order_count}</td>
      <td class="num pos">$${N(c.total_spent)}</td>
      <td class="num"><b>${c.points}</b></td>
      <td>${c.subscribed ? '<span class="badge b-ready">訂閱中</span>' : '<span class="badge b-done">已退訂</span>'}</td>
    </tr>`).join('');
}
$('#btnClearCamp').onclick = () => {
  $('#cId').value = ''; $('#cTitle').value = ''; $('#cMin').value = ''; $('#cVal').value = ''; $('#cDesc').value = '';
  $('#campFormTitle').textContent = '🎁 新增 / 修改滿額打折方案';
};
const BC_TPLS = {
  greet: { title: '☀️ 中午好！今天想吃碗熱騰騰的意麵嗎？', body: '各位好朋友午安～今天湯頭一樣熬得非常鮮甜，招牌乾意麵、滷大腸頭與溫體黑白切都準備好了，歡迎提前用 LINE 預訂外帶免排隊！', btn: true },
  closed: { title: '🏖 臨時公休公告', body: '親愛的顧客您好，本店因家裡有事，明日（請自行修改日期）臨時公休一日，後天恢復正常營業，造成不便敬請見諒！', btn: false },
  rain: { title: '🌧 外面下雨辛苦了！外帶先點免淋雨等', body: '雨天路滑請注意安全～可以先在 LINE 打字點餐或點下方按鈕預訂外帶，時間到直接來拿熱呼呼的餐點回家享用喔！', btn: true },
  new: { title: '🍜 招牌菜色補貨／新品上市通知', body: '大家敲碗的人氣品項今天準備充足囉！數量有限售完為止，想吃的朋友可以搶先在 LINE 預訂外帶～', btn: true }
};
document.querySelectorAll('#bcTemplates [data-tpl]').forEach(b => b.onclick = () => {
  const tpl = BC_TPLS[b.dataset.tpl];
  if (!tpl) return;
  $('#bcTitle').value = tpl.title;
  $('#bcBody').value = tpl.body;
  $('#bcIncludeBtn').checked = tpl.btn;
  toast('已套用文案範本，可自由修改後推播 ✓');
});
$('#btnSendCustomBc').onclick = async () => {
  const title = $('#bcTitle').value.trim(), body = $('#bcBody').value.trim();
  if (!title || !body) return toast('請先填寫推播標題與內容');
  if (!confirm(`確定將「${title}」透過 LINE 推播給目前 ${SUB_COUNT} 位訂閱顧客？（卡片底部會自動附上退訂提示）`)) return;
  const r = await api('/api/admin/broadcast/custom', { title, body, include_order_btn: $('#bcIncludeBtn').checked });
  toast(`已成功透過 LINE 推播給 ${r.sent} 位訂閱顧客 ✓`);
};
$('#btnSaveCamp').onclick = async () => {
  await api('/api/admin/campaigns', {
    id: $('#cId').value || undefined, title: $('#cTitle').value,
    min_amount: +$('#cMin').value, value: +$('#cVal').value, end_date: $('#cEnd').value, description: $('#cDesc').value
  });
  $('#btnClearCamp').click(); toast('滿額優惠方案已儲存 ✓'); loadMarketing();
};

// ---------- 6. LINE 一次性邀請碼、變更密碼、安全稽核與 Azure 狀態 ----------
let lastInviteCmd = '';
$('#btnGenLineInvite').onclick = async () => {
  const r = await api('/api/admin/line-invite', {});
  lastInviteCmd = r.command;
  $('#lineInviteCmd').textContent = r.command;
  $('#lineInviteExp').textContent = `有效期限：${r.ttl_minutes} 分鐘（單次使用，開通後立即失效）`;
  $('#lineInviteBox').hidden = false;
  toast('已產生 10 分鐘一次性 LINE 邀請碼 ✓');
  loadAuditLogs();
};
$('#btnCopyInvite').onclick = () => {
  if (!lastInviteCmd) return;
  navigator.clipboard?.writeText(lastInviteCmd)
    .then(() => toast(`已複製「${lastInviteCmd}」✓`))
    .catch(() => toast(`請手動複製：${lastInviteCmd}`));
};

$('#btnChangePw').onclick = async () => {
  const old_password = $('#oldPw').value;
  const new_password = $('#newPw').value.trim();
  if (!old_password || !new_password) return toast('請填寫目前密碼與新密碼');
  if (new_password.length < 8) return toast('新密碼至少需要 8 碼');
  await api('/api/admin/password', { old_password, new_password });
  $('#oldPw').value = '';
  $('#newPw').value = '';
  toast('密碼已更新並自動登出其他裝置 ✓');
  loadAuditLogs();
};

async function loadAuditLogs() {
  try {
    const { logs } = await api('/api/admin/audit-logs');
    $('#auditTable').innerHTML = '<tr><th>時間</th><th>操作</th><th>對象 / 說明</th></tr>' +
      ((logs || []).map(l => `<tr>
        <td style="white-space:nowrap">${esc((l.created_at || '').slice(5, 16))}</td>
        <td><span class="badge b-gold">${esc(l.action)}</span></td>
        <td>${esc(l.target)}${l.detail ? ` <small style="color:var(--muted)">(${esc(l.detail)})</small>` : ''}</td>
      </tr>`).join('') || '<tr><td colspan=3 class="hint">尚無稽核紀錄</td></tr>');
  } catch { /* ignore */ }
}
$('#btnRefAudit').onclick = loadAuditLogs;

async function loadAzureStatus() {
  try {
    const d = await api('/api/admin/azure/status');
    const rows = Object.values(d.services || {});
    $('#azureStatusTable').innerHTML = '<tr><th>Azure F0 服務</th><th>權限邊界與用途</th><th>連線狀態</th><th class="num">安全配額使用量</th></tr>' +
      rows.map(s => `<tr>
        <td><b>${esc(s.name)}</b></td>
        <td>${esc(s.scope)}</td>
        <td>${s.configured ? '<span class="badge b-ready">✅ 已連線 Azure F0</span>' : '<span class="badge b-gold">🛡️ 待填金鑰（降級保護中）</span>'}</td>
        <td class="num"><b>${s.used}</b> / ${s.limit} <small style="color:var(--muted)">(${esc(s.period)})</small></td>
      </tr>`).join('');
  } catch { /* ignore */ }
}

// ---------- 初始化 ----------
(async () => {
  const me = await fetch('/api/admin/me').then(r => r.json()).catch(() => ({ logged_in: false, demo_mode: false }));
  IS_DEMO = !!me.demo_mode;
  $('#demoLoginBox').hidden = !IS_DEMO;
  if (me.logged_in) await enterAdmin();
  else showLogin();
})();

// 顧客意見反饋獨立頁腳本（嚴格符合 CSP script-src 'self'）
const $ = s => document.querySelector(s);
function toast(t) {
  const e = $('#toast');
  e.textContent = t;
  e.style.display = 'block';
  setTimeout(() => { e.style.display = 'none'; }, 2400);
}

let fbRating = 5;
$('#starBar').querySelectorAll('span').forEach(sp => {
  const pick = () => {
    fbRating = +sp.dataset.v;
    $('#starBar').querySelectorAll('span').forEach(x => x.classList.toggle('on', +x.dataset.v <= fbRating));
  };
  sp.onclick = pick;
  sp.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } };
});

$('#btnSendFb').onclick = async () => {
  const comment = $('#fbComment').value.trim();
  if (!comment) return toast('請輸入您的意見內容');
  try {
    const r = await fetch('/api/public/feedbacks', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer_name: $('#fbName').value.trim() || '匿名顧客',
        phone: $('#fbPhone').value.trim(),
        rating: fbRating,
        comment
      })
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      $('#fbComment').value = '';
      $('#fbCard').hidden = true;
      $('#doneCard').hidden = false;
    } else {
      toast(j.error || '送出失敗，請稍後再試');
    }
  } catch {
    toast('網路連線不穩定，請稍後重試');
  }
};

$('#btnAgain').onclick = () => {
  $('#doneCard').hidden = true;
  $('#fbCard').hidden = false;
};

fetch('/api/public/meta')
  .then(r => r.json())
  .then(m => { if (m.shop_name) $('#shopName').textContent = m.shop_name; })
  .catch(() => {});

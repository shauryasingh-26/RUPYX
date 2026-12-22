export function adminDashboardPage({ merchantName, vpa }) {
  const safeName = String(merchantName || 'Merchant')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  const safeVpa = String(vpa || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeName} — UPI Payment Approvals</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: Inter, system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; }
  .wrap { max-width: 960px; margin: 32px auto; padding: 0 18px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 20px; }
  h1 { margin: 0; font-size: 20px; }
  .meta { font-size: 13px; color: #475569; margin-top: 4px; }
  .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 20px; box-shadow: 0 10px 25px -20px rgba(15,23,42,.35); }
  .login { max-width: 380px; margin: 60px auto; }
  label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
  input[type="password"], input[type="text"] { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
  button { cursor: pointer; border: 0; border-radius: 8px; padding: 9px 14px; font-size: 13px; font-weight: 600; }
  .btn-primary { background: #0f172a; color: #fff; }
  .btn-ok { background: #15803d; color: #fff; }
  .btn-bad { background: #b91c1c; color: #fff; }
  .btn-ghost { background: #e2e8f0; color: #0f172a; }
  .err { color: #b91c1c; font-size: 13px; margin-top: 8px; min-height: 18px; }
  .list { display: grid; gap: 12px; margin-top: 14px; }
  .row { border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px; display: grid; gap: 10px; background: #fff; }
  .row-top { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px; align-items: center; }
  .badge { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 999px; text-transform: uppercase; }
  .PENDING { background: #fef3c7; color: #92400e; }
  .PAID { background: #dcfce7; color: #166534; }
  .FAILED { background: #fee2e2; color: #991b1b; }
  .EXPIRED { background: #e2e8f0; color: #334155; }
  .utr-box { background: #eff6ff; border: 1px solid #bfdbfe; color: #1e3a8a; padding: 6px 10px; border-radius: 8px; font-size: 13px; font-weight: 600; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .actions input { width: 220px; padding: 7px 10px; font-size: 13px; }
  .small { font-size: 12px; color: #64748b; }
</style>
</head>
<body>
<div class="wrap">
  <div id="login-view" class="card login">
    <h1>Admin Sign In</h1>
    <p class="meta">Enter your <code>ADMIN_PASSWORD</code> to manage UPI payments for <strong>${safeVpa}</strong>.</p>
    <form id="login-form">
      <label for="pw">Admin password</label>
      <input id="pw" type="password" autocomplete="current-password" required>
      <div style="margin-top:12px"><button class="btn-primary" type="submit" style="width:100%">Unlock Dashboard</button></div>
      <div id="login-err" class="err"></div>
    </form>
  </div>

  <div id="dash-view" hidden>
    <header>
      <div>
        <h1>${safeName} — UPI Approvals</h1>
        <div class="meta">Receiving VPA: <strong>${safeVpa}</strong> &bull; Auto-refreshes every 5s</div>
      </div>
      <div style="display:flex;gap:8px">
        <button id="refresh-btn" class="btn-ghost" type="button">Refresh</button>
        <button id="logout-btn" class="btn-ghost" type="button">Sign out</button>
      </div>
    </header>
    <div id="dash-err" class="err"></div>
    <div id="list" class="list"></div>
  </div>
</div>

<script>
const KEY = 'pc_admin_pw';
const loginView = document.getElementById('login-view');
const dashView = document.getElementById('dash-view');
const listEl = document.getElementById('list');
const loginErr = document.getElementById('login-err');
const dashErr = document.getElementById('dash-err');
let timer = null;

function getPw() { return sessionStorage.getItem(KEY) || ''; }
function fmtAmt(minor, cur) {
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: cur || 'INR' }).format((minor || 0) / 100);
}
function esc(s) {
  return String(s ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
}

async function api(path, opts) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'x-admin-password': getPw(), ...(opts && opts.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || ('HTTP ' + res.status));
  return data;
}

async function load() {
  try {
    dashErr.textContent = '';
    const data = await api('/api/admin/attempts');
    const rows = data.attempts || [];
    if (!rows.length) {
      listEl.innerHTML = '<div class="card small">No payment attempts yet.</div>';
      return;
    }
    listEl.innerHTML = rows.map(r => {
      const items = (r.items || []).map(i => esc(i.name) + ' x' + esc(i.quantity)).join(', ');
      const utrHtml = r.utr ? '<div class="utr-box">Customer submitted UTR: ' + esc(r.utr) + '</div>' : '';
      const controls = r.status === 'PENDING'
        ? '<div class="actions">' +
            '<input type="text" placeholder="UTR / Tx ID (optional)" value="' + esc(r.utr || '') + '" data-tx="' + esc(r.attemptId) + '">' +
            '<button class="btn-ok" data-act="approve" data-id="' + esc(r.attemptId) + '">Approve (Mark Paid)</button>' +
            '<button class="btn-bad" data-act="decline" data-id="' + esc(r.attemptId) + '">Decline</button>' +
          '</div>'
        : '<div class="small">Tx: ' + esc(r.transactionId || r.failureReason || '—') + '</div>';
      return '<div class="row">' +
        '<div class="row-top">' +
          '<div><strong>' + fmtAmt(r.amountMinor, r.currency) + '</strong> &bull; <span class="small">' + items + '</span></div>' +
          '<span class="badge ' + esc(r.status) + '">' + esc(r.status) + '</span>' +
        '</div>' +
        '<div class="small">Order: <code>' + esc(r.orderId) + '</code> &bull; Attempt: <code>' + esc(r.attemptId) + '</code> &bull; ' + new Date(r.createdAt).toLocaleString() + '</div>' +
        utrHtml +
        controls +
      '</div>';
    }).join('');
  } catch (e) {
    dashErr.textContent = e.message;
  }
}

listEl.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.getAttribute('data-id');
  const action = btn.getAttribute('data-act');
  const txInput = listEl.querySelector('input[data-tx="' + CSS.escape(id) + '"]');
  const transactionId = txInput ? txInput.value : '';
  btn.disabled = true;
  try {
    await api('/api/admin/attempts/' + encodeURIComponent(id) + '/decide', {
      method: 'POST',
      body: JSON.stringify({ action, transactionId }),
    });
    await load();
  } catch (e) {
    dashErr.textContent = e.message;
    btn.disabled = false;
  }
});

function showDash() {
  loginView.hidden = true;
  dashView.hidden = false;
  load();
  clearInterval(timer);
  timer = setInterval(load, 5000);
}

document.getElementById('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  loginErr.textContent = '';
  const pw = document.getElementById('pw').value;
  sessionStorage.setItem(KEY, pw);
  try {
    await api('/api/admin/attempts?limit=1');
    showDash();
  } catch (e) {
    sessionStorage.removeItem(KEY);
    loginErr.textContent = e.message || 'Invalid password';
  }
});

document.getElementById('refresh-btn').addEventListener('click', load);
document.getElementById('logout-btn').addEventListener('click', () => {
  sessionStorage.removeItem(KEY);
  clearInterval(timer);
  dashView.hidden = true;
  loginView.hidden = false;
});

if (getPw()) {
  api('/api/admin/attempts?limit=1').then(showDash).catch(() => sessionStorage.removeItem(KEY));
}
</script>
</body>
</html>`;
}

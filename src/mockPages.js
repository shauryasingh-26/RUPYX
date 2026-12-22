function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatMoney(amountMinor, currency) {
  try {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency,
      minimumFractionDigits: Number.isInteger(amountMinor / 100) ? 0 : 2,
      maximumFractionDigits: 2,
    }).format(amountMinor / 100);
  } catch {
    return `${currency} ${(amountMinor / 100).toFixed(2)}`;
  }
}

/**
 * A tiny stand-in for a provider's hosted checkout page.
 * It is served only when PAYMENT_PROVIDER=mock.
 */
export function mockCheckoutPage({ session }) {
  const amount = escapeHtml(formatMoney(session.amountMinor, session.currency));
  const isPending = session.status === 'PENDING';
  const disabled = isPending ? '' : 'disabled';
  const safeSessionId = JSON.stringify(session.providerSessionId).replaceAll('<', '\\u003c');
  const safeAttemptId = encodeURIComponent(session.attemptId);
  const flowLabel = session.flow === 'qr' ? 'UPI QR test' : 'In-app payment test';
  const statusText =
    session.status === 'PAID'
      ? 'Approved'
      : session.status === 'FAILED'
        ? 'Declined'
        : session.status === 'EXPIRED'
          ? 'Expired'
          : 'Waiting for your choice';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'">
<title>Mock payment page · Payment Connector</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    color: #0f172a; background: radial-gradient(1000px 600px at 15% -10%, #dbeafe 0%, transparent 60%), #f8fafc; }
  .card { width: 100%; max-width: 420px; background: #fff; border: 1px solid #e2e8f0; border-radius: 24px;
    box-shadow: 0 30px 70px -30px rgba(15, 23, 42, .35); padding: 28px; }
  .tag { display: inline-flex; align-items: center; gap: 8px; padding: 6px 11px; border-radius: 999px;
    background: #eff6ff; color: #1d4ed8; font-size: 12px; font-weight: 700; letter-spacing: .02em; }
  .dot { width: 7px; height: 7px; border-radius: 50%; background: #2563eb; }
  h1 { margin: 18px 0 6px; font-size: 24px; line-height: 1.2; letter-spacing: -.02em; }
  p.lead { margin: 0; color: #64748b; font-size: 14px; line-height: 1.55; }
  .amount { margin: 22px 0; padding: 18px; border-radius: 16px; background: #f8fafc; border: 1px solid #e2e8f0;
    display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .amount span { font-size: 13px; color: #64748b; }
  .amount strong { font-size: 26px; letter-spacing: -.03em; }
  .mock-note { font-size: 12px; line-height: 1.5; color: #92400e; background: #fffbeb; border: 1px solid #fde68a;
    border-radius: 12px; padding: 10px 12px; margin-bottom: 18px; }
  .actions { display: grid; gap: 10px; }
  button, a.return { width: 100%; min-height: 48px; border-radius: 12px; font: inherit; font-size: 15px; font-weight: 650;
    cursor: pointer; border: 1px solid transparent; display: inline-flex; align-items: center; justify-content: center;
    text-decoration: none; transition: transform .12s ease, background .12s ease; }
  button:active:not(:disabled) { transform: translateY(1px); }
  button:focus-visible, a.return:focus-visible { outline: 3px solid rgba(37, 99, 235, .35); outline-offset: 2px; }
  .approve { background: #059669; color: #fff; }
  .approve:hover:not(:disabled) { background: #047857; }
  .decline { background: #fff; color: #b42318; border-color: #fda29b; }
  .decline:hover:not(:disabled) { background: #fef3f2; }
  .expire { background: #fff; color: #334155; border-color: #cbd5e1; }
  .expire:hover:not(:disabled) { background: #f8fafc; }
  button:disabled { opacity: .45; cursor: not-allowed; }
  a.return { margin-top: 12px; background: #0f172a; color: #fff; }
  .status { min-height: 20px; margin: 14px 0 0; text-align: center; font-size: 13px; color: #64748b; }
  .status.ok { color: #047857; font-weight: 600; }
  .status.err { color: #b42318; }
  .id { margin-top: 18px; text-align: center; font-size: 11px; color: #94a3b8; word-break: break-all; }
</style>
</head>
<body>
<main class="card">
  <div class="tag"><span class="dot"></span>Mock provider · ${escapeHtml(flowLabel)}</div>
  <h1>Confirm this test payment</h1>
  <p class="lead">No real money moves here. Pick an outcome and the mock adapter sends a signed webhook to the connector.</p>
  <div class="amount">
    <span>Amount due</span>
    <strong>${amount}</strong>
  </div>
  <p class="mock-note">This page replaces the real payment app. Use <strong>Approve</strong> to simulate a successful UPI payment.</p>
  <div class="actions">
    <button type="button" class="approve" id="approve" data-action="approve" ${disabled}>Approve payment</button>
    <button type="button" class="decline" id="decline" data-action="decline" ${disabled}>Decline payment</button>
    <button type="button" class="expire" id="expire" data-action="expire" ${disabled}>Fast-forward expiry</button>
  </div>
  <a class="return" id="return" href="/api/return/${safeAttemptId}">Return to website</a>
  <p class="status" id="status" role="status" aria-live="polite">Status: ${escapeHtml(statusText)}</p>
  <div class="id">Mock session · ${escapeHtml(session.providerSessionId)}</div>
</main>
<script>
(function () {
  'use strict';
  var SESSION_ID = ${safeSessionId};
  var statusEl = document.getElementById('status');
  var buttons = Array.prototype.slice.call(document.querySelectorAll('button[data-action]'));
  var busy = false;

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = 'status' + (kind ? ' ' + kind : '');
  }

  function lockButtons() {
    buttons.forEach(function (button) { button.disabled = true; });
  }

  buttons.forEach(function (button) {
    button.addEventListener('click', function () {
      if (busy) return;
      busy = true;
      var action = button.getAttribute('data-action');
      lockButtons();
      setStatus(action === 'approve' ? 'Sending approval…' : action === 'decline' ? 'Sending decline…' : 'Expiring session…');

      fetch('/api/mock/sessions/' + encodeURIComponent(SESSION_ID) + '/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: action })
      })
        .then(function (response) {
          return response.json().then(function (data) { return { ok: response.ok, data: data }; });
        })
        .then(function (result) {
          if (!result.ok || !result.data.ok) {
            throw new Error((result.data && result.data.error && result.data.error.message) || 'The mock action failed.');
          }
          if (action === 'approve') {
            setStatus('Payment approved. Returning to your website…', 'ok');
            window.location.href = result.data.returnUrl;
          } else if (action === 'decline') {
            setStatus('Payment declined. Returning to your website…', 'ok');
            window.location.href = result.data.returnUrl;
          } else {
            setStatus('Session expired. The QR code and link are now invalid.', 'ok');
            busy = false;
          }
        })
        .catch(function (error) {
          busy = false;
          buttons.forEach(function (button) { button.disabled = false; });
          setStatus(error.message || 'Something went wrong. Please try again.', 'err');
        });
    });
  });
})();
</script>
</body>
</html>`;
}

/*
 * Payment Connector - standalone checkout widget.
 *
 * Load this file only when the user starts checkout. It has no dependencies,
 * no build step, and no timers or network activity until open() is called.
 *
 *   PaymentConnector.open({ orderToken, onSuccess, onFailure, onExpired, onClose })
 *
 * The API origin defaults to the origin that serves this script. Override it
 * with window.PAYMENT_CONNECTOR_API_BASE before loading this file if needed.
 */
(function () {
  'use strict';

  if (window.PaymentConnector && window.PaymentConnector.__pcVersion) return;

  var scriptEl = document.currentScript;
  var scriptOrigin = '';
  try {
    if (scriptEl && scriptEl.src) scriptOrigin = new URL(scriptEl.src, window.location.href).origin;
  } catch (error) {
    scriptOrigin = '';
  }
  var API_BASE = String(window.PAYMENT_CONNECTOR_API_BASE || scriptOrigin || '').replace(/\/+$/, '');
  var activeSession = null;

  function safeCall(fn, payload) {
    if (typeof fn !== 'function') return;
    try {
      var result = fn(payload);
      if (result && typeof result.catch === 'function') {
        result.catch(function (error) {
          console.error('[PaymentConnector] Callback failed:', error);
        });
      }
    } catch (error) {
      console.error('[PaymentConnector] Callback failed:', error);
    }
  }

  function formatMoney(amountMinor, currency) {
    try {
      return new Intl.NumberFormat(undefined, {
        style: 'currency',
        currency: currency,
        minimumFractionDigits: Number.isInteger(amountMinor / 100) ? 0 : 2,
        maximumFractionDigits: 2,
      }).format(amountMinor / 100);
    } catch (error) {
      return currency + ' ' + (amountMinor / 100).toFixed(2);
    }
  }

  function formatDateTime(ms) {
    try {
      return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
    } catch (error) {
      return new Date(ms).toLocaleString();
    }
  }

  function formatCountdown(remainingMs) {
    var totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
    var minutes = Math.floor(totalSeconds / 60);
    var seconds = totalSeconds % 60;
    return String(minutes).padStart(2, '0') + ':' + String(seconds).padStart(2, '0');
  }

  function safeHttpUrl(value) {
    if (typeof value !== 'string' || !value) return null;
    try {
      var url = new URL(value, window.location.href);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
      return url.href;
    } catch (error) {
      return null;
    }
  }

  var ICONS = {
    lock:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path></svg>',
    close:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>',
    phone:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6" y="2.5" width="12" height="19" rx="3"></rect><path d="M10.5 18.5h3"></path></svg>',
    qr:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="6.5" height="6.5" rx="1.2"></rect><rect x="14" y="3.5" width="6.5" height="6.5" rx="1.2"></rect><rect x="3.5" y="14" width="6.5" height="6.5" rx="1.2"></rect><path d="M14 14h2.5v2.5H14zM18.5 14H20v2.5M14 18.5h2.5V20H14zM18.5 18.5H20V20"></path></svg>',
    arrow:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"></path></svg>',
    check:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.3 4.3L19 7"></path></svg>',
    alert:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 8v5"></path><path d="M12 16.6v.1"></path><path d="M10.3 3.8L2.7 17a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 3.8a2 2 0 0 0-3.4 0z"></path></svg>',
    clock:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7.5V12l3 1.8"></path></svg>',
  };

  var CSS = `
[hidden] { display: none !important; }
.pc-overlay, .pc-overlay *, .pc-overlay *::before, .pc-overlay *::after { box-sizing: border-box; }
.pc-overlay {
  position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center;
  padding: 24px; background: rgba(8, 15, 30, 0.58);
  -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px);
  font-family: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 16px; line-height: 1.45; color: #0f172a; text-align: left; -webkit-font-smoothing: antialiased;
}
.pc-card {
  position: relative; width: 100%; max-width: 432px; max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px);
  overflow-y: auto; overscroll-behavior: contain; background: #ffffff; border: 1px solid rgba(226, 232, 240, 0.9);
  border-radius: 24px; outline: none;
  box-shadow: 0 40px 90px -24px rgba(2, 6, 23, 0.55), 0 12px 30px -12px rgba(2, 6, 23, 0.28);
  animation: pc-rise 0.24s cubic-bezier(0.2, 0.8, 0.2, 1);
}
@keyframes pc-rise { from { opacity: 0; transform: translateY(14px) scale(0.985); } to { opacity: 1; transform: none; } }
@keyframes pc-spin { to { transform: rotate(360deg); } }
@keyframes pc-pop { 0% { opacity: 0.3; transform: scale(0.7); } 100% { opacity: 1; transform: scale(1); } }
.pc-head { display: flex; align-items: center; justify-content: space-between; padding: 18px 22px 16px; border-bottom: 1px solid #eef2f7; }
.pc-brand { display: inline-flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 650; letter-spacing: 0.01em; color: #475569; }
.pc-brand svg { width: 15px; height: 15px; color: #059669; flex: 0 0 auto; }
.pc-close {
  width: 36px; height: 36px; flex: 0 0 36px; border: 0; border-radius: 50%; background: transparent; color: #64748b;
  display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: background 0.15s ease, color 0.15s ease;
}
.pc-close:hover { background: #f1f5f9; color: #0f172a; }
.pc-close svg { width: 18px; height: 18px; }
.pc-main { padding: 24px 24px 26px; }
.pc-screen { display: flex; flex-direction: column; }
.pc-center { align-items: center; text-align: center; }
.pc-eyebrow { margin: 0 0 8px; font-size: 11.5px; font-weight: 700; letter-spacing: 0.09em; text-transform: uppercase; color: #64748b; }
.pc-title { margin: 0; font-size: 25px; line-height: 1.2; font-weight: 730; letter-spacing: -0.03em; color: #0f172a; outline: none; }
.pc-sub { margin: 9px 0 0; max-width: 35ch; font-size: 14.5px; line-height: 1.55; color: #64748b; }
.pc-sub strong { color: #0f172a; font-weight: 680; white-space: nowrap; }
.pc-summary { width: 100%; margin-top: 20px; padding: 16px 16px 14px; border-radius: 16px; background: #f8fafc; border: 1px solid #e2e8f0; }
.pc-items { display: flex; flex-direction: column; gap: 8px; }
.pc-item { display: flex; justify-content: space-between; gap: 16px; font-size: 14px; color: #334155; }
.pc-item-name { min-width: 0; }
.pc-item-amt { white-space: nowrap; font-weight: 600; color: #0f172a; font-variant-numeric: tabular-nums; }
.pc-divider { height: 1px; margin: 12px 0 11px; background: #e2e8f0; }
.pc-total { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; font-size: 14px; color: #475569; }
.pc-total strong { font-size: 25px; font-weight: 740; letter-spacing: -0.025em; color: #0f172a; font-variant-numeric: tabular-nums; }
.pc-methods { display: flex; flex-direction: column; gap: 10px; margin-top: 16px; }
.pc-method {
  display: flex; align-items: center; gap: 13px; width: 100%; padding: 13px 14px; border-radius: 15px;
  border: 1px solid #dbe3ee; background: #ffffff; text-align: left; cursor: pointer; font: inherit; color: inherit;
  transition: border-color 0.15s ease, box-shadow 0.15s ease, transform 0.15s ease, background 0.15s ease;
}
.pc-method:hover { border-color: #93b4fb; background: #f8fbff; box-shadow: 0 10px 24px -16px rgba(37, 99, 235, 0.55); transform: translateY(-1px); }
.pc-method:active { transform: none; }
.pc-method-icon { flex: 0 0 42px; width: 42px; height: 42px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; background: #eef4ff; color: #1d4ed8; }
.pc-method-icon svg { width: 21px; height: 21px; }
.pc-method-text { display: flex; flex-direction: column; gap: 2px; flex: 1; min-width: 0; }
.pc-method-title { font-size: 15px; font-weight: 680; color: #0f172a; }
.pc-method-sub { font-size: 12.5px; line-height: 1.4; color: #64748b; }
.pc-method-arrow { flex: 0 0 auto; display: inline-flex; color: #94a3b8; }
.pc-method-arrow svg { width: 18px; height: 18px; }
.pc-foot { display: flex; align-items: center; justify-content: center; gap: 7px; margin: 18px 0 0; font-size: 12px; line-height: 1.4; color: #64748b; text-align: center; }
.pc-foot svg { width: 13px; height: 13px; flex: 0 0 auto; color: #059669; }
.pc-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 8px; width: 100%; min-height: 50px; padding: 0 18px;
  margin-top: 16px; border-radius: 14px; border: 1px solid transparent; font: inherit; font-size: 15px; font-weight: 670;
  letter-spacing: -0.005em; cursor: pointer; text-decoration: none;
  transition: background 0.15s ease, transform 0.12s ease, border-color 0.15s ease, box-shadow 0.15s ease;
}
.pc-btn:active { transform: translateY(1px); }
.pc-btn-primary { background: #1d4ed8; color: #ffffff; box-shadow: 0 14px 26px -14px rgba(29, 78, 216, 0.7); }
.pc-btn-primary:hover { background: #1e40af; }
.pc-btn-secondary { background: #ffffff; color: #0f172a; border-color: #cbd5e1; }
.pc-btn-secondary:hover { background: #f8fafc; border-color: #94a3b8; }
.pc-btn-ghost { min-height: 42px; margin-top: 6px; background: transparent; color: #475569; font-size: 14px; font-weight: 600; }
.pc-btn-ghost:hover { background: #f1f5f9; color: #0f172a; }
.pc-btn-success { background: #059669; color: #ffffff; box-shadow: 0 14px 26px -14px rgba(5, 150, 105, 0.65); }
.pc-btn-success:hover { background: #047857; }
.pc-close:focus-visible, .pc-btn:focus-visible, .pc-method:focus-visible, .pc-tbtn:focus-visible, .pc-qr-fallback:focus-visible {
  outline: 3px solid rgba(37, 99, 235, 0.4); outline-offset: 2px;
}
.pc-icon-wrap { width: 60px; height: 60px; margin-bottom: 14px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center; flex: 0 0 auto; }
.pc-icon-wrap svg { width: 27px; height: 27px; }
.pc-icon-blue { background: #eff6ff; color: #1d4ed8; }
.pc-icon-amber { background: #fff7ed; color: #c2410c; }
.pc-icon-red { background: #fef2f2; color: #b91c1c; }
.pc-amount-xl { margin-top: 10px; font-size: 34px; line-height: 1.15; font-weight: 760; letter-spacing: -0.04em; color: #0f172a; font-variant-numeric: tabular-nums; }
.pc-qr-wrap { width: 100%; margin-top: 16px; }
.pc-qr-frame {
  width: 216px; height: 216px; margin: 0 auto; padding: 10px; border-radius: 20px; background: #ffffff;
  border: 1px solid #dbe3ee; box-shadow: 0 18px 40px -22px rgba(15, 23, 42, 0.35);
  display: flex; align-items: center; justify-content: center;
}
.pc-qr-frame img { display: block; width: 100%; height: 100%; object-fit: contain; border-radius: 8px; }
.pc-qr-fallback { display: inline-block; margin-top: 10px; font-size: 12.5px; font-weight: 600; color: #1d4ed8; text-decoration: none; }
.pc-qr-fallback:hover { text-decoration: underline; }
.pc-timer-box { width: 100%; margin-top: 18px; padding: 13px 14px 12px; border-radius: 14px; background: #f8fafc; border: 1px solid #e2e8f0; text-align: left; }
.pc-timer-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 9px; }
.pc-timer-label { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; font-weight: 600; color: #475569; }
.pc-timer-label svg { width: 14px; height: 14px; flex: 0 0 auto; }
.pc-countdown { font-size: 22px; line-height: 1; font-weight: 750; letter-spacing: -0.01em; color: #0f172a; font-variant-numeric: tabular-nums; }
.pc-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace; }
.pc-progress { height: 6px; border-radius: 999px; background: #e2e8f0; overflow: hidden; }
.pc-progress > i { display: block; width: 100%; height: 100%; border-radius: inherit; background: linear-gradient(90deg, #2563eb, #3b82f6); transform-origin: left center; transition: transform 0.25s linear; }
.pc-progress.pc-low > i { background: linear-gradient(90deg, #ea580c, #dc2626); }
.pc-hint { margin: 14px 0 0; max-width: 37ch; font-size: 12.5px; line-height: 1.55; color: #64748b; }
.pc-hint strong { color: #0f172a; font-weight: 650; }
.pc-loading { padding: 16px 0 8px; }
.pc-spinner-lg { width: 54px; height: 54px; flex: 0 0 auto; margin-bottom: 18px; border-radius: 50%; border: 4px solid #e2e8f0; border-top-color: #1d4ed8; animation: pc-spin 0.8s linear infinite; }
.pc-check { width: 68px; height: 68px; flex: 0 0 auto; margin-bottom: 14px; border-radius: 50%; display: flex; align-items: center; justify-content: center; color: #059669; background: #ecfdf5; border: 1px solid #a7f3d0; box-shadow: 0 12px 30px -16px rgba(5, 150, 105, 0.55); animation: pc-pop 0.35s cubic-bezier(0.2, 0.9, 0.3, 1.25); }
.pc-check svg { width: 32px; height: 32px; }
.pc-receipt { width: 100%; margin-top: 20px; padding: 4px 16px; border-radius: 16px; border: 1px solid #e2e8f0; background: #f8fafc; text-align: left; }
.pc-receipt-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 11px 0; border-bottom: 1px solid #e8eef5; font-size: 13px; }
.pc-receipt-row:last-child { border-bottom: 0; }
.pc-receipt-row > span:first-child { flex: 0 0 auto; color: #64748b; }
.pc-receipt-row strong { font-size: 14px; font-weight: 700; color: #0f172a; text-align: right; font-variant-numeric: tabular-nums; }
.pc-receipt-row code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace; font-size: 12px; font-weight: 600; line-height: 1.5; color: #0f172a; text-align: right; overflow-wrap: anywhere; user-select: all; }
.pc-auto { width: 100%; margin-top: 14px; display: flex; flex-direction: column; align-items: center; gap: 8px; }
.pc-auto-text { font-size: 12.5px; color: #64748b; }
.pc-auto-bar { width: 100%; height: 4px; border-radius: 999px; background: #e2e8f0; overflow: hidden; }
.pc-auto-bar > i { display: block; width: 100%; height: 100%; background: #10b981; transform-origin: left center; transition: transform 0.2s linear; }
.pc-test { margin: 0 24px 22px; padding: 12px 13px; border-radius: 14px; border: 1px dashed #cbd5e1; background: #f8fafc; }
.pc-test-head { display: flex; align-items: center; gap: 7px; margin-bottom: 9px; font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: #64748b; }
.pc-test-dot { width: 6px; height: 6px; flex: 0 0 auto; border-radius: 50%; background: #f59e0b; }
.pc-test-row { display: flex; flex-wrap: wrap; gap: 6px; }
.pc-tbtn { flex: 1 1 auto; min-height: 34px; padding: 0 10px; border-radius: 9px; border: 1px solid #cbd5e1; background: #ffffff; color: #334155; font: inherit; font-size: 12px; font-weight: 650; white-space: nowrap; cursor: pointer; transition: background 0.12s ease, border-color 0.12s ease; }
.pc-tbtn:hover:not(:disabled) { background: #f1f5f9; border-color: #94a3b8; }
.pc-tbtn-approve { background: #ecfdf5; border-color: #a7f3d0; color: #047857; }
.pc-tbtn-approve:hover:not(:disabled) { background: #d1fae5; border-color: #6ee7b7; }
.pc-tbtn-decline { color: #b91c1c; }
.pc-tbtn:disabled { opacity: 0.5; cursor: not-allowed; }
.pc-test-msg { margin: 8px 0 0; font-size: 11.5px; line-height: 1.45; color: #64748b; }
.pc-test-msg:empty { display: none; }
.pc-test-msg.pc-err { color: #b91c1c; }
.pc-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
@media (max-width: 520px) {
  .pc-overlay { align-items: flex-end; padding: 0; }
  .pc-card { max-width: none; max-height: 93vh; max-height: 93dvh; border-radius: 24px 24px 0 0; border-left: 0; border-right: 0; border-bottom: 0; }
  .pc-head { padding: 16px 18px 14px; }
  .pc-main { padding: 20px 18px 22px; }
  .pc-test { margin: 0 18px 18px; }
  .pc-title { font-size: 23px; }
  .pc-qr-frame { width: 200px; height: 200px; }
}
@media (prefers-reduced-motion: reduce) {
  .pc-card, .pc-check, .pc-spinner-lg { animation: none; }
  .pc-overlay *, .pc-overlay *::before, .pc-overlay *::after { transition-duration: 0.01ms !important; }
}
`;

  class CheckoutSession {
    constructor(options) {
      this.options = options || {};
      this.destroyed = false;
      this.host = null;
      this.shadow = null;
      this.main = null;
      this.testEl = null;
      this.liveEl = null;
      this.lastFocus = null;
      this.prevOverflow = null;
      this.abort = new AbortController();

      this.checkoutToken = null;
      this.data = null;
      this.attempt = null;
      this.flow = null;
      this.expiredFlow = null;
      this.paidData = null;
      this.state = 'boot';
      this.seq = 0;
      this.busy = false;
      this.mockBusy = false;
      this.pollInFlight = false;
      this.pollAgain = false;
      this.pollMs = 2000;
      this.serverOffset = 0;
      this.expireRetries = 0;
      this.redirectScheduledFor = null;
      this.redirecting = false;
      this.testPanelFor = null;
      this.finished = false;

      this.pollTimer = null;
      this.tickTimer = null;
      this.redirectTimer = null;
      this.verifyTimer = null;
      this.autoTimer = null;
      this.expireRetryTimer = null;

      this.notifiedFailure = {};
      this.notifiedExpired = {};
      this.notifiedBootFailure = false;

      this.handleKeydown = this.handleKeydown.bind(this);
      this.handlePageHide = this.handlePageHide.bind(this);
    }

    // -----------------------------------------------------------------------
    // Setup and teardown
    // -----------------------------------------------------------------------
    $ (selector) {
      return this.shadow ? this.shadow.querySelector(selector) : null;
    }

    buildUi() {
      this.lastFocus = document.activeElement;
      this.host = document.createElement('div');
      this.host.id = 'payment-connector-root';
      this.host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483000; display: block;';
      this.shadow = this.host.attachShadow({ mode: 'open' });
      this.shadow.innerHTML =
        '<style>' + CSS + '</style>' +
        '<div class="pc-overlay" part="overlay">' +
          '<section class="pc-card" part="card" role="dialog" aria-modal="true" aria-labelledby="pc-title" tabindex="-1">' +
            '<header class="pc-head">' +
              '<div class="pc-brand">' + ICONS.lock + '<span>Secure checkout</span></div>' +
              '<button type="button" class="pc-close" data-action="user-close" aria-label="Close checkout" title="Close">' + ICONS.close + '</button>' +
            '</header>' +
            '<main class="pc-main" data-pc="main"></main>' +
            '<div class="pc-test" data-pc="test" hidden></div>' +
            '<div class="pc-sr" data-pc="live" role="status" aria-live="polite" aria-atomic="true"></div>' +
          '</section>' +
        '</div>';

      (document.body || document.documentElement).appendChild(this.host);
      this.main = this.$('[data-pc="main"]');
      this.testEl = this.$('[data-pc="test"]');
      this.liveEl = this.$('[data-pc="live"]');

      this.prevOverflow = document.documentElement.style.overflow;
      document.documentElement.style.overflow = 'hidden';

      this.shadow.addEventListener('click', (event) => this.handleClick(event), { signal: this.abort.signal });
      window.addEventListener('keydown', this.handleKeydown, true);
      window.addEventListener('pagehide', this.handlePageHide);
      const signal = this.abort.signal;
      signal.addEventListener('abort', () => {
        window.removeEventListener('keydown', this.handleKeydown, true);
        window.removeEventListener('pagehide', this.handlePageHide);
      });
    }

    async init() {
      try {
        this.buildUi();
      } catch (error) {
        this.destroy('error');
        return;
      }

      const token = this.options.orderToken;
      if (typeof token !== 'string' || !token) {
        this.bootError('Missing order token', 'Checkout could not start because no order token was provided.');
        return;
      }

      this.announce('Preparing secure checkout.');
      this.renderLoading('Preparing secure checkout', 'Setting up your payment session…');

      try {
        const response = await this.api('/api/checkout/open', { method: 'POST', body: {}, token: token });
        if (this.destroyed) return;
        if (!response || typeof response.checkoutToken !== 'string') {
          throw new Error('Checkout returned an unexpected response.');
        }
        this.checkoutToken = response.checkoutToken;
        this.applyState(response);
      } catch (error) {
        if (this.destroyed || error.name === 'AbortError') return;
        this.bootError(
          'Checkout could not start',
          (error && error.message) || 'Please close this window and try again.',
        );
      }
    }

    bootError(title, message) {
      if (this.destroyed) return;
      this.stopAllTimers();
      this.state = 'error';
      this.hideTestPanel();
      this.renderError(title, message, 'Close', 'user-close');
      if (!this.notifiedBootFailure) {
        this.notifiedBootFailure = true;
        safeCall(this.options.onFailure, {
          orderId: null,
          attemptId: null,
          code: 'CHECKOUT_UNAVAILABLE',
          message: message,
        });
      }
    }

    destroy(reason) {
      if (this.destroyed) return;
      this.destroyed = true;
      this.seq += 1;
      this.stopAllTimers();
      try {
        this.abort.abort();
      } catch (error) {
        // Abort is best-effort.
      }
      if (this.host && this.host.parentNode) {
        this.host.parentNode.removeChild(this.host);
      }
      this.host = null;
      this.shadow = null;
      this.main = null;
      this.testEl = null;
      this.liveEl = null;
      if (this.prevOverflow !== null) {
        document.documentElement.style.overflow = this.prevOverflow;
      }
      try {
        if (this.lastFocus && typeof this.lastFocus.focus === 'function' && document.contains(this.lastFocus)) {
          this.lastFocus.focus({ preventScroll: true });
        }
      } catch (error) {
        // Focus restore is best-effort.
      }
      if (activeSession === this) activeSession = null;
      safeCall(this.options.onClose, { reason: reason || 'closed' });
    }

    closeByUser() {
      if (this.destroyed) return;
      if (this.state === 'success' || this.state === 'verifying') {
        // The backend has already confirmed payment. Closing must still report success.
        this.finalizeSuccess('closed_after_success');
        return;
      }
      if (this.isPending() && this.checkoutToken) this.cancelBeacon();
      this.destroy('user');
    }

    cancelBeacon() {
      if (!this.checkoutToken) return;
      try {
        fetch(API_BASE + '/api/checkout/cancel', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + this.checkoutToken },
          keepalive: true,
          cache: 'no-store',
        }).catch(function () {});
      } catch (error) {
        // Best-effort. The server sweeper expires abandoned attempts too.
      }
    }

    handlePageHide() {
      // Never cancel the attempt while navigating to the provider page.
      if (this.destroyed || this.redirecting) return;
      if (this.isPending() && this.checkoutToken) this.cancelBeacon();
    }

    handleKeydown(event) {
      if (this.destroyed) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeByUser();
        return;
      }
      if (event.key !== 'Tab') return;

      const root = this.shadow;
      if (!root) return;
      const focusables = Array.prototype.slice
        .call(root.querySelectorAll('button:not([disabled]):not([hidden]), a[href]:not([hidden])'))
        .filter(function (element) {
          return element.getClientRects().length > 0;
        });
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = root.activeElement;
      if (event.shiftKey) {
        if (!active || active === first || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (!active || active === last) {
        event.preventDefault();
        first.focus();
      }
    }

    handleClick(event) {
      if (this.destroyed) return;
      const path = event.composedPath ? event.composedPath() : [event.target];
      let element = null;
      for (let i = 0; i < path.length; i += 1) {
        if (path[i] && path[i].getAttribute) {
          if (path[i].getAttribute('data-test-action') || path[i].getAttribute('data-action')) {
            element = path[i];
            break;
          }
        }
      }
      if (!element) return;

      const testAction = element.getAttribute('data-test-action');
      if (testAction) {
        event.preventDefault();
        this.simulateMock(testAction);
        return;
      }

      const action = element.getAttribute('data-action');
      if (action === 'open-redirect') {
        // Mark the attempt as navigating, then let the anchor's normal
        // navigation continue if the URL is allowed.
        if (!this.followRedirect(false)) event.preventDefault();
        return;
      }

      event.preventDefault();
      switch (action) {
        case 'flow-redirect':
          this.startFlow('redirect');
          break;
        case 'flow-qr':
          this.startFlow('qr');
          break;
        case 'user-close':
          this.closeByUser();
          break;
        case 'continue':
          this.finalizeSuccess('continue');
          break;
        case 'retry-expired':
          this.startFlow(this.expiredFlow === 'qr' ? 'qr' : (this.expiredFlow || 'redirect'));
          break;
        case 'retry-failed':
          this.startFlow(this.flow || (this.attempt && this.attempt.flow) || 'redirect');
          break;
        case 'change-method':
          this.showPicker();
          break;
        case 'error-back':
          this.showPicker();
          break;
        case 'submit-utr':
          this.submitUtr();
          break;
        default:
          break;
      }
    }

    // -----------------------------------------------------------------------
    // Network and timers
    // -----------------------------------------------------------------------
    async api(path, options) {
      const opts = options || {};
      const headers = {};
      const token = opts.token || this.checkoutToken;
      if (token) headers.Authorization = 'Bearer ' + token;
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

      const response = await fetch(API_BASE + path, {
        method: opts.method || 'GET',
        headers: headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: opts.signal || this.abort.signal,
        keepalive: Boolean(opts.keepalive),
        cache: 'no-store',
      });

      let payload = null;
      try {
        payload = await response.json();
      } catch (error) {
        payload = null;
      }
      if (!response.ok) {
        const requestError = new Error(
          (payload && payload.error && payload.error.message) || 'Request failed (' + response.status + ').',
        );
        requestError.status = response.status;
        requestError.code = (payload && payload.error && payload.error.code) || 'REQUEST_FAILED';
        throw requestError;
      }
      return payload;
    }

    safeCall(name, payload) {
      safeCall(this.options[name], payload);
    }

    announce(message) {
      if (!this.liveEl) return;
      this.liveEl.textContent = '';
      this.liveEl.textContent = message;
    }

    focusTitle() {
      const title = this.$('#pc-title');
      if (!title) return;
      try {
        title.focus({ preventScroll: true });
      } catch (error) {
        title.focus();
      }
    }

    clearTimeoutField(name) {
      if (this[name]) {
        clearTimeout(this[name]);
        this[name] = null;
      }
    }

    clearIntervalField(name) {
      if (this[name]) {
        clearInterval(this[name]);
        this[name] = null;
      }
    }

    stopAllTimers() {
      this.clearTimeoutField('pollTimer');
      this.clearTimeoutField('redirectTimer');
      this.clearTimeoutField('verifyTimer');
      this.clearTimeoutField('expireRetryTimer');
      this.clearIntervalField('tickTimer');
      this.clearIntervalField('autoTimer');
      this.pollInFlight = false;
      this.pollAgain = false;
    }

    stopPolling() {
      this.clearTimeoutField('pollTimer');
      this.pollInFlight = false;
      this.pollAgain = false;
    }

    isPending() {
      return this.state === 'pending_qr' || this.state === 'pending_redirect';
    }

    schedulePoll(delay) {
      this.clearTimeoutField('pollTimer');
      if (this.destroyed || !this.isPending()) return;
      const seq = this.seq;
      const wait = Number.isFinite(delay) ? Math.max(0, delay) : this.pollMs;
      this.pollTimer = setTimeout(() => {
        this.pollTimer = null;
        if (this.destroyed || seq !== this.seq) return;
        this.pollStatus();
      }, wait);
    }

    async pollStatus() {
      if (this.destroyed || !this.isPending()) return;
      if (this.pollInFlight) {
        this.pollAgain = true;
        return;
      }
      const seq = this.seq;
      this.pollInFlight = true;
      try {
        const response = await this.api('/api/checkout/status');
        if (this.destroyed || seq !== this.seq) return;
        if (!response) return;
        this.applyState(response);
      } catch (error) {
        if (this.destroyed || error.name === 'AbortError' || seq !== this.seq) return;
        if (error.status === 401 || error.status === 403 || error.status === 404) {
          this.stopAllTimers();
          this.seq += 1;
          this.state = 'error';
          this.hideTestPanel();
          this.renderError(
            'Checkout session ended',
            error.message || 'Please reopen checkout to continue.',
            'Close',
            'user-close',
          );
          this.notifyFailureFor('_status', {
            orderId: this.data && this.data.order ? this.data.order.id : null,
            attemptId: this.attempt ? this.attempt.id : null,
            code: error.code || 'CHECKOUT_ENDED',
            message: error.message || 'Checkout session ended.',
          });
          return;
        }
        // Transient network error. Keep trying while the modal stays open.
      } finally {
        if (seq === this.seq) {
          this.pollInFlight = false;
          if (!this.destroyed && this.isPending()) {
            const delay = this.pollAgain ? 80 : this.pollMs;
            this.pollAgain = false;
            this.schedulePoll(delay);
          }
        }
      }
    }

    requestRefresh() {
      if (this.destroyed || !this.isPending()) return;
      this.pollAgain = true;
      if (!this.pollInFlight) this.schedulePoll(80);
    }

    // -----------------------------------------------------------------------
    // Server state -> UI state
    // -----------------------------------------------------------------------
    applyState(response) {
      if (this.destroyed || !response) return;
      this.data = response;
      const serverTime = Number.isFinite(response.serverTime) ? response.serverTime : Date.now();
      this.serverOffset = serverTime - Date.now();
      if (response.settings && Number.isFinite(response.settings.pollIntervalMs)) {
        this.pollMs = response.settings.pollIntervalMs;
      }

      const state = response.state;
      if (state === 'pending' && response.attempt) {
        if (this.isPending() && this.attempt && this.attempt.id === response.attempt.id) {
          this.attempt = response.attempt;
          this.flow = response.attempt.flow;
          this.updateTestPanel();
          if (this.state === 'pending_redirect' && response.attempt.redirectUrl && !this.redirectScheduledFor) {
            this.setupRedirect();
          }
          return;
        }
        this.enterPending(response);
      } else if (state === 'paid' && response.attempt) {
        this.enterPaid(response);
      } else if (state === 'failed') {
        this.enterFailed(response);
      } else if (state === 'expired') {
        this.enterExpired(response);
      } else {
        this.enterPicker(response);
      }
    }

    enterPicker(response) {
      this.stopAllTimers();
      this.seq += 1;
      this.busy = false;
      this.attempt = null;
      this.flow = null;
      this.expiredFlow = null;
      this.redirectScheduledFor = null;
      this.hideTestPanel();
      this.state = 'pick_flow';
      if (response) this.data = response;
      this.renderPicker();
    }

    showPicker() {
      if (this.destroyed || !this.data || !this.data.order) return;
      this.stopAllTimers();
      this.seq += 1;
      this.busy = false;
      this.attempt = null;
      this.flow = null;
      this.expiredFlow = null;
      this.redirectScheduledFor = null;
      this.hideTestPanel();
      this.state = 'pick_flow';
      this.renderPicker();
    }

    async startFlow(flow) {
      if (this.busy || this.destroyed) return;
      this.stopAllTimers();
      this.seq += 1;
      const seq = this.seq;
      this.busy = true;
      this.mockBusy = false;
      this.attempt = null;
      this.flow = flow;
      this.hideTestPanel();
      this.state = 'starting';
      this.renderLoading(
        flow === 'qr' ? 'Creating your QR code' : 'Opening secure payment',
        'This only takes a moment…',
      );

      try {
        const response = await this.api('/api/checkout/start', { method: 'POST', body: { flow: flow } });
        if (this.destroyed || seq !== this.seq) return;
        this.busy = false;
        this.applyState(response);
      } catch (error) {
        if (this.destroyed || error.name === 'AbortError' || seq !== this.seq) return;
        this.busy = false;
        this.stopAllTimers();
        this.seq += 1;
        this.state = 'error';
        this.hideTestPanel();
        this.renderError(
          'Could not start payment',
          (error && error.message) || 'Please try again.',
          'Back to payment options',
          'error-back',
        );
        this.notifyFailureFor('_start_' + seq, {
          orderId: this.data && this.data.order ? this.data.order.id : null,
          attemptId: null,
          code: (error && error.code) || 'PAYMENT_START_FAILED',
          message: (error && error.message) || 'Could not start payment.',
        });
      }
    }

    enterPending(response) {
      this.stopAllTimers();
      this.seq += 1;
      this.busy = false;
      this.attempt = response.attempt;
      this.flow = response.attempt.flow;
      this.redirectScheduledFor = null;
      this.redirecting = false;
      this.expireRetries = 0;
      this.state = this.flow === 'qr' ? 'pending_qr' : 'pending_redirect';

      if (this.flow === 'qr') this.renderQr();
      else this.renderRedirect();

      this.updateTestPanel();
      this.startCountdown();
      this.schedulePoll(this.pollMs);
      if (this.flow === 'redirect') this.setupRedirect();
    }

    enterPaid(response) {
      this.stopPolling();
      this.clearIntervalField('tickTimer');
      this.clearTimeoutField('redirectTimer');
      this.clearTimeoutField('expireRetryTimer');
      this.hideTestPanel();

      if (
        (this.state === 'verifying' || this.state === 'success') &&
        this.paidData &&
        this.paidData.attempt &&
        this.paidData.attempt.id === response.attempt.id
      ) {
        this.data = response;
        return;
      }

      this.clearTimeoutField('verifyTimer');
      this.paidData = response;
      this.attempt = response.attempt;
      this.flow = response.attempt.flow;
      this.data = response;
      this.busy = false;
      this.seq += 1;
      this.state = 'verifying';
      this.renderVerifying();
      this.verifyTimer = setTimeout(() => {
        this.verifyTimer = null;
        if (this.destroyed || this.state !== 'verifying') return;
        this.state = 'success';
        this.renderSuccess();
      }, 750);
    }

    enterFailed(response) {
      this.stopAllTimers();
      this.seq += 1;
      this.busy = false;
      this.attempt = response.attempt || this.attempt;
      this.flow = this.attempt ? this.attempt.flow : this.flow;
      this.data = response;
      this.state = 'failed';
      this.hideTestPanel();
      this.renderFailed();
      const reason = (this.attempt && this.attempt.failureReason) || 'failed';
      const key = this.attempt ? this.attempt.id : '_failed';
      this.notifyFailureFor(key, {
        orderId: this.data.order ? this.data.order.id : null,
        attemptId: this.attempt ? this.attempt.id : null,
        code: reason,
        message: this.failureMessage(reason),
      });
    }

    enterExpired(response) {
      this.stopAllTimers();
      this.seq += 1;
      this.busy = false;
      this.attempt = response.attempt || this.attempt;
      this.flow = this.attempt ? this.attempt.flow : (this.flow || 'qr');
      this.expiredFlow = this.flow;
      this.data = response;
      this.state = 'expired';
      this.hideTestPanel();
      this.renderExpiredView(this.expiredFlow);
      this.notifyExpired(this.attempt);
    }

    expireNow() {
      if (this.destroyed || !this.isPending()) return;
      const expiredAttempt = this.attempt;
      const expiredFlow = this.flow;
      this.stopAllTimers();
      this.seq += 1;
      const mySeq = this.seq;
      this.expireRetries = 0;
      this.attempt = expiredAttempt;
      this.flow = expiredFlow;
      this.expiredFlow = expiredFlow;
      this.state = 'expired';
      this.hideTestPanel();

      // Hide the QR / redirect immediately, then invalidate on the server.
      this.renderExpiredView(expiredFlow);
      this.notifyExpired(expiredAttempt);

      const tryExpire = async () => {
        if (this.destroyed || mySeq !== this.seq) return;
        try {
          const response = await this.api('/api/checkout/expire', { method: 'POST' });
          if (this.destroyed || mySeq !== this.seq) return;
          this.applyState(response);
        } catch (error) {
          if (this.destroyed || mySeq !== this.seq || error.name === 'AbortError') return;
          if (error.code === 'NOT_YET_EXPIRED' && this.expireRetries < 6) {
            this.expireRetries += 1;
            this.expireRetryTimer = setTimeout(() => {
              this.expireRetryTimer = null;
              tryExpire();
            }, 250);
            return;
          }
          if (error.status === 409) {
            // The state changed elsewhere. Read the authoritative state once.
            try {
              const response = await this.api('/api/checkout/status');
              if (!this.destroyed && mySeq === this.seq) this.applyState(response);
            } catch (innerError) {
              // The local expired screen stays and a retry will create a fresh attempt.
            }
          }
        }
      };
      tryExpire();
    }

    notifyFailureFor(key, payload) {
      if (this.notifiedFailure[key]) return;
      this.notifiedFailure[key] = true;
      this.safeCall('onFailure', payload);
    }

    notifyExpired(attempt) {
      const key = attempt ? attempt.id : '_expired';
      if (this.notifiedExpired[key]) return;
      this.notifiedExpired[key] = true;
      this.safeCall('onExpired', {
        orderId: this.data && this.data.order ? this.data.order.id : null,
        attemptId: attempt ? attempt.id : null,
        reason: 'expired',
      });
    }

    finalizeSuccess(trigger) {
      if (this.finished || this.destroyed || !this.paidData) return;
      this.finished = true;
      this.stopAllTimers();
      const attempt = this.paidData.attempt;
      const order = this.paidData.order;
      const verification = attempt.verification || {};
      const result = {
        orderId: order.id,
        attemptId: attempt.id,
        transactionId: attempt.transactionId,
        amountMinor: order.amountMinor,
        currency: order.currency,
        paidAt: attempt.paidAt,
        verificationToken: verification.token || '',
        verificationPayload: verification.payload || null,
        verificationExpiresAt: verification.expiresAt || null,
      };

      const redirectUrl = this.getSuccessRedirectUrl();
      this.safeCall('onSuccess', result);
      this.destroy(trigger || 'success');

      if (redirectUrl) {
        try {
          const url = new URL(redirectUrl);
          if (result.verificationToken) {
            url.hash = 'pc_verify=' + encodeURIComponent(result.verificationToken);
          }
          window.location.assign(url.href);
        } catch (error) {
          // The host onSuccess callback has already received the result.
        }
      }
    }

    getSuccessRedirectUrl() {
      if (!this.data || !this.data.settings) return null;
      return safeHttpUrl(this.data.settings.successRedirectUrl);
    }

    // -----------------------------------------------------------------------
    // Countdown, auto-redirect and success auto-continue
    // -----------------------------------------------------------------------
    startCountdown() {
      this.clearIntervalField('tickTimer');
      const tick = () => {
        if (this.destroyed || !this.isPending() || !this.attempt) return;
        const remaining = this.attempt.expiresAt - (Date.now() + this.serverOffset);
        if (remaining <= 0) {
          this.clearIntervalField('tickTimer');
          this.expireNow();
          return;
        }
        this.updateCountdownUi(remaining);
      };
      tick();
      this.tickTimer = setInterval(tick, 250);
    }

    updateCountdownUi(remainingMs) {
      const text = formatCountdown(remainingMs);
      const countdownEls = this.shadow.querySelectorAll('[data-pc="countdown"]');
      for (let i = 0; i < countdownEls.length; i += 1) {
        if (countdownEls[i].textContent !== text) countdownEls[i].textContent = text;
      }
      if (!this.attempt) return;
      const total = Math.max(1, this.attempt.expiresAt - this.attempt.createdAt);
      const fraction = Math.max(0, Math.min(1, remainingMs / total));
      const bars = this.shadow.querySelectorAll('[data-pc="bar"]');
      for (let i = 0; i < bars.length; i += 1) {
        bars[i].style.transform = 'scaleX(' + fraction.toFixed(4) + ')';
      }
      const progress = this.$('.pc-progress');
      if (progress) {
        progress.classList.toggle('pc-low', fraction < 0.2);
        progress.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
        progress.setAttribute('aria-valuetext', text + ' remaining');
      }
    }

    setupRedirect() {
      if (this.destroyed || !this.attempt || !this.attempt.redirectUrl) return;
      const attempt = this.attempt;
      const link = this.$('[data-pc="redirect-link"]');
      if (link) {
        link.href = attempt.redirectUrl;
        link.hidden = false;
      }
      this.redirectScheduledFor = attempt.id;

      let alreadyOpened = false;
      try {
        alreadyOpened = window.sessionStorage.getItem('pc_redirect_' + attempt.id) === '1';
      } catch (error) {
        alreadyOpened = false;
      }
      const hint = this.$('[data-pc="redirect-hint"]');
      if (alreadyOpened) {
        if (hint) hint.textContent = 'The payment page was already opened. Use the button above to open it again.';
        return;
      }

      const settings = this.data && this.data.settings ? this.data.settings : {};
      const delay = Number.isFinite(settings.autoRedirectMs) ? Math.max(0, settings.autoRedirectMs) : 1100;
      const seq = this.seq;
      this.clearTimeoutField('redirectTimer');
      this.redirectTimer = setTimeout(() => {
        this.redirectTimer = null;
        if (this.destroyed || seq !== this.seq || !this.isPending()) return;
        this.followRedirect();
      }, delay);
    }

    followRedirect(navigate) {
      if (this.destroyed || !this.attempt || !this.attempt.redirectUrl) return false;
      let target;
      try {
        target = new URL(this.attempt.redirectUrl, window.location.href);
      } catch (error) {
        return false;
      }
      if (target.protocol !== 'https:' && target.protocol !== 'http:' && target.protocol !== 'upi:') {
        return false;
      }
      try {
        window.sessionStorage.setItem('pc_redirect_' + this.attempt.id, '1');
      } catch (error) {
        // Storage can be blocked; auto-redirect still works once per page load.
      }
      this.redirecting = true;
      this.clearTimeoutField('redirectTimer');
      if (navigate === false) return true;
      try {
        window.location.assign(target.href);
        return true;
      } catch (error) {
        this.redirecting = false;
        return false;
      }
    }

    startAutoContinue() {
      const total = Math.max(
        1,
        Number(this.data && this.data.settings && this.data.settings.successAutoContinueSeconds) || 5,
      );
      this.clearIntervalField('autoTimer');
      const startedAt = Date.now();
      const tick = () => {
        if (this.destroyed || this.state !== 'success') return;
        const remaining = Math.max(0, total - (Date.now() - startedAt) / 1000);
        if (remaining <= 0) {
          this.clearIntervalField('autoTimer');
          this.finalizeSuccess('auto_continue');
          return;
        }
        const text = this.$('[data-pc="auto-text"]');
        if (text) text.textContent = 'Continuing in ' + Math.ceil(remaining) + 's…';
        const bar = this.$('[data-pc="auto-bar"]');
        if (bar) bar.style.transform = 'scaleX(' + (remaining / total).toFixed(4) + ')';
      };
      tick();
      this.autoTimer = setInterval(tick, 200);
    }

    // -----------------------------------------------------------------------
    // Mock test controls
    // -----------------------------------------------------------------------
    updateTestPanel() {
      if (!this.testEl) return;
      const attempt = this.attempt;
      const isMock = Boolean(
        this.isPending() &&
        this.data &&
        this.data.testMode &&
        attempt &&
        attempt.mockSessionId,
      );
      const isUpi = Boolean(
        this.isPending() &&
        this.data &&
        this.data.provider === 'upi' &&
        attempt,
      );
      if (!isMock && !isUpi) {
        this.testEl.hidden = true;
        this.testEl.innerHTML = '';
        this.testPanelFor = null;
        return;
      }
      if (isUpi) {
        if (this.testPanelFor !== 'upi:' + attempt.id) {
          this.testPanelFor = 'upi:' + attempt.id;
          this.testEl.innerHTML =
            '<div class="pc-test-head"><span class="pc-test-dot"></span>Paid via UPI? Submit your UTR / Ref ID</div>' +
            '<div class="pc-test-row">' +
              '<input type="text" data-pc="utr-input" placeholder="12-digit UPI UTR / Ref ID" style="flex:1;min-width:160px;padding:7px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:13px;" />' +
              '<button type="button" class="pc-tbtn pc-tbtn-approve" data-action="submit-utr">Submit UTR</button>' +
            '</div>' +
            '<p class="pc-test-msg" data-pc="test-msg" role="status"></p>';
          this.testEl.hidden = false;
        }
        if (attempt.utr) {
          const inp = this.$('[data-pc="utr-input"]');
          if (inp && !inp.value) inp.value = attempt.utr;
          this.setTestMessage('UTR ' + attempt.utr + ' submitted. Waiting for merchant confirmation…', '');
        }
        return;
      }
      if (this.testPanelFor === attempt.id) {
        this.setTestBusy(this.mockBusy);
        return;
      }
      this.testPanelFor = attempt.id;
      this.testEl.innerHTML =
        '<div class="pc-test-head"><span class="pc-test-dot"></span>Mock provider · test controls</div>' +
        '<div class="pc-test-row">' +
          '<button type="button" class="pc-tbtn pc-tbtn-approve" data-test-action="approve">Approve</button>' +
          '<button type="button" class="pc-tbtn pc-tbtn-decline" data-test-action="decline">Decline</button>' +
          '<button type="button" class="pc-tbtn" data-test-action="expire">Fast-forward expiry</button>' +
        '</div>' +
        '<p class="pc-test-msg" data-pc="test-msg" role="status"></p>';
      this.testEl.hidden = false;
      this.setTestBusy(this.mockBusy);
    }

    hideTestPanel() {
      if (this.testEl) {
        this.testEl.hidden = true;
        this.testEl.innerHTML = '';
      }
      this.testPanelFor = null;
      this.mockBusy = false;
    }

    setTestBusy(busy) {
      if (!this.testEl) return;
      const buttons = this.testEl.querySelectorAll('button[data-test-action]');
      for (let i = 0; i < buttons.length; i += 1) buttons[i].disabled = Boolean(busy);
    }

    setTestMessage(message, kind) {
      const element = this.$('[data-pc="test-msg"]');
      if (!element) return;
      element.textContent = message || '';
      element.className = 'pc-test-msg' + (kind === 'err' ? ' pc-err' : '');
    }

    async simulateMock(action) {
      if (this.mockBusy || this.destroyed) return;
      const attempt = this.attempt;
      if (!attempt || !attempt.mockSessionId) return;
      const seq = this.seq;
      this.mockBusy = true;
      this.setTestBusy(true);
      const labels = { approve: 'Approving…', decline: 'Declining…', expire: 'Expiring…' };
      this.setTestMessage(labels[action] || 'Working…', '');

      try {
        await this.api('/api/mock/sessions/' + encodeURIComponent(attempt.mockSessionId) + '/simulate', {
          method: 'POST',
          body: { action: action },
        });
        if (this.destroyed || seq !== this.seq) return;
        this.mockBusy = false;
        this.setTestBusy(false);
        this.setTestMessage('Webhook processed. Checking status…', '');
        this.requestRefresh();
      } catch (error) {
        if (this.destroyed || error.name === 'AbortError' || seq !== this.seq) return;
        this.mockBusy = false;
        this.setTestBusy(false);
        this.setTestMessage((error && error.message) || 'The mock action failed.', 'err');
        this.requestRefresh();
      }
    }

    async submitUtr() {
      if (this.mockBusy || this.destroyed) return;
      const inp = this.$('[data-pc="utr-input"]');
      const utr = inp ? inp.value.trim() : '';
      if (!utr) {
        this.setTestMessage('Please enter your UPI UTR / Reference ID.', 'err');
        return;
      }
      const seq = this.seq;
      this.mockBusy = true;
      const btn = this.$('button[data-action="submit-utr"]');
      if (btn) btn.disabled = true;
      this.setTestMessage('Submitting UTR…', '');
      try {
        const res = await this.api('/api/checkout/utr', {
          method: 'POST',
          body: { utr: utr },
        });
        if (this.destroyed || seq !== this.seq) return;
        this.mockBusy = false;
        if (btn) btn.disabled = false;
        if (res && res.attempt) this.attempt = res.attempt;
        this.setTestMessage('UTR ' + utr + ' submitted. Waiting for merchant confirmation…', '');
        this.requestRefresh();
      } catch (error) {
        if (this.destroyed || error.name === 'AbortError' || seq !== this.seq) return;
        this.mockBusy = false;
        if (btn) btn.disabled = false;
        this.setTestMessage((error && error.message) || 'Could not submit UTR.', 'err');
      }
    }

    // -----------------------------------------------------------------------
    // Render helpers
    // -----------------------------------------------------------------------
    merchantName() {
      return (this.data && this.data.merchant && this.data.merchant.name) || 'Secure checkout';
    }

    orderAmountText() {
      const order = this.data && this.data.order;
      return order ? formatMoney(order.amountMinor, order.currency) : '';
    }

    failureMessage(reason) {
      if (reason === 'declined') {
        return 'Your bank or payment app declined this payment. No money was taken for this attempt.';
      }
      if (reason === 'user_cancelled') {
        return 'This payment was cancelled before it was completed.';
      }
      if (reason === 'provider_error') {
        return 'The payment provider could not start this payment. Please try again.';
      }
      return 'Your payment was not completed. No money was taken for this attempt.';
    }

    renderLoading(title, subtitle) {
      this.main.innerHTML =
        '<div class="pc-screen pc-center pc-loading">' +
          '<div class="pc-spinner-lg" role="presentation"></div>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1">' + title + '</h2>' +
          '<p class="pc-sub">' + subtitle + '</p>' +
        '</div>';
      this.announce(title + '. ' + subtitle);
      this.focusTitle();
    }

    renderPicker() {
      const order = this.data.order;
      const amountText = formatMoney(order.amountMinor, order.currency);
      this.main.innerHTML =
        '<div class="pc-screen">' +
          '<p class="pc-eyebrow" data-pc="merchant"></p>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1">Complete your payment</h2>' +
          '<p class="pc-sub">Choose how you want to pay. The amount is calculated securely on our server.</p>' +
          '<div class="pc-summary">' +
            '<div class="pc-items" data-pc="items"></div>' +
            '<div class="pc-divider"></div>' +
            '<div class="pc-total"><span>Total</span><strong data-pc="amount"></strong></div>' +
          '</div>' +
          '<div class="pc-methods">' +
            '<button type="button" class="pc-method" data-action="flow-redirect">' +
              '<span class="pc-method-icon">' + ICONS.phone + '</span>' +
              '<span class="pc-method-text"><span class="pc-method-title">Pay in app</span><span class="pc-method-sub">Open your UPI or banking app to pay</span></span>' +
              '<span class="pc-method-arrow">' + ICONS.arrow + '</span>' +
            '</button>' +
            '<button type="button" class="pc-method" data-action="flow-qr">' +
              '<span class="pc-method-icon">' + ICONS.qr + '</span>' +
              '<span class="pc-method-text"><span class="pc-method-title">Scan QR code</span><span class="pc-method-sub">Scan with any UPI app on your phone</span></span>' +
              '<span class="pc-method-arrow">' + ICONS.arrow + '</span>' +
            '</button>' +
          '</div>' +
          '<p class="pc-foot">' + ICONS.lock + ' Payment is verified securely on our server</p>' +
        '</div>';

      this.$('[data-pc="merchant"]').textContent = 'Pay ' + this.merchantName();
      this.$('[data-pc="amount"]').textContent = amountText;
      const itemsEl = this.$('[data-pc="items"]');
      for (let i = 0; i < order.items.length; i += 1) {
        const item = order.items[i];
        const row = document.createElement('div');
        row.className = 'pc-item';
        const name = document.createElement('span');
        name.className = 'pc-item-name';
        name.textContent = item.name + (item.quantity > 1 ? ' × ' + item.quantity : '');
        const price = document.createElement('span');
        price.className = 'pc-item-amt';
        price.textContent = formatMoney(item.lineTotalMinor, order.currency);
        row.appendChild(name);
        row.appendChild(price);
        itemsEl.appendChild(row);
      }
      this.announce('Payment options. Total ' + amountText + '. Choose Pay in app or Scan QR code.');
      this.focusTitle();
    }

    renderRedirect() {
      this.main.innerHTML =
        '<div class="pc-screen pc-center">' +
          '<div class="pc-icon-wrap pc-icon-blue">' + ICONS.phone + '</div>' +
          '<p class="pc-eyebrow">Pay in app</p>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1">Continue in your payment app</h2>' +
          '<p class="pc-sub">We are opening a secure payment page for <strong data-pc="amount"></strong>.</p>' +
          '<div class="pc-timer-box">' +
            '<div class="pc-timer-row">' +
              '<span class="pc-timer-label">' + ICONS.clock + ' Time remaining</span>' +
              '<strong class="pc-countdown pc-mono" data-pc="countdown">--:--</strong>' +
            '</div>' +
            '<div class="pc-progress" role="progressbar" aria-label="Time remaining" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"><i data-pc="bar"></i></div>' +
          '</div>' +
          '<a class="pc-btn pc-btn-primary" data-pc="redirect-link" data-action="open-redirect" href="#" hidden>Open payment app</a>' +
          '<p class="pc-hint" data-pc="redirect-hint">Preparing the secure payment page…</p>' +
          '<button type="button" class="pc-btn pc-btn-ghost" data-action="user-close">Cancel payment</button>' +
          '<p class="pc-foot">' + ICONS.lock + ' Your payment is confirmed only after server verification</p>' +
        '</div>';
      this.$('[data-pc="amount"]').textContent = this.orderAmountText();
      this.announce('Continue in your payment app. Opening the secure payment page.');
      this.focusTitle();
    }

    renderQr() {
      const attempt = this.attempt;
      this.main.innerHTML =
        '<div class="pc-screen pc-center">' +
          '<p class="pc-eyebrow">Scan to pay</p>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1">Scan this QR with any UPI app</h2>' +
          '<div class="pc-amount-xl" data-pc="amount"></div>' +
          '<div class="pc-qr-wrap">' +
            '<div class="pc-qr-frame"><img data-pc="qr-img" alt="Payment QR code" decoding="async"></div>' +
            '<a class="pc-qr-fallback" data-pc="qr-fallback" target="_blank" rel="noopener noreferrer" hidden>Open QR image in a new tab</a>' +
          '</div>' +
          '<div class="pc-timer-box">' +
            '<div class="pc-timer-row">' +
              '<span class="pc-timer-label">' + ICONS.clock + ' Expires in</span>' +
              '<strong class="pc-countdown pc-mono" data-pc="countdown">--:--</strong>' +
            '</div>' +
            '<div class="pc-progress" role="progressbar" aria-label="Time remaining" aria-valuemin="0" aria-valuemax="100" aria-valuenow="100"><i data-pc="bar"></i></div>' +
          '</div>' +
          '<p class="pc-hint">Open any UPI app, choose <strong>Scan</strong>, and pay the exact amount. This QR code works once and expires automatically.</p>' +
          '<button type="button" class="pc-btn pc-btn-ghost" data-action="user-close">Cancel payment</button>' +
          '<p class="pc-foot">' + ICONS.lock + ' Payment is verified securely on our server</p>' +
        '</div>';

      this.$('[data-pc="amount"]').textContent = this.orderAmountText();
      const img = this.$('[data-pc="qr-img"]');
      const fallback = this.$('[data-pc="qr-fallback"]');
      const frame = this.$('.pc-qr-frame');
      let source = '';
      if (attempt && typeof attempt.qrSvg === 'string' && attempt.qrSvg) {
        source = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(attempt.qrSvg);
      } else if (attempt && safeHttpUrl(attempt.qrImageUrl)) {
        source = safeHttpUrl(attempt.qrImageUrl);
        fallback.href = source;
        img.referrerPolicy = 'no-referrer';
      }
      if (source) {
        img.addEventListener('error', () => {
          img.hidden = true;
          if (fallback && fallback.href && fallback.getAttribute('href') !== '#') fallback.hidden = false;
          if (frame) frame.style.minHeight = '80px';
        });
        img.src = source;
      } else {
        img.hidden = true;
        if (frame) frame.textContent = 'QR image unavailable. Please go back and try again.';
      }
      this.announce('Scan this QR code to pay ' + this.orderAmountText() + '.');
      this.focusTitle();
    }

    renderVerifying() {
      this.main.innerHTML =
        '<div class="pc-screen pc-center pc-loading">' +
          '<div class="pc-spinner-lg" role="presentation"></div>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1">Verifying your payment</h2>' +
          '<p class="pc-sub">Please wait while we confirm this payment with the payment provider.</p>' +
        '</div>';
      this.announce('Verifying your payment. Please wait.');
      this.focusTitle();
    }

    renderExpiredView(flow) {
      const isQr = flow === 'qr';
      const title = isQr ? 'QR code expired' : 'Payment session expired';
      const subtitle = isQr
        ? 'This QR code is no longer valid and cannot be used. Generate a new one to try again.'
        : 'The time to complete this payment has ended. Start a new payment to try again.';
      const buttonLabel = isQr ? 'Generate New QR' : 'Start a new payment';
      this.main.innerHTML =
        '<div class="pc-screen pc-center">' +
          '<div class="pc-icon-wrap pc-icon-amber">' + ICONS.clock + '</div>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1">' + title + '</h2>' +
          '<p class="pc-sub">' + subtitle + '</p>' +
          '<button type="button" class="pc-btn pc-btn-primary" data-action="retry-expired">' + buttonLabel + '</button>' +
          '<button type="button" class="pc-btn pc-btn-ghost" data-action="user-close">Close</button>' +
        '</div>';
      this.announce(title + '. ' + subtitle);
      this.focusTitle();
    }

    renderFailed() {
      const reason = (this.attempt && this.attempt.failureReason) || 'failed';
      const title = reason === 'user_cancelled' ? 'Payment cancelled' : 'Payment failed';
      const message = this.failureMessage(reason);
      this.main.innerHTML =
        '<div class="pc-screen pc-center">' +
          '<div class="pc-icon-wrap pc-icon-red">' + ICONS.alert + '</div>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1">' + title + '</h2>' +
          '<p class="pc-sub">' + message + '</p>' +
          '<button type="button" class="pc-btn pc-btn-primary" data-action="retry-failed">Try again</button>' +
          '<button type="button" class="pc-btn pc-btn-secondary" data-action="change-method">Choose another method</button>' +
          '<button type="button" class="pc-btn pc-btn-ghost" data-action="user-close">Close</button>' +
        '</div>';
      this.announce(title + '. ' + message);
      this.focusTitle();
    }

    renderError(title, message, buttonLabel, action) {
      this.main.innerHTML =
        '<div class="pc-screen pc-center">' +
          '<div class="pc-icon-wrap pc-icon-red">' + ICONS.alert + '</div>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1"></h2>' +
          '<p class="pc-sub" data-pc="error-message"></p>' +
          '<button type="button" class="pc-btn pc-btn-primary" data-error-action></button>' +
        '</div>';
      this.$('#pc-title').textContent = title;
      this.$('[data-pc="error-message"]').textContent = message;
      const button = this.$('[data-error-action]');
      button.textContent = buttonLabel;
      button.setAttribute('data-action', action);
      this.announce(title + '. ' + message);
      this.focusTitle();
    }

    renderSuccess() {
      if (!this.paidData || !this.paidData.attempt) return;
      const attempt = this.paidData.attempt;
      const order = this.paidData.order;
      const autoSeconds = Math.max(
        1,
        Number(this.data && this.data.settings && this.data.settings.successAutoContinueSeconds) || 5,
      );
      this.main.innerHTML =
        '<div class="pc-screen pc-center">' +
          '<div class="pc-check">' + ICONS.check + '</div>' +
          '<h2 id="pc-title" class="pc-title" tabindex="-1">Payment successful</h2>' +
          '<p class="pc-sub">Your payment is confirmed. Your receipt is ready below.</p>' +
          '<div class="pc-receipt">' +
            '<div class="pc-receipt-row"><span>Amount paid</span><strong data-pc="r-amount"></strong></div>' +
            '<div class="pc-receipt-row"><span>Transaction ID</span><code data-pc="r-txn"></code></div>' +
            '<div class="pc-receipt-row"><span>Date</span><span data-pc="r-date"></span></div>' +
            '<div class="pc-receipt-row"><span>Order</span><code data-pc="r-order"></code></div>' +
          '</div>' +
          '<button type="button" class="pc-btn pc-btn-success" data-action="continue">Continue</button>' +
          '<div class="pc-auto">' +
            '<div class="pc-auto-bar" aria-hidden="true"><i data-pc="auto-bar"></i></div>' +
            '<span class="pc-auto-text" data-pc="auto-text">Continuing in ' + autoSeconds + 's…</span>' +
          '</div>' +
        '</div>';

      this.$('[data-pc="r-amount"]').textContent = formatMoney(order.amountMinor, order.currency);
      this.$('[data-pc="r-txn"]').textContent = attempt.transactionId || '—';
      this.$('[data-pc="r-date"]').textContent = attempt.paidAt ? formatDateTime(attempt.paidAt) : '—';
      this.$('[data-pc="r-order"]').textContent = order.id;
      this.announce(
        'Payment successful. ' +
        formatMoney(order.amountMinor, order.currency) +
        ' paid. Transaction ID ' + (attempt.transactionId || 'unavailable') + '.',
      );
      this.focusTitle();
      this.startAutoContinue();
    }
  }

  window.PaymentConnector = {
    __pcVersion: '1.0.0',
    open: function (options) {
      if (activeSession) {
        // Do not leave an orphaned QR or redirect session payable at the provider.
        if (activeSession.isPending()) activeSession.cancelBeacon();
        activeSession.destroy('replaced');
      }
      const session = new CheckoutSession(options || {});
      activeSession = session;
      session.init();
      return {
        close: function () {
          session.closeByUser();
        },
      };
    },
  };
})();

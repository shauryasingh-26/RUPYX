/*
 * End-to-end smoke test for the payment connector in mock mode.
 * Starts its own server on port 3187 with a temporary database, runs the
 * flows over real HTTP, then shuts the server down. No API keys needed.
 *
 *   npm run smoke        (or: bun run smoke)
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const PORT = Number(process.env.SMOKE_PORT || 3187);
const BASE = `http://127.0.0.1:${PORT}`;
const PUBLIC_BASE = `http://localhost:${PORT}`;
const HOST_ORIGIN = 'http://localhost:8080';
const MOCK_SECRET = 'smoke_mock_webhook_secret_0123456789abcdef';
const VERIFY_SECRET = 'smoke_verification_secret_0123456789abcdef';
const DB_REL = './data/smoke.sqlite';
const DB_ABS = path.join(root, 'data', 'smoke.sqlite');

for (const suffix of ['', '-shm', '-wal']) {
  try {
    fs.rmSync(DB_ABS + suffix, { force: true });
  } catch {
    // Ignore cleanup errors on a fresh checkout.
  }
}

const child = spawn(process.execPath, ['src/server.js'], {
  cwd: root,
  env: {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(PORT),
    PUBLIC_BASE_URL: PUBLIC_BASE,
    HOST_ORIGIN,
    HOST_RETURN_URL: `${HOST_ORIGIN}/`,
    SUCCESS_REDIRECT_URL: '',
    MERCHANT_NAME: 'Smoke Test Studio',
    CURRENCY: 'INR',
    PAYMENT_PROVIDER: 'mock',
    DB_PATH: DB_REL,
    QR_TIMEOUT_SECONDS: '30',
    CHECKOUT_TOKEN_TTL_SECONDS: '600',
    VERIFICATION_SECRET: VERIFY_SECRET,
    MOCK_WEBHOOK_SECRET: MOCK_SECRET,
    RATE_LIMIT_CREATE_MAX: '500',
    RATE_LIMIT_START_MAX: '500',
    RATE_LIMIT_WEBHOOK_VERIFY_MAX: '500',
    TRUST_PROXY: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let serverLog = '';
child.stdout.on('data', (chunk) => { serverLog += chunk.toString(); });
child.stderr.on('data', (chunk) => { serverLog += chunk.toString(); });

let passed = 0;
function ok(label) {
  passed += 1;
  console.log(`  ok ${String(passed).padStart(2, '0')} - ${label}`);
}

async function waitForServer() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Server exited early.\n${serverLog}`);
    try {
      const response = await fetch(`${BASE}/healthz`);
      if (response.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Server did not become ready.\n${serverLog}`);
}

async function stopServer() {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([
    new Promise((resolve) => child.once('exit', resolve)),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function request(method, route, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body;
  if (options.raw !== undefined) body = options.raw;
  else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const response = await fetch(BASE + route, {
    method,
    headers,
    body,
    redirect: 'manual',
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text, headers: response.headers };
}

function mockEvent(overrides = {}) {
  const data = {
    attemptId: overrides.attemptId,
    providerSessionId: overrides.providerSessionId,
    paymentId: overrides.paymentId || `mockpay_${crypto.randomBytes(6).toString('hex')}`,
    amountMinor: overrides.amountMinor,
    currency: overrides.currency || 'INR',
    paidAt: Date.now(),
    ...(overrides.reason ? { reason: overrides.reason } : {}),
  };
  const event = {
    id: overrides.eventId || `mockevt_${crypto.randomBytes(8).toString('hex')}`,
    event: overrides.event || 'payment.captured',
    created_at: Math.floor(Date.now() / 1000),
    data,
  };
  const raw = JSON.stringify(event);
  const signature = crypto.createHmac('sha256', MOCK_SECRET).update(raw).digest('hex');
  return { raw, signature };
}

async function signedWebhook(overrides = {}) {
  const { raw, signature } = mockEvent(overrides);
  return request('POST', '/api/webhooks/mock', {
    raw,
    headers: { 'Content-Type': 'application/json', 'x-mock-signature': signature },
  });
}

async function main() {
  await waitForServer();

  console.log('Payment connector smoke test');
  console.log(`  server: ${BASE} (mock provider, isolated database)`);

  // -----------------------------------------------------------------------
  // Health, pricing and idempotency
  // -----------------------------------------------------------------------
  const health = await request('GET', '/healthz');
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.provider, 'mock');
  ok('health endpoint reports mock provider');

  const noKey = await request('POST', '/api/orders', {
    body: { items: [{ sku: 'pro-plan', quantity: 1 }] },
  });
  assert.equal(noKey.status, 400);
  assert.equal(noKey.json.error.code, 'IDEMPOTENCY_KEY_REQUIRED');
  ok('order creation requires an Idempotency-Key');

  const keyOne = 'smoke-key-one-0001';
  const firstOrder = await request('POST', '/api/orders', {
    headers: { 'Idempotency-Key': keyOne },
    // The client tries to send a price. The server must ignore it.
    body: { items: [{ sku: 'pro-plan', quantity: 1, amountMinor: 1 }], amountMinor: 1 },
  });
  assert.equal(firstOrder.status, 201);
  assert.equal(firstOrder.json.created, true);
  assert.equal(firstOrder.json.amountMinor, 149900);
  assert.equal(firstOrder.json.currency, 'INR');
  assert.match(firstOrder.json.orderToken, /^ot_/);
  const orderA = firstOrder.json;
  ok('server prices the order and ignores client-supplied amounts');

  const repeatOrder = await request('POST', '/api/orders', {
    headers: { 'Idempotency-Key': keyOne },
    body: { items: [{ sku: 'pro-plan', quantity: 1 }] },
  });
  assert.equal(repeatOrder.status, 200);
  assert.equal(repeatOrder.json.created, false);
  assert.equal(repeatOrder.json.orderId, orderA.orderId);
  assert.notEqual(repeatOrder.json.orderToken, orderA.orderToken);
  ok('repeating an Idempotency-Key returns the same order without double-charging');

  const conflict = await request('POST', '/api/orders', {
    headers: { 'Idempotency-Key': keyOne },
    body: { items: [{ sku: 'starter-kit', quantity: 1 }] },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, 'IDEMPOTENCY_CONFLICT');
  ok('reusing an Idempotency-Key with different items is rejected');

  const badSku = await request('POST', '/api/orders', {
    headers: { 'Idempotency-Key': 'smoke-key-bad-0001' },
    body: { items: [{ sku: 'free-money', quantity: 1 }] },
  });
  assert.equal(badSku.status, 422);
  assert.equal(badSku.json.error.code, 'UNKNOWN_SKU');
  ok('unknown catalog items are rejected');

  // -----------------------------------------------------------------------
  // CORS
  // -----------------------------------------------------------------------
  const preflight = await request('OPTIONS', '/api/orders', {
    headers: {
      Origin: HOST_ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type, idempotency-key',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), HOST_ORIGIN);
  ok('CORS preflight succeeds for the exact website origin');

  const badOrigin = await request('POST', '/api/orders', {
    headers: { Origin: 'https://evil.example', 'Idempotency-Key': 'smoke-key-evil-0001' },
    body: { items: [{ sku: 'pro-plan', quantity: 1 }] },
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.json.error.code, 'ORIGIN_NOT_ALLOWED');
  ok('a different origin is blocked with 403');

  // -----------------------------------------------------------------------
  // Single-use entry token and QR flow
  // -----------------------------------------------------------------------
  const badToken = await request('POST', '/api/checkout/open', { token: 'ot_not-a-real-token', body: {} });
  assert.equal(badToken.status, 401);
  assert.equal(badToken.json.error.code, 'INVALID_TOKEN');
  ok('invalid entry tokens are rejected');

  const opened = await request('POST', '/api/checkout/open', { token: orderA.orderToken, body: {} });
  assert.equal(opened.status, 200);
  assert.equal(opened.json.state, 'pick_flow');
  assert.match(opened.json.checkoutToken, /^ct_/);
  assert.equal(opened.json.order.amountMinor, 149900);
  const checkoutA = opened.json.checkoutToken;
  ok('order token opens checkout and returns a short-lived checkout token');

  const reusedEntry = await request('POST', '/api/checkout/open', { token: orderA.orderToken, body: {} });
  assert.equal(reusedEntry.status, 401);
  assert.equal(reusedEntry.json.error.code, 'INVALID_TOKEN');
  ok('an order token is single-use');

  const startQr = await request('POST', '/api/checkout/start', {
    token: checkoutA,
    body: { flow: 'qr' },
  });
  assert.equal(startQr.status, 200);
  assert.equal(startQr.json.state, 'pending');
  assert.equal(startQr.json.attempt.flow, 'qr');
  assert.equal(startQr.json.attempt.status, 'PENDING');
  assert.match(startQr.json.attempt.qrSvg, /^<svg/);
  assert.match(startQr.json.attempt.mockSessionId, /^mock_sess_/);
  assert.equal(startQr.json.attempt.expiresAt - startQr.json.attempt.createdAt, 30000);
  const attemptA = startQr.json.attempt;
  ok('QR sessions are created as PENDING with dynamic QR material and a 30s test deadline');

  const startAgain = await request('POST', '/api/checkout/start', {
    token: checkoutA,
    body: { flow: 'redirect' },
  });
  assert.equal(startAgain.status, 200);
  assert.equal(startAgain.json.attempt.id, attemptA.id);
  assert.equal(startAgain.json.attempt.flow, 'qr');
  ok('a second start click reuses the active attempt and does not create a second session');

  const pendingStatus = await request('GET', '/api/checkout/status', { token: checkoutA });
  assert.equal(pendingStatus.status, 200);
  assert.equal(pendingStatus.json.state, 'pending');
  assert.equal(pendingStatus.json.attempt.id, attemptA.id);
  assert.equal(pendingStatus.json.attempt.transactionId, undefined);
  ok('status polling returns the pending attempt without a transaction');

  const earlyExpire = await request('POST', '/api/checkout/expire', { token: checkoutA, body: {} });
  assert.equal(earlyExpire.status, 409);
  assert.equal(earlyExpire.json.error.code, 'NOT_YET_EXPIRED');
  ok('the expire endpoint refuses to expire a session before its server deadline');

  // -----------------------------------------------------------------------
  // Webhook signature and amount checks
  // -----------------------------------------------------------------------
  const badSignature = await request('POST', '/api/webhooks/mock', {
    raw: '{"event":"payment.captured"}',
    headers: { 'Content-Type': 'application/json', 'x-mock-signature': 'not-a-valid-signature' },
  });
  assert.equal(badSignature.status, 401);
  assert.equal(badSignature.json.error.code, 'INVALID_SIGNATURE');
  ok('a webhook with a bad signature is rejected');

  const unknownProvider = await request('POST', '/api/webhooks/razorpay', {
    raw: '{}',
    headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': 'deadbeef' },
  });
  assert.equal(unknownProvider.status, 404);
  ok('webhooks for an unconfigured provider are rejected');

  const wrongAmount = await signedWebhook({
    eventId: 'mockevt_wrong_amount',
    attemptId: attemptA.id,
    providerSessionId: attemptA.mockSessionId,
    paymentId: 'mockpay_wrong_amount',
    amountMinor: 1,
  });
  assert.equal(wrongAmount.status, 200);
  assert.equal(wrongAmount.json.outcome, 'amount_mismatch');
  assert.equal(wrongAmount.json.status, 'PENDING');
  const afterWrongAmount = await request('GET', '/api/checkout/status', { token: checkoutA });
  assert.equal(afterWrongAmount.json.state, 'pending');
  ok('a correctly signed webhook for the wrong amount cannot mark the order paid');

  // -----------------------------------------------------------------------
  // Approve, idempotent duplicate webhooks, verification token
  // -----------------------------------------------------------------------
  const approve = await request('POST', `/api/mock/sessions/${encodeURIComponent(attemptA.mockSessionId)}/simulate`, {
    body: { action: 'approve' },
  });
  assert.equal(approve.status, 200);
  assert.equal(approve.json.ok, true);
  assert.equal(approve.json.status, 'PAID');
  assert.equal(approve.json.outcome, 'paid');
  ok('Mock Approve runs a signed webhook through the verification path');

  const paidStatus = await request('GET', '/api/checkout/status', { token: checkoutA });
  assert.equal(paidStatus.status, 200);
  assert.equal(paidStatus.json.state, 'paid');
  assert.equal(paidStatus.json.attempt.status, 'PAID');
  assert.match(paidStatus.json.attempt.transactionId, /^mockpay_/);
  assert.equal(paidStatus.json.attempt.qrSvg, undefined);
  assert.equal(paidStatus.json.attempt.redirectUrl, undefined);
  assert.ok(Number.isFinite(paidStatus.json.attempt.paidAt));
  const paidA = paidStatus.json.attempt;
  assert.ok(paidA.verification && typeof paidA.verification.token === 'string');
  ok('PAID status exposes a receipt, clears QR material, and issues a signed verification token');

  const duplicateEventOverrides = {
    eventId: 'mockevt_duplicate_capture_1',
    attemptId: attemptA.id,
    providerSessionId: attemptA.mockSessionId,
    paymentId: 'mockpay_should_not_replace_receipt',
    amountMinor: 149900,
  };
  const firstDuplicate = await signedWebhook(duplicateEventOverrides);
  assert.equal(firstDuplicate.status, 200);
  assert.equal(firstDuplicate.json.changed, false);
  assert.equal(firstDuplicate.json.outcome, 'already_paid');
  const secondDuplicate = await signedWebhook(duplicateEventOverrides);
  assert.equal(secondDuplicate.status, 200);
  assert.equal(secondDuplicate.json.duplicate, true);
  const paidAgain = await request('GET', '/api/checkout/status', { token: checkoutA });
  assert.equal(paidAgain.json.attempt.transactionId, paidA.transactionId);
  assert.equal(paidAgain.json.attempt.paidAt, paidA.paidAt);
  ok('duplicate PAID webhooks are processed once and never replace the receipt');

  const verified = await request('POST', '/api/verify', {
    body: { token: paidA.verification.token },
  });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.valid, true);
  assert.equal(verified.json.payload.orderId, orderA.orderId);
  assert.equal(verified.json.payload.transactionId, paidA.transactionId);
  assert.equal(verified.json.payload.amountMinor, 149900);
  assert.equal(verified.json.payload.currency, 'INR');
  ok('the verification token validates and carries the confirmed payment claims');

  const tampered = paidA.verification.token.slice(0, -2) + (paidA.verification.token.endsWith('aa') ? 'bb' : 'aa');
  const tamperedResult = await request('POST', '/api/verify', { body: { token: tampered } });
  assert.equal(tamperedResult.json.valid, false);
  ok('a tampered verification token is rejected');

  const startAfterPaid = await request('POST', '/api/checkout/start', {
    token: checkoutA,
    body: { flow: 'qr' },
  });
  assert.equal(startAfterPaid.status, 200);
  assert.equal(startAfterPaid.json.state, 'paid');
  assert.equal(startAfterPaid.json.attempt.id, attemptA.id);
  ok('starting checkout again after PAID returns the receipt and creates no new attempt');

  // -----------------------------------------------------------------------
  // Reopening, single live checkout controller, return callback resume token
  // -----------------------------------------------------------------------
  const reopened = await request('POST', '/api/checkout/open', { token: repeatOrder.json.orderToken, body: {} });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.json.state, 'paid');
  assert.equal(reopened.json.attempt.id, attemptA.id);
  const checkoutA2 = reopened.json.checkoutToken;
  const oldController = await request('GET', '/api/checkout/status', { token: checkoutA });
  assert.equal(oldController.status, 401);
  assert.equal(oldController.json.error.code, 'INVALID_CHECKOUT_TOKEN');
  ok('opening a newer checkout controller revokes the older checkout token');

  const returnResponse = await fetch(`${BASE}/api/return/${encodeURIComponent(attemptA.id)}`, { redirect: 'manual' });
  assert.equal(returnResponse.status, 302);
  const location = returnResponse.headers.get('location');
  const resumeUrl = new URL(location);
  assert.equal(resumeUrl.origin + resumeUrl.pathname, `${HOST_ORIGIN}/`);
  const resumeToken = resumeUrl.searchParams.get('pc_resume');
  assert.match(resumeToken, /^rt_/);
  ok('the provider return URL only redirects to the host with a resume token');

  const resumed = await request('POST', '/api/checkout/open', { token: resumeToken, body: {} });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.json.state, 'paid');
  assert.equal(resumed.json.attempt.transactionId, paidA.transactionId);
  const resumedCheckout = resumed.json.checkoutToken;
  const reusedResume = await request('POST', '/api/checkout/open', { token: resumeToken, body: {} });
  assert.equal(reusedResume.status, 401);
  ok('the resume token rebuilds the paid receipt on the website and is single-use');

  // -----------------------------------------------------------------------
  // Failure, retry, expiry, cancellation and redirect flow
  // -----------------------------------------------------------------------
  const orderBResponse = await request('POST', '/api/orders', {
    headers: { 'Idempotency-Key': 'smoke-key-two-0002' },
    body: { items: [{ sku: 'starter-kit', quantity: 2 }] },
  });
  assert.equal(orderBResponse.status, 201);
  assert.equal(orderBResponse.json.amountMinor, 99800);
  const orderB = orderBResponse.json;

  const openedB = await request('POST', '/api/checkout/open', { token: orderB.orderToken, body: {} });
  assert.equal(openedB.status, 200);
  const checkoutB = openedB.json.checkoutToken;
  ok('a second order is priced independently (2 × Starter Kit = 99800 paise)');

  const startB = await request('POST', '/api/checkout/start', { token: checkoutB, body: { flow: 'qr' } });
  assert.equal(startB.status, 200);
  const attemptB1 = startB.json.attempt;

  const decline = await request('POST', `/api/mock/sessions/${encodeURIComponent(attemptB1.mockSessionId)}/simulate`, {
    body: { action: 'decline' },
  });
  assert.equal(decline.status, 200);
  assert.equal(decline.json.status, 'FAILED');
  const failedB = await request('GET', '/api/checkout/status', { token: checkoutB });
  assert.equal(failedB.json.state, 'failed');
  assert.equal(failedB.json.attempt.failureReason, 'declined');
  assert.equal(failedB.json.attempt.qrSvg, undefined);
  ok('Mock Decline moves the attempt to FAILED and removes its QR material');

  const retryB = await request('POST', '/api/checkout/start', { token: checkoutB, body: { flow: 'qr' } });
  assert.equal(retryB.status, 200);
  assert.equal(retryB.json.state, 'pending');
  assert.notEqual(retryB.json.attempt.id, attemptB1.id);
  assert.match(retryB.json.attempt.qrSvg, /^<svg/);
  const attemptB2 = retryB.json.attempt;
  ok('retrying after a failure creates a fresh attempt with a fresh QR code');

  const fastForward = await request('POST', `/api/mock/sessions/${encodeURIComponent(attemptB2.mockSessionId)}/simulate`, {
    body: { action: 'expire' },
  });
  assert.equal(fastForward.status, 200);
  assert.equal(fastForward.json.status, 'EXPIRED');
  const expiredB = await request('GET', '/api/checkout/status', { token: checkoutB });
  assert.equal(expiredB.json.state, 'expired');
  assert.equal(expiredB.json.attempt.failureReason, 'expired');
  assert.equal(expiredB.json.attempt.qrSvg, undefined);
  assert.equal(expiredB.json.attempt.mockSessionId, undefined);
  ok('Fast-forward expiry invalidates the attempt and hides QR material on the backend');

  const lateApprove = await request('POST', `/api/mock/sessions/${encodeURIComponent(attemptB2.mockSessionId)}/simulate`, {
    body: { action: 'approve' },
  });
  assert.equal(lateApprove.status, 409);
  assert.equal(lateApprove.json.error.code, 'MOCK_SESSION_CLOSED');
  const stillExpired = await request('GET', '/api/checkout/status', { token: checkoutB });
  assert.equal(stillExpired.json.state, 'expired');
  ok('an expired mock session cannot be approved later');

  const retryB3 = await request('POST', '/api/checkout/start', { token: checkoutB, body: { flow: 'qr' } });
  assert.equal(retryB3.status, 200);
  const attemptB3 = retryB3.json.attempt;
  assert.notEqual(attemptB3.id, attemptB2.id);
  const cancelB3 = await request('POST', '/api/checkout/cancel', { token: checkoutB, body: {} });
  assert.equal(cancelB3.status, 200);
  assert.equal(cancelB3.json.state, 'failed');
  assert.equal(cancelB3.json.attempt.failureReason, 'user_cancelled');
  ok('cancelling an open session marks it FAILED with reason user_cancelled and closes the QR');

  const redirectStart = await request('POST', '/api/checkout/start', { token: checkoutB, body: { flow: 'redirect' } });
  assert.equal(redirectStart.status, 200);
  assert.equal(redirectStart.json.state, 'pending');
  assert.equal(redirectStart.json.attempt.flow, 'redirect');
  assert.match(redirectStart.json.attempt.redirectUrl, new RegExp(`^${PUBLIC_BASE}/mock-checkout/`));
  const attemptB4 = redirectStart.json.attempt;
  ok('the app redirect flow returns a provider deep-link URL with the connector return callback');

  const mockPage = await fetch(attemptB4.redirectUrl);
  assert.equal(mockPage.status, 200);
  const mockHtml = await mockPage.text();
  assert.match(mockHtml, /Mock provider/);
  assert.match(mockHtml, /Confirm this test payment/);
  ok('the mock hosted payment page is served');

  const approveB4 = await request('POST', `/api/mock/sessions/${encodeURIComponent(attemptB4.mockSessionId)}/simulate`, {
    body: { action: 'approve' },
  });
  assert.equal(approveB4.status, 200);
  assert.equal(approveB4.json.status, 'PAID');
  const paidB = await request('GET', '/api/checkout/status', { token: checkoutB });
  assert.equal(paidB.json.state, 'paid');
  assert.equal(paidB.json.attempt.flow, 'redirect');
  assert.equal(paidB.json.attempt.transactionId !== undefined, true);
  assert.equal(paidB.json.attempt.redirectUrl, undefined);
  ok('approving the redirect flow confirms PAID and removes the redirect URL');

  const createAfterPaid = await request('POST', '/api/orders', {
    headers: { 'Idempotency-Key': 'smoke-key-two-0002' },
    body: { items: [{ sku: 'starter-kit', quantity: 2 }] },
  });
  assert.equal(createAfterPaid.status, 200);
  assert.equal(createAfterPaid.json.status, 'PAID');
  const reopenedPaidB = await request('POST', '/api/checkout/open', { token: createAfterPaid.json.orderToken, body: {} });
  assert.equal(reopenedPaidB.json.state, 'paid');
  assert.equal(reopenedPaidB.json.attempt.id, attemptB4.id);
  ok('an idempotent order request after payment returns PAID and reopens the same receipt');

  // The resume token from earlier is still usable once per token; the latest
  // controller for order B is still valid.
  const finalB = await request('GET', '/api/checkout/status', { token: reopenedPaidB.json.checkoutToken });
  assert.equal(finalB.json.state, 'paid');

  console.log(`\n${passed} checks passed. Mock flow, webhooks, tokens, CORS and state machine are working.`);
}

let failure = null;
try {
  await main();
} catch (error) {
  failure = error;
  console.error('\nSmoke test failed:');
  console.error(error && error.stack ? error.stack : error);
  if (serverLog) {
    console.error('\n--- server log ---');
    console.error(serverLog);
  }
} finally {
  await stopServer();
  for (const suffix of ['', '-shm', '-wal']) {
    try {
      fs.rmSync(DB_ABS + suffix, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

if (failure) process.exit(1);
process.exit(0);

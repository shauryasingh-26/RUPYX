import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db.js';
import { logger as baseLogger } from '../src/logger.js';
import { createAdapter } from '../src/providers/index.js';
import { CheckoutService } from '../src/checkoutService.js';
import { createApp } from '../src/app.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-upi-test-'));
const dbPath = path.join(tmpDir, 'upi-test.sqlite');
const port = 3188;
const baseUrl = `http://127.0.0.1:${port}`;
const adminPassword = 'test-admin-password-123';

const config = loadConfig({
  ...process.env,
  HOST: '127.0.0.1',
  PORT: String(port),
  PUBLIC_BASE_URL: baseUrl,
  HOST_ORIGIN: 'http://localhost:8080',
  HOST_RETURN_URL: 'http://localhost:8080/',
  DB_PATH: dbPath,
  PAYMENT_PROVIDER: 'upi',
  UPI_VPA: 'merchant@okaxis',
  UPI_MERCHANT_NAME: 'Test Merchant',
  ADMIN_PASSWORD: adminPassword,
  VERIFICATION_SECRET: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
});

const logger = { info() {}, warn() {}, error: (...a) => console.error(...a), critical: (...a) => console.error(...a) };
const db = createDb(config.dbPathRaw);
const adapter = createAdapter(config, logger);
const service = new CheckoutService({ db, config, adapter, logger });
const app = createApp({ service, adapter, config, logger });

const server = await new Promise((resolve) => {
  const s = app.listen(port, '127.0.0.1', () => resolve(s));
});

async function req(p, opts = {}) {
  const res = await fetch(`${baseUrl}${p}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // HTML/text response
  }
  return { status: res.status, json, text };
}

try {
  // 1. Health check
  const h = await req('/healthz');
  assert.equal(h.status, 200);
  assert.equal(h.json.provider, 'upi');

  // 2. Create order + open + start QR
  const ord1 = await req('/api/orders', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'upi-test-1' },
    body: JSON.stringify({ items: [{ sku: 'pro-plan', quantity: 1 }] }),
  });
  assert.equal(ord1.status, 201);

  const open1 = await req('/api/checkout/open', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ord1.json.orderToken}` },
  });
  assert.equal(open1.status, 200);
  assert.equal(open1.json.provider, 'upi');

  const qr1 = await req('/api/checkout/start', {
    method: 'POST',
    headers: { Authorization: `Bearer ${open1.json.checkoutToken}` },
    body: JSON.stringify({ flow: 'qr' }),
  });
  assert.equal(qr1.status, 200);
  assert.ok(qr1.json.attempt.qrSvg.includes('<svg'));

  // 3. Submit UTR
  const utrRes = await req('/api/checkout/utr', {
    method: 'POST',
    headers: { Authorization: `Bearer ${open1.json.checkoutToken}` },
    body: JSON.stringify({ utr: '412345678901' }),
  });
  assert.equal(utrRes.status, 200);
  assert.equal(utrRes.json.attempt.utr, '412345678901');

  // 4. Admin auth & dashboard
  const adminHtml = await req('/admin');
  assert.equal(adminHtml.status, 200);
  assert.ok(adminHtml.text.includes('merchant@okaxis'));

  const badAdmin = await req('/api/admin/attempts', {
    headers: { 'x-admin-password': 'wrong' },
  });
  assert.equal(badAdmin.status, 401);

  const listRes = await req('/api/admin/attempts', {
    headers: { 'x-admin-password': adminPassword },
  });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.attempts[0].utr, '412345678901');

  // 5. Admin approves -> PAID + verifiable token
  const approveRes = await req(`/api/admin/attempts/${qr1.json.attempt.id}/decide`, {
    method: 'POST',
    headers: { 'x-admin-password': adminPassword },
    body: JSON.stringify({ action: 'approve' }),
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.json.status, 'PAID');

  const status1 = await req('/api/checkout/status', {
    headers: { Authorization: `Bearer ${open1.json.checkoutToken}` },
  });
  assert.equal(status1.json.state, 'paid');
  assert.equal(status1.json.attempt.transactionId, '412345678901');

  const verify1 = await req('/api/verify', {
    method: 'POST',
    body: JSON.stringify({ token: status1.json.attempt.verification.token }),
  });
  assert.equal(verify1.json.valid, true);
  assert.equal(verify1.json.payload.amountMinor, 149900);

  // 6. Redirect flow + Admin decline
  const ord2 = await req('/api/orders', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'upi-test-2' },
    body: JSON.stringify({ items: [{ sku: 'starter-kit', quantity: 1 }] }),
  });
  const open2 = await req('/api/checkout/open', {
    method: 'POST',
    headers: { Authorization: `Bearer ${ord2.json.orderToken}` },
  });
  const red2 = await req('/api/checkout/start', {
    method: 'POST',
    headers: { Authorization: `Bearer ${open2.json.checkoutToken}` },
    body: JSON.stringify({ flow: 'redirect' }),
  });
  assert.ok(red2.json.attempt.redirectUrl.startsWith('upi://pay?'));
  assert.ok(red2.json.attempt.redirectUrl.includes('pa=merchant%40okaxis'));

  const decRes = await req(`/api/admin/attempts/${red2.json.attempt.id}/decide`, {
    method: 'POST',
    headers: { 'x-admin-password': adminPassword },
    body: JSON.stringify({ action: 'decline' }),
  });
  assert.equal(decRes.status, 200);
  assert.equal(decRes.json.status, 'FAILED');

  console.log('All Direct UPI checks passed!');
} finally {
  server.close();
  db.close();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Windows may briefly hold the SQLite WAL file lock after close.
  }
}

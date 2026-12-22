import QRCode from 'qrcode';
import { PaymentProviderAdapter } from './PaymentProviderAdapter.js';
import { AppError } from '../errors.js';
import { hmacSha256Hex, randomId, sha256Hex, timingSafeEqualString } from '../security.js';

function header(headers, name) {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === wanted) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

/**
 * Sandbox adapter. It needs no API keys and hosts a tiny mock payment page.
 * "Approve", "Decline" and "Fast-forward expiry" all create a signed webhook
 * and send it through the same verification path as a real provider.
 */
export class MockAdapter extends PaymentProviderAdapter {
  constructor({ webhookSecret, publicBaseUrl, logger }) {
    super('mock');
    this.webhookSecret = webhookSecret;
    this.publicBaseUrl = publicBaseUrl;
    this.logger = logger;
    this.sessions = new Map();
  }

  async createPaymentSession({ attempt, order, flow, expiresAt, returnUrl }) {
    const providerSessionId = randomId('mock_sess_', 12);
    const mockPageUrl = `${this.publicBaseUrl}/mock-checkout/${encodeURIComponent(providerSessionId)}?flow=${encodeURIComponent(flow)}`;

    const session = {
      providerSessionId,
      attemptId: attempt.id,
      orderId: order.id,
      flow,
      status: 'PENDING',
      amountMinor: order.amountMinor,
      currency: order.currency,
      expiresAt,
      returnUrl,
      paymentId: null,
      paidAt: null,
      failureReason: null,
      createdAt: Date.now(),
    };

    if (flow === 'redirect') {
      session.redirectUrl = mockPageUrl;
      this.sessions.set(providerSessionId, session);
      return { providerSessionId, redirectUrl: mockPageUrl };
    }

    // The QR encodes a mock payment page. "Approve" on that page simulates a
    // UPI app paying this exact order.
    const qrSvg = await QRCode.toString(mockPageUrl, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 280,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    session.qrPayload = mockPageUrl;
    this.sessions.set(providerSessionId, session);
    return { providerSessionId, qrSvg };
  }

  verifyWebhookSignature(rawBody, headers) {
    const signature = header(headers, 'x-mock-signature');
    if (!signature) return false;
    const raw = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
    const expected = hmacSha256Hex(this.webhookSecret, raw);
    return timingSafeEqualString(signature, expected);
  }

  parseWebhook(rawBody) {
    let event;
    try {
      event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || ''));
    } catch {
      throw new AppError(400, 'INVALID_WEBHOOK', 'Webhook payload is not valid JSON.');
    }
    const data = event && typeof event.data === 'object' && event.data ? event.data : {};
    const raw = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
    const base = {
      eventId: typeof event.id === 'string' && event.id ? event.id : `mock_${sha256Hex(raw)}`,
      eventType: typeof event.event === 'string' ? event.event : 'unknown',
      providerSessionId: typeof data.providerSessionId === 'string' ? data.providerSessionId : null,
      attemptRef: typeof data.attemptId === 'string' ? data.attemptId : null,
      providerPaymentId: typeof data.paymentId === 'string' ? data.paymentId : null,
      amountMinor: Number.isInteger(data.amountMinor) ? data.amountMinor : undefined,
      currency: typeof data.currency === 'string' ? data.currency : undefined,
      paidAt: Number.isInteger(data.paidAt) ? data.paidAt : undefined,
      reason: typeof data.reason === 'string' ? data.reason : undefined,
    };

    if (event.event === 'payment.captured') return { ...base, outcome: 'PAID' };
    if (event.event === 'payment.failed') return { ...base, outcome: 'FAILED', reason: data.reason || 'declined' };
    if (event.event === 'session.expired') return { ...base, outcome: 'EXPIRED', reason: data.reason || 'expired' };
    return { ...base, outcome: 'IGNORED' };
  }

  async fetchPaymentStatus({ attempt }) {
    const session = this.sessions.get(attempt.provider_session_id);
    if (!session) return { outcome: 'PENDING' };
    if (session.status === 'PAID') {
      return {
        outcome: 'PAID',
        providerPaymentId: session.paymentId,
        amountMinor: session.amountMinor,
        currency: session.currency,
        paidAt: session.paidAt,
      };
    }
    if (session.status === 'FAILED') return { outcome: 'FAILED', reason: session.failureReason || 'declined' };
    if (session.status === 'EXPIRED') return { outcome: 'EXPIRED', reason: 'expired' };
    return { outcome: 'PENDING' };
  }

  async cancelOrExpireSession({ attempt }) {
    const session = this.sessions.get(attempt.provider_session_id);
    if (session && session.status === 'PENDING') {
      session.status = 'EXPIRED';
      session.failureReason = 'expired';
      session.closedAt = Date.now();
    }
  }

  getSession(providerSessionId) {
    return this.sessions.get(providerSessionId) || null;
  }

  /**
   * Test-panel hook. Returns a signed webhook body for the service to process.
   * It deliberately does NOT change connector state directly.
   */
  simulate(providerSessionId, action) {
    const session = this.sessions.get(providerSessionId);
    if (!session) {
      throw new AppError(404, 'MOCK_SESSION_NOT_FOUND', 'This mock payment session does not exist.');
    }
    if (!['approve', 'decline', 'expire'].includes(action)) {
      throw new AppError(400, 'INVALID_MOCK_ACTION', 'Action must be approve, decline or expire.');
    }
    if (session.status === 'PAID') {
      throw new AppError(409, 'MOCK_SESSION_CLOSED', 'This payment is already approved.');
    }
    if (session.status === 'FAILED') {
      throw new AppError(409, 'MOCK_SESSION_CLOSED', 'This payment is already declined.');
    }
    if (session.status === 'EXPIRED' && action !== 'expire') {
      throw new AppError(409, 'MOCK_SESSION_CLOSED', 'This payment session has expired.');
    }

    const now = Date.now();
    let eventName;
    let reason = null;

    if (action === 'approve') {
      session.status = 'PAID';
      session.paymentId = randomId('mockpay_', 10);
      session.paidAt = now;
      eventName = 'payment.captured';
    } else if (action === 'decline') {
      session.status = 'FAILED';
      session.failureReason = 'declined';
      session.paymentId = randomId('mockfail_', 10);
      eventName = 'payment.failed';
      reason = 'declined';
    } else {
      session.status = 'EXPIRED';
      session.failureReason = 'expired';
      session.closedAt = now;
      eventName = 'session.expired';
      reason = 'expired';
    }

    const event = {
      id: randomId('mockevt_', 12),
      event: eventName,
      created_at: Math.floor(now / 1000),
      data: {
        attemptId: session.attemptId,
        providerSessionId: session.providerSessionId,
        paymentId: session.paymentId || null,
        amountMinor: session.amountMinor,
        currency: session.currency,
        paidAt: action === 'approve' ? now : undefined,
        reason: reason || undefined,
      },
    };
    const rawBody = JSON.stringify(event);
    const signature = hmacSha256Hex(this.webhookSecret, rawBody);
    return { rawBody, signature, attemptId: session.attemptId, eventId: event.id };
  }
}

import QRCode from 'qrcode';
import { PaymentProviderAdapter } from './PaymentProviderAdapter.js';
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
 * Direct UPI adapter. Needs zero third-party API keys — only your UPI ID (VPA).
 * Generates standard `upi://pay` QR codes and deep links. Payments are confirmed
 * via the built-in `/admin` dashboard (optionally matching a customer-submitted UTR),
 * which signs an internal event and runs through the standard webhook state machine.
 */
export class UpiAdapter extends PaymentProviderAdapter {
  constructor({ vpa, merchantName, verificationSecret, logger }) {
    super('upi');
    this.vpa = vpa;
    this.merchantName = merchantName || 'Merchant';
    this.webhookSecret = hmacSha256Hex(verificationSecret, 'upi-internal-webhook');
    this.logger = logger;
  }

  buildUpiUri({ attemptId, orderId, amountMinor, currency }) {
    const amountMajor = (amountMinor / 100).toFixed(2);
    const params = new URLSearchParams({
      pa: this.vpa,
      pn: this.merchantName,
      tr: attemptId,
      tn: `Order ${orderId}`,
      am: amountMajor,
      cu: currency || 'INR',
    });
    return `upi://pay?${params.toString()}`;
  }

  async createPaymentSession({ attempt, order, flow }) {
    const providerSessionId = randomId('upi_sess_', 12);
    const upiUri = this.buildUpiUri({
      attemptId: attempt.id,
      orderId: order.id,
      amountMinor: order.amountMinor,
      currency: order.currency,
    });

    if (flow === 'redirect') {
      return { providerSessionId, redirectUrl: upiUri };
    }

    const qrSvg = await QRCode.toString(upiUri, {
      type: 'svg',
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 280,
      color: { dark: '#0f172a', light: '#ffffff' },
    });
    return { providerSessionId, qrSvg };
  }

  verifyWebhookSignature(rawBody, headers) {
    const signature = header(headers, 'x-upi-signature');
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
      return { eventId: sha256Hex(rawBody || ''), eventType: 'invalid', outcome: 'IGNORED' };
    }

    const eventType = String(event?.event || 'unknown');
    const eventId = String(event?.id || sha256Hex(rawBody || ''));
    const data = event?.data && typeof event.data === 'object' ? event.data : {};

    if (eventType === 'payment.captured') {
      return {
        eventId,
        eventType,
        outcome: 'PAID',
        providerSessionId: data.providerSessionId,
        attemptRef: data.attemptId,
        providerPaymentId: data.paymentId,
        amountMinor: data.amountMinor,
        currency: data.currency,
        paidAt: data.paidAt || Date.now(),
      };
    }

    if (eventType === 'payment.failed') {
      return {
        eventId,
        eventType,
        outcome: 'FAILED',
        providerSessionId: data.providerSessionId,
        attemptRef: data.attemptId,
        reason: data.reason || 'declined_by_merchant',
      };
    }

    return { eventId, eventType, outcome: 'IGNORED' };
  }

  async fetchPaymentStatus() {
    // Direct UPI has no external gateway API to poll; confirmation comes from /admin.
    return { outcome: 'PENDING' };
  }

  async cancelOrExpireSession() {
    // Nothing remote to cancel for a direct UPI intent URI.
  }

  buildSignedDecision({ attempt, order, action, transactionId }) {
    const isApprove = action === 'approve';
    const cleanTx =
      typeof transactionId === 'string' && transactionId.trim()
        ? transactionId.trim().slice(0, 64)
        : attempt.utr || randomId('upi_tx_', 8);

    const payload = {
      id: randomId('upievt_', 10),
      event: isApprove ? 'payment.captured' : 'payment.failed',
      created_at: Math.floor(Date.now() / 1000),
      data: {
        attemptId: attempt.id,
        providerSessionId: attempt.provider_session_id,
        paymentId: cleanTx,
        amountMinor: order.amount_minor,
        currency: order.currency,
        paidAt: Date.now(),
        reason: isApprove ? undefined : 'declined_by_merchant',
      },
    };
    const rawBody = Buffer.from(JSON.stringify(payload), 'utf8');
    const signature = hmacSha256Hex(this.webhookSecret, rawBody.toString('utf8'));
    return { rawBody, signature };
  }
}

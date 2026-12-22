import { PaymentProviderAdapter } from './PaymentProviderAdapter.js';
import { AppError } from '../errors.js';
import { hmacSha256Hex, sha256Hex, timingSafeEqualString } from '../security.js';

function header(headers, name) {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() === wanted) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

function toUnixSeconds(ms) {
  return Math.floor(ms / 1000);
}

const PROVIDER_MIN_EXPIRY_WINDOW_MS = 16 * 60 * 1000;

/**
 * Razorpay adapter.
 *
 * - Redirect / app flow uses a Razorpay Payment Link. On mobile, the hosted
 *   link page offers UPI intent apps; on desktop it is a normal checkout page.
 * - QR flow uses a single-use, fixed-amount UPI QR Code.
 *
 * Razorpay requires the provider-side expiry to be at least 15 minutes away.
 * The connector still owns the shorter QR timeout: at expiry it calls
 * cancelOrExpireSession(), which cancels the link or closes the QR code.
 */
export class RazorpayAdapter extends PaymentProviderAdapter {
  constructor({ keyId, keySecret, webhookSecret, apiBase, logger, merchantName }) {
    super('razorpay');
    this.keyId = keyId;
    this.keySecret = keySecret;
    this.webhookSecret = webhookSecret;
    this.apiBase = apiBase;
    this.logger = logger;
    this.merchantName = merchantName || 'Payment';
    this.authHeader = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
  }

  async _request(method, path, body) {
    let response;
    try {
      response = await fetch(`${this.apiBase}${path}`, {
        method,
        headers: {
          Authorization: this.authHeader,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      });
    } catch (error) {
      this.logger?.warn('razorpay_request_network_error', { method, path, error: error?.name || 'Error' });
      throw new AppError(502, 'PROVIDER_UNAVAILABLE', 'The payment provider did not respond. Please try again.');
    }

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok) {
      const description =
        data && data.error && typeof data.error.description === 'string'
          ? data.error.description.slice(0, 240)
          : 'Unknown provider error';
      this.logger?.warn('razorpay_request_failed', {
        method,
        path,
        status: response.status,
        description,
      });
      throw new AppError(502, 'PROVIDER_ERROR', 'The payment provider rejected the request. Please try again.');
    }
    return data || {};
  }

  async createPaymentSession({ attempt, order, flow, expiresAt, returnUrl }) {
    const now = Date.now();
    const providerExpirySeconds = Math.max(
      toUnixSeconds(expiresAt),
      toUnixSeconds(now + PROVIDER_MIN_EXPIRY_WINDOW_MS),
    );
    const notes = {
      connector_attempt_id: attempt.id,
      connector_order_id: order.id,
    };

    if (flow === 'redirect') {
      const link = await this._request('POST', '/payment_links', {
        amount: order.amountMinor,
        currency: order.currency,
        accept_partial: false,
        reference_id: attempt.id,
        description: `Order ${order.id}`,
        callback_url: returnUrl,
        callback_method: 'get',
        expire_by: providerExpirySeconds,
        notify: { sms: false, email: false },
        reminder_enable: false,
        notes,
      });
      if (!link || typeof link.id !== 'string' || typeof link.short_url !== 'string') {
        throw new AppError(502, 'PROVIDER_BAD_RESPONSE', 'The payment provider returned an incomplete session.');
      }
      return { providerSessionId: link.id, redirectUrl: link.short_url };
    }

    const qr = await this._request('POST', '/payments/qr_codes', {
      type: 'upi_qr',
      name: `Order ${order.id}`.slice(0, 100),
      usage: 'single_use',
      fixed_amount: true,
      payment_amount: order.amountMinor,
      currency: order.currency,
      description: `${this.merchantName} order ${order.id}`.slice(0, 200),
      close_by: providerExpirySeconds,
      notes,
    });
    if (!qr || typeof qr.id !== 'string' || typeof qr.image_url !== 'string') {
      throw new AppError(502, 'PROVIDER_BAD_RESPONSE', 'The payment provider returned an incomplete QR code.');
    }
    return { providerSessionId: qr.id, qrImageUrl: qr.image_url };
  }

  verifyWebhookSignature(rawBody, headers) {
    const signature = header(headers, 'x-razorpay-signature');
    if (!signature) return false;
    const raw = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
    const expected = hmacSha256Hex(this.webhookSecret, raw);
    return timingSafeEqualString(signature, expected);
  }

  parseWebhook(rawBody, headers) {
    let body;
    try {
      body = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || ''));
    } catch {
      throw new AppError(400, 'INVALID_WEBHOOK', 'Webhook payload is not valid JSON.');
    }
    const raw = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
    const eventType = typeof body.event === 'string' ? body.event : 'unknown';
    const eventId =
      header(headers, 'x-razorpay-event-id') ||
      header(headers, 'x-razorpay-webhook-id') ||
      `rzp_${sha256Hex(raw)}`;
    const payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
    const link = payload.payment_link?.entity || null;
    const payment = payload.payment?.entity || null;
    const qr = payload.qr_code?.entity || null;

    const base = {
      eventId,
      eventType,
      providerSessionId: null,
      attemptRef: null,
      providerPaymentId: null,
      amountMinor: undefined,
      currency: undefined,
      paidAt: undefined,
      reason: eventType,
    };

    if (eventType === 'payment_link.paid' && link && typeof link.id === 'string') {
      const firstPayment = Array.isArray(link.payments) ? link.payments.find((p) => p?.status === 'captured') || link.payments[0] : null;
      return {
        ...base,
        outcome: 'PAID',
        providerSessionId: link.id,
        attemptRef: link.notes?.connector_attempt_id || null,
        providerPaymentId: payment?.id || firstPayment?.payment_id || null,
        amountMinor: payment?.amount ?? link.amount_paid ?? link.amount,
        currency: payment?.currency || link.currency,
        paidAt: payment?.created_at ? payment.created_at * 1000 : undefined,
        reason: 'payment_link_paid',
      };
    }

    if ((eventType === 'payment_link.cancelled' || eventType === 'payment_link.expired') && link && typeof link.id === 'string') {
      return { ...base, outcome: 'EXPIRED', providerSessionId: link.id, reason: eventType };
    }

    if (eventType === 'qr_code.credited' && qr && typeof qr.id === 'string') {
      return {
        ...base,
        outcome: 'PAID',
        providerSessionId: qr.id,
        attemptRef: qr.notes?.connector_attempt_id || null,
        providerPaymentId: payment?.id || null,
        amountMinor: payment?.amount ?? qr.payment_amount,
        currency: payment?.currency || qr.currency,
        paidAt: payment?.created_at ? payment.created_at * 1000 : undefined,
        reason: 'qr_code_credited',
      };
    }

    if (eventType === 'qr_code.closed' && qr && typeof qr.id === 'string') {
      // A single-use QR closes after payment as well as after expiry.
      // Ask the provider for the truth before choosing PAID or EXPIRED.
      const hasPayment = Number(qr.payments_count_received) > 0;
      return {
        ...base,
        outcome: hasPayment ? 'CHECK_STATUS' : 'EXPIRED',
        providerSessionId: qr.id,
        attemptRef: qr.notes?.connector_attempt_id || null,
        reason: 'qr_code_closed',
      };
    }

    if (eventType === 'payment.captured' && payment && typeof payment.id === 'string') {
      const attemptRef = payment.notes?.connector_attempt_id || null;
      if (!attemptRef) return { ...base, outcome: 'IGNORED' };
      return {
        ...base,
        outcome: 'PAID',
        attemptRef,
        providerPaymentId: payment.id,
        amountMinor: payment.amount,
        currency: payment.currency,
        paidAt: payment.created_at ? payment.created_at * 1000 : undefined,
        reason: 'payment_captured',
      };
    }

    // Other events (including payment.failed) are ignored on purpose.
    // Razorpay lets a customer retry a failed card/UPI attempt on the same
    // payment link or QR, so one failed try must not close the session.
    return { ...base, outcome: 'IGNORED' };
  }

  async fetchPaymentStatus({ attempt }) {
    const id = attempt.provider_session_id;
    if (!id) return { outcome: 'PENDING' };

    if (attempt.flow === 'redirect') {
      const link = await this._request('GET', `/payment_links/${encodeURIComponent(id)}`);
      if (link.status === 'paid') {
        const payments = Array.isArray(link.payments) ? link.payments : [];
        const payment = payments.find((p) => p?.status === 'captured') || payments[0] || null;
        return {
          outcome: 'PAID',
          providerPaymentId: payment?.payment_id || null,
          amountMinor: payment?.amount ?? link.amount_paid ?? link.amount,
          currency: link.currency,
          paidAt: payment?.created_at ? payment.created_at * 1000 : undefined,
        };
      }
      if (link.status === 'expired' || link.status === 'cancelled') {
        return { outcome: 'EXPIRED', reason: `payment_link_${link.status}` };
      }
      return { outcome: 'PENDING' };
    }

    const qr = await this._request('GET', `/payments/qr_codes/${encodeURIComponent(id)}`);
    if (Number(qr.payments_count_received) > 0) {
      const list = await this._request('GET', `/payments/qr_codes/${encodeURIComponent(id)}/payments`);
      const items = Array.isArray(list.items) ? list.items : [];
      const payment = items.find((p) => p?.status === 'captured') || items[0] || null;
      if (payment) {
        return {
          outcome: 'PAID',
          providerPaymentId: payment.id || payment.payment_id || null,
          amountMinor: payment.amount,
          currency: payment.currency || qr.currency,
          paidAt: payment.created_at ? payment.created_at * 1000 : undefined,
        };
      }
    }
    if (qr.status === 'closed') return { outcome: 'EXPIRED', reason: 'qr_closed' };
    return { outcome: 'PENDING' };
  }

  async cancelOrExpireSession({ attempt }) {
    const id = attempt.provider_session_id;
    if (!id) return;
    if (attempt.flow === 'redirect') {
      await this._request('POST', `/payment_links/${encodeURIComponent(id)}/cancel`, {});
    } else {
      await this._request('POST', `/payments/qr_codes/${encodeURIComponent(id)}/close`, {});
    }
  }
}

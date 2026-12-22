/**
 * PaymentProviderAdapter is the single contract between the checkout engine
 * and a payment provider. To add a provider, implement these methods and
 * register the adapter in src/providers/index.js. No frontend or host-site
 * code needs to change.
 *
 * All amounts are integer minor units (for example paise for INR).
 *
 * createPaymentSession(input) -> Promise<{
 *   providerSessionId: string,
 *   redirectUrl?: string,   // required when flow === 'redirect'
 *   qrSvg?: string,         // optional inline SVG for flow === 'qr'
 *   qrImageUrl?: string,    // optional HTTPS image URL for flow === 'qr'
 * }>
 *   input = { attempt, order, flow: 'redirect' | 'qr', expiresAt, returnUrl }
 *
 * verifyWebhookSignature(rawBody, headers) -> boolean
 *   rawBody is the exact Buffer received on the webhook route.
 *
 * parseWebhook(rawBody, headers) -> {
 *   eventId, eventType,
 *   outcome: 'PAID' | 'FAILED' | 'EXPIRED' | 'CHECK_STATUS' | 'IGNORED',
 *   providerSessionId?, attemptRef?, providerPaymentId?,
 *   amountMinor?, currency?, paidAt?, reason?
 * }
 *   Only called after verifyWebhookSignature returned true.
 *
 * fetchPaymentStatus({ attempt }) -> Promise<{
 *   outcome: 'PAID' | 'FAILED' | 'EXPIRED' | 'PENDING',
 *   providerPaymentId?, amountMinor?, currency?, paidAt?, reason?
 * }>
 *
 * cancelOrExpireSession({ attempt }) -> Promise<void>
 *   Must make the provider session unusable. Called on expiry and cancel.
 */
export class PaymentProviderAdapter {
  constructor(name) {
    this.name = name;
  }

  // eslint-disable-next-line no-unused-vars
  async createPaymentSession(input) {
    throw new Error(`${this.name}: createPaymentSession is not implemented`);
  }

  // eslint-disable-next-line no-unused-vars
  verifyWebhookSignature(rawBody, headers) {
    throw new Error(`${this.name}: verifyWebhookSignature is not implemented`);
  }

  // eslint-disable-next-line no-unused-vars
  parseWebhook(rawBody, headers) {
    throw new Error(`${this.name}: parseWebhook is not implemented`);
  }

  // eslint-disable-next-line no-unused-vars
  async fetchPaymentStatus(input) {
    throw new Error(`${this.name}: fetchPaymentStatus is not implemented`);
  }

  // eslint-disable-next-line no-unused-vars
  async cancelOrExpireSession(input) {
    throw new Error(`${this.name}: cancelOrExpireSession is not implemented`);
  }
}

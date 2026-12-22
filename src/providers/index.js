import { MockAdapter } from './MockAdapter.js';
import { RazorpayAdapter } from './RazorpayAdapter.js';
import { UpiAdapter } from './UpiAdapter.js';

/**
 * Build the one adapter selected by PAYMENT_PROVIDER. Swap the provider by
 * changing .env only; the API, state machine, and widget stay the same.
 */
export function createAdapter(config, logger) {
  if (config.provider === 'mock') {
    return new MockAdapter({
      webhookSecret: config.mockWebhookSecret,
      publicBaseUrl: config.publicBaseUrl,
      logger,
    });
  }
  if (config.provider === 'razorpay') {
    return new RazorpayAdapter({
      keyId: config.razorpayKeyId,
      keySecret: config.razorpayKeySecret,
      webhookSecret: config.razorpayWebhookSecret,
      apiBase: config.razorpayApiBase,
      merchantName: config.merchantName,
      logger,
    });
  }
  if (config.provider === 'upi') {
    return new UpiAdapter({
      vpa: config.upiVpa,
      merchantName: config.upiMerchantName,
      verificationSecret: config.verificationSecret,
      logger,
    });
  }
  throw new Error(`Unsupported payment provider: ${config.provider}`);
}

import 'dotenv/config';

function stripTrailingSlash(value) {
  return value.replace(/\/+$/, '');
}

function parseOrigin(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL, for example http://localhost:8080.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http or https.`);
  }
  return url.origin;
}

function parseHttpUrl(value, name) {
  if (!value) return '';
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute http(s) URL.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${name} must use http or https.`);
  }
  return url.href;
}

export function loadConfig(env = process.env) {
  // Read from the supplied environment, while keeping dotenv's .env loading.
  const read = (name, fallback = '') => {
    const value = env[name];
    return value === undefined || value === null ? fallback : String(value).trim();
  };
  const readInt = (name, fallback) => {
    const raw = read(name, '');
    if (raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value)) throw new Error(`${name} must be an integer.`);
    return value;
  };
  const port = readInt('PORT', 3000);
  if (port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');

  const provider = read('PAYMENT_PROVIDER', 'mock').toLowerCase();
  if (!['mock', 'razorpay', 'upi'].includes(provider)) {
    throw new Error('PAYMENT_PROVIDER must be "mock", "razorpay", or "upi".');
  }

  const publicBaseUrl = stripTrailingSlash(
    parseHttpUrl(read('PUBLIC_BASE_URL', `http://localhost:${port}`), 'PUBLIC_BASE_URL'),
  );
  const hostOrigin = parseOrigin(read('HOST_ORIGIN', 'http://localhost:8080'), 'HOST_ORIGIN');
  const hostReturnUrl = parseHttpUrl(
    read('HOST_RETURN_URL', `${hostOrigin}/`),
    'HOST_RETURN_URL',
  );
  const successRedirectUrl = parseHttpUrl(read('SUCCESS_REDIRECT_URL', ''), 'SUCCESS_REDIRECT_URL');

  const currency = read('CURRENCY', 'INR').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('CURRENCY must be a 3-letter ISO code.');

  const qrTimeoutSeconds = readInt('QR_TIMEOUT_SECONDS', 300);
  if (qrTimeoutSeconds < 30 || qrTimeoutSeconds > 7200) {
    throw new Error('QR_TIMEOUT_SECONDS must be between 30 and 7200.');
  }

  const autoRedirectMs = readInt('AUTO_REDIRECT_MS', 1100);
  if (autoRedirectMs < 0 || autoRedirectMs > 30000) {
    throw new Error('AUTO_REDIRECT_MS must be between 0 and 30000.');
  }

  const successAutoContinueSeconds = readInt('SUCCESS_AUTO_CONTINUE_SECONDS', 5);
  if (successAutoContinueSeconds < 1 || successAutoContinueSeconds > 60) {
    throw new Error('SUCCESS_AUTO_CONTINUE_SECONDS must be between 1 and 60.');
  }

  const statusPollMs = readInt('STATUS_POLL_MS', 2000);
  if (statusPollMs < 500 || statusPollMs > 10000) {
    throw new Error('STATUS_POLL_MS must be between 500 and 10000.');
  }

  const verificationTtlSeconds = readInt('VERIFICATION_TTL_SECONDS', 300);
  if (verificationTtlSeconds < 30 || verificationTtlSeconds > 3600) {
    throw new Error('VERIFICATION_TTL_SECONDS must be between 30 and 3600.');
  }

  const verificationSecret = read('VERIFICATION_SECRET', '');
  if (verificationSecret.length < 32) {
    throw new Error('VERIFICATION_SECRET must be set to at least 32 characters. See .env.example.');
  }

  const mockWebhookSecret = read('MOCK_WEBHOOK_SECRET', '');
  if (provider === 'mock' && mockWebhookSecret.length < 16) {
    throw new Error('MOCK_WEBHOOK_SECRET must be set (16+ characters) when PAYMENT_PROVIDER=mock.');
  }

  const razorpayKeyId = read('RAZORPAY_KEY_ID', '');
  const razorpayKeySecret = read('RAZORPAY_KEY_SECRET', '');
  const razorpayWebhookSecret = read('RAZORPAY_WEBHOOK_SECRET', '');
  if (provider === 'razorpay') {
    if (!razorpayKeyId || !razorpayKeySecret || !razorpayWebhookSecret) {
      throw new Error(
        'RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET and RAZORPAY_WEBHOOK_SECRET are required when PAYMENT_PROVIDER=razorpay.',
      );
    }
  }

  const upiVpa = read('UPI_VPA', '');
  const upiMerchantName = read('UPI_MERCHANT_NAME', '') || read('MERCHANT_NAME', 'My Personal Site') || 'My Personal Site';
  const adminPassword = read('ADMIN_PASSWORD', '');
  if (provider === 'upi') {
    if (!/^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9.-]{2,}$/.test(upiVpa)) {
      throw new Error('UPI_VPA must be a valid UPI ID (e.g. yourname@okaxis) when PAYMENT_PROVIDER=upi.');
    }
    if (adminPassword.length < 8) {
      throw new Error('ADMIN_PASSWORD must be at least 8 characters when PAYMENT_PROVIDER=upi.');
    }
  }

  const trustProxyRaw = read('TRUST_PROXY', '0');
  const trustProxy = trustProxyRaw === '1' || trustProxyRaw.toLowerCase() === 'true';

  const dbPathRaw = read('DB_PATH', './data/connector.sqlite');

  return Object.freeze({
    host: read('HOST', '127.0.0.1'),
    port,
    publicBaseUrl,
    hostOrigin,
    hostReturnUrl,
    successRedirectUrl,
    trustProxy,
    dbPathRaw,
    merchantName: read('MERCHANT_NAME', 'My Personal Site') || 'My Personal Site',
    currency,
    provider,
    qrTimeoutMs: qrTimeoutSeconds * 1000,
    qrTimeoutSeconds,
    autoRedirectMs,
    successAutoContinueSeconds,
    statusPollMs,
    orderTokenTtlMs: readInt('ORDER_TOKEN_TTL_SECONDS', 900) * 1000,
    resumeTokenTtlMs: readInt('RESUME_TOKEN_TTL_SECONDS', 120) * 1000,
    checkoutTokenTtlMs: readInt('CHECKOUT_TOKEN_TTL_SECONDS', 1800) * 1000,
    verificationTtlSeconds,
    verificationSecret,
    mockWebhookSecret,
    razorpayKeyId,
    razorpayKeySecret,
    razorpayWebhookSecret,
    razorpayApiBase: stripTrailingSlash(read('RAZORPAY_API_BASE', 'https://api.razorpay.com/v1')),
    upiVpa,
    upiMerchantName,
    adminPassword,
    rateLimit: Object.freeze({
      windowMs: readInt('RATE_LIMIT_WINDOW_SECONDS', 60) * 1000,
      createMax: readInt('RATE_LIMIT_CREATE_MAX', 10),
      startMax: readInt('RATE_LIMIT_START_MAX', 20),
      verifyMax: readInt('RATE_LIMIT_WEBHOOK_VERIFY_MAX', 30),
    }),
  });
}

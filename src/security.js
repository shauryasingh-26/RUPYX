import crypto from 'node:crypto';

export function randomId(prefix, bytes = 12) {
  return `${prefix}${crypto.randomBytes(bytes).toString('base64url')}`;
}

export function randomToken(prefix) {
  return `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function hmacSha256Hex(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('hex');
}

export function hmacSha256Base64Url(secret, data) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

export function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

// ---------------------------------------------------------------------------
// Short-lived verification token (compact JWS, HS256). The host site can
// present this token to POST /api/verify, or verify it with the shared secret.
// ---------------------------------------------------------------------------
export function signVerificationToken(claims, secret, ttlSeconds, nowMs = Date.now()) {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ttlSeconds;
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = {
    v: 1,
    iss: 'payment-connector',
    orderId: claims.orderId,
    attemptId: claims.attemptId,
    transactionId: claims.transactionId,
    amountMinor: claims.amountMinor,
    currency: claims.currency,
    paidAt: claims.paidAt,
    iat,
    exp,
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = hmacSha256Base64Url(secret, `${header}.${body}`);
  return {
    token: `${header}.${body}.${signature}`,
    payload,
    expiresAt: exp * 1000,
  };
}

export function verifyVerificationToken(token, secret, nowMs = Date.now()) {
  if (typeof token !== 'string' || token.length > 4096) {
    return { valid: false, reason: 'malformed' };
  }
  const parts = token.split('.');
  if (parts.length !== 3) return { valid: false, reason: 'malformed' };
  const [headerPart, payloadPart, signaturePart] = parts;

  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerPart, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'malformed' };
  }
  if (!header || header.alg !== 'HS256' || header.typ !== 'JWT') {
    return { valid: false, reason: 'unsupported' };
  }
  const expected = hmacSha256Base64Url(secret, `${headerPart}.${payloadPart}`);
  if (!timingSafeEqualString(signaturePart, expected)) {
    return { valid: false, reason: 'bad_signature' };
  }
  if (!payload || typeof payload.exp !== 'number' || payload.exp * 1000 <= nowMs) {
    return { valid: false, reason: 'expired' };
  }
  if (
    payload.v !== 1 ||
    payload.iss !== 'payment-connector' ||
    typeof payload.orderId !== 'string' ||
    typeof payload.transactionId !== 'string' ||
    typeof payload.amountMinor !== 'number'
  ) {
    return { valid: false, reason: 'bad_payload' };
  }
  return { valid: true, payload };
}

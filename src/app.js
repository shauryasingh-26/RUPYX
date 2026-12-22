import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { adminDashboardPage } from './adminPage.js';
import { catalogForClient } from './catalog.js';
import { AppError } from './errors.js';
import { mockCheckoutPage } from './mockPages.js';
import { createRateLimiter } from './rateLimit.js';
import { timingSafeEqualString } from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WIDGET_PATH = path.resolve(__dirname, '..', 'frontend', 'payment-connector.js');

function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function bearerToken(req) {
  const value = req.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match ? match[1].trim() : '';
}

export function createApp({ service, adapter, config, logger }) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });

  app.get('/healthz', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, provider: adapter.name, time: new Date().toISOString() });
  });

  // Single lazy-loadable frontend file. No build step and no dependencies.
  app.get('/widget/payment-connector.js', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.type('application/javascript');
    res.sendFile(WIDGET_PATH, (error) => {
      if (error) next(error);
    });
  });

  // Mock hosted payment page. Available only with PAYMENT_PROVIDER=mock.
  app.get('/mock-checkout/:providerSessionId', (req, res, next) => {
    if (config.provider !== 'mock' || typeof adapter.getSession !== 'function') {
      return next(new AppError(404, 'NOT_FOUND', 'Not found.'));
    }
    const session = adapter.getSession(String(req.params.providerSessionId));
    if (!session) {
      return res
        .status(404)
        .type('text/plain')
        .send('Mock payment session not found. It may have expired or the server restarted.');
    }
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/html; charset=utf-8').send(mockCheckoutPage({ session }));
  });

  // Built-in admin dashboard for Direct UPI (PAYMENT_PROVIDER=upi).
  app.get('/admin', (req, res, next) => {
    if (config.provider !== 'upi') {
      return next(new AppError(404, 'NOT_FOUND', 'Admin dashboard is available only when PAYMENT_PROVIDER=upi.'));
    }
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    res.setHeader('Cache-Control', 'no-store');
    res.type('text/html; charset=utf-8').send(
      adminDashboardPage({ merchantName: config.upiMerchantName, vpa: config.upiVpa }),
    );
  });

  // ---------------------------------------------------------------------------
  // Webhooks: raw body is required for exact HMAC verification. No CORS needed;
  // these endpoints are called server-to-server by the provider.
  // ---------------------------------------------------------------------------
  app.post(
    '/api/webhooks/:provider',
    express.raw({ type: () => true, limit: '256kb' }),
    asyncHandler(async (req, res) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const result = await service.handleWebhook(req.params.provider, raw, req.headers);
      res.status(200).json(result);
    }),
  );

  // ---------------------------------------------------------------------------
  // CORS: only the exact website origin. Mock pages also need the connector's
  // own origin for the same-origin /api/mock calls they make.
  // ---------------------------------------------------------------------------
  const publicOrigin = new URL(config.publicBaseUrl).origin;

  function cors(req, res, next) {
    const origin = req.headers.origin;
    if (!origin) return next();

    const allowed = new Set([config.hostOrigin]);
    if (req.originalUrl.startsWith('/api/mock/') || req.originalUrl.startsWith('/api/admin/')) {
      allowed.add(publicOrigin);
    }
    if (!allowed.has(origin)) {
      return next(
        new AppError(403, 'ORIGIN_NOT_ALLOWED', 'This origin is not allowed to use the payment connector.'),
      );
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, x-admin-password');
      res.setHeader('Access-Control-Max-Age', '600');
      return res.status(204).end();
    }
    return next();
  }

  app.use('/api', cors, express.json({ limit: '32kb' }));

  const createLimiter = createRateLimiter({
    windowMs: config.rateLimit.windowMs,
    max: config.rateLimit.createMax,
    bucket: 'create',
  });
  const startLimiter = createRateLimiter({
    windowMs: config.rateLimit.windowMs,
    max: config.rateLimit.startMax,
    bucket: 'start',
  });
  const verifyLimiter = createRateLimiter({
    windowMs: config.rateLimit.windowMs,
    max: config.rateLimit.verifyMax,
    bucket: 'verify',
  });

  app.get('/api/catalog', (req, res) => {
    res.json({ currency: config.currency, items: catalogForClient() });
  });

  // Create (or idempotently reuse) a server-priced order.
  app.post(
    '/api/orders',
    createLimiter,
    asyncHandler(async (req, res) => {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const result = service.createOrder({
        items: body.items,
        idempotencyKey: req.get('idempotency-key') || '',
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(result.created ? 201 : 200).json(result);
    }),
  );

  // Consume a single-use order/resume token and start a checkout controller.
  app.post(
    '/api/checkout/open',
    startLimiter,
    asyncHandler(async (req, res) => {
      const result = await service.openCheckout(bearerToken(req));
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  app.post(
    '/api/checkout/start',
    startLimiter,
    asyncHandler(async (req, res) => {
      const auth = service.authenticateCheckout(bearerToken(req));
      const flow = req.body && req.body.flow;
      const result = await service.startAttempt(auth.order_id, flow);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  app.get(
    '/api/checkout/status',
    asyncHandler(async (req, res) => {
      const auth = service.authenticateCheckout(bearerToken(req));
      const result = await service.getStatus(auth.order_id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  // Called by the widget at 00:00. The server checks its own clock.
  app.post(
    '/api/checkout/expire',
    asyncHandler(async (req, res) => {
      const auth = service.authenticateCheckout(bearerToken(req));
      const result = await service.expireCurrent(auth.order_id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  app.post(
    '/api/checkout/cancel',
    asyncHandler(async (req, res) => {
      const auth = service.authenticateCheckout(bearerToken(req));
      const result = await service.cancelCurrent(auth.order_id);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  // Direct UPI: customer submits their 12-digit UTR / reference number.
  app.post(
    '/api/checkout/utr',
    asyncHandler(async (req, res) => {
      const auth = service.authenticateCheckout(bearerToken(req));
      const utr = req.body && req.body.utr;
      const result = service.submitUpiUtr(auth.order_id, utr);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  // Direct UPI admin endpoints (protected by ADMIN_PASSWORD).
  function requireAdmin(req, res, next) {
    if (config.provider !== 'upi' || !config.adminPassword) {
      return next(new AppError(404, 'NOT_FOUND', 'Admin endpoints are available only when PAYMENT_PROVIDER=upi.'));
    }
    const provided = req.get('x-admin-password') || bearerToken(req);
    if (!provided || !timingSafeEqualString(provided, config.adminPassword)) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Invalid admin password.'));
    }
    return next();
  }

  app.get('/api/admin/attempts', requireAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ attempts: service.listAdminAttempts(req.query.limit) });
  });

  app.post(
    '/api/admin/attempts/:attemptId/decide',
    requireAdmin,
    asyncHandler(async (req, res) => {
      const action = req.body && req.body.action;
      const transactionId = req.body && req.body.transactionId;
      const result = await service.decideUpiAttempt(String(req.params.attemptId), action, transactionId);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  // Host backend presents a verification token received in onSuccess.
  app.post(
    '/api/verify',
    verifyLimiter,
    asyncHandler(async (req, res) => {
      const token = req.body && req.body.token;
      const result = service.verifyToken(token);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  // Mock test-control endpoint. It signs a webhook and runs the normal webhook
  // code path. It does not exist for real providers.
  app.post(
    '/api/mock/sessions/:providerSessionId/simulate',
    asyncHandler(async (req, res) => {
      if (config.provider !== 'mock') {
        throw new AppError(404, 'NOT_FOUND', 'Mock controls are available only in mock mode.');
      }
      const action = req.body && req.body.action;
      const result = await service.simulateMock(String(req.params.providerSessionId), action);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  // Provider callback URL. It NEVER marks an order paid. It only issues a
  // short-lived, single-use resume token and sends the browser back to the site.
  app.get('/api/return/:attemptId', (req, res, next) => {
    try {
      const resume = service.createResumeToken(String(req.params.attemptId));
      const target = new URL(config.hostReturnUrl);
      if (resume) target.searchParams.set('pc_resume', resume.token);
      else target.searchParams.set('pc_resume_error', '1');
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, target.href);
    } catch (error) {
      next(error);
    }
  });

  app.use('/api', (req, res, next) => {
    next(new AppError(404, 'NOT_FOUND', 'Endpoint not found.'));
  });

  // JSON 404 for other paths.
  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
  });

  // Central error handler. It never includes stack traces, secrets or raw
  // provider payloads in the response.
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (res.headersSent) return;

    if (error instanceof AppError) {
      res.status(error.status).json({ error: { code: error.code, message: error.message } });
      return;
    }
    if (error && error.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'BODY_TOO_LARGE', message: 'Request body is too large.' } });
      return;
    }
    if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
      res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON.' } });
      return;
    }

    logger.error('unhandled_request_error', {
      method: req.method,
      path: req.path,
      error: error?.name || 'Error',
    });
    res.status(500).json({
      error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' },
    });
  });

  return app;
}

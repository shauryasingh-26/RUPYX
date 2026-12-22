import { priceItems } from './catalog.js';
import { withTransaction } from './db.js';
import { AppError } from './errors.js';
import {
  randomId,
  randomToken,
  sha256Hex,
  signVerificationToken,
  verifyVerificationToken,
} from './security.js';
import {
  ATTEMPT_STATUS,
  canTransition,
  isActive,
  isTerminal,
} from './stateMachine.js';

const FLOWS = new Set(['redirect', 'qr']);

export class CheckoutService {
  constructor({ db, config, adapter, logger, now = () => Date.now() }) {
    this.db = db;
    this.config = config;
    this.adapter = adapter;
    this.logger = logger;
    this.now = now;
  }

  // -------------------------------------------------------------------------
  // Row helpers
  // -------------------------------------------------------------------------
  _getOrder(orderId) {
    return this.db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) || null;
  }

  _getAttempt(attemptId) {
    return this.db.prepare('SELECT * FROM attempts WHERE id = ?').get(attemptId) || null;
  }

  _getAttemptByProviderSession(providerSessionId) {
    return (
      this.db
        .prepare('SELECT * FROM attempts WHERE provider_session_id = ?')
        .get(providerSessionId) || null
    );
  }

  _latestAttempt(orderId) {
    return (
      this.db
        .prepare('SELECT * FROM attempts WHERE order_id = ? ORDER BY seq DESC LIMIT 1')
        .get(orderId) || null
    );
  }

  _publicOrder(order) {
    return {
      id: order.id,
      amountMinor: order.amount_minor,
      currency: order.currency,
      items: JSON.parse(order.items_json),
      createdAt: order.created_at,
    };
  }

  _insertEvent({ attemptId, orderId, fromStatus, toStatus, reason, meta = {} }) {
    this.db
      .prepare(
        `INSERT INTO attempt_events (attempt_id, order_id, from_status, to_status, reason, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        attemptId || null,
        orderId,
        fromStatus || null,
        toStatus,
        reason || null,
        JSON.stringify(meta || {}),
        this.now(),
      );
    this.logger.info('payment_state_transition', {
      orderId,
      attemptId: attemptId || null,
      from: fromStatus || null,
      to: toStatus,
      reason: reason || null,
    });
  }

  // -------------------------------------------------------------------------
  // Tokens
  // -------------------------------------------------------------------------
  _issueEntryToken(orderId, kind, ttlMs, now = this.now()) {
    const token = randomToken(kind === 'resume' ? 'rt_' : 'ot_');
    const expiresAt = now + ttlMs;
    this.db
      .prepare(
        `INSERT INTO entry_tokens (token_hash, order_id, kind, expires_at, used_at, created_at)
         VALUES (?, ?, ?, ?, NULL, ?)`,
      )
      .run(sha256Hex(token), orderId, kind, expiresAt, now);
    return { token, expiresAt };
  }

  authenticateCheckout(rawToken) {
    if (typeof rawToken !== 'string' || rawToken.length < 10 || rawToken.length > 256) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Checkout authorization is missing.');
    }
    const now = this.now();
    const row = this.db
      .prepare('SELECT * FROM checkout_tokens WHERE token_hash = ?')
      .get(sha256Hex(rawToken));
    if (!row || row.revoked_at !== null || row.expires_at <= now) {
      throw new AppError(
        401,
        'INVALID_CHECKOUT_TOKEN',
        'This checkout session is no longer active. Reopen checkout to continue.',
      );
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // Orders (idempotent, priced on the server)
  // -------------------------------------------------------------------------
  createOrder({ items, idempotencyKey }) {
    const key = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
    if (key.length < 8 || key.length > 128) {
      throw new AppError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Send an Idempotency-Key header between 8 and 128 characters.',
      );
    }

    const priced = priceItems(items);
    const currency = this.config.currency;
    const requestHash = sha256Hex(
      JSON.stringify({
        currency,
        items: priced.items.map((item) => ({
          sku: item.sku,
          quantity: item.quantity,
          unitAmountMinor: item.unitAmountMinor,
          lineTotalMinor: item.lineTotalMinor,
        })),
      }),
    );

    return withTransaction(this.db, () => {
      const now = this.now();
      const existing = this.db
        .prepare('SELECT * FROM orders WHERE idempotency_key = ?')
        .get(key);

      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'This Idempotency-Key was already used with different items.',
          );
        }
        const entry = this._issueEntryToken(existing.id, 'order', this.config.orderTokenTtlMs, now);
        const latest = this._latestAttempt(existing.id);
        return {
          created: false,
          orderId: existing.id,
          orderToken: entry.token,
          tokenExpiresAt: entry.expiresAt,
          amountMinor: existing.amount_minor,
          currency: existing.currency,
          items: JSON.parse(existing.items_json),
          status: existing.paid_at ? 'PAID' : latest ? latest.status : 'CREATED',
        };
      }

      const orderId = randomId('ord_', 12);
      this.db
        .prepare(
          `INSERT INTO orders (id, idempotency_key, request_hash, amount_minor, currency, items_json, created_at, paid_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          orderId,
          key,
          requestHash,
          priced.amountMinor,
          currency,
          JSON.stringify(priced.items),
          now,
        );
      this._insertEvent({
        attemptId: null,
        orderId,
        fromStatus: null,
        toStatus: 'CREATED',
        reason: 'order_created',
        meta: { itemCount: priced.items.length },
      });
      const entry = this._issueEntryToken(orderId, 'order', this.config.orderTokenTtlMs, now);
      return {
        created: true,
        orderId,
        orderToken: entry.token,
        tokenExpiresAt: entry.expiresAt,
        amountMinor: priced.amountMinor,
        currency,
        items: priced.items,
        status: 'CREATED',
      };
    });
  }

  // Exchange a single-use order/resume token for a checkout token.
  async openCheckout(rawEntryToken) {
    if (typeof rawEntryToken !== 'string' || rawEntryToken.length < 10 || rawEntryToken.length > 256) {
      throw new AppError(401, 'INVALID_TOKEN', 'This checkout link is invalid. Please start checkout again.');
    }
    const tokenHash = sha256Hex(rawEntryToken);
    const now = this.now();

    const exchanged = withTransaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM entry_tokens WHERE token_hash = ?').get(tokenHash);
      if (!row || row.used_at !== null || row.expires_at <= now) {
        throw new AppError(
          401,
          'INVALID_TOKEN',
          'This checkout link is invalid or has expired. Please start checkout again.',
        );
      }
      const used = this.db
        .prepare('UPDATE entry_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL')
        .run(now, tokenHash);
      if (used.changes !== 1) {
        throw new AppError(
          401,
          'INVALID_TOKEN',
          'This checkout link is invalid or has expired. Please start checkout again.',
        );
      }

      // One live controller per order. Opening a newer checkout (new tab or
      // return from the payment app) revokes older checkout tokens.
      this.db
        .prepare('UPDATE checkout_tokens SET revoked_at = ? WHERE order_id = ? AND revoked_at IS NULL')
        .run(now, row.order_id);

      const checkoutToken = randomToken('ct_');
      const checkoutExpiresAt = now + this.config.checkoutTokenTtlMs;
      this.db
        .prepare(
          `INSERT INTO checkout_tokens (token_hash, order_id, expires_at, revoked_at, created_at)
           VALUES (?, ?, ?, NULL, ?)`,
        )
        .run(sha256Hex(checkoutToken), row.order_id, checkoutExpiresAt, now);

      return { orderId: row.order_id, checkoutToken, checkoutTokenExpiresAt: checkoutExpiresAt };
    });

    await this._expireIfDue(exchanged.orderId);
    return {
      ...this.buildState(exchanged.orderId),
      checkoutToken: exchanged.checkoutToken,
      checkoutTokenExpiresAt: exchanged.checkoutTokenExpiresAt,
    };
  }

  createResumeToken(attemptId) {
    const attempt = this._getAttempt(attemptId);
    if (!attempt) return null;
    return this._issueEntryToken(attempt.order_id, 'resume', this.config.resumeTokenTtlMs);
  }

  // -------------------------------------------------------------------------
  // Payment starts (one active attempt per order)
  // -------------------------------------------------------------------------
  async startAttempt(orderId, flow) {
    if (!FLOWS.has(flow)) {
      throw new AppError(422, 'INVALID_FLOW', 'flow must be "redirect" or "qr".');
    }

    await this._expireIfDue(orderId);

    const reservation = withTransaction(this.db, () => {
      const now = this.now();
      const order = this._getOrder(orderId);
      if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      if (order.paid_at) {
        const paid = this.db
          .prepare("SELECT * FROM attempts WHERE order_id = ? AND status = 'PAID' ORDER BY seq DESC LIMIT 1")
          .get(orderId);
        return { kind: 'existing', attemptId: paid ? paid.id : null };
      }

      const latest = this._latestAttempt(orderId);
      if (latest && isActive(latest.status) && latest.expires_at > now) {
        // A click on "Pay" twice must not create a second provider session.
        return { kind: 'existing', attemptId: latest.id };
      }

      const attemptId = randomId('att_', 12);
      const seq = latest ? latest.seq + 1 : 1;
      const expiresAt = now + this.config.qrTimeoutMs;
      this.db
        .prepare(
          `INSERT INTO attempts
            (id, order_id, seq, flow, status, provider, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'CREATED', ?, ?, ?, ?)`,
        )
        .run(attemptId, orderId, seq, flow, this.adapter.name, expiresAt, now, now);
      this._insertEvent({
        attemptId,
        orderId,
        fromStatus: null,
        toStatus: ATTEMPT_STATUS.CREATED,
        reason: 'attempt_created',
        meta: { flow },
      });
      return { kind: 'new', attemptId };
    });

    if (reservation.kind !== 'new') {
      return this.buildState(orderId);
    }

    const attempt = this._getAttempt(reservation.attemptId);
    const order = this._publicOrder(this._getOrder(orderId));
    const returnUrl = `${this.config.publicBaseUrl}/api/return/${encodeURIComponent(attempt.id)}`;

    let providerResult;
    try {
      providerResult = await this.adapter.createPaymentSession({
        attempt,
        order,
        flow,
        expiresAt: attempt.expires_at,
        returnUrl,
      });
      this._validateProviderSessionResult(flow, providerResult);
    } catch (error) {
      const publicMessage =
        error instanceof AppError
          ? error.message
          : 'The payment provider is not available. Please try again.';
      if (!(error instanceof AppError)) {
        this.logger.error('provider_session_create_failed', {
          attemptId: attempt.id,
          provider: this.adapter.name,
          error: error?.name || 'Error',
        });
      }
      await this._applyTransition(attempt.id, ATTEMPT_STATUS.FAILED, {
        reason: 'provider_error',
        meta: { flow, provider: this.adapter.name, source: 'start' },
      });
      throw new AppError(502, 'PAYMENT_START_FAILED', publicMessage);
    }

    const moved = withTransaction(this.db, () => {
      const current = this._getAttempt(attempt.id);
      if (!current || current.status !== ATTEMPT_STATUS.CREATED) {
        return { changed: false, current };
      }
      const now = this.now();
      const updated = this.db
        .prepare(
          `UPDATE attempts
           SET status = 'PENDING', provider_session_id = ?, redirect_url = ?, qr_svg = ?, qr_image_url = ?, updated_at = ?
           WHERE id = ? AND status = 'CREATED'`,
        )
        .run(
          providerResult.providerSessionId,
          providerResult.redirectUrl || null,
          providerResult.qrSvg || null,
          providerResult.qrImageUrl || null,
          now,
          attempt.id,
        );
      if (updated.changes !== 1) return { changed: false, current: this._getAttempt(attempt.id) };
      this._insertEvent({
        attemptId: attempt.id,
        orderId,
        fromStatus: ATTEMPT_STATUS.CREATED,
        toStatus: ATTEMPT_STATUS.PENDING,
        reason: 'provider_session_created',
        meta: { flow, provider: this.adapter.name },
      });
      return { changed: true, current: this._getAttempt(attempt.id) };
    });

    if (!moved.changed) {
      // The attempt was cancelled or expired while the provider call was running.
      const stale = moved.current || attempt;
      try {
        await this.adapter.cancelOrExpireSession({
          attempt: { ...stale, provider_session_id: providerResult.providerSessionId, flow },
        });
      } catch {
        this.logger.warn('provider_cleanup_failed', { attemptId: attempt.id, provider: this.adapter.name });
      }
    }

    return this.buildState(orderId);
  }

  _validateProviderSessionResult(flow, result) {
    if (!result || typeof result.providerSessionId !== 'string' || result.providerSessionId.length < 3) {
      throw new AppError(502, 'PROVIDER_BAD_RESPONSE', 'The payment provider returned an incomplete session.');
    }
    if (flow === 'redirect') {
      if (!this._isAllowedRedirectUrl(result.redirectUrl)) {
        throw new AppError(502, 'PROVIDER_BAD_RESPONSE', 'The payment provider returned an invalid payment link.');
      }
    } else if (typeof result.qrSvg !== 'string' && !this._isAllowedRedirectUrl(result.qrImageUrl)) {
      throw new AppError(502, 'PROVIDER_BAD_RESPONSE', 'The payment provider returned an invalid QR code.');
    }
  }

  _isAllowedRedirectUrl(value) {
    if (typeof value !== 'string' || value.length > 2048) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' || url.protocol === 'http:' || url.protocol === 'upi:';
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // State reads
  // -------------------------------------------------------------------------
  async getStatus(orderId) {
    await this._expireIfDue(orderId);
    return this.buildState(orderId);
  }

  buildState(orderId) {
    const order = this._getOrder(orderId);
    if (!order) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    const latest = this._latestAttempt(orderId);

    let state = 'pick_flow';
    let attempt = latest;

    if (order.paid_at) {
      const paid = this.db
        .prepare("SELECT * FROM attempts WHERE order_id = ? AND status = 'PAID' ORDER BY seq DESC LIMIT 1")
        .get(orderId);
      if (paid) {
        state = 'paid';
        attempt = paid;
      }
    } else if (!latest) {
      state = 'pick_flow';
    } else if (isActive(latest.status)) {
      state = 'pending';
    } else if (latest.status === ATTEMPT_STATUS.FAILED) {
      state = 'failed';
    } else if (latest.status === ATTEMPT_STATUS.EXPIRED) {
      state = 'expired';
    }

    return {
      state,
      serverTime: this.now(),
      provider: this.config.provider,
      testMode: this.config.provider === 'mock',
      merchant: { name: this.config.merchantName },
      order: this._publicOrder(order),
      attempt: attempt ? this._publicAttempt(attempt, order, state) : null,
      settings: {
        pollIntervalMs: this.config.statusPollMs,
        autoRedirectMs: this.config.autoRedirectMs,
        successAutoContinueSeconds: this.config.successAutoContinueSeconds,
        successRedirectUrl: this.config.successRedirectUrl || null,
        qrTimeoutSeconds: this.config.qrTimeoutSeconds,
      },
    };
  }

  _publicAttempt(attempt, order, state) {
    const data = {
      id: attempt.id,
      flow: attempt.flow,
      status: attempt.status,
      expiresAt: attempt.expires_at,
      createdAt: attempt.created_at,
      updatedAt: attempt.updated_at,
    };

    if (state === 'pending') {
      if (attempt.flow === 'redirect') {
        data.redirectUrl = attempt.redirect_url || null;
      } else {
        // QR material is only exposed while the attempt is pending. Terminal
        // attempts have already had these columns cleared by the state machine.
        data.qrSvg = attempt.qr_svg || null;
        data.qrImageUrl = attempt.qr_image_url || null;
      }
      if (this.config.provider === 'mock' && attempt.provider_session_id) {
        data.mockSessionId = attempt.provider_session_id;
      }
      if (this.config.provider === 'upi' && attempt.utr) {
        data.utr = attempt.utr;
      }
    }

    if (state === 'paid' && attempt.status === ATTEMPT_STATUS.PAID) {
      data.transactionId = attempt.transaction_id;
      data.paidAt = attempt.paid_at;
      const verification = signVerificationToken(
        {
          orderId: order.id,
          attemptId: attempt.id,
          transactionId: attempt.transaction_id,
          amountMinor: order.amount_minor,
          currency: order.currency,
          paidAt: attempt.paid_at,
        },
        this.config.verificationSecret,
        this.config.verificationTtlSeconds,
        this.now(),
      );
      data.verification = verification;
    }

    if (state === 'failed' || state === 'expired') {
      data.failureReason = attempt.failure_reason || (state === 'expired' ? 'expired' : 'failed');
    }

    return data;
  }

  verifyToken(token) {
    return verifyVerificationToken(token, this.config.verificationSecret, this.now());
  }

  // -------------------------------------------------------------------------
  // Expiry and cancellation
  // -------------------------------------------------------------------------
  async _expireIfDue(orderId) {
    const latest = this._latestAttempt(orderId);
    if (!latest || !isActive(latest.status) || latest.expires_at > this.now()) return;
    await this._expireAttempt(latest);
  }

  /**
   * The widget calls this at 00:00. It can expire only an attempt whose
   * server-side deadline has actually passed. It can never grant a payment.
   */
  async expireCurrent(orderId) {
    const latest = this._latestAttempt(orderId);
    if (!latest || !isActive(latest.status)) return this.buildState(orderId);
    if (latest.expires_at > this.now()) {
      throw new AppError(409, 'NOT_YET_EXPIRED', 'This payment session has not expired yet.');
    }
    await this._expireAttempt(latest);
    return this.buildState(orderId);
  }

  async cancelCurrent(orderId) {
    await this._expireIfDue(orderId);
    const latest = this._latestAttempt(orderId);
    if (!latest || !isActive(latest.status)) return this.buildState(orderId);

    if (latest.status === ATTEMPT_STATUS.PENDING && latest.provider_session_id) {
      let providerPaid = null;
      try {
        await this.adapter.cancelOrExpireSession({ attempt: latest });
      } catch {
        this.logger.warn('provider_cancel_failed', { attemptId: latest.id, provider: this.adapter.name });
        try {
          const providerStatus = await this.adapter.fetchPaymentStatus({ attempt: latest });
          if (providerStatus && providerStatus.outcome === 'PAID') providerPaid = providerStatus;
        } catch {
          // Local cancellation still proceeds; expiry will clean up a stuck session.
        }
      }
      if (providerPaid) {
        await this._applyProviderOutcome(latest.id, providerPaid, { source: 'cancel_reconcile' });
        return this.buildState(orderId);
      }
    }

    await this._applyTransition(latest.id, ATTEMPT_STATUS.FAILED, {
      reason: 'user_cancelled',
      meta: { source: 'user_cancel' },
    });
    return this.buildState(orderId);
  }

  async _expireAttempt(attemptRef) {
    const current = this._getAttempt(attemptRef.id);
    if (!current || isTerminal(current.status)) return;

    let providerPaid = null;
    if (current.status === ATTEMPT_STATUS.PENDING && current.provider_session_id) {
      try {
        await this.adapter.cancelOrExpireSession({ attempt: current });
      } catch {
        this.logger.warn('provider_expire_failed', {
          attemptId: current.id,
          provider: this.adapter.name,
        });
        try {
          const providerStatus = await this.adapter.fetchPaymentStatus({ attempt: current });
          if (providerStatus && providerStatus.outcome === 'PAID') providerPaid = providerStatus;
        } catch {
          // Continue with local expiry. The provider session may stay open
          // until its longer fallback expiry; a late PAID webhook is flagged.
        }
      }
    }

    if (providerPaid) {
      await this._applyProviderOutcome(current.id, providerPaid, { source: 'expiry_reconcile' });
      return;
    }

    const fresh = this._getAttempt(current.id);
    if (!fresh || isTerminal(fresh.status)) return;
    await this._applyTransition(fresh.id, ATTEMPT_STATUS.EXPIRED, {
      reason: 'expired',
      meta: { source: 'expiry' },
    });
  }

  async sweepExpired() {
    const rows = this.db
      .prepare(
        `SELECT id FROM attempts
         WHERE status IN ('CREATED', 'PENDING') AND expires_at <= ?
         ORDER BY expires_at ASC LIMIT 100`,
      )
      .all(this.now());
    for (const row of rows) {
      try {
        await this._expireAttempt(row);
      } catch (error) {
        this.logger.error('expire_sweep_failed', {
          attemptId: row.id,
          error: error?.name || 'Error',
        });
      }
    }
    return rows.length;
  }

  // -------------------------------------------------------------------------
  // State transitions (the only writers of attempts.status)
  // -------------------------------------------------------------------------
  async _applyTransition(attemptId, to, details = {}) {
    const before = this._getAttempt(attemptId);
    if (!before) return { changed: false, missing: true, expiredOthers: [] };

    if (to === ATTEMPT_STATUS.PAID) {
      const order = this._getOrder(before.order_id);
      if (typeof details.transactionId !== 'string' || !details.transactionId) {
        return { changed: false, missingTransactionId: true, attempt: before, expiredOthers: [] };
      }
      const amountMatches = details.amountMinor === order.amount_minor;
      const currencyMatches = !details.currency || details.currency === order.currency;
      if (!amountMatches || !currencyMatches) {
        this.logger.error('provider_outcome_amount_mismatch', {
          attemptId,
          orderId: order.id,
          provider: this.adapter.name,
        });
        return { changed: false, mismatch: true, attempt: before, expiredOthers: [] };
      }
    }

    const result = withTransaction(this.db, () => {
      const attempt = this._getAttempt(attemptId);
      if (!attempt) return { changed: false, missing: true, expiredOthers: [] };
      return this._transitionInTransaction(attempt, to, details);
    });

    if (result.changed && result.expiredOthers && result.expiredOthers.length > 0) {
      await this._cancelProviderSessions(result.expiredOthers, 'order_paid');
    }
    if (result.conflict && to === ATTEMPT_STATUS.PAID) {
      const after = this._getAttempt(attemptId);
      if (after && isTerminal(after.status) && after.status !== ATTEMPT_STATUS.PAID) {
        this.logger.critical('late_payment_needs_review', {
          attemptId,
          orderId: after.order_id,
          provider: this.adapter.name,
          attemptStatus: after.status,
          transactionId: details.transactionId || null,
        });
      }
    }
    return result;
  }

  /**
   * Must be called inside a transaction. Enforces the strict state machine.
   */
  _transitionInTransaction(attempt, to, details = {}) {
    const from = attempt.status;
    if (from === to) {
      return { changed: false, duplicate: true, attempt, expiredOthers: [] };
    }
    if (!canTransition(from, to)) {
      return { changed: false, conflict: true, attempt, expiredOthers: [] };
    }

    const db = this.db;
    const now = this.now();
    const expiredOthers = [];

    if (to === ATTEMPT_STATUS.PAID) {
      const paidAt = Number.isFinite(details.paidAt) ? details.paidAt : now;
      const updated = db
        .prepare(
          `UPDATE attempts
           SET status = 'PAID', updated_at = ?, paid_at = ?, transaction_id = ?, provider_payment_id = ?,
               failure_reason = NULL, redirect_url = NULL, qr_svg = NULL, qr_image_url = NULL
           WHERE id = ? AND status = ?`,
        )
        .run(now, paidAt, details.transactionId, details.providerPaymentId || details.transactionId, attempt.id, from);
      if (updated.changes !== 1) {
        return { changed: false, conflict: true, attempt: this._getAttempt(attempt.id), expiredOthers: [] };
      }

      db.prepare('UPDATE orders SET paid_at = ? WHERE id = ? AND paid_at IS NULL').run(paidAt, attempt.order_id);

      // If a different attempt on this order was somehow still open, close it
      // locally and then at the provider. This prevents a second charge.
      const others = db
        .prepare("SELECT * FROM attempts WHERE order_id = ? AND id <> ? AND status IN ('CREATED', 'PENDING')")
        .all(attempt.order_id, attempt.id);
      for (const other of others) {
        const closed = db
          .prepare(
            `UPDATE attempts
             SET status = 'EXPIRED', updated_at = ?, failure_reason = 'order_paid',
                 redirect_url = NULL, qr_svg = NULL, qr_image_url = NULL
             WHERE id = ? AND status IN ('CREATED', 'PENDING')`,
          )
          .run(now, other.id);
        if (closed.changes === 1) {
          this._insertEvent({
            attemptId: other.id,
            orderId: attempt.order_id,
            fromStatus: other.status,
            toStatus: ATTEMPT_STATUS.EXPIRED,
            reason: 'order_paid',
            meta: { paidAttemptId: attempt.id },
          });
          expiredOthers.push(other);
        }
      }

      this._insertEvent({
        attemptId: attempt.id,
        orderId: attempt.order_id,
        fromStatus: from,
        toStatus: ATTEMPT_STATUS.PAID,
        reason: details.reason || 'payment_confirmed',
        meta: details.meta || {},
      });
    } else {
      const reason = details.reason || to.toLowerCase();
      const updated = db
        .prepare(
          `UPDATE attempts
           SET status = ?, updated_at = ?, failure_reason = ?,
               redirect_url = NULL, qr_svg = NULL, qr_image_url = NULL
           WHERE id = ? AND status = ?`,
        )
        .run(to, now, reason, attempt.id, from);
      if (updated.changes !== 1) {
        return { changed: false, conflict: true, attempt: this._getAttempt(attempt.id), expiredOthers: [] };
      }
      this._insertEvent({
        attemptId: attempt.id,
        orderId: attempt.order_id,
        fromStatus: from,
        toStatus: to,
        reason,
        meta: details.meta || {},
      });
    }

    return { changed: true, attempt: this._getAttempt(attempt.id), from, expiredOthers };
  }

  async _applyProviderOutcome(attemptId, outcome, meta = {}) {
    if (!outcome || outcome.outcome === 'PENDING') return null;
    const attempt = this._getAttempt(attemptId);
    if (!attempt) return null;

    if (outcome.outcome === 'PAID') {
      return this._applyTransition(attemptId, ATTEMPT_STATUS.PAID, {
        transactionId: outcome.providerPaymentId,
        providerPaymentId: outcome.providerPaymentId,
        amountMinor: outcome.amountMinor,
        currency: outcome.currency,
        paidAt: outcome.paidAt,
        reason: outcome.reason || 'payment_confirmed',
        meta: { ...meta, source: meta.source || 'provider_status' },
      });
    }
    if (outcome.outcome === 'FAILED' || outcome.outcome === 'EXPIRED') {
      return this._applyTransition(attemptId, outcome.outcome, {
        reason: outcome.reason || outcome.outcome.toLowerCase(),
        meta: { ...meta, source: meta.source || 'provider_status' },
      });
    }
    return null;
  }

  async _cancelProviderSessions(attempts, reason) {
    for (const stale of attempts) {
      if (!stale.provider_session_id) continue;
      try {
        await this.adapter.cancelOrExpireSession({ attempt: stale });
      } catch {
        this.logger.warn('provider_cleanup_failed', {
          attemptId: stale.id,
          provider: this.adapter.name,
          reason,
        });
      }
    }
  }

  // -------------------------------------------------------------------------
  // Webhooks (signature verified first, then deduplicated and applied once)
  // -------------------------------------------------------------------------
  async handleWebhook(providerName, rawBody, headers) {
    if (providerName !== this.adapter.name) {
      throw new AppError(404, 'UNKNOWN_PROVIDER', 'Unknown payment provider.');
    }
    const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');

    let signatureValid = false;
    try {
      signatureValid = this.adapter.verifyWebhookSignature(raw, headers) === true;
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      this.logger.warn('webhook_invalid_signature', { provider: providerName });
      throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature verification failed.');
    }

    const parsed = await this.adapter.parseWebhook(raw, headers);
    const event = { ...(parsed || {}) };
    if (!event.eventId) event.eventId = `sha_${sha256Hex(raw.toString('utf8'))}`;

    if (!event.outcome || event.outcome === 'IGNORED') {
      this._recordWebhookOnly(providerName, event, 'IGNORED');
      return { received: true, ignored: true, outcome: 'ignored' };
    }

    let attempt = null;
    if (event.providerSessionId) attempt = this._getAttemptByProviderSession(event.providerSessionId);
    if (!attempt && event.attemptRef) attempt = this._getAttempt(event.attemptRef);
    if (!attempt || attempt.provider !== providerName) {
      this._recordWebhookOnly(providerName, event, 'UNKNOWN_ATTEMPT');
      this.logger.warn('webhook_unknown_attempt', {
        provider: providerName,
        eventType: event.eventType || 'unknown',
      });
      return { received: true, ignored: true, outcome: 'unknown_attempt' };
    }

    let outcome = { ...event };
    if (event.outcome === 'CHECK_STATUS') {
      // Throwing here returns a 5xx so the provider retries if the final
      // status cannot be read yet. Nothing is recorded as processed.
      const providerStatus = await this.adapter.fetchPaymentStatus({ attempt });
      if (!providerStatus || providerStatus.outcome === 'PENDING') {
        throw new AppError(503, 'PROVIDER_STATUS_PENDING', 'Provider status is not final yet.');
      }
      outcome = {
        ...providerStatus,
        eventId: event.eventId,
        eventType: event.eventType,
        reason: providerStatus.reason || event.reason,
      };
    }

    if (outcome.outcome === 'PAID' && !outcome.providerPaymentId) {
      const fresh = await this.adapter.fetchPaymentStatus({ attempt });
      if (fresh && fresh.outcome === 'PAID') {
        outcome = { ...outcome, ...fresh, reason: outcome.reason || fresh.reason };
      }
      if (!outcome.providerPaymentId) {
        // Without a real transaction ID the receipt cannot be verified. Ask
        // the provider to retry later instead of confirming a vague payment.
        this.logger.warn('payment_webhook_missing_transaction_id', {
          provider: providerName,
          eventType: event.eventType || 'unknown',
          attemptId: attempt.id,
        });
        throw new AppError(503, 'PROVIDER_PAYMENT_ID_PENDING', 'Provider payment ID is not available yet.');
      }
    }

    if (!['PAID', 'FAILED', 'EXPIRED'].includes(outcome.outcome)) {
      this._recordWebhookOnly(providerName, event, 'IGNORED');
      return { received: true, ignored: true, outcome: 'ignored' };
    }

    const result = this._processWebhookEvent(providerName, event, attempt.id, outcome);
    const status = result.attempt ? result.attempt.status : null;

    if (result.flag === 'LATE_PAID_NEEDS_REVIEW' || result.flag === 'DUPLICATE_PAYMENT_NEEDS_REVIEW') {
      this.logger.critical('payment_webhook_needs_review', {
        provider: providerName,
        eventType: event.eventType,
        attemptId: attempt.id,
        orderId: attempt.order_id,
        flag: result.flag,
        providerPaymentId: typeof outcome.providerPaymentId === 'string' ? outcome.providerPaymentId : null,
        amountMinor: Number.isFinite(outcome.amountMinor) ? outcome.amountMinor : null,
      });
    } else if (result.flag === 'AMOUNT_MISMATCH' || result.flag === 'CURRENCY_MISMATCH') {
      this.logger.error('payment_webhook_amount_mismatch', {
        provider: providerName,
        eventType: event.eventType,
        attemptId: attempt.id,
        orderId: attempt.order_id,
        flag: result.flag,
      });
    } else if (result.flag === 'MISSING_PAYMENT_ID') {
      this.logger.error('payment_webhook_missing_transaction_id', {
        provider: providerName,
        eventType: event.eventType,
        attemptId: attempt.id,
      });
    }

    if (result.changed && result.expiredOthers && result.expiredOthers.length > 0) {
      await this._cancelProviderSessions(result.expiredOthers, 'order_paid');
    }

    return {
      received: true,
      duplicate: Boolean(result.duplicate),
      changed: Boolean(result.changed),
      outcome: String(result.flag || '').toLowerCase(),
      status,
    };
  }

  _recordWebhookOnly(providerName, event, outcome) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO webhook_events (provider, event_id, event_type, outcome, received_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(providerName, event.eventId, event.eventType || 'unknown', outcome, this.now());
  }

  _processWebhookEvent(providerName, event, attemptId, outcome) {
    return withTransaction(this.db, () => {
      const existing = this.db
        .prepare('SELECT outcome FROM webhook_events WHERE provider = ? AND event_id = ?')
        .get(providerName, event.eventId);
      if (existing) {
        return {
          duplicate: true,
          changed: false,
          flag: existing.outcome,
          attempt: this._getAttempt(attemptId),
          expiredOthers: [],
        };
      }

      const attempt = this._getAttempt(attemptId);
      const order = this._getOrder(attempt.order_id);
      const now = this.now();
      const to = outcome.outcome;
      const meta = {
        source: 'webhook',
        provider: providerName,
        eventType: event.eventType || 'unknown',
      };
      let flag = to;
      let result = { changed: false, attempt, expiredOthers: [] };

      if (to === 'PAID') {
        if (typeof outcome.providerPaymentId !== 'string' || !outcome.providerPaymentId) {
          flag = 'MISSING_PAYMENT_ID';
        } else if (outcome.amountMinor !== order.amount_minor) {
          flag = 'AMOUNT_MISMATCH';
        } else if (outcome.currency && outcome.currency !== order.currency) {
          flag = 'CURRENCY_MISMATCH';
        } else if (isTerminal(attempt.status)) {
          flag = attempt.status === 'PAID' ? 'ALREADY_PAID' : 'LATE_PAID_NEEDS_REVIEW';
        } else if (order.paid_at !== null) {
          // Another attempt already paid this order. Never confirm twice.
          result = this._transitionInTransaction(attempt, 'FAILED', {
            reason: 'duplicate_payment',
            meta,
          });
          flag = 'DUPLICATE_PAYMENT_NEEDS_REVIEW';
        } else {
          result = this._transitionInTransaction(attempt, 'PAID', {
            transactionId: outcome.providerPaymentId,
            providerPaymentId: outcome.providerPaymentId,
            paidAt: Number.isFinite(outcome.paidAt) ? outcome.paidAt : now,
            reason: outcome.reason || 'payment_confirmed',
            meta,
          });
          flag = result.changed ? 'PAID' : 'LATE_PAID_NEEDS_REVIEW';
        }
      } else if (to === 'FAILED' || to === 'EXPIRED') {
        if (isTerminal(attempt.status)) {
          flag = attempt.status === to ? 'ALREADY_TERMINAL' : 'IGNORED_TERMINAL';
        } else if (order.paid_at !== null) {
          flag = 'IGNORED_ORDER_PAID';
        } else {
          result = this._transitionInTransaction(attempt, to, {
            reason: outcome.reason || to.toLowerCase(),
            meta,
          });
          flag = result.changed ? to : 'IGNORED';
        }
      } else {
        flag = 'IGNORED';
      }

      this.db
        .prepare(
          `INSERT INTO webhook_events (provider, event_id, event_type, outcome, received_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(providerName, event.eventId, event.eventType || 'unknown', flag, now);

      return {
        duplicate: false,
        changed: Boolean(result.changed),
        flag,
        attempt: this._getAttempt(attemptId),
        expiredOthers: result.expiredOthers || [],
      };
    });
  }

  // -------------------------------------------------------------------------
  // Mock-only simulation. It signs an event and runs the real webhook path.
  // -------------------------------------------------------------------------
  async simulateMock(providerSessionId, action) {
    if (this.config.provider !== 'mock' || typeof this.adapter.simulate !== 'function') {
      throw new AppError(404, 'NOT_FOUND', 'Mock controls are available only in mock mode.');
    }
    const simulation = this.adapter.simulate(providerSessionId, action);
    const result = await this.handleWebhook(
      'mock',
      Buffer.from(simulation.rawBody, 'utf8'),
      { 'x-mock-signature': simulation.signature },
    );
    const attempt = this._getAttempt(simulation.attemptId);
    return {
      ok: true,
      attemptId: simulation.attemptId,
      status: attempt ? attempt.status : null,
      outcome: result.outcome || null,
      returnUrl: `${this.config.publicBaseUrl}/api/return/${encodeURIComponent(simulation.attemptId)}`,
    };
  }

  // -------------------------------------------------------------------------
  // Direct UPI: customer UTR submission & admin approval/decline
  // -------------------------------------------------------------------------
  submitUpiUtr(orderId, rawUtr) {
    if (this.config.provider !== 'upi') {
      throw new AppError(404, 'NOT_FOUND', 'UTR submission is only available in direct UPI mode.');
    }
    const utr = typeof rawUtr === 'string' ? rawUtr.trim() : '';
    if (!/^[a-zA-Z0-9_-]{6,35}$/.test(utr)) {
      throw new AppError(422, 'INVALID_UTR', 'Enter a valid UPI UTR / reference ID (6–35 alphanumeric characters).');
    }

    const updated = withTransaction(this.db, () => {
      const latest = this._latestAttempt(orderId);
      if (!latest || latest.status !== ATTEMPT_STATUS.PENDING) {
        throw new AppError(409, 'NO_ACTIVE_ATTEMPT', 'No pending UPI payment was found for this order.');
      }
      const now = this.now();
      this.db
        .prepare('UPDATE attempts SET utr = ?, updated_at = ? WHERE id = ?')
        .run(utr, now, latest.id);
      this._insertEvent({
        attemptId: latest.id,
        orderId,
        fromStatus: latest.status,
        toStatus: latest.status,
        reason: 'utr_submitted',
        meta: { provider: 'upi' },
      });
      return this._getAttempt(latest.id);
    });

    return this.buildState(orderId);
  }

  listAdminAttempts(limit = 50) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = this.db
      .prepare(
        `SELECT a.id AS attempt_id, a.order_id, a.flow, a.status, a.provider, a.utr,
                a.transaction_id, a.failure_reason, a.expires_at, a.created_at, a.paid_at,
                o.amount_minor, o.currency, o.items_json
           FROM attempts a
           JOIN orders o ON o.id = a.order_id
          ORDER BY a.created_at DESC
          LIMIT ?`,
      )
      .all(safeLimit);

    return rows.map((row) => ({
      attemptId: row.attempt_id,
      orderId: row.order_id,
      flow: row.flow,
      status: row.status,
      provider: row.provider,
      utr: row.utr || null,
      transactionId: row.transaction_id || null,
      failureReason: row.failure_reason || null,
      amountMinor: row.amount_minor,
      currency: row.currency,
      items: JSON.parse(row.items_json),
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      paidAt: row.paid_at || null,
    }));
  }

  async decideUpiAttempt(attemptId, action, transactionId) {
    if (this.config.provider !== 'upi' || typeof this.adapter.buildSignedDecision !== 'function') {
      throw new AppError(404, 'NOT_FOUND', 'Admin UPI approval is only available when PAYMENT_PROVIDER=upi.');
    }
    if (action !== 'approve' && action !== 'decline') {
      throw new AppError(422, 'INVALID_ACTION', 'Action must be "approve" or "decline".');
    }

    const attempt = this._getAttempt(attemptId);
    if (!attempt) {
      throw new AppError(404, 'ATTEMPT_NOT_FOUND', 'Payment attempt not found.');
    }
    if (!isActive(attempt.status)) {
      throw new AppError(409, 'ATTEMPT_ALREADY_FINAL', `Attempt is already ${attempt.status}.`);
    }
    const order = this._getOrder(attempt.order_id);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    }

    const signed = this.adapter.buildSignedDecision({ attempt, order, action, transactionId });
    const result = await this.handleWebhook('upi', signed.rawBody, {
      'x-upi-signature': signed.signature,
    });
    const updated = this._getAttempt(attemptId);
    return {
      ok: true,
      attemptId,
      status: updated ? updated.status : null,
      outcome: result.outcome || null,
    };
  }
}

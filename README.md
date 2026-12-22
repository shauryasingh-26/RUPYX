# Payment Connector

A standalone checkout service plus one lazy-loaded browser widget. Your personal website stays static. It asks the connector for an order only when the visitor clicks **Pay**. The widget opens in a modal, runs a time-bound QR or an app redirect, and removes itself completely when payment ends or the visitor closes it.

**Defaults chosen for this build** (the request used placeholders):

| Setting | Choice |
| --- | --- |
| Main website | Plain HTML/JS (demo in `examples/host-site/`) |
| Connector backend | Node.js HTTP API on Express. Runs on Node.js 22.13+ or Bun. |
| Order store | SQLite through the built-in `node:sqlite` module. Schema is in `src/db.js`. |
| Payment provider | Mock adapter by default; Razorpay adapter included for real payments |
| Currency / QR timeout | INR / 300 seconds (5 minutes) |

---

## 1. Architecture and data flow

```
Personal website (origin A)                 Connector (origin B)                     Provider
───────────────────────────                 ─────────────────────                     ────────
Click "Pay"
  │  POST /api/orders  (SKUs + Idempotency-Key; no price)
  ├────────────────────────────────────────▶ price from server catalog
  │                                           create/reuse order
  │◀───────────────────────────────────────── { orderId, orderToken (single-use) }
  │
  │  inject <script src="B/widget/payment-connector.js">   ← first contact with the widget
  │  PaymentConnector.open({ orderToken, onSuccess, onFailure, onExpired, onClose })
  │  POST /api/checkout/open  (Bearer orderToken)
  │◀───────────────────────────────────────── { state, order, attempt, checkoutToken }
  │
  │  Visitor picks "Pay in app" or "Scan QR code"
  │  POST /api/checkout/start  (Bearer checkoutToken, { flow })
  ├────────────────────────────────────────▶ create attempt (CREATED)
  │                                           adapter.createPaymentSession(...) ─────▶ create link / QR
  │◀───────────────────────────────────────── { state: pending, redirectUrl | qrSvg | qrImageUrl, expiresAt }
  │
  │  Widget polls GET /api/checkout/status every 2 s ONLY while this modal is open.
  │
  │                                           ◀───────────────────────────────────── signed webhook
  │                                           POST /api/webhooks/:provider
  │                                           verify HMAC → deduplicate event → check amount/currency
  │                                           state machine: PENDING → PAID | FAILED | EXPIRED
  │◀───────────────────────────────────────── status poll returns paid + receipt + verification token
  │
  │  "Payment Successful" screen → Continue / auto-continue
  │  onSuccess({ orderId, transactionId, amountMinor, currency, paidAt, verificationToken, ... })
  │  Host backend calls POST /api/verify with the token before granting access.
  │  Widget removes its DOM, timers, listeners and polling loop and calls onClose.
```

### Server-side state machine

Every payment attempt follows one strict machine (`src/stateMachine.js`):

```
CREATED ──▶ PENDING ──▶ PAID
   │            ├──────▶ FAILED
   └────────────┴──────▶ EXPIRED
```

- `PAID`, `FAILED` and `EXPIRED` are terminal. There are no outgoing transitions.
- A retry never revives a terminal attempt. It creates a new attempt with a new QR/link and a new deadline.
- An order has at most one active attempt (`CREATED` or `PENDING`). A second click on Pay returns the active attempt; it does not create another provider session.
- An order becomes paid at most once. If a different attempt is somehow still open when one attempt is confirmed `PAID`, the other is immediately moved to `EXPIRED` and its provider session is cancelled.
- `EXPIRED` or `FAILED` attempts have their `qr_svg`, `qr_image_url` and `redirect_url` columns cleared. The status API never returns QR material for a terminal attempt.
- If a `PAID` webhook arrives for an already-expired or failed attempt, the order is **not** confirmed. The event is recorded as `LATE_PAID_NEEDS_REVIEW` and logged at `critical` level with the provider payment ID. The same applies to a second payment on an already-paid order (`DUPLICATE_PAYMENT_NEEDS_REVIEW`). Reconcile or refund these manually. This is rare and is bounded by cancelling the provider session at the connector deadline.
- State changes are stored in `attempt_events` (who/what/when, from and to state, reason) and written to structured logs. No card data, tokens, signatures or API keys are logged or stored.

### Exact REST endpoints

All amounts are integer minor units (paise for INR). JSON in, JSON out. Errors have the shape `{ "error": { "code": "...", "message": "..." } }`.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/healthz` | none | Liveness: `{ ok, provider, time }` |
| `GET` | `/widget/payment-connector.js` | none | The single frontend file (no build step) |
| `GET` | `/api/catalog` | none | Optional SKU list for building your own cart UI |
| `POST` | `/api/orders` | `Idempotency-Key` header | Price and create (or reuse) an order. Body: `{ items: [{ sku, quantity }] }`. Returns `201` (new) or `200` (replay) with `{ orderId, orderToken, tokenExpiresAt, amountMinor, currency, items, status }`. Same key + same items → same order and a fresh single-use token. Same key + different items → `409 IDEMPOTENCY_CONFLICT`. |
| `POST` | `/api/checkout/open` | `Authorization: Bearer <orderToken or resumeToken>` | Consume a single-use entry token. Returns the current checkout state plus `checkoutToken` and `checkoutTokenExpiresAt`. Opening a new checkout revokes older checkout tokens for that order. |
| `POST` | `/api/checkout/start` | `Authorization: Bearer <checkoutToken>` | Body: `{ flow: "redirect" \| "qr" }`. Starts a new attempt, or returns the active or paid attempt. Returns the public checkout state. |
| `GET` | `/api/checkout/status` | `Authorization: Bearer <checkoutToken>` | Polled every 2 s only while the modal is open. Lazily expires a due attempt, then returns state, order, attempt and receipt/verification token when paid. |
| `POST` | `/api/checkout/expire` | `Authorization: Bearer <checkoutToken>` | Called by the widget at `00:00`. Expires the current attempt only if the **server** deadline has passed; otherwise `409 NOT_YET_EXPIRED`. Cancels/closes the provider session and clears QR material. |
| `POST` | `/api/checkout/cancel` | `Authorization: Bearer <checkoutToken>` | Visitor closed the modal. `PENDING` → `FAILED` (`user_cancelled`), cancels the provider session. No-op if already terminal. |
| `POST` | `/api/verify` | none (token itself is signed) | Host backend sends `{ token }`. Returns `{ valid: true, payload }` or `{ valid: false, reason }`. Rate-limited. |
| `POST` | `/api/webhooks/:provider` | provider HMAC signature | Raw-body webhook endpoint. See the contract below. |
| `POST` | `/api/mock/sessions/:providerSessionId/simulate` | none; **exists only when `PAYMENT_PROVIDER=mock`** | Test controls: `{ action: "approve" \| "decline" \| "expire" }`. Signs a mock webhook and sends it through the normal webhook path. Returns `{ ok, status, outcome, returnUrl, ... }`. |
| `GET` | `/mock-checkout/:providerSessionId` | none; **mock mode only** | Tiny mock hosted payment page used by the redirect flow and by the mock QR target. |
| `GET` | `/api/return/:attemptId` | none; capability URL | Provider callback URL. Never marks an order paid. Creates a single-use resume token and `302` redirects to `HOST_RETURN_URL?pc_resume=<token>`. |

**Checkout state returned by `open`, `start`, `status`, `expire` and `cancel`:**

```json
{
  "state": "pick_flow | pending | paid | failed | expired",
  "serverTime": 1797950000000,
  "testMode": true,
  "merchant": { "name": "My Personal Site" },
  "order": {
    "id": "ord_...", "amountMinor": 149900, "currency": "INR", "createdAt": 1797950000000,
    "items": [{ "sku": "pro-plan", "name": "Pro Plan", "quantity": 1, "unitAmountMinor": 149900, "lineTotalMinor": 149900 }]
  },
  "attempt": {
    "id": "att_...", "flow": "qr", "status": "PENDING | PAID | FAILED | EXPIRED | CREATED",
    "expiresAt": 1797950300000, "createdAt": 1797950000000, "updatedAt": 1797950000000,
    "qrSvg": "<svg ...> (pending QR only, mock adapter)",
    "qrImageUrl": "https://... (pending QR only, real adapter)",
    "redirectUrl": "https://... (pending redirect only)",
    "mockSessionId": "mock_sess_... (mock mode only, while pending)",
    "transactionId": "pay_...", "paidAt": 1797950123000,
    "verification": { "token": "eyJ...", "payload": { }, "expiresAt": 1797950423000 },
    "failureReason": "declined | expired | user_cancelled | provider_error | ..."
  },
  "settings": {
    "pollIntervalMs": 2000, "autoRedirectMs": 1100, "successAutoContinueSeconds": 5,
    "successRedirectUrl": null, "qrTimeoutSeconds": 300
  }
}
```

When `state` is `"paid"`, `verification` is a short-lived HS256 compact token (default 5 minutes). Its payload is:

```json
{
  "v": 1, "iss": "payment-connector",
  "orderId": "ord_...", "attemptId": "att_...", "transactionId": "pay_...",
  "amountMinor": 149900, "currency": "INR", "paidAt": 1797950123000,
  "iat": 1797950123, "exp": 1797950423
}
```

Always verify this token on your server (`POST /api/verify`, or locally with `VERIFICATION_SECRET`) before giving the visitor anything. A browser callback alone is never proof of payment.

### Tokens and single-use rules

| Token | Prefix | Where it lives | Use |
| --- | --- | --- | --- |
| Order / resume token | `ot_` / `rt_` | Browser / return URL | Single-use entry token. Only its SHA-256 hash is stored. Exchanged by `/api/checkout/open` for a checkout token. |
| Checkout token | `ct_` | Browser memory only (never storage) | Authorizes open modal actions (`start`, `status`, `expire`, `cancel`). One live token per order. Default 30 minutes. Revoked when a newer checkout opens. |
| Verification token | compact JWT | `onSuccess` result | Short-lived signed receipt for the host backend. |

### Webhook contract

`POST /api/webhooks/:provider`, `Content-Type: application/json`. The service verifies the HMAC over the **exact raw request bytes** before parsing.

**Mock provider** (`:provider = mock`, mock mode only)

```http
POST /api/webhooks/mock
x-mock-signature: hex(HMAC_SHA256(MOCK_WEBHOOK_SECRET, rawBody))
```

```json
{
  "id": "mockevt_...",
  "event": "payment.captured | payment.failed | session.expired",
  "created_at": 1797950123,
  "data": {
    "attemptId": "att_...", "providerSessionId": "mock_sess_...",
    "paymentId": "mockpay_...", "amountMinor": 149900, "currency": "INR",
    "paidAt": 1797950123000, "reason": "declined | expired"
  }
}
```

The widget's mock test panel does not change the database directly. It asks the backend to sign one of these events, then the event goes through `handleWebhook()` like a real provider call.

**Razorpay** (`:provider = razorpay`)

```http
POST /api/webhooks/razorpay
x-razorpay-signature: hex(HMAC_SHA256(RAZORPAY_WEBHOOK_SECRET, rawBody))
x-razorpay-event-id: <optional; falls back to SHA-256 of raw body>
```

Subscribe in the Razorpay Dashboard to: `payment_link.paid`, `payment_link.cancelled`, `payment_link.expired`, `qr_code.credited`, `qr_code.closed`, and optionally `payment.captured`.

| Razorpay event | Mapping |
| --- | --- |
| `payment_link.paid` | `PAID`; transaction ID from `payload.payment.entity.id` (or link `payments[0].payment_id`); link ID resolved to the attempt |
| `payment_link.cancelled`, `payment_link.expired` | `EXPIRED` |
| `qr_code.credited` | `PAID`; transaction ID from `payload.payment.entity.id`; QR ID resolved to the attempt |
| `qr_code.closed` | If `payments_count_received > 0`, fetch payments from Razorpay and confirm `PAID`; otherwise `EXPIRED` |
| `payment.captured` | `PAID` only when `payload.payment.entity.notes.connector_attempt_id` exists |
| `payment.failed` | Ignored on purpose. Razorpay lets the customer retry a failed card/UPI try on the same link or QR. The session stays `PENDING` and ends by expiry, success, or cancellation. |

**Processing rules**

1. Wrong provider name → `404 UNKNOWN_PROVIDER`.
2. Bad or missing signature → `401 INVALID_SIGNATURE`. Nothing is processed.
3. Deduplicate on `(provider, eventId)`, where `eventId` is the provider event ID header or `sha256(rawBody)`. A repeated event returns `200 { received: true, duplicate: true }`; the state is untouched.
4. Resolve the attempt by `providerSessionId` (Razorpay link/QR ID, mock session ID), then by `connector_attempt_id` note.
5. For `PAID`, require a non-empty provider transaction ID, and require `amountMinor` (and currency, when given) to equal the server-priced order. A mismatch is recorded as `AMOUNT_MISMATCH` / `CURRENCY_MISMATCH`, logged as an error, and never confirms the order.
6. Apply the strict state machine in a SQLite `IMMEDIATE` transaction together with the webhook dedupe insert. A duplicate terminal event with a new event ID returns `changed: false` (`already_paid`, `already_terminal`, or `ignored_terminal`).
7. `CHECK_STATUS` is used when the first event does not prove the final state. If the provider status is not final yet, the endpoint returns `503` so the provider retries; nothing is recorded as processed.
8. Typical success response: `200 { received: true, duplicate: false, changed: true, outcome: "paid", status: "PAID" }`. Success responses are idempotent and safe for provider retries.

> **Important for production:** confirm that `PUBLIC_BASE_URL` is publicly reachable over HTTPS so the provider can deliver webhooks and the browser callback can return to your site. If a webhook is never delivered, the widget stays on `PENDING` until expiry; no payment is confirmed from the client alone.

### Why the redirect flow uses a provider checkout deep link

The redirect flow returns `redirectUrl` from the adapter. For Razorpay, this is a Payment Link `short_url` opened in the same tab. On a phone, Razorpay's hosted page offers UPI intent apps; on desktop it offers the normal checkout choices. This is the provider-supported deep link, so the connector never has to invent a raw `upi://` link with a merchant VPA it does not own. If you need app-specific links, return them as `redirectUrl` from your own adapter and the widget will handle the callback and fallback link the same way.

Razorpay requires provider-side expiry (`expire_by` / `close_by`) to be at least 15 minutes away. The adapter therefore sets a safe provider fallback (16 minutes) **and** the connector still owns the shorter `QR_TIMEOUT_SECONDS` (5 minutes): at expiry it cancels the Payment Link or closes the QR Code through the adapter. The server sweeper also does this if the browser disappears.

---

## 2. Project folder structure

```
payment-connector/
├── .env.example                     Copy to .env; every setting documented
├── .gitignore                       Ignores .env, data/, node_modules/
├── package.json                     start / dev / host / smoke scripts
├── README.md
├── frontend/
│   └── payment-connector.js         Single standalone widget + loader (Shadow DOM, no deps)
├── src/
│   ├── server.js                    HTTP listen, sweeper, graceful shutdown
│   ├── app.js                       Express routes, CORS, rate limits, error handler
│   ├── checkoutService.js           Orders, tokens, state machine, expiry, webhooks
│   ├── config.js                    .env parsing and validation
│   ├── catalog.js                   Server-side prices (SKUs, quantities, totals)
│   ├── db.js                        node:sqlite schema, WAL mode, transactions
│   ├── security.js                  Tokens, hashing, HMAC, verification JWT
│   ├── stateMachine.js              CREATED → PENDING → PAID | FAILED | EXPIRED
│   ├── rateLimit.js                 Fixed-window IP limiter
│   ├── mockPages.js                 Mock hosted payment page
│   ├── logger.js                    JSON structured logs
│   ├── errors.js                    AppError with safe public messages
│   └── providers/
│       ├── PaymentProviderAdapter.js  Interface contract and documentation
│       ├── MockAdapter.js             Zero-key adapter + test controls
│       ├── RazorpayAdapter.js         Payment Links + UPI QR Codes adapter
│       └── index.js                   Selects the adapter from PAYMENT_PROVIDER
├── examples/
│   └── host-site/
│       ├── index.html               Demo personal website (plain HTML/CSS/JS)
│       └── host-server.js           Tiny static server on port 8080
└── scripts/
    └── smoke-test.js                End-to-end HTTP test in mock mode (37 checks)
```

---

## 3. Implementation notes

The full code is in the files listed above. Start with these:

- **`src/providers/PaymentProviderAdapter.js`** defines the only interface providers must implement:
  `createPaymentSession`, `verifyWebhookSignature`, `fetchPaymentStatus`, `cancelOrExpireSession` (plus `parseWebhook`, which maps provider events into the connector's outcomes).
- **`src/providers/MockAdapter.js`** generates an inline SVG QR using `qrcode`, hosts a mock page, signs webhook events with `MOCK_WEBHOOK_SECRET`, and exposes `simulate()` for the widget's test panel.
- **`src/providers/RazorpayAdapter.js`** uses Razorpay's REST API directly over HTTPS with Basic auth (no SDK): Payment Links for `redirect`, single-use fixed-amount `upi_qr` codes for QR, HMAC webhook verification, status reconciliation, cancel/close.
- **`src/checkoutService.js`** is the only place that changes attempt state. Every transition is checked by `canTransition()` inside a transaction.
- **`frontend/payment-connector.js`** has no dependencies and no network activity until `open()` is called. It creates one host element and one open Shadow DOM, so host CSS and JavaScript do not leak in or out. It tracks a single `AbortController`, one polling timer, countdown/redirect/verify/success timers and a focus trap. `destroy()` aborts fetches, clears every timer, removes global listeners, removes the host node, restores page scroll/focus, and fires `onClose` once. Closing a pending checkout sends a best-effort `cancel`; leaving the page (`pagehide`) does the same unless the widget is navigating to the provider.

### Host API: `PaymentConnector.open(options)`

```js
PaymentConnector.open({
  orderToken: "ot_...",          // required: from POST /api/orders, or pc_resume from a return URL
  onSuccess(result) {},          // paid & confirmed by backend; result includes verificationToken
  onFailure(info) {},            // { code, message, orderId, attemptId }
  onExpired(info) {},            // session or QR expired
  onClose(info) {}               // fired once whenever the overlay is removed; info.reason
});
```

`open()` returns `{ close() }`. Calling `open()` while another checkout is open cancels the old pending session and replaces it.

`onSuccess` result:

```js
{
  orderId, attemptId, transactionId, amountMinor, currency, paidAt,
  verificationToken, verificationPayload, verificationExpiresAt
}
```

If `SUCCESS_REDIRECT_URL` is set, the widget calls `onSuccess`, destroys itself, then navigates to that URL with `#pc_verify=<verificationToken>` in the fragment. Fragments are not sent to servers.

---

## 4. Minimal 10-line integration snippet

Paste this on your website. The connector script is not present in the initial page; it is injected only when **Pay** is clicked (or when returning from a payment app with `pc_resume`).

```html
<button id="pay">Pay ₹1,499</button>
<script>
const API = 'https://pay.your-site.example';
const handlers = { onSuccess: r => fetch('/api/activate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r) }), onFailure: console.warn, onExpired: console.warn, onClose: console.log };
const load = () => window.PaymentConnector ? Promise.resolve() : new Promise((ok, no) => { const s = document.createElement('script'); s.src = API + '/widget/payment-connector.js'; s.onload = ok; s.onerror = no; document.head.append(s); });
const open = async orderToken => { await load(); PaymentConnector.open({ orderToken, ...handlers }); };
const newOrder = async () => (await fetch(API + '/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': sessionStorage.pk ||= crypto.randomUUID() }, body: JSON.stringify({ items: [{ sku: 'pro-plan', quantity: 1 }] }) })).json();
document.querySelector('#pay').onclick = async () => open((await newOrder()).orderToken);
const resume = new URLSearchParams(location.search).get('pc_resume');
if (resume) { history.replaceState({}, '', location.pathname); open(resume); }
</script>
```

Two rules for your `/api/activate` handler:

1. Verify `r.verificationToken` with `POST https://pay.your-site.example/api/verify` (or verify the HS256 token locally with `VERIFICATION_SECRET`).
2. Check that `payload.orderId`, `payload.amountMinor` and `payload.currency` match the purchase you expect before granting access.

Clear `sessionStorage.pk` in your `onSuccess` handler so the next purchase starts a new order. The full version of this code, with receipt display and error notes, is in `examples/host-site/index.html`.

---

## 5. `.env.example` and local run steps

Copy `.env.example` to `.env`. Full contents of `.env.example`:

```dotenv
# --- Server -----------------------------------------------------------------
# Keep 127.0.0.1 behind a local reverse proxy. Use 0.0.0.0 only in a container.
HOST=127.0.0.1
PORT=3000
# Public origin of this connector. Used for provider callbacks and mock pages.
PUBLIC_BASE_URL=http://localhost:3000
# Exact origin of your personal website. CORS allows only this origin.
HOST_ORIGIN=http://localhost:8080
# Your website page that handles the redirect back from a payment app.
HOST_RETURN_URL=http://localhost:8080/
# Optional. If set, the widget navigates here after a successful payment.
# The verification token is added in the URL fragment as #pc_verify=...
SUCCESS_REDIRECT_URL=
# Set to 1 when running behind a reverse proxy you control (correct client IPs).
TRUST_PROXY=0

# --- Store & display --------------------------------------------------------
DB_PATH=./data/connector.sqlite
MERCHANT_NAME=My Personal Site
CURRENCY=INR

# --- Payment behaviour ------------------------------------------------------
# mock | razorpay
PAYMENT_PROVIDER=mock
# Lifetime of a dynamic QR / redirect session in seconds.
QR_TIMEOUT_SECONDS=300
# How long the widget waits before it navigates to the provider page.
AUTO_REDIRECT_MS=1100
# Auto-continue delay on the success screen, in seconds.
SUCCESS_AUTO_CONTINUE_SECONDS=5
# How often the widget polls while the checkout modal is open, in milliseconds.
STATUS_POLL_MS=2000

# --- Tokens & verification --------------------------------------------------
ORDER_TOKEN_TTL_SECONDS=900
RESUME_TOKEN_TTL_SECONDS=120
CHECKOUT_TOKEN_TTL_SECONDS=1800
VERIFICATION_TTL_SECONDS=300
# Generate with: openssl rand -hex 32
VERIFICATION_SECRET=replace_me_with_a_long_random_verification_secret

# --- Rate limits (per IP) ---------------------------------------------------
RATE_LIMIT_CREATE_MAX=10
RATE_LIMIT_START_MAX=20
RATE_LIMIT_WEBHOOK_VERIFY_MAX=30
RATE_LIMIT_WINDOW_SECONDS=60

# --- Mock adapter (PAYMENT_PROVIDER=mock) -----------------------------------
# Generate with: openssl rand -hex 32
MOCK_WEBHOOK_SECRET=replace_me_with_a_long_random_mock_webhook_secret

# --- Razorpay adapter (PAYMENT_PROVIDER=razorpay) ---------------------------
# All three values come from your Razorpay dashboard. Leave empty in mock mode.
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
# Optional override. Keep the default unless Razorpay changes its API base.
RAZORPAY_API_BASE=https://api.razorpay.com/v1
```

### Requirements

- Node.js **22.13 or newer** (needed for the built-in `node:sqlite` module without a flag; Node 22 and 23 may print a harmless experimental warning), **or** Bun 1.2+ (tested on Bun 1.4.2).
- Nothing else. No database server and no provider CLI.

### Run locally (mock mode, no API keys)

```bash
# 1. Install dependencies
npm install

# 2. Create your local settings and replace the two placeholder secrets
cp .env.example .env
#    openssl rand -hex 32   → paste into VERIFICATION_SECRET and MOCK_WEBHOOK_SECRET

# 3. Terminal 1: start the connector on http://localhost:3000
npm start

# 4. Terminal 2: start the demo personal website on http://localhost:8080
npm run host
```

Open **http://localhost:8080**. With Bun, use `bun install`, `bun run start`, `bun run host`, `bun run smoke`.

If your shell already exports `PORT` (some sandboxes set `PORT=0`), it overrides `.env`. Start with `PORT=3000 npm start` or unset it first. If you change ports, update `PUBLIC_BASE_URL`, `HOST_ORIGIN`, `HOST_RETURN_URL` in `.env` and `CONNECTOR_API` plus the CSP lines in `examples/host-site/` to match.

### What to try in the browser

1. **Lazy loading:** open DevTools → Network before clicking Pay. Only the host page loads. `payment-connector.js` is fetched after you click **Pay**.
2. **Picker → QR:** click **Pay**, choose **Scan QR code**. A unique QR appears with a live `04:59` countdown and progress bar. The mock test strip appears under the widget.
3. **Approve:** click **Approve** in the mock test strip. The widget shows “Verifying your payment”, then “Payment successful” with transaction ID, amount, date, order ID, **Continue** button, and a 5-second auto-continue bar. The modal disappears, the site shows the receipt, and the host verifies the signed token with `/api/verify`.
4. **Fast-forward expiry:** start a QR, then click **Fast-forward expiry**. The QR and its timer are removed; the backend response has `EXPIRED` and no QR data. Click **Generate New QR**: a fresh attempt, fresh QR and new timer start.
5. **Real timer expiry:** set `QR_TIMEOUT_SECONDS=30` in `.env` for a quick test. At `00:00` the QR is removed immediately, the backend expires the attempt and closes the mock session, and **Generate New QR** works. (Set it back to `300` afterwards.)
6. **App redirect flow:** click **Pay** → **Pay in app**. The widget opens the mock payment page in the same tab. Click **Approve payment**. The browser returns to `http://localhost:8080/?pc_resume=...`, the site cleans the URL, reopens the widget with the resume token, and shows the confirmed receipt. The callback itself never marked the payment paid; the signed webhook did.
7. **Decline and retry:** choose QR → **Decline** in the test strip. The failed screen offers **Try again** and **Choose another method**. Retrying creates a new attempt and QR.
8. **Close/cancel:** close the modal with X, Escape, or **Cancel payment**. The overlay disappears, timers stop, the host receives `onClose`, and a pending session is cancelled on the server (`user_cancelled`). Scroll and focus return to the page.
9. **Idempotency:** double-click Pay quickly or refresh while an order is pending. The same order is reused; `/api/checkout/start` returns the active session instead of creating a second provider session. After payment, repeating the order request returns `PAID` and reopening shows the same receipt; no second attempt is created.
10. **CORS:** requests from any origin other than `HOST_ORIGIN` get `403 ORIGIN_NOT_ALLOWED`. Preflight from `HOST_ORIGIN` gets the exact `Access-Control-Allow-Origin`.

### Automated smoke test

```bash
npm run smoke        # or: bun run smoke
```

This starts its own server on port 3187 with an isolated SQLite file and runs 37 HTTP checks: server-side pricing, idempotency conflicts, CORS, single-use entry/resume tokens, revoked checkout tokens, QR creation, reject-early expiry, invalid signatures, unknown provider, wrong-amount webhook rejection, Mock Approve/Decline/Expire, duplicate webhook idempotency, verification token validation and tamper rejection, start-after-paid, redirect flow, mock hosted page, cancellation, failure retry and fresh QR.

### Switching to Razorpay

1. In `.env` set:
   ```dotenv
   PAYMENT_PROVIDER=razorpay
   RAZORPAY_KEY_ID=rzp_live_...        # or rzp_test_...
   RAZORPAY_KEY_SECRET=...
   RAZORPAY_WEBHOOK_SECRET=...         # the secret you set while creating the webhook
   PUBLIC_BASE_URL=https://pay.your-site.example
   HOST_ORIGIN=https://your-site.example
   HOST_RETURN_URL=https://your-site.example/checkout-return   # any page that runs the snippet
   CURRENCY=INR
   QR_TIMEOUT_SECONDS=300
   ```
   Leave `VERIFICATION_SECRET` and the mock settings as they are; the frontend, database schema, API and host snippet do not change.
2. In the Razorpay Dashboard → **Webhooks**, add:
   - URL: `https://pay.your-site.example/api/webhooks/razorpay`
   - Secret: the same value as `RAZORPAY_WEBHOOK_SECRET`
   - Events: `payment_link.paid`, `payment_link.cancelled`, `payment_link.expired`, `qr_code.credited`, `qr_code.closed`, `payment.captured`
3. Make sure Payment Links and UPI QR Codes are enabled for the account. For local real-provider testing, expose the connector with an HTTPS tunnel and set `PUBLIC_BASE_URL` to the tunnel URL so Razorpay can call the webhook and redirect to the return URL.
4. Restart the connector. No frontend rebuild is needed. A local fake-Razorpay adapter test (16 checks) was run against the implementation for Payment Links, QR Codes, HMAC verification, `qr_code.closed` reconciliation, expiry cancel/close and late-payment review.

The Razorpay adapter uses amounts in paise (`amountMinor`), creates Payment Links with `accept_partial: false`, `callback_url` set to the connector return endpoint, and single-use fixed-amount `upi_qr` codes. Provider-side expiry is set to at least 16 minutes because Razorpay requires at least 15; the connector cancels/closes the session at its own shorter deadline.

### Security checklist implemented

- **Server pricing only:** the browser sends SKUs and quantities. Prices come from `src/catalog.js`; client-supplied amounts are ignored. Client-supplied quantity must be a whole number from 1 to 10.
- **Secrets stay server-side:** API keys, webhook secrets and verification secrets are read only in `src/config.js`. The browser sees short-lived tokens, order details, QR material while pending, and the signed receipt after payment. Real provider session IDs are never returned; only the opaque mock session ID is exposed in mock mode.
- **CORS:** exact `HOST_ORIGIN` only. State-changing browser requests with any other `Origin` get `403`.
- **Rate limits:** per-IP fixed windows on order creation, checkout open/start and verification (`RATE_LIMIT_*`). For production, also add a shared limit at your edge/proxy if you run more than one instance.
- **Single-use tokens:** order and resume tokens are random 256-bit values, stored only as SHA-256 hashes, and consumed atomically in a transaction. Only one checkout token per order stays valid.
- **Webhook security:** raw-body HMAC (timing-safe compare), provider allow-list, event idempotency, attempt lookup by unguessable provider IDs or notes, amount and currency validation, strict state machine. Invalid signatures are logged without body contents.
- **Idempotent orders:** `Idempotency-Key` unique per order with a request hash. Replays with the same items return the same order; different items return `409`. An order can become paid once.
- **No credential storage/logging:** events and logs contain state, order/attempt IDs, provider names, event types and flags. They do not contain tokens, signatures, API keys, card data or raw webhook bodies.
- **Frontend isolation:** Shadow DOM modal, focus trap, Escape-to-close, restore focus and scroll, immediate polling stop on terminal state or close, all timers/listeners/fetches torn down, `pagehide`/close cancellation of pending sessions.
- **Late payments:** never auto-confirm terminal attempts. They are logged as `LATE_PAID_NEEDS_REVIEW` / `DUPLICATE_PAYMENT_NEEDS_REVIEW` with the provider payment ID so you can refund or reconcile.

### Production notes and known limits

- **Single process, single SQLite file.** This is robust for a personal website on one host. You can run one connector process per SQLite file. For multiple instances, move orders/tokens/webhook dedupe to PostgreSQL and use a shared rate limiter; the service layer isolates most SQL.
- **HTTPS.** Use HTTPS for the connector in production. `PUBLIC_BASE_URL`, `HOST_ORIGIN` and `HOST_RETURN_URL` should be `https://`. Set `TRUST_PROXY=1` only when a reverse proxy you control sets `X-Forwarded-For`.
- **Host activation.** Never grant access from `onSuccess` alone. Verify the token on your server. The receipt token expires after `VERIFICATION_TTL_SECONDS` (5 minutes by default); grant access within that window or record the verified order ID in your own database.
- **Webhook loss.** A confirmed payment is driven by the signed webhook. If no webhook arrives, the widget times out and no order is marked paid. Add provider-side webhook retries/monitoring as usual; the endpoint is idempotent so retries are safe.
- **UPI app choice.** The redirect flow returns one provider checkout URL. For Razorpay this is the hosted Payment Link page, which lets the visitor choose a UPI app on mobile. The connector does not fabricate raw UPI intent links.
- **Real provider testing.** Mock mode is fully offline. Razorpay calls need test/live API keys and a public HTTPS webhook/callback URL; use test keys first.

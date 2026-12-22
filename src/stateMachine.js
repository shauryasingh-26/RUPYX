export const ATTEMPT_STATUS = Object.freeze({
  CREATED: 'CREATED',
  PENDING: 'PENDING',
  PAID: 'PAID',
  FAILED: 'FAILED',
  EXPIRED: 'EXPIRED',
});

// Strict payment state machine. Terminal states have no outgoing edges.
// A retry always creates a NEW attempt; it never revives a terminal attempt.
const ALLOWED_TRANSITIONS = Object.freeze({
  CREATED: Object.freeze(['PENDING', 'FAILED', 'EXPIRED']),
  PENDING: Object.freeze(['PAID', 'FAILED', 'EXPIRED']),
  PAID: Object.freeze([]),
  FAILED: Object.freeze([]),
  EXPIRED: Object.freeze([]),
});

export function canTransition(from, to) {
  const allowed = ALLOWED_TRANSITIONS[from];
  return Boolean(allowed && allowed.includes(to));
}

export function assertTransition(from, to) {
  if (!canTransition(from, to)) {
    throw new Error(`Illegal payment state transition: ${from} -> ${to}`);
  }
}

export function isTerminal(status) {
  return status === ATTEMPT_STATUS.PAID || status === ATTEMPT_STATUS.FAILED || status === ATTEMPT_STATUS.EXPIRED;
}

export function isActive(status) {
  return status === ATTEMPT_STATUS.CREATED || status === ATTEMPT_STATUS.PENDING;
}

export const ALLOWED_TRANSITIONS_MAP = ALLOWED_TRANSITIONS;

import { AppError } from './errors.js';

// The catalog is the only source of truth for prices. The browser sends SKUs
// and quantities only; it never sends an amount.
export const CATALOG = Object.freeze({
  'pro-plan': Object.freeze({
    sku: 'pro-plan',
    name: 'Pro Plan',
    description: 'One year of the Pro Plan',
    amountMinor: 149900,
  }),
  'starter-kit': Object.freeze({
    sku: 'starter-kit',
    name: 'Starter Kit',
    description: 'Templates and setup notes',
    amountMinor: 49900,
  }),
  'consulting-hour': Object.freeze({
    sku: 'consulting-hour',
    name: 'Consulting Hour',
    description: 'One hour of one-to-one consulting',
    amountMinor: 250000,
  }),
});

const MAX_LINES = 20;
const MAX_QUANTITY_PER_SKU = 10;

/**
 * Validate and price a cart entirely on the server.
 * Duplicate SKUs are merged before pricing.
 */
export function priceItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_LINES) {
    throw new AppError(422, 'INVALID_ITEMS', 'Send between 1 and 20 order items.');
  }

  const merged = new Map();
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') {
      throw new AppError(422, 'INVALID_ITEMS', 'Each item must have a sku and a quantity.');
    }
    const sku = typeof raw.sku === 'string' ? raw.sku.trim() : '';
    const product = Object.prototype.hasOwnProperty.call(CATALOG, sku) ? CATALOG[sku] : null;
    if (!product) {
      throw new AppError(422, 'UNKNOWN_SKU', 'One or more items are not available.');
    }
    const quantity = raw.quantity === undefined ? 1 : raw.quantity;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY_PER_SKU) {
      throw new AppError(422, 'INVALID_QUANTITY', 'Quantity must be a whole number between 1 and 10.');
    }
    merged.set(sku, (merged.get(sku) || 0) + quantity);
    if (merged.get(sku) > MAX_QUANTITY_PER_SKU) {
      throw new AppError(422, 'INVALID_QUANTITY', 'Quantity must be a whole number between 1 and 10.');
    }
  }

  const items = [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sku, quantity]) => {
      const product = CATALOG[sku];
      return {
        sku,
        name: product.name,
        description: product.description,
        quantity,
        unitAmountMinor: product.amountMinor,
        lineTotalMinor: product.amountMinor * quantity,
      };
    });

  const amountMinor = items.reduce((total, item) => total + item.lineTotalMinor, 0);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new AppError(422, 'INVALID_AMOUNT', 'The order amount is not valid.');
  }

  return { items, amountMinor };
}

export function catalogForClient() {
  return Object.values(CATALOG).map((product) => ({ ...product }));
}

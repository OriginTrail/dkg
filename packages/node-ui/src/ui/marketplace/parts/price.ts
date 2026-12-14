// A price in words, in its own unit: µTRAC per token for a model, TRAC per
// call for a call service (a saved query or a Graph Computer program).
import { copy } from '../copy.generated.js';
import { fmtPrice, type PriceUnit } from '../amounts.js';

export const priceText = (weiPerUnit: string | bigint, unit: PriceUnit): string =>
  copy(unit === 'call' ? 'price.call' : 'price.token', { price: fmtPrice(weiPerUnit, unit) });

/** The unit's name beside a price field. */
export const priceUnitText = (unit: PriceUnit): string => copy(unit === 'call' ? 'price.unit.call' : 'price.unit.token');

/** `1 seller` / `3 sellers`. */
export const sellersText = (n: number): string => (n === 1 ? copy('sellers.one') : copy('sellers.many', { n }));

import { expect, it } from 'vitest';
import { inventoryErrorMessage } from '../src/ui/lib/inventory-copy.js';

it.each([
  ['Timed out.', 'timed out'],
  ['API token required — enter it at the top of the page.', 'API token required — enter it at the top of the page'],
  ['HTTP 503', 'HTTP 503'],
])('goes on with the reason %j as a part of its sentence', (listError, reason) => {
  expect(inventoryErrorMessage({ listError, hasGraphs: false })).toBe(`Couldn’t load context graphs: ${reason}.`);
});

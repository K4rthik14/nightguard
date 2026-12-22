import test from 'node:test';
import assert from 'node:assert/strict';
import { total } from './pricing.js';
import { available } from './inventory.js';

test('total includes every item', () => {
  assert.equal(total([]), 0);
  assert.equal(total([6, 4, 10]), 20);
});

test('stock must be positive', () => {
  assert.equal(available(0), false);
  assert.equal(available(1), true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GUEST_DAILY_LIMIT,
  GUEST_GLOBAL_LIMIT,
  GUEST_LIMIT_MESSAGE,
  guestAllowed,
  guestCounterKeys,
} from '../src/guest.js';

test('guest limits are 3 per IP and 300 site-wide', () => {
  assert.equal(GUEST_DAILY_LIMIT, 3);
  assert.equal(GUEST_GLOBAL_LIMIT, 300);
});

test('per-IP boundary: first 3 allowed, 4th blocked', () => {
  assert.equal(guestAllowed(0, 0), true);
  assert.equal(guestAllowed(1, 1), true);
  assert.equal(guestAllowed(2, 2), true);
  assert.equal(guestAllowed(3, 3), false);
  assert.equal(guestAllowed(4, 4), false);
});

test('global boundary: 300th allowed, beyond blocked even for a fresh IP', () => {
  assert.equal(guestAllowed(0, 299), true);
  assert.equal(guestAllowed(0, 300), false);
  assert.equal(guestAllowed(0, 1000), false);
});

test('counter keys carry the IP hash and date, never a raw IP', () => {
  const { ipKey, globalKey } = guestCounterKeys('abc123', '2026-12-29');
  assert.equal(ipKey, 'guest/ip/abc123/2026-12-29');
  assert.equal(globalKey, 'guest/global/2026-12-29');
});

test('limit message points to invite code / own API key', () => {
  assert.match(GUEST_LIMIT_MESSAGE, /邀请码/);
  assert.match(GUEST_LIMIT_MESSAGE, /API Key/);
});

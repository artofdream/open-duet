import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canCancelCheckBack, checkBackHeading, checkBackWhen } from './check-backs.ts';

test('the card says what is happening in each state', () => {
  assert.equal(checkBackHeading('pending', 'Tue 3 Dec, 09:00'), 'Will check back Tue 3 Dec, 09:00');
  assert.equal(checkBackHeading('pending', ''), 'Will check back');
  assert.equal(checkBackHeading('fired', 'x'), 'Came back to this conversation');
  assert.equal(checkBackHeading('cancelled', 'x'), 'Check-back cancelled');
  assert.equal(checkBackHeading('missed', 'x'), 'Missed check-back');
});

test('only a waiting check-back can be cancelled', () => {
  assert.equal(canCancelCheckBack('pending'), true);
  for (const status of ['fired', 'cancelled', 'missed', '']) assert.equal(canCancelCheckBack(status), false, status);
});

test('an unreadable time gives no text instead of "Invalid Date"', () => {
  assert.equal(checkBackWhen('not a date'), '');
  assert.equal(checkBackWhen(''), '');
  assert.match(checkBackWhen('2026-12-03T09:00:00+00:00', 'en-GB'), /\d/);
});

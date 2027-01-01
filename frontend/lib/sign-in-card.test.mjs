import assert from 'node:assert/strict';
import test from 'node:test';
import { applyEvent, emptyTranscript } from './transcript.ts';

const event = (seq, data) => ({ seq, type: 'signin.requested', turn_id: 1, data });
const data = { request_id: 'signin-1-shop.example.com', site: 'https://shop.example.com', host: 'shop.example.com', place: 'browser', reason: '', agent_id: 9, agent_name: 'Web assistant' };

test('a sign-in request shows one card per request and ignores a bad one', () => {
  let state = applyEvent(emptyTranscript(), event(1, data));
  state = applyEvent(state, event(2, { ...data, reason: 'To see your orders' }));
  const cards = state.items.filter((item) => item.kind === 'sign_in');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].reason, 'To see your orders');
  assert.equal(applyEvent(state, event(3, { ...data, request_id: 'x', place: 'elsewhere' })).items.length, state.items.length);
});

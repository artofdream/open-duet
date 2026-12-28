import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ACCESS_CHOICES, accessChoicesFor, accessValue, fallbackFields, fieldsFromDraft, wizardTemplates } from './new-agent-flow.ts';

const template = (id, available = true) => ({ id, name: id.toUpperCase(), role: `${id} role`, description: `${id} description`, instructions: `${id} instructions`, available });

test('three plain choices, the safe one first and recommended', () => {
  assert.deepEqual(ACCESS_CHOICES.map((c) => c.value), ['ask', 'accept_edits', 'full_access']);
  assert.equal(ACCESS_CHOICES.filter((c) => c.recommended).length, 1);
  assert.equal(ACCESS_CHOICES[0].recommended, true);
});

test('only the owner can loosen approvals, and full access needs Claude or Codex', () => {
  assert.deepEqual(accessChoicesFor('claude', false).map((c) => c.value), ['ask']);
  assert.deepEqual(accessChoicesFor('claude', true).map((c) => c.value), ['ask', 'accept_edits', 'full_access']);
  assert.deepEqual(accessChoicesFor('codex', true).map((c) => c.value), ['ask', 'accept_edits', 'full_access']);
  assert.deepEqual(accessChoicesFor('cursor', true).map((c) => c.value), ['ask', 'accept_edits']);
  assert.deepEqual(accessChoicesFor(null, true).map((c) => c.value), ['ask', 'accept_edits']);
});

test('a mode the flow does not offer shows as the safe choice', () => {
  const choices = accessChoicesFor('claude', true);
  assert.equal(accessValue('plan', choices), 'ask');
  assert.equal(accessValue('full_access', accessChoicesFor('cursor', true)), 'ask');
  assert.equal(accessValue('accept_edits', choices), 'accept_edits');
});

test('step 2 starts from a draft, or the sentence alone', () => {
  assert.deepEqual(fieldsFromDraft({ name: 'N', title: 'T', instructions: 'I' }, '  job  '), { name: 'N', title: 'T', description: 'job', instructions: 'I', approval_mode: 'ask' });
  assert.deepEqual(fallbackFields(' Plan my week '), { name: 'New agent', title: '', description: 'Plan my week', instructions: 'You help with this job: Plan my week', approval_mode: 'ask' });
  assert.equal(fallbackFields('   ').instructions, '');
});

test('step 1 offers every available template, with no cap', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
  const all = ids.map((id) => template(id, id !== 'b'));
  assert.deepEqual(wizardTemplates(all).map((t) => t.id), ['a', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']);
});

test('step 1 puts the most useful templates first and unknown ones last', () => {
  const all = ['x', 'marketing-motion-graphics', 'sales-sales', 'engineering-coding'].map((id) => template(id));
  assert.deepEqual(wizardTemplates(all).map((t) => t.id), ['engineering-coding', 'sales-sales', 'marketing-motion-graphics', 'x']);
});

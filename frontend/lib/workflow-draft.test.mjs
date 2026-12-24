import assert from 'node:assert/strict';
import test from 'node:test';
import { canOfferSave, defaultIncluded, inputChoices, inputNameProblem, inputsInUse, keptSummary, usedInText, leftOutText, saveCheck, suggestDescription, suggestName, workflowErrorText } from './workflow-draft.ts';

const step = (index, replay, included = replay !== 'review') => ({ index, kind: 'shell', name: 'Bash', summary: '', input: {}, dialect: null, approval: null, replay, replay_reason: null, included });

test('left-out steps are named in words, and nothing is said when there are none', () => {
  assert.equal(leftOutText({}), '');
  assert.equal(leftOutText({ read_only: 2, failed: 1 }), 'Left out: 2 only looked at something, 1 failed.');
  assert.equal(leftOutText({ failed: 0 }), '');
});

test('the card starts with the backend defaults ticked, and a review step unticked', () => {
  assert.deepEqual(defaultIncluded([step(0, 'exact'), step(1, 'review'), step(2, 'ai')]), [0, 2]);
});

test('the headline follows the ticked steps', () => {
  const steps = [step(0, 'exact'), step(1, 'ai'), step(2, 'exact')];
  assert.equal(keptSummary(steps, []), 'No steps chosen');
  assert.equal(keptSummary(steps, [0]), 'Repeats exactly (1 step)');
  assert.equal(keptSummary(steps, [0, 2]), 'Repeats exactly (2 steps)');
  assert.equal(keptSummary(steps, [0, 1, 2]), '1 of 3 steps handed to the agent');
  assert.equal(keptSummary(steps, [1]), '1 of 1 step handed to the agent');
});

test('suggestions are safe names and a description that fits', () => {
  assert.equal(suggestName('Build the Q4 report, then email it to everyone'), 'build-the-q4-report-then');
  assert.equal(suggestName('   '), '');
  assert.equal(suggestDescription('a\n  b   c'), 'a b c');
  assert.equal(suggestDescription('x'.repeat(400)).length, 300);
});

test('save needs a step, a valid name and a short description, and says which is missing', () => {
  assert.equal(saveCheck('ok-name', 'Does it', [0]).ok, true);
  assert.match(saveCheck('ok-name', 'Does it', []).reason, /at least one step/);
  assert.match(saveCheck('Bad Name', 'Does it', [0]).reason, /lowercase/);
  assert.match(saveCheck('', 'Does it', [0]).reason, /lowercase/);
  assert.match(saveCheck('ok', '   ', [0]).reason, /description/);
  assert.match(saveCheck('ok', 'x'.repeat(301), [0]).reason, /under 300/);
});

test('saving is offered only for a successful turn with something to repeat, in a chat that has an agent', () => {
  assert.equal(canOfferSave('succeeded', { steps: 2, exact: 1, skip: 1 }, 5), true);
  assert.equal(canOfferSave('succeeded', { steps: 1, ai: 1 }, 5), true);
  assert.equal(canOfferSave('succeeded', { steps: 2, skip: 2 }, 5), false);
  assert.equal(canOfferSave('failed', { steps: 1, exact: 1 }, 5), false);
  assert.equal(canOfferSave('running', { steps: 1, exact: 1 }, 5), false);
  assert.equal(canOfferSave('succeeded', { steps: 1, exact: 1 }, null), false);
  assert.equal(canOfferSave(undefined, { steps: 1, exact: 1 }, 5), false);
});

test('known errors get plain words, others keep the backend message', () => {
  assert.match(workflowErrorText({ code: 'workflow_exists' }), /already exists/);
  assert.match(workflowErrorText({ code: 'workflow_undo_stale' }), /Undo was refused/);
  assert.equal(workflowErrorText(new Error('boom')), 'boom');
  assert.equal(workflowErrorText(null), 'Could not reach the backend.');
});

const inputs = [
  { id: 'in1', kind: 'file', example: 'notes.md', label: 'file', steps: [0, 1] },
  { id: 'in2', kind: 'url', example: 'https://x.io/a', label: 'url', steps: [2] },
];

test('an input is shown only while a ticked step still uses it', () => {
  assert.deepEqual(inputsInUse(inputs, [0, 1, 2]).map((i) => i.id), ['in1', 'in2']);
  assert.deepEqual(inputsInUse(inputs, [2]).map((i) => i.id), ['in2']);
  assert.deepEqual(inputsInUse(inputs, []), []);
});

test('only ticked inputs are sent, with the name the person gave them', () => {
  assert.deepEqual(inputChoices(inputs, {}, [], [0, 1, 2]), []);
  assert.deepEqual(inputChoices(inputs, { in1: ' doc ' }, ['in1', 'in2'], [0, 1, 2]), [{ id: 'in1', name: 'doc' }, { id: 'in2', name: 'url' }]);
  assert.deepEqual(inputChoices(inputs, {}, ['in1', 'in2'], [2]), [{ id: 'in2', name: 'url' }]); // in1's steps were unticked
});

test('input names must be safe, unique and not the reserved one, and Save says so', () => {
  assert.equal(inputNameProblem([{ id: 'a', name: 'doc' }, { id: 'b', name: 'file_2' }]), '');
  assert.match(inputNameProblem([{ id: 'a', name: 'Doc' }]), /lowercase/);
  assert.match(inputNameProblem([{ id: 'a', name: 'workspace' }]), /lowercase/);
  assert.match(inputNameProblem([{ id: 'a', name: '' }]), /lowercase/);
  assert.match(inputNameProblem([{ id: 'a', name: 'x' }, { id: 'b', name: 'x' }]), /same name/);
  assert.match(saveCheck('ok', 'Does it', [0], [{ id: 'a', name: 'A b' }]).reason, /lowercase/);
  assert.equal(saveCheck('ok', 'Does it', [0], [{ id: 'a', name: 'doc' }]).ok, true);
});

test('where an input is used is told in words, counting only ticked steps', () => {
  assert.equal(usedInText([0], [0, 1]), 'step 1');
  assert.equal(usedInText([0, 1], [0, 1]), 'steps 1 and 2');
  assert.equal(usedInText([0, 1, 3], [0, 1, 3]), 'steps 1, 2 and 4');
  assert.equal(usedInText([0, 1], [1]), 'step 2');
  assert.equal(usedInText([0], []), '');
});

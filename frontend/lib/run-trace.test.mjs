import assert from 'node:assert/strict';
import test from 'node:test';
import { approvalText, pickTurn, previewText, recordingCount, recordingLabel, replayReasonText, statusText, stepTitle, traceSummary } from './run-trace.ts';

test('the summary counts steps and says how each will be handled', () => {
  assert.equal(traceSummary({ steps: 0 }), 'No tool steps in this turn');
  assert.equal(traceSummary({ steps: 1, exact: 1 }), '1 step: 1 repeat exactly');
  assert.equal(
    traceSummary({ steps: 6, exact: 3, ai: 1, skip: 1, unrecorded: 1 }),
    '6 steps: 3 repeat exactly, 1 redone by the agent, 1 left out, 1 not recorded',
  );
  assert.equal(traceSummary({ steps: 2 }), '2 steps');
  assert.equal(traceSummary({}), 'No tool steps in this turn');
});

test('the recording count only counts tool calls of the turn that is running', () => {
  const items = [
    { kind: 'user', turnId: 1 },
    { kind: 'tool', turnId: 1 },
    { kind: 'tool', turnId: 2 },
    { kind: 'tool', turnId: 2 },
    { kind: 'assistant', turnId: 2 },
  ];
  assert.equal(recordingCount(items, 2), 2);
  assert.equal(recordingCount(items, 1), 1);
  assert.equal(recordingCount(items, null), 0);
  assert.equal(recordingCount([], 5), 0);
});

test('the recording line says nothing before the first step and is singular for one', () => {
  assert.equal(recordingLabel(0), '');
  assert.equal(recordingLabel(1), 'Recording · 1 step');
  assert.equal(recordingLabel(3), 'Recording · 3 steps');
});

test('status and reasons are plain words, and an unknown reason says nothing rather than a code', () => {
  assert.equal(statusText('may_have_run'), 'May have run');
  assert.equal(statusText('ok'), 'Done');
  assert.match(replayReasonText('file_content_not_recorded'), /agent writes it again/);
  assert.match(replayReasonText('may_have_run'), /Check before repeating/);
  assert.equal(replayReasonText('something_new'), '');
  assert.equal(replayReasonText(null), '');
});

test('a step title prefers the summary, falls back to the tool name, and stays short', () => {
  assert.equal(stepTitle({ summary: 'git init', name: 'Bash' }), 'git init');
  assert.equal(stepTitle({ summary: '', name: 'Write' }), 'Write');
  assert.equal(stepTitle({ summary: '', name: null }), 'Tool call');
  assert.equal(stepTitle({ summary: 'a\n  b', name: 'x' }), 'a b');
  const long = stepTitle({ summary: 'x'.repeat(200), name: 'x' }, 20);
  assert.equal(long.length, 20);
  assert.ok(long.endsWith('…'));
});

test('a preview is text as it is, JSON for structures and empty for nothing', () => {
  assert.equal(previewText('hi'), 'hi');
  assert.equal(previewText({ a: 1 }), '{\n  "a": 1\n}');
  assert.equal(previewText(null), '');
  assert.equal(previewText(undefined), '');
  assert.equal(previewText(''), '');
});

test('the shown turn is the one asked for when it exists, else the newest, else none', () => {
  const turns = [{ id: 4 }, { id: 9 }];
  assert.equal(pickTurn(turns, 4), 4);
  assert.equal(pickTurn(turns, 77), 9);
  assert.equal(pickTurn(turns, null), 9);
  assert.equal(pickTurn([], 4), null);
});

test('an approval is described in plain words, and a step with none says nothing', () => {
  assert.equal(approvalText('allowed'), 'You approved it');
  assert.equal(approvalText('denied'), 'You denied it');
  assert.equal(approvalText('pending'), 'Waiting for your approval');
  assert.equal(approvalText(null), '');
  assert.equal(approvalText('something_new'), '');
});

test('a failed call of several commands is explained as possibly part-done, not as plain failure', () => {
  assert.match(replayReasonText('failed_after_running'), /earlier part of it may have already done its work/);
});

test('a step is titled by the agent\'s own description when it gave one, else by the command', () => {
  const cmd = { summary: 'cd "/a" && cat > notes.md', name: 'Bash' };
  assert.equal(stepTitle({ ...cmd, input: { command: 'x', description: 'Write notes.md and run git status' } }), 'Write notes.md and run git status');
  assert.equal(stepTitle({ ...cmd, input: { command: 'x' } }), 'cd "/a" && cat > notes.md');
  assert.equal(stepTitle({ ...cmd, input: { description: '   ' } }), 'cd "/a" && cat > notes.md');
  assert.equal(stepTitle({ summary: '', name: 'Write', input: 'text' }), 'Write');
  assert.equal(stepTitle({ summary: '', name: null }), 'Tool call');
});

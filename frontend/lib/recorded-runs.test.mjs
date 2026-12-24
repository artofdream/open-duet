import assert from 'node:assert/strict';
import test from 'node:test';
import { initialValues, provenanceText, resultSummary, runBlocker, runErrorText, runPrompt, valueProblem, valuesProblem, verdictText, verdictTone } from './recorded-runs.ts';

test('a verdict has words and a tone, and an unknown one is shown as it is', () => {
  assert.equal(verdictText('followed'), 'Followed the recording');
  assert.equal(verdictText('incomplete'), 'Stopped before finishing');
  assert.equal(verdictText('strange'), 'strange');
  assert.deepEqual(['followed', 'deviated', 'incomplete', 'unverified', 'running'].map(verdictTone), ['success', 'warning', 'danger', 'neutral', 'neutral']);
});

test('a run is summed up in words, with extras after a semicolon', () => {
  assert.equal(resultSummary([], 0), '');
  assert.equal(resultSummary([{ result: 'matched' }, { result: 'matched' }, { result: 'agent' }], 0), '2 matched, 1 left to the agent');
  assert.equal(resultSummary([{ result: 'missing' }, { result: 'different' }], 1), '1 different, 1 not done; 1 extra step');
  assert.equal(resultSummary([{ result: 'matched' }], 3), '1 matched; 3 extra steps');
});

test('inputs start at the recorded example', () => {
  assert.deepEqual(initialValues([{ name: 'doc', kind: 'file', example: 'notes.md' }, { name: 'link', kind: 'url', example: 'https://x.io' }]), { doc: 'notes.md', link: 'https://x.io' });
  assert.deepEqual(initialValues([]), {});
});

test('values are hinted by kind the same way the server checks them', () => {
  assert.equal(valueProblem('text', 'anything\nmulti-line'), '');
  assert.match(valueProblem('text', '  '), /Enter a value/);
  assert.match(valueProblem('text', 'x'.repeat(2001)), /too long/);
  assert.match(valueProblem('text', 'bad\x00byte'), /cannot be used/);
  assert.match(valueProblem('file', 'a\nb'), /cannot be used/);
  assert.equal(valueProblem('url', 'https://y.io/p?q=1&r=2'), '');
  assert.match(valueProblem('url', 'ftp://y.io'), /http/);
  assert.match(valueProblem('url', 'javascript:alert(1)'), /http/);
  for (const bad of ['../x', '/etc/passwd', '~/x', 'C:\\x', '\\\\server\\share']) assert.match(valueProblem('file', bad), /inside the workspace/, bad);
  assert.equal(valueProblem('file', 'out/b-2.md'), '');
});

test('the first bad input is named', () => {
  const inputs = [{ name: 'doc', kind: 'file', example: 'a.md' }, { name: 'link', kind: 'url', example: 'https://x.io' }];
  assert.equal(valuesProblem(inputs, { doc: 'b.md', link: 'https://y.io' }), '');
  assert.match(valuesProblem(inputs, { doc: 'b.md', link: 'nope' }), /^link: Use a web link/);
  assert.match(valuesProblem(inputs, { doc: '', link: 'https://y.io' }), /^doc: Enter a value/);
});

test('running is blocked with a reason until it is on, a conversation is free and the values are fine', () => {
  assert.match(runBlocker({ enabled: false }, true, ''), /Switch it on/);
  assert.match(runBlocker({ enabled: true }, false, ''), /Wait for the current answer/);
  assert.equal(runBlocker({ enabled: true }, true, 'doc: Enter a value.'), 'doc: Enter a value.');
  assert.equal(runBlocker({ enabled: true }, true, ''), '');
});

test('small text helpers', () => {
  assert.equal(runPrompt('weekly-report'), 'Run the recorded run "weekly-report"');
  assert.equal(provenanceText({ provider: 'claude', host_os: 'win32' }), 'Recorded with claude on win32.');
  assert.equal(provenanceText({ provider: '', host_os: '' }), '');
  assert.match(runErrorText({ code: 'workflow_disabled' }), /switched off/);
  assert.match(runErrorText({ code: 'turn_running' }), /still running/);
  assert.equal(runErrorText(new Error('boom')), 'boom');
});

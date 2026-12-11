import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SLOWER_AFTER_SECONDS, SLOW_AFTER_SECONDS, formatElapsed, slowHintKey, workingPhase } from './working-status.ts';

test('phase follows what is happening now', () => {
  assert.deepEqual(workingPhase([]), { kind: 'thinking' });
  assert.deepEqual(workingPhase([{ kind: 'tool', state: 'running', name: 'Bash' }]), { kind: 'tool', name: 'Bash' });
  assert.deepEqual(workingPhase([{ kind: 'tool', state: 'done', name: 'Bash' }]), { kind: 'thinking' });
  assert.deepEqual(workingPhase([{ kind: 'tool', state: 'running', name: 'Bash' }, { kind: 'approval', status: 'pending' }]), { kind: 'waiting' });
  assert.deepEqual(workingPhase([{ kind: 'tool', state: 'running', name: 'Old' }, { kind: 'assistant', text: 'x' }]), { kind: 'thinking' });
});

test('elapsed time reads naturally', () => {
  assert.equal(formatElapsed(7.9), '7s');
  assert.equal(formatElapsed(65), '1m 05s');
  assert.equal(formatElapsed(720), '12m 00s');
  assert.equal(formatElapsed(-3), '0s');
});


test('a turn that is still only thinking gets a hint after a minute and a longer one after three', () => {
  const thinking = { kind: 'thinking' };
  assert.equal(slowHintKey(thinking, 0), null);
  assert.equal(slowHintKey(thinking, SLOW_AFTER_SECONDS - 1), null);
  assert.equal(slowHintKey(thinking, SLOW_AFTER_SECONDS), 'chat.working.slow');
  assert.equal(slowHintKey(thinking, SLOWER_AFTER_SECONDS - 1), 'chat.working.slow');
  assert.equal(slowHintKey(thinking, SLOWER_AFTER_SECONDS), 'chat.working.slower');
  assert.equal(slowHintKey(thinking, 3600), 'chat.working.slower');
});

test('a running tool or a wait for the person never gets the slow-engine hint', () => {
  assert.equal(slowHintKey({ kind: 'tool', name: 'Bash' }, 900), null);
  assert.equal(slowHintKey({ kind: 'waiting' }, 900), null);
});

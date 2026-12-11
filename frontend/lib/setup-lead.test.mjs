import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eligibleLeadAgents, setupView } from './setup-lead.ts';

const engine = (id, mcp, available) => ({ id, capabilities: { mcp }, available });
const agent = (id, provider, archived_at = null) => ({ id, name: `A${id}`, provider, archived_at });
const engines = [engine('claude', true, true), engine('codex', false, true), engine('gemini', true, false)];

test('only active agents on an available engine with team tools can be the lead', () => {
  const agents = [agent(1, 'claude'), agent(2, 'codex'), agent(3, 'gemini'), agent(4, 'claude', '2026-01-01'), agent(5, 'unknown')];
  assert.deepEqual(eligibleLeadAgents(agents, engines).map((a) => a.id), [1]);
});

test('no agents means no eligible lead', () => {
  assert.deepEqual(eligibleLeadAgents([], engines), []);
  assert.deepEqual(eligibleLeadAgents([agent(1, 'claude')], []), []);
});

test('the card view follows team state', () => {
  assert.equal(setupView(false, true), 'disabled');
  assert.equal(setupView(false, false), 'disabled');
  assert.equal(setupView(true, true), 'chat');
  assert.equal(setupView(undefined, true), 'chat');
  assert.equal(setupView(true, false), 'choose-lead');
  assert.equal(setupView(undefined, false), 'choose-lead');
});

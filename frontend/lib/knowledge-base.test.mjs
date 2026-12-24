import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EMPTY_DRAFT, draftOf, draftProblem, sharedWithLabel, toggleAgent } from './knowledge-base.ts';

const limits = { max_title: 10, max_body: 20 };

test('a new entry is shared with all agents by default', () => {
  assert.equal(EMPTY_DRAFT.all_agents, true);
  assert.deepEqual(EMPTY_DRAFT.agent_ids, []);
});

test('who an entry is shared with reads plainly', () => {
  const names = { 1: 'Alex', 2: 'Sam', 3: 'Kim' };
  assert.equal(sharedWithLabel({ all_agents: true, agent_ids: [] }, names), 'All agents');
  assert.equal(sharedWithLabel({ all_agents: false, agent_ids: [] }, names), 'No agents');
  assert.equal(sharedWithLabel({ all_agents: false, agent_ids: [1] }, names), 'Only Alex');
  assert.equal(sharedWithLabel({ all_agents: false, agent_ids: [1, 2] }, names), 'Only Alex and Sam');
  assert.equal(sharedWithLabel({ all_agents: false, agent_ids: [1, 2, 3] }, names), '3 agents');
  assert.equal(sharedWithLabel({ all_agents: false, agent_ids: [9] }, names), '1 agents');
});

test('toggling an agent adds then removes it without touching the original list', () => {
  const ids = [1];
  assert.deepEqual(toggleAgent(ids, 2), [1, 2]);
  assert.deepEqual(toggleAgent([1, 2], 1), [2]);
  assert.deepEqual(ids, [1]);
});

test('a draft needs a title and text within the limits', () => {
  assert.match(draftProblem({ ...EMPTY_DRAFT }, limits), /title and some text/);
  assert.equal(draftProblem({ ...EMPTY_DRAFT, title: 'Hours', body: 'Nine to five' }, limits), null);
  assert.match(draftProblem({ ...EMPTY_DRAFT, title: 'x'.repeat(11), body: 'b' }, limits), /title/);
  assert.match(draftProblem({ ...EMPTY_DRAFT, title: 't', body: 'b'.repeat(21) }, limits), /text/);
});

test('editing starts from a copy of the entry', () => {
  const entry = { id: 1, title: 'T', body: 'B', all_agents: false, agent_ids: [4], created_at: '', updated_at: '' };
  const draft = draftOf(entry);
  draft.agent_ids.push(5);
  assert.deepEqual(entry.agent_ids, [4]);
});

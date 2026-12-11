import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeAccounts, agentAppsSummary, templateAppGrant, templateAppLabel } from './template-app.ts';

const account = (id, toolkit, status = 'ACTIVE') => ({ id, toolkit, alias: null, status, created_at: null, updated_at: null });

test('the label uses the curated name, a readable name for X, then a tidied slug', () => {
  assert.equal(templateAppLabel('github'), 'GitHub');
  assert.equal(templateAppLabel('googleads'), 'Google Ads');
  assert.equal(templateAppLabel('twitter'), 'X (Twitter)');
  assert.equal(templateAppLabel('some_new_app'), 'Some new app');
});

test('only active accounts of that app count', () => {
  const all = [account('a', 'github'), account('b', 'github', 'EXPIRED'), account('c', 'gmail')];
  assert.deepEqual(activeAccounts(all, 'github').map((x) => x.id), ['a']);
  assert.deepEqual(activeAccounts(null, 'github'), []);
});

test('the grant is read only for every connected account, and still saved with no account when none is connected', () => {
  const all = [account('a', 'github'), account('d', 'github'), account('c', 'gmail')];
  assert.deepEqual(templateAppGrant('github', all), { connector_scopes: { github: 'read' }, connector_account_scopes: { github: ['a', 'd'] } });
  assert.deepEqual(templateAppGrant('twitter', all), { connector_scopes: { twitter: 'read' }, connector_account_scopes: { twitter: [] } });
  assert.deepEqual(templateAppGrant('github', null), { connector_scopes: { github: 'read' }, connector_account_scopes: { github: [] } });
  assert.deepEqual(templateAppGrant('github', [account('b', 'github', 'EXPIRED')]).connector_account_scopes, { github: [] });
});

test('the menu summary names the allowed apps and says whether each has an account', () => {
  assert.equal(agentAppsSummary({}), null);
  assert.equal(agentAppsSummary({ connector_scopes: {} }), null);
  assert.equal(agentAppsSummary({ connector_scopes: { github: 'off' } }), null);
  assert.deepEqual(agentAppsSummary({ connector_scopes: { github: 'read' }, connector_account_scopes: { github: ['a'] } }), { label: 'GitHub', connected: true });
  assert.deepEqual(agentAppsSummary({ connector_scopes: { github: 'read' }, connector_account_scopes: { github: [] } }), { label: 'GitHub', connected: false });
  assert.deepEqual(agentAppsSummary({ connector_scopes: { github: 'read' } }), { label: 'GitHub', connected: false });
  assert.deepEqual(
    agentAppsSummary({ connector_scopes: { gmail: 'read', github: 'write', googleads: 'read' }, connector_account_scopes: { gmail: ['x'], github: ['a'], googleads: [] } }),
    { label: 'Gmail, GitHub +1', connected: false },
  );
});

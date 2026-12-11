import assert from 'node:assert/strict';
import test from 'node:test';
import { isWorkspaceOffline, isWorkspaceOfflineBody } from './workspace-offline.ts';

test('only the hosted "workspace unreachable" answer counts as offline', () => {
  assert.equal(isWorkspaceOffline({ status: 503, code: 'sandbox_unreachable' }), true);
  assert.equal(isWorkspaceOffline({ status: 503, code: null }), false); // some other 503
  assert.equal(isWorkspaceOffline({ status: 502, code: 'sandbox_unreachable' }), false);
  assert.equal(isWorkspaceOffline(new TypeError('Failed to fetch')), false); // a dropped connection
  assert.equal(isWorkspaceOffline(null), false);
});

test('the hosted body is recognised, and any other body is not', () => {
  assert.equal(isWorkspaceOfflineBody({ error: 'sandbox_unreachable', step: 'app' }), true);
  assert.equal(isWorkspaceOfflineBody({ detail: 'Service Unavailable' }), false);
  assert.equal(isWorkspaceOfflineBody(null), false);
  assert.equal(isWorkspaceOfflineBody('sandbox_unreachable'), false);
});

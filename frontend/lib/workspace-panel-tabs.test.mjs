import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWorkspaceTab, moveWorkspaceTab, scrollEdges, WORKSPACE_TABS, workspacePanelAriaProps, workspaceTabAriaProps } from './workspace-panel-tabs.ts';

test('workspace tabs order and validation', () => {
  assert.deepEqual([...WORKSPACE_TABS], ['screen', 'routines', 'browser', 'data', 'trace']);
  assert.equal(isWorkspaceTab('browser'), true);
  assert.equal(isWorkspaceTab('screen'), true);
  assert.equal(isWorkspaceTab('other'), false);
});

test('tab ARIA bindings and arrow navigation', () => {
  const tabProps = workspaceTabAriaProps('browser', true);
  const panelProps = workspacePanelAriaProps('browser');
  assert.equal(tabProps.role, 'tab');
  assert.equal(tabProps['aria-selected'], true);
  assert.equal(tabProps['aria-controls'], panelProps.id);
  assert.equal(panelProps.role, 'tabpanel');
  assert.equal(panelProps['aria-labelledby'], tabProps.id);

  let selected = null;
  let prevented = false;
  moveWorkspaceTab(
    { key: 'ArrowRight', preventDefault: () => { prevented = true; } },
    'routines',
    (next) => { selected = next; },
  );
  assert.equal(prevented, true);
  assert.equal(selected, 'browser');
});

test('a scrolling tab row says which side still hides tabs', () => {
  assert.deepEqual(scrollEdges(0, 300, 300), { left: false, right: false });
  assert.deepEqual(scrollEdges(0, 300, 420), { left: false, right: true });
  assert.deepEqual(scrollEdges(60, 300, 420), { left: true, right: true });
  assert.deepEqual(scrollEdges(120, 300, 420), { left: true, right: false });
  assert.deepEqual(scrollEdges(0.4, 300, 300.6), { left: false, right: false });
});

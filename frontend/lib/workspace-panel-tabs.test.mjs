import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWorkspaceTab, moveWorkspaceTab, WORKSPACE_TABS, workspacePanelAriaProps, workspaceTabAriaProps } from './workspace-panel-tabs.ts';

test('workspace tabs order and validation', () => {
  assert.deepEqual([...WORKSPACE_TABS], ['screen', 'routines', 'browser', 'data']);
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

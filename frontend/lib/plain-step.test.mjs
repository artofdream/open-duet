import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plainStepLabel } from './plain-step.ts';

test('common tools read as plain steps, whatever their case', () => {
  assert.equal(plainStepLabel('Bash'), 'Run a command');
  assert.equal(plainStepLabel('Read'), 'Read a file');
  assert.equal(plainStepLabel('web_search'), 'Search the web');
});

test('a connected-app tool names the action and the app', () => {
  assert.equal(plainStepLabel('gmail_fetch_emails'), 'Fetch emails · Gmail');
  assert.equal(plainStepLabel('mcp__composio__gmail_create_draft_reply'), 'Create draft reply · Gmail');
});

test('an unknown tool is shown as a sentence, never as a command', () => {
  assert.equal(plainStepLabel('some_new_tool'), 'Some new tool');
});

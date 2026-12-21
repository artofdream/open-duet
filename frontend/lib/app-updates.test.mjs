import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampDownloadPercent,
  formatUpdateSummary,
  getDownloadStageCopy,
  progressFillWidth,
} from './app-updates.ts';

test('clampDownloadPercent clamps invalid and out-of-range percentages to 0..100', () => {
  assert.equal(clampDownloadPercent(undefined), 0);
  assert.equal(clampDownloadPercent(Number.NaN), 0);
  assert.equal(clampDownloadPercent(-5), 0);
  assert.equal(clampDownloadPercent(3.4), 3);
  assert.equal(clampDownloadPercent(99.6), 100);
  assert.equal(clampDownloadPercent(140), 100);
});

test('progressFillWidth stays at 0% before bytes arrive and keeps low progress visible', () => {
  assert.equal(progressFillWidth(0), '0%');
  assert.equal(progressFillWidth(undefined), '0%');
  assert.equal(progressFillWidth(1), '3%');
  assert.equal(progressFillWidth(3), '3%');
  assert.equal(progressFillWidth(47), '47%');
  assert.equal(progressFillWidth(100), '100%');
});

test('getDownloadStageCopy adapts messaging from connecting to verifying', () => {
  const connecting = getDownloadStageCopy(0, '0.8.11');
  assert.equal(connecting.heading, 'Downloading version 0.8.11');
  assert.match(connecting.detail, /Connecting to GitHub releases/);

  const active = getDownloadStageCopy(24, '0.8.11');
  assert.match(active.detail, /Nothing installs without your confirmation/);

  const verifying = getDownloadStageCopy(99, '0.8.11');
  assert.match(verifying.detail, /Finalizing and verifying/);

  const unknownVersion = getDownloadStageCopy(10);
  assert.equal(unknownVersion.heading, 'Downloading update');
});

test('formatUpdateSummary describes every desktop update state clearly', () => {
  assert.match(formatUpdateSummary({ status: 'checking', current: '0.8.10' }), /Checking GitHub releases/);
  assert.equal(formatUpdateSummary({ status: 'available', current: '0.8.10', version: '0.8.11' }), 'Version 0.8.11 is available.');
  assert.equal(formatUpdateSummary({ status: 'downloading', current: '0.8.10', version: '0.8.11', percent: 3 }), 'Downloading version 0.8.11… 3%');
  assert.equal(formatUpdateSummary({ status: 'downloaded', current: '0.8.10', version: '0.8.11', verified: true }), 'Version 0.8.11 is ready and verified. Restart to finish updating.');
  assert.equal(formatUpdateSummary({ status: 'error', current: '0.8.10', message: 'Network failed' }), 'Network failed');
});

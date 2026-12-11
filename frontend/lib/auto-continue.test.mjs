import assert from 'node:assert/strict';
import test from 'node:test';
import { autoContinueHeading } from './auto-continue.ts';

test('the heading counts the tries, and says plainly when it stopped', () => {
  assert.equal(autoContinueHeading('continued', 2, 3), 'Continuing by itself, try 2 of 3');
  assert.equal(autoContinueHeading('continued', 0, 0), 'Continuing by itself');
  assert.equal(autoContinueHeading('stopped', 3, 3), 'Stopped continuing by itself');
});

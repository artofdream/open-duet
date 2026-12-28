import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkflowRunInput, workflowInputKeys } from './workflow-canvas.ts';

test('workflow input fields include prompt templates and condition targets once, in order', () => {
  const steps = [
    { id: 'triage', type: 'llm', prompt: 'Review {{input.message}} for {{input.customer.name}}' },
    { id: 'condition', type: 'condition', target: 'input.customer.name', value: 'urgent' },
    { id: 'other', type: 'agent', system_prompt: 'Use {{input.locale}}; ignore {{steps.triage.output}}' },
  ];

  assert.deepEqual(workflowInputKeys(steps), ['customer.name', 'locale', 'message']);
});

test('nested workflow inputs are sent as nested JSON values', () => {
  assert.deepEqual(
    buildWorkflowRunInput({ message: 'Hello', 'customer.name': 'Sam', 'customer.email': 'sam@example.com' }),
    { message: 'Hello', customer: { name: 'Sam', email: 'sam@example.com' } },
  );
});

test('workflow input construction rejects unsafe object path segments', () => {
  assert.deepEqual(buildWorkflowRunInput({ '__proto__.polluted': 'yes', 'constructor.prototype': 'no' }), {});
});

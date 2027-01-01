import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addStepEdge,
  buildWorkflowModelGroups,
  buildWorkflowRunInput,
  decodeWorkflowModelKey,
  defaultWorkflowModelSelection,
  deriveWorkflowExecutionUiState,
  encodeWorkflowModelKey,
  flattenWorkflowModelOptions,
  getIncomingStepEdges,
  getStepEdges,
  hasStepConnection,
  isLegacyConditionStep,
  pruneStepTargets,
  remapCopiedStepEdges,
  removeStepEdge,
  resolveTrackedWorkflowRun,
  resolveWorkflowStepModel,
  workflowInputKeys,
  workflowPortCenterOffset,
  workflowPortZoom,
} from './workflow-canvas.ts';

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

const ENGINES = [
  {
    id: 'gemini',
    label: 'Gemini CLI',
    kind: 'acp',
    installed: true,
    version: '1.0',
    signed_in: true,
    available: true,
    reason: null,
    models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', default: true }],
    default_model: 'gemini-2.5-pro',
    custom_models: false,
    capabilities: { tools: true, approvals: true, mcp: true, images: false, resume: true, computers: false },
  },
  {
    id: 'codex',
    label: 'Codex',
    kind: 'cli',
    installed: true,
    version: '0.180.0',
    signed_in: true,
    available: true,
    reason: null,
    models: [
      { id: 'gpt-5.4', label: 'GPT-5.4', default: true },
      { id: 'shared-model', label: 'Shared Model', default: false },
    ],
    default_model: 'gpt-5.4',
    custom_models: true,
    capabilities: { tools: true, approvals: true, mcp: true, images: false, resume: true, computers: true },
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    kind: 'api',
    installed: true,
    version: null,
    signed_in: true,
    available: false,
    reason: 'Needs API key',
    models: [{ id: 'shared-model', label: 'Shared Model', default: true }],
    default_model: 'shared-model',
    custom_models: true,
    capabilities: { tools: true, approvals: true, mcp: true, images: false, resume: true, computers: false },
  },
  {
    id: 'acp',
    label: 'ACP agent',
    kind: 'acp',
    installed: true,
    version: null,
    signed_in: null,
    available: true,
    reason: null,
    models: [],
    default_model: null,
    custom_models: false,
    capabilities: { tools: true, approvals: true, mcp: false, images: false, resume: true, computers: false },
  },
];

test('provider model groups separate models by provider and encode unambiguous keys', () => {
  const groups = buildWorkflowModelGroups(ENGINES);
  assert.deepEqual(groups.map((g) => g.provider), ['gemini', 'codex', 'acp', 'openrouter']);

  const codexShared = encodeWorkflowModelKey('codex', 'shared-model');
  const openrouterShared = encodeWorkflowModelKey('openrouter', 'shared-model');
  assert.notEqual(codexShared, openrouterShared);
  assert.deepEqual(decodeWorkflowModelKey(codexShared), { provider: 'codex', model: 'shared-model' });
  assert.deepEqual(decodeWorkflowModelKey(openrouterShared), { provider: 'openrouter', model: 'shared-model' });

  const acpDefault = encodeWorkflowModelKey('acp', null);
  assert.deepEqual(decodeWorkflowModelKey(acpDefault), { provider: 'acp', model: null });
  assert.deepEqual(decodeWorkflowModelKey(''), { provider: null, model: null });

  // Models with colons or slashes remain intact after the first :: separator
  assert.deepEqual(decodeWorkflowModelKey('openrouter::meta-llama/llama-3:8b'), {
    provider: 'openrouter',
    model: 'meta-llama/llama-3:8b',
  });
});

test('resolveWorkflowStepModel distinguishes explicit pairs, legacy steps, and ambiguous IDs', () => {
  const groups = buildWorkflowModelGroups(ENGINES);
  const options = flattenWorkflowModelOptions(groups);

  // Explicit provider/model pair picks exact provider even when model ID is shared
  const explicitOpenRouter = resolveWorkflowStepModel(
    { type: 'llm', provider: 'openrouter', model: 'shared-model' },
    options,
    ENGINES
  );
  assert.equal(explicitOpenRouter.kind, 'matched');
  assert.equal(explicitOpenRouter.provider, 'openrouter');
  assert.equal(explicitOpenRouter.key, 'openrouter::shared-model');

  // Model-only legacy steps ALWAYS require explicit provider reselection (even when today's catalogs
  // are complete and uniquely list the model under one provider, because catalogs can change over time)
  const readyEngines = ENGINES.map((eng) => ({ ...eng, available: true }));
  const readyOptions = flattenWorkflowModelOptions(buildWorkflowModelGroups(readyEngines));
  const legacyUniqueCatalog = resolveWorkflowStepModel(
    { type: 'llm', model: 'gpt-5.4' },
    readyOptions,
    readyEngines,
    { provider: 'gemini', model: 'gemini-2.5-pro' }
  );
  assert.equal(legacyUniqueCatalog.kind, 'legacy-needs-provider');
  assert.equal(legacyUniqueCatalog.key, '');
  assert.equal(legacyUniqueCatalog.label, 'gpt-5.4');
  assert.deepEqual(legacyUniqueCatalog.matchingProviders, ['Codex']);

  // Ambiguous model-only legacy steps on LLM or Agent also require explicit reselection
  for (const stepType of ['llm', 'agent']) {
    const legacyAmbiguous = resolveWorkflowStepModel(
      { type: stepType, model: 'shared-model' },
      options,
      ENGINES,
      { provider: 'codex', model: 'gpt-5.4' }
    );
    assert.equal(legacyAmbiguous.kind, 'legacy-needs-provider');
    assert.equal(legacyAmbiguous.key, '');
    assert.equal(legacyAmbiguous.label, 'shared-model');
    assert.deepEqual(legacyAmbiguous.matchingProviders, ['Codex', 'OpenRouter']);
  }

  // Explicit provider/model pair on Agent step resolves unambiguously
  const explicitAgent = resolveWorkflowStepModel(
    { type: 'agent', provider: 'codex', model: 'shared-model' },
    options,
    ENGINES,
    { provider: 'gemini', model: 'gemini-2.5-pro' }
  );
  assert.equal(explicitAgent.kind, 'matched');
  assert.equal(explicitAgent.provider, 'codex');
  assert.equal(explicitAgent.key, 'codex::shared-model');

  // Legacy unknown model ID without provider requires reselection rather than falling back to agent.provider
  const legacyUnknown = resolveWorkflowStepModel(
    { type: 'agent', model: 'unknown-legacy-model' },
    options,
    ENGINES,
    { provider: 'codex', model: 'gpt-5.4' }
  );
  assert.equal(legacyUnknown.kind, 'legacy-needs-provider');
  assert.equal(legacyUnknown.label, 'unknown-legacy-model');
  assert.deepEqual(legacyUnknown.matchingProviders, []);
  assert.equal(legacyUnknown.key, '');

  // Custom model with explicit provider stays selected instead of falling back to defaults
  const customExplicit = resolveWorkflowStepModel(
    { type: 'llm', provider: 'codex', model: 'o4-mini-custom' },
    options,
    ENGINES
  );
  assert.equal(customExplicit.kind, 'custom');
  assert.equal(customExplicit.provider, 'codex');
  assert.equal(customExplicit.model, 'o4-mini-custom');

  // Unset provider and model falls back to agent default
  const agentDefault = resolveWorkflowStepModel(
    { type: 'agent' },
    options,
    ENGINES,
    { provider: 'gemini', model: 'gemini-2.5-pro' }
  );
  assert.equal(agentDefault.kind, 'agent-default');
  assert.equal(agentDefault.provider, 'gemini');
  assert.equal(agentDefault.model, 'gemini-2.5-pro');

  assert.deepEqual(defaultWorkflowModelSelection(groups, 'codex'), {
    provider: 'codex',
    model: 'gpt-5.4',
  });
});

function makeRun(id, status, currentStepId = null) {
  return {
    id,
    workflow_id: 7,
    status,
    trigger_input: {},
    step_states: {},
    current_step_id: currentStepId,
    error: status === 'failed' ? 'Codex error' : null,
    started_at: '2026-01-01T00:00:00Z',
    finished_at: status === 'running' || status === 'waiting_approval' ? null : '2026-01-01T00:01:00Z',
  };
}

test('workflow execution state tracks retries after failed or cancelled runs accurately', () => {
  const failedRun = makeRun(10, 'failed');
  const cancelledRun = makeRun(11, 'cancelled');

  // Clicking Run while the previous run in liveRun is terminal still keeps UI in starting/executing mode
  const startingAfterFail = deriveWorkflowExecutionUiState({
    isStartingRun: true,
    liveRun: failedRun,
    runs: [failedRun],
  });
  assert.equal(startingAfterFail.isExecuting, true);
  assert.equal(startingAfterFail.canStop, false);
  assert.equal(startingAfterFail.trackedRun, null);

  // Once the retry starts running, toolbar shows Running... + Stop run and canvas tracks the active step
  const runningRetry = makeRun(12, 'running', 'llm_1');
  const executingRetry = deriveWorkflowExecutionUiState({
    isStartingRun: false,
    liveRun: runningRetry,
    runs: [cancelledRun, failedRun],
  });
  assert.equal(executingRetry.trackedRun?.id, 12);
  assert.equal(executingRetry.isExecuting, true);
  assert.equal(executingRetry.canStop, true);
  assert.equal(executingRetry.activeStepId, 'llm_1');

  // Stale "running" snapshot in history does not resurrect Stop/Running once liveRun cancelled the run
  const afterCancel = deriveWorkflowExecutionUiState({
    isStartingRun: false,
    liveRun: cancelledRun,
    runs: [makeRun(11, 'running', 'llm_1'), failedRun],
  });
  assert.equal(afterCancel.trackedRun?.id, 11);
  assert.equal(afterCancel.isExecuting, false);
  assert.equal(afterCancel.canStop, false);
  assert.equal(afterCancel.activeStepId, null);

  // Another newer active run in history is picked up even if liveRun still points to a prior cancelled run
  const activeFromHistory = deriveWorkflowExecutionUiState({
    isStartingRun: false,
    liveRun: cancelledRun,
    runs: [makeRun(13, 'running', 'llm_2'), cancelledRun],
  });
  assert.equal(activeFromHistory.trackedRun?.id, 13);
  assert.equal(activeFromHistory.isExecuting, true);
  assert.equal(activeFromHistory.canStop, true);
  assert.equal(activeFromHistory.activeStepId, 'llm_2');

  // Opening a workflow with an already-active run in history surfaces running controls cleanly
  assert.equal(resolveTrackedWorkflowRun(null, [makeRun(14, 'waiting_approval', 'approval_1')])?.id, 14);
});

test('workflow port zoom stays invariant so ports and edges never drift across zoom levels', () => {
  for (const zoom of [0.25, 0.42, 1, 1.38, 2]) {
    assert.equal(workflowPortZoom(zoom), 1);
    assert.equal(workflowPortCenterOffset(zoom), 19);
  }
});

test('openbot-style Condition steps default to Auto model and Yes/No rule detection', () => {
  const groups = buildWorkflowModelGroups(ENGINES);
  const options = flattenWorkflowModelOptions(groups);

  assert.equal(isLegacyConditionStep({ type: 'condition', rule: '' }), false);
  assert.equal(isLegacyConditionStep({ type: 'condition', rule: 'Mentions refund' }), false);
  assert.equal(isLegacyConditionStep({ type: 'condition', target: 'input.message', operator: 'contains', value: 'approved' }), true);
  assert.equal(isLegacyConditionStep({ type: 'condition', target: 'input.message', rule: 'Explicit rule wins' }), false);

  const condAuto = resolveWorkflowStepModel(
    { type: 'condition', rule: 'Needs escalation' },
    options,
    ENGINES,
    { provider: 'gemini', model: 'gemini-2.5-pro' },
  );
  assert.equal(condAuto.kind, 'agent-default');
  assert.equal(condAuto.label, 'Auto');

  const condExplicit = resolveWorkflowStepModel(
    { type: 'condition', rule: 'Needs escalation', provider: 'codex', model: 'gpt-5.4' },
    options,
    ENGINES,
  );
  assert.equal(condExplicit.kind, 'matched');
  assert.equal(condExplicit.provider, 'codex');
  assert.equal(condExplicit.model, 'gpt-5.4');

  assert.deepEqual(
    workflowInputKeys([{ id: 'c1', type: 'condition', rule: 'Does {{input.topic}} require approval?' }]),
    ['topic'],
  );
});

test('workflow multi-edge helpers support fan-out, fan-in, selective disconnect, prune, and duplicate', () => {
  const initial = [
    { id: 'llm1', type: 'llm', name: 'LLM', next_step_id: null },
    { id: 'cond1', type: 'condition', name: 'Cond 1', rule: 'A' },
    { id: 'cond2', type: 'condition', name: 'Cond 2', rule: 'B' },
    { id: 'end1', type: 'end', name: 'End' },
  ];

  // Fan-out: connecting llm1 -> cond2 preserves llm1 -> cond1
  let steps = addStepEdge(initial, 'llm1', 'out', 'cond1', 'text');
  steps = addStepEdge(steps, 'llm1', 'out', 'cond2', 'text');
  const llmEdges = getStepEdges(steps[0]);
  assert.equal(llmEdges.length, 2);
  assert.equal(steps[0].next_step_id, 'cond1');
  assert.equal(hasStepConnection(steps, 'llm1', 'out', 'cond1', 'text'), true);
  assert.equal(hasStepConnection(steps, 'llm1', 'out', 'cond2', 'text'), true);

  // Fan-in: connecting both cond1 (true) and cond2 (false) -> end1 keeps both incoming edges
  steps = addStepEdge(steps, 'cond1', 'true', 'end1', 'text');
  steps = addStepEdge(steps, 'cond2', 'false', 'end1', 'text');
  assert.equal(getIncomingStepEdges(steps, 'end1', 'text').length, 2);

  // Removing primary edge llm1 -> cond1 promotes cond2 into scalar next_step_id without dropping it
  const afterRemove = removeStepEdge(steps, 'llm1', 'out', 'cond1', 'text');
  assert.equal(getStepEdges(afterRemove[0]).length, 1);
  assert.equal(afterRemove[0].next_step_id, 'cond2');

  // Pruning removed target deletes only references to removed node
  const pruned = pruneStepTargets(steps, new Set(['cond1']));
  assert.deepEqual(
    getStepEdges(pruned[0]).map((edge) => edge.target_step_id),
    ['cond2'],
  );

  // Duplicating a subset remaps internal multi-edges and drops external ones
  const copiedLlm = remapCopiedStepEdges(
    steps[0],
    new Map([
      ['llm1', 'llm1_copy'],
      ['cond2', 'cond2_copy'],
    ]),
  );
  assert.deepEqual(getStepEdges(copiedLlm), [
    { port: 'out', target_step_id: 'cond2_copy', target_port: 'text' },
  ]);
});

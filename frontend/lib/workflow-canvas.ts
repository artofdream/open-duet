import type {
  Agent,
  Engine,
  WorkflowRun,
  WorkflowStep,
  WorkflowStepEdge,
  WorkflowStepPort,
  WorkflowTargetPortType,
} from "./api";

const INPUT_PATH = /{{\s*input\.([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*)\s*}}/g;
const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export interface WorkflowModelOption {
  key: string;
  provider: string;
  providerLabel: string;
  model: string | null;
  label: string;
  available: boolean;
  isDefault: boolean;
}

export interface WorkflowModelGroup {
  provider: string;
  label: string;
  available: boolean;
  options: WorkflowModelOption[];
}

export type ResolvedWorkflowStepModel =
  | {
      kind: "matched" | "custom";
      key: string;
      provider: string;
      providerLabel: string;
      model: string | null;
      label: string;
      available: boolean;
    }
  | {
      kind: "legacy-needs-provider";
      key: "";
      model: string;
      label: string;
      matchingProviders: string[];
    }
  | {
      kind: "agent-default";
      key: "";
      provider: string | null;
      providerLabel: string | null;
      model: string | null;
      label: string;
    };

export function encodeWorkflowModelKey(provider: string, model: string | null | undefined): string {
  return `${provider}::${model ?? ""}`;
}

export function decodeWorkflowModelKey(value: string): { provider: string | null; model: string | null } {
  if (!value) return { provider: null, model: null };
  const sep = value.indexOf("::");
  if (sep === -1) {
    const trimmed = value.trim();
    return { provider: null, model: trimmed || null };
  }
  const provider = value.slice(0, sep).trim() || null;
  const model = value.slice(sep + 2).trim() || null;
  return { provider, model };
}

export function buildWorkflowModelGroups(engines: Engine[]): WorkflowModelGroup[] {
  const ordered = [...engines].sort((a, b) => Number(b.available) - Number(a.available));
  return ordered.map((eng) => {
    const options: WorkflowModelOption[] =
      eng.models && eng.models.length > 0
        ? eng.models.map((m) => ({
            key: encodeWorkflowModelKey(eng.id, m.id),
            provider: eng.id,
            providerLabel: eng.label,
            model: m.id,
            label: m.label || m.id,
            available: eng.available,
            isDefault: Boolean(m.default || (eng.default_model && eng.default_model === m.id)),
          }))
        : [
            {
              key: encodeWorkflowModelKey(eng.id, null),
              provider: eng.id,
              providerLabel: eng.label,
              model: null,
              label: `${eng.label} (default)`,
              available: eng.available,
              isDefault: true,
            },
          ];
    return {
      provider: eng.id,
      label: eng.label,
      available: eng.available,
      options,
    };
  });
}

export function flattenWorkflowModelOptions(groups: WorkflowModelGroup[]): WorkflowModelOption[] {
  return groups.flatMap((group) => group.options);
}

export function defaultWorkflowModelSelection(
  groups: WorkflowModelGroup[],
  preferredProvider?: string | null
): { provider: string; model: string | null } | null {
  const pool = groups.some((g) => g.available) ? groups.filter((g) => g.available) : groups;
  if (pool.length === 0) return null;
  const group = (preferredProvider ? pool.find((g) => g.provider === preferredProvider) : undefined) ?? pool[0];
  const chosen = group.options.find((opt) => opt.isDefault) ?? group.options[0];
  return chosen ? { provider: chosen.provider, model: chosen.model } : null;
}

export function resolveWorkflowStepModel(
  step: Pick<WorkflowStep, "type" | "provider" | "model">,
  options: WorkflowModelOption[],
  engines: Engine[],
  agent?: Pick<Agent, "provider" | "model"> | null
): ResolvedWorkflowStepModel {
  const rawProvider = typeof step.provider === "string" ? step.provider.trim() || null : null;
  const rawModel = typeof step.model === "string" ? step.model.trim() || null : null;
  const engineById = new Map(engines.map((eng) => [eng.id, eng]));

  if (rawProvider !== null) {
    const exact = options.find((opt) => opt.provider === rawProvider && opt.model === rawModel);
    if (exact) {
      return { kind: "matched", ...exact };
    }
    const engine = engineById.get(rawProvider);
    const providerLabel = engine?.label ?? rawProvider;
    return {
      kind: "custom",
      key: encodeWorkflowModelKey(rawProvider, rawModel),
      provider: rawProvider,
      providerLabel,
      model: rawModel,
      label: rawModel ?? `${providerLabel} (default)`,
      available: engine?.available ?? true,
    };
  }

  if (rawModel !== null) {
    // Current catalogs cannot prove which provider originally ran a model-only legacy step,
    // so always require explicit provider reselection instead of displaying a saved provider.
    const matches = options.filter((opt) => opt.model === rawModel);
    return {
      kind: "legacy-needs-provider",
      key: "",
      model: rawModel,
      label: rawModel,
      matchingProviders: matches.map((m) => m.providerLabel),
    };
  }

  const agentProvider = step.type === "condition" ? null : (agent?.provider ?? null);
  const agentModel = step.type === "condition" ? null : (agent?.model ?? null);
  const agentLabel = agentProvider ? engineById.get(agentProvider)?.label ?? agentProvider : null;
  return {
    kind: "agent-default",
    key: "",
    provider: agentProvider,
    providerLabel: agentLabel,
    model: agentModel,
    label:
      step.type === "condition"
        ? "Auto"
        : agentModel ?? (agentLabel ? `${agentLabel} default` : "Agent default"),
  };
}

export function isLegacyConditionStep(
  step: Pick<WorkflowStep, "type" | "target" | "rule">,
): boolean {
  return step.type === "condition" && Boolean(step.target?.trim()) && !step.rule?.trim();
}

function isSafeInputPath(path: string): boolean {
  const segments = path.split(".");
  return segments.length > 0 && segments.every((segment) =>
    /^[A-Za-z][A-Za-z0-9_-]*$/.test(segment) && !UNSAFE_PATH_SEGMENTS.has(segment)
  );
}

export function workflowInputKeys(steps: WorkflowStep[]): string[] {
  const keys = new Set<string>();
  for (const step of steps) {
    for (const value of Object.values(step)) {
      if (typeof value !== "string") continue;
      for (const match of value.matchAll(INPUT_PATH)) {
        if (isSafeInputPath(match[1])) keys.add(match[1]);
      }
    }
    if (isLegacyConditionStep(step) && step.target?.startsWith("input.")) {
      const inputPath = step.target.slice("input.".length);
      if (isSafeInputPath(inputPath)) keys.add(inputPath);
    }
  }
  return [...keys].sort();
}

export function buildWorkflowRunInput(values: Record<string, string>): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const [path, value] of Object.entries(values)) {
    if (!isSafeInputPath(path)) continue;
    const segments = path.split(".");
    let current = input;
    for (const segment of segments.slice(0, -1)) {
      if (Object.prototype.hasOwnProperty.call(current, segment)) {
        const existing = current[segment];
        if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
          throw new Error(`Conflicting workflow input paths: '${path}' overlaps '${segment}'.`);
        }
      } else {
        current[segment] = {};
      }
      current = current[segment] as Record<string, unknown>;
    }
    const lastSegment = segments[segments.length - 1];
    if (Object.prototype.hasOwnProperty.call(current, lastSegment)) {
      throw new Error(`Conflicting workflow input paths: '${path}' overlaps an existing field.`);
    }
    current[lastSegment] = value;
  }
  return input;
}

export function isWorkflowRunActive(
  run: Pick<WorkflowRun, "status"> | null | undefined,
): boolean {
  return run?.status === "running" || run?.status === "waiting_approval";
}

export function resolveTrackedWorkflowRun(
  liveRun: WorkflowRun | null,
  runs: WorkflowRun[],
): WorkflowRun | null {
  if (isWorkflowRunActive(liveRun)) {
    return liveRun;
  }
  const activeFromHistory = runs.find((run) => {
    if (!isWorkflowRunActive(run)) return false;
    // Ignore stale "running" snapshots from slower history polls once
    // liveRun has observed that exact run reach a terminal state.
    if (liveRun && run.id === liveRun.id && !isWorkflowRunActive(liveRun)) {
      return false;
    }
    return true;
  });
  return activeFromHistory ?? liveRun ?? null;
}

export interface WorkflowExecutionUiState {
  trackedRun: WorkflowRun | null;
  isExecuting: boolean;
  canStop: boolean;
  activeStepId: string | null;
}

export function deriveWorkflowExecutionUiState(args: {
  isStartingRun: boolean;
  liveRun: WorkflowRun | null;
  runs: WorkflowRun[];
}): WorkflowExecutionUiState {
  const trackedRun = args.isStartingRun
    ? null
    : resolveTrackedWorkflowRun(args.liveRun, args.runs);
  const isExecuting = args.isStartingRun || isWorkflowRunActive(trackedRun);
  const canStop = !args.isStartingRun && trackedRun?.status === "running";
  const activeStepId =
    !args.isStartingRun && isWorkflowRunActive(trackedRun)
      ? trackedRun?.current_step_id ?? null
      : null;
  return { trackedRun, isExecuting, canStop, activeStepId };
}

export function workflowPortZoom(zoom: number): number {
  void zoom;
  // Ports use fixed world pixels matching their fixed vertical offsets (46/74, 48/82/116)
  // so port circles, badges, and connecting wires never drift or collide across zoom levels.
  return 1;
}

export function workflowPortCenterOffset(zoom: number): number {
  return 19 * workflowPortZoom(zoom);
}

const NON_EXECUTABLE_STEP_TYPES = new Set(["note", "shape", "section", "text"]);

function allowedOutgoingPortsForStep(stepType: WorkflowStep["type"]): WorkflowStepPort[] {
  if (stepType === "end" || NON_EXECUTABLE_STEP_TYPES.has(stepType)) return [];
  if (stepType === "condition") return ["true", "false"];
  if (stepType === "approval") return ["approve", "reject"];
  return ["out"];
}

function dedupeEdges(
  edges: WorkflowStepEdge[],
  allowedPorts: WorkflowStepPort[],
): WorkflowStepEdge[] {
  const allowed = new Set(allowedPorts);
  const seen = new Set<string>();
  const result: WorkflowStepEdge[] = [];
  for (const edge of edges) {
    if (!edge.target_step_id || !allowed.has(edge.port)) continue;
    const targetPort: WorkflowTargetPortType = edge.target_port || "text";
    const key = `${edge.port}\0${edge.target_step_id}\0${targetPort}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      port: edge.port,
      target_step_id: edge.target_step_id,
      target_port: targetPort,
    });
  }
  return result;
}

export function getStepEdges(step: WorkflowStep): WorkflowStepEdge[] {
  const allowed = allowedOutgoingPortsForStep(step.type);
  if (allowed.length === 0) return [];
  const raw: WorkflowStepEdge[] = [];
  if (step.type === "condition") {
    if (step.if_true) {
      raw.push({
        port: "true",
        target_step_id: step.if_true,
        target_port: step.if_true_target_port || "text",
      });
    }
    if (step.if_false) {
      raw.push({
        port: "false",
        target_step_id: step.if_false,
        target_port: step.if_false_target_port || "text",
      });
    }
  } else if (step.type === "approval") {
    if (step.on_approve) {
      raw.push({
        port: "approve",
        target_step_id: step.on_approve,
        target_port: step.on_approve_target_port || "text",
      });
    }
    if (step.on_reject) {
      raw.push({
        port: "reject",
        target_step_id: step.on_reject,
        target_port: step.on_reject_target_port || "text",
      });
    }
  } else if (step.next_step_id) {
    raw.push({
      port: "out",
      target_step_id: step.next_step_id,
      target_port: step.target_port || "text",
    });
  }
  if (Array.isArray(step.edges)) {
    raw.push(...step.edges);
  }
  return dedupeEdges(raw, allowed);
}

export function writeStepEdges(step: WorkflowStep, edges: WorkflowStepEdge[]): WorkflowStep {
  const allowed = allowedOutgoingPortsForStep(step.type);
  const normalized = dedupeEdges(edges, allowed);
  const firstFor = (port: WorkflowStepPort) => normalized.find((edge) => edge.port === port);

  const next: WorkflowStep = { ...step };
  if (step.type === "condition") {
    const t = firstFor("true");
    const f = firstFor("false");
    next.if_true = t?.target_step_id;
    next.if_true_target_port = t?.target_port;
    next.if_false = f?.target_step_id;
    next.if_false_target_port = f?.target_port;
  } else if (step.type === "approval") {
    const a = firstFor("approve");
    const r = firstFor("reject");
    next.on_approve = a?.target_step_id;
    next.on_approve_target_port = a?.target_port;
    next.on_reject = r ? r.target_step_id : null;
    next.on_reject_target_port = r?.target_port;
  } else if (allowed.includes("out")) {
    const o = firstFor("out");
    next.next_step_id = o ? o.target_step_id : null;
    next.target_port = o?.target_port;
  }
  next.edges = normalized.length > 0 ? normalized : undefined;
  return next;
}

export function getIncomingStepEdges(
  steps: WorkflowStep[],
  targetStepId: string,
  targetPort?: WorkflowTargetPortType,
): Array<{ fromStep: WorkflowStep; port: WorkflowStepPort; targetPort: WorkflowTargetPortType }> {
  const incoming: Array<{
    fromStep: WorkflowStep;
    port: WorkflowStepPort;
    targetPort: WorkflowTargetPortType;
  }> = [];
  for (const step of steps) {
    for (const edge of getStepEdges(step)) {
      if (edge.target_step_id !== targetStepId) continue;
      if (targetPort && edge.target_port !== targetPort) continue;
      incoming.push({ fromStep: step, port: edge.port, targetPort: edge.target_port });
    }
  }
  return incoming;
}

export function hasStepConnection(
  steps: WorkflowStep[],
  fromStepId: string,
  port: WorkflowStepPort,
  targetStepId: string,
  targetPort: WorkflowTargetPortType = "text",
): boolean {
  const source = steps.find((step) => step.id === fromStepId);
  if (!source) return false;
  return getStepEdges(source).some(
    (edge) =>
      edge.port === port &&
      edge.target_step_id === targetStepId &&
      edge.target_port === targetPort,
  );
}

export function addStepEdge(
  steps: WorkflowStep[],
  fromStepId: string,
  port: WorkflowStepPort,
  targetStepId: string,
  targetPort: WorkflowTargetPortType = "text",
): WorkflowStep[] {
  return steps.map((step) => {
    if (step.id !== fromStepId) return step;
    const existing = getStepEdges(step);
    return writeStepEdges(step, [
      ...existing,
      { port, target_step_id: targetStepId, target_port: targetPort },
    ]);
  });
}

export function removeStepEdge(
  steps: WorkflowStep[],
  fromStepId: string,
  port: WorkflowStepPort,
  targetStepId?: string,
  targetPort?: WorkflowTargetPortType,
): WorkflowStep[] {
  return steps.map((step) => {
    if (step.id !== fromStepId) return step;
    const remaining = getStepEdges(step).filter((edge) => {
      if (edge.port !== port) return true;
      if (!targetStepId) return false;
      if (edge.target_step_id !== targetStepId) return true;
      if (targetPort && edge.target_port !== targetPort) return true;
      return false;
    });
    return writeStepEdges(step, remaining);
  });
}

export function pruneStepTargets(
  steps: WorkflowStep[],
  removedTargetIds: Set<string>,
): WorkflowStep[] {
  if (removedTargetIds.size === 0) return steps;
  let changed = false;
  const next = steps.map((step) => {
    const existing = getStepEdges(step);
    const filtered = existing.filter((edge) => !removedTargetIds.has(edge.target_step_id));
    const hasDeadScalar =
      (step.next_step_id ? removedTargetIds.has(step.next_step_id) : false) ||
      (step.if_true ? removedTargetIds.has(step.if_true) : false) ||
      (step.if_false ? removedTargetIds.has(step.if_false) : false) ||
      (step.on_approve ? removedTargetIds.has(step.on_approve) : false) ||
      (step.on_reject ? removedTargetIds.has(step.on_reject) : false) ||
      (step.edges ? step.edges.length !== filtered.length : false);
    if (filtered.length === existing.length && !hasDeadScalar) {
      return step;
    }
    changed = true;
    return writeStepEdges(step, filtered);
  });
  return changed ? next : steps;
}

export function remapCopiedStepEdges(
  step: WorkflowStep,
  remap: Map<string, string>,
): WorkflowStep {
  const mapped: WorkflowStepEdge[] = [];
  for (const edge of getStepEdges(step)) {
    const nextTarget = remap.get(edge.target_step_id);
    if (!nextTarget) continue;
    mapped.push({
      port: edge.port,
      target_step_id: nextTarget,
      target_port: edge.target_port,
    });
  }
  return writeStepEdges(step, mapped);
}

import type { WorkflowStep } from "./api";

const INPUT_PATH = /{{\s*input\.([A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*)\s*}}/g;
const UNSAFE_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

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
    if (step.type === "condition" && step.target?.startsWith("input.")) {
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

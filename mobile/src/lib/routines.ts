// Routines as a phone paired with "Chat, files and agents" sees them: read them, see recent runs, run one now.
// Creating and editing stay in the web app (docs/AUTH.md).

import { ApiError, describeApiError } from './api';
import { formatMessageTime } from './relative-time';

export type Routine = {
  id: number;
  name: string;
  /** The schedule in words, from the server. */
  summary?: string;
  status?: 'on' | 'off' | 'done';
  next_run_at?: string | null;
  uninterrupted_access?: boolean;
  connected_app_grants?: unknown[];
};

export type RoutineRun = {
  id: number;
  state: string;
  trigger: string;
  thread_id: number | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
};

/** The server refuses a phone that starts a routine which acts without asking. */
export function runsOnlyFromWeb(routine: Routine): boolean {
  return !!routine.uninterrupted_access || !!routine.connected_app_grants?.length;
}

export function routineStatusLine(routine: Routine): string {
  const next = routine.status === 'on' ? formatMessageTime(routine.next_run_at) : null;
  const state = routine.status === 'off' ? 'Paused' : routine.status === 'done' ? 'Finished' : null;
  return [routine.summary, state, next ? `Next ${next}` : null].filter(Boolean).join(' · ');
}

const STATES: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
  interrupted: 'Interrupted',
  skipped: 'Skipped',
};

export function runLine(run: RoutineRun): string {
  const state = STATES[run.state] ?? run.state.replace(/_/g, ' ');
  return [state, formatMessageTime(run.started_at ?? run.created_at)].filter(Boolean).join(' · ');
}

export function describeRoutineError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.errorCode === 'scope_denied') return error.message || 'This phone cannot use routines.';
    if (error.status === 404) return 'That routine no longer exists.';
  }
  return describeApiError(error);
}

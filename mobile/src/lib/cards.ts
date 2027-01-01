// The cards the web and desktop apps draw for an event, reduced to what a phone shows: what happened or what is
// being asked for, and where to act on it. Pure: no React, no network.

import type { ThreadEvent } from './api';
import { formatMessageTime } from './relative-time';

export type Card = {
  /** Events with the same id are one card: the newer one replaces it where it stands. */
  id: string;
  title: string;
  body: string[];
  /** Where to act, for something the phone cannot do itself. */
  hint?: string;
};

export type TeamSetupOperation = { create: boolean; name: string; lines: { name: string; value: string }[] };

export type TeamSetup = {
  requestId: string;
  version: number;
  status: 'pending' | 'applied' | 'rejected';
  summary: string;
  operations: TeamSetupOperation[];
};

const ON_COMPUTER = 'Do this in Suparagent on your computer.';

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function lines(...values: string[]): string[] {
  return values.filter(Boolean);
}

function who(data: Record<string, unknown>): string {
  return text(data.agent_name) || 'Your agent';
}

function appName(slug: string): string {
  const words = slug.replace(/[-_]+/g, ' ').trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'an app';
}

const SETTINGS: Record<string, string> = {
  history_learning: 'learning from your past replies',
  gmail_drafts: 'Gmail drafts',
  muapi: 'MuAPI',
};

const ACTIONS: Record<string, string> = { create: 'created', update: 'changed', delete: 'removed', remove: 'removed', pause: 'paused', resume: 'resumed' };

function checkBackTitle(status: string, dueAt: string): string {
  if (status === 'fired') return 'Came back to this conversation';
  if (status === 'cancelled') return 'Check-back cancelled';
  if (status === 'missed') return 'Missed check-back';
  const due = new Date(dueAt);
  if (!Number.isFinite(due.getTime())) return 'Will check back';
  return `Will check back on ${due.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} at ${formatMessageTime(dueAt)}`;
}

/**
 * The card an event draws, or null for an event that is not one (or is too malformed to show).
 * `key` names a card that nothing can replace.
 */
export function cardFor(event: ThreadEvent, key: string): Card | null {
  const data = record(event.data);
  const request = text(data.request_id) || key;
  switch (event.type) {
    case 'signin.requested': {
      const host = text(data.host) || text(data.site);
      if (!host) return null;
      return { id: `signin:${request}`, title: `${who(data)} needs you to sign in to ${host}`, body: lines(text(data.reason)), hint: ON_COMPUTER };
    }
    case 'app.connection.requested': {
      if (!text(data.app)) return null;
      return { id: `app:${request}`, title: `${who(data)} needs ${appName(text(data.app))}`, body: lines(text(data.reason)), hint: ON_COMPUTER };
    }
    case 'setting.requested': {
      const setting = SETTINGS[text(data.setting)];
      if (!setting) return null;
      return { id: `setting:${request}`, title: `${who(data)} asks you to turn on ${setting}`, body: lines(text(data.reason)), hint: ON_COMPUTER };
    }
    case 'card.check_back': {
      const id = text(data.id);
      if (!id) return null;
      const status = text(data.status) || 'pending';
      return {
        id: `check_back:${id}`,
        title: checkBackTitle(status, text(data.due_at)),
        body: lines(text(data.note), status === 'pending' ? '' : text(data.detail)),
        hint: status === 'pending' ? 'To cancel it, open Suparagent on your computer.' : undefined,
      };
    }
    case 'card.auto_continue': {
      const id = text(data.id);
      if (!id) return null;
      if (data.status === 'stopped') return { id: `auto:${id}`, title: 'Stopped continuing by itself', body: lines(text(data.detail)) };
      const n = typeof data.n === 'number' ? data.n : 0;
      const cap = typeof data.cap === 'number' ? data.cap : 0;
      return { id: `auto:${id}`, title: `Continuing by itself${n > 0 && cap > 0 ? `, try ${n} of ${cap}` : ''}`, body: [] };
    }
    case 'page.shown':
      return { id: `page:${text(data.page_id) || key}`, title: text(data.title) || 'Page', body: [], hint: 'Open this page in Suparagent on your computer.' };
    case 'data.shown': {
      const what = data.kind === 'chart' ? 'chart' : 'table';
      return { id: `data:${text(data.card_id) || key}`, title: text(data.title) || 'Query result', body: [], hint: `Open this ${what} in Suparagent on your computer.` };
    }
    case 'card.needs_you': {
      const rows = list(data.items).map((row) => text(row.title)).filter(Boolean);
      return { id: `needs:${text(data.card_id) || key}`, title: text(data.title) || 'Needs you', body: rows.length ? rows.map((row) => `• ${row}`) : lines(text(data.empty_text) || 'Nothing needs you right now.') };
    }
    case 'engine.notice':
      return text(data.text) ? { id: key, title: text(data.text), body: [] } : null;
    case 'thread.engine_changed':
      return { id: key, title: `Engine changed to ${appName(text(data.to))}`, body: [] };
    case 'team.agent.created':
      return { id: key, title: `New agent: ${text(data.name) || 'unnamed'}`, body: lines(text(data.title)) };
    case 'routine.change.applied': {
      const routine = record(data.routine);
      return { id: `routine:${request}`, title: `Routine ${ACTIONS[text(data.action)] ?? 'changed'}: ${text(routine.name)}`, body: lines(text(data.undo_note)) };
    }
    case 'skill.change.applied': {
      const skill = record(data.skill);
      return { id: `skill:${request}`, title: `Skill ${ACTIONS[text(data.action)] ?? 'changed'}: ${text(skill.name)}`, body: lines(text(skill.description)) };
    }
    case 'team.notice.chip':
    case 'team.notice.refused':
    case 'team.notice.retried':
      return text(data.text) ? { id: key, title: text(data.text), body: [] } : null;
    case 'team.job.started':
    case 'team.job.updated':
    case 'team.job.finished':
      if (typeof data.job_id !== 'number') return null;
      return {
        id: `job:${data.job_id}`,
        title: `Delegated work: ${text(data.status) || 'queued'}`,
        body: lines(text(data.brief), text(data.result_preview)),
      };
    default:
      return null;
  }
}

const FIELD_NAMES: Record<string, string> = { provider: 'engine', first_task: 'first task', share_workspace: 'shares the lead’s workspace' };

function fieldLines(fields: Record<string, unknown>): { name: string; value: string }[] {
  return Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([name, value]) => ({ name: FIELD_NAMES[name] ?? name, value: value === null ? 'default' : value === true ? 'yes' : value === false ? 'no' : String(value) }));
}

/**
 * A proposed team change, with every field it would set, or null when any part of it cannot be read: a person is
 * never asked to approve a plan the phone only partly shows.
 */
export function readTeamSetup(data: Record<string, unknown>): TeamSetup | null {
  const plan = record(data.plan);
  if (typeof data.request_id !== 'string' || typeof data.version !== 'number' || !Array.isArray(plan.operations) || plan.operations.length === 0) return null;
  const operations: TeamSetupOperation[] = [];
  for (const operation of list(plan.operations)) {
    if (operation.op === 'create' && typeof operation.name === 'string') {
      const { op: _op, name, ...rest } = operation;
      operations.push({ create: true, name: name as string, lines: fieldLines(rest) });
    } else if (operation.op === 'update' && typeof operation.agent_id === 'number') {
      operations.push({ create: false, name: text(operation.name) || `agent ${operation.agent_id}`, lines: fieldLines(record(operation.fields)) });
    } else {
      return null;
    }
  }
  return { requestId: data.request_id, version: data.version, status: 'pending', summary: text(plan.summary), operations };
}

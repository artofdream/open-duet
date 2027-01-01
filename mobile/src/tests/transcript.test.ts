import type { ThreadEvent } from '@/lib/api';
import { applyEvent, applyEvents, continuableKey, emptyTranscript, pendingApprovals } from '@/lib/transcript';

const ev = (seq: number, type: string, data: Record<string, unknown> = {}, turn_id: number | null = 1): ThreadEvent => ({ seq, type, turn_id, data });
const typing = (text: string, mode = 'append'): ThreadEvent => ({ type: 'text.delta', turn_id: 1, data: { text, mode } });

describe('transcript', () => {
  it('shows the message, the answer and how far the stream has got', () => {
    const t = applyEvents(emptyTranscript(), [ev(1, 'turn.started', { prompt_text: 'hello' }), ev(2, 'assistant.message', { text: 'hi there' }), ev(3, 'turn.completed')]);
    expect(t.items.map((i) => i.kind)).toEqual(['user', 'assistant']);
    expect(t.items[0]).toMatchObject({ text: 'hello' });
    expect(t.items[1]).toMatchObject({ text: 'hi there', incomplete: false });
    expect(t.lastSeq).toBe(3);
    expect(t.runningTurnId).toBeNull();
  });

  it('preserves timestamps on user and assistant items', () => {
    const t = applyEvents(emptyTranscript(), [
      { seq: 1, type: 'turn.started', turn_id: 1, data: { prompt_text: 'hello' }, ts: '2026-11-10T12:00:00Z' },
      { seq: 2, type: 'assistant.message', turn_id: 1, data: { text: 'hi' }, created_at: '2026-11-10T12:01:00Z' },
    ]);
    expect(t.items[0]).toMatchObject({ kind: 'user', ts: '2026-11-10T12:00:00Z' });
    expect(t.items[1]).toMatchObject({ kind: 'assistant', ts: '2026-11-10T12:01:00Z' });
  });

  it('tracks the running turn', () => {
    const t = applyEvent(emptyTranscript(), ev(1, 'turn.started', { prompt_text: 'x' }, 7));
    expect(t.runningTurnId).toBe(7);
  });

  it('never applies an event twice, so a replay after a reconnect shows nothing again', () => {
    const events = [ev(1, 'turn.started', { prompt_text: 'a' }), ev(2, 'assistant.message', { text: 'b' })];
    const once = applyEvents(emptyTranscript(), events);
    const twice = applyEvents(once, events);
    expect(twice.items).toHaveLength(2);
    expect(twice).toBe(once);
  });

  it('builds the typing preview and replaces it with the stored message', () => {
    let t = applyEvent(emptyTranscript(), ev(1, 'turn.started', { prompt_text: 'x' }));
    t = applyEvent(t, typing('Hel'));
    t = applyEvent(t, typing('lo'));
    expect(t.typing).toBe('Hello');
    t = applyEvent(t, typing('Hello wor', 'replace'));
    expect(t.typing).toBe('Hello wor');
    t = applyEvent(t, ev(2, 'assistant.message', { text: 'Hello world' }));
    expect(t.typing).toBeNull();
    expect(t.items[1]).toMatchObject({ kind: 'assistant', text: 'Hello world' });
  });

  it('shows a tool step as one line that finishes', () => {
    let t = applyEvent(emptyTranscript(), ev(1, 'tool.started', { call_id: 'c1', name: 'Bash', summary: 'ls -la' }));
    expect(t.items[0]).toMatchObject({ kind: 'tool', state: 'running', summary: 'ls -la' });
    t = applyEvent(t, ev(2, 'tool.completed', { call_id: 'c1', ok: true }));
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ state: 'done' });
    t = applyEvent(t, ev(3, 'tool.started', { call_id: 'c2', name: 'Bash', summary: 'false' }));
    t = applyEvent(t, ev(4, 'tool.completed', { call_id: 'c2', ok: false }));
    expect(t.items[1]).toMatchObject({ state: 'error' });
  });

  it('still shows a tool completion whose start was never seen', () => {
    const t = applyEvent(emptyTranscript(), ev(5, 'tool.completed', { call_id: 'zz', ok: true }));
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({ kind: 'tool', state: 'done' });
  });

  it('shows an approval waiting, then how it was answered', () => {
    let t = applyEvent(emptyTranscript(), ev(1, 'approval.requested', { approval_id: 'a1', tool: 'Bash', summary: 'rm -rf build', kind: 'command' }));
    expect(t.items[0]).toMatchObject({ kind: 'approval', status: 'pending', summary: 'rm -rf build' });
    t = applyEvent(t, ev(2, 'approval.resolved', { approval_id: 'a1', status: 'allow' }));
    expect(t.items[0]).toMatchObject({ status: 'allowed' });
  });

  it('keeps what an approval would run, so the card can show it', () => {
    const t = applyEvent(
      emptyTranscript(),
      ev(1, 'approval.requested', { approval_id: 'a1', tool: 'Bash', summary: 'git status', kind: 'command', input: { command: 'git status', description: 'check' } }),
    );
    expect(t.items[0]).toMatchObject({ approvalKind: 'command', input: { command: 'git status', description: 'check' } });
  });

  it('lists the approvals still waiting, oldest first', () => {
    const t = applyEvents(emptyTranscript(), [
      ev(1, 'approval.requested', { approval_id: 'a1', tool: 'Bash', summary: 'one' }),
      ev(2, 'approval.requested', { approval_id: 'a2', tool: 'Write', summary: 'two' }),
      ev(3, 'approval.resolved', { approval_id: 'a1', status: 'deny' }),
    ]);
    expect(pendingApprovals(t.items).map((a) => a.approvalId)).toEqual(['a2']);
  });

  it('closes open approvals and tool steps when the turn ends', () => {
    const t = applyEvents(emptyTranscript(), [
      ev(1, 'turn.started', { prompt_text: 'x' }),
      ev(2, 'tool.started', { call_id: 'c', name: 'Bash', summary: 'sleep 99' }),
      ev(3, 'approval.requested', { approval_id: 'a', tool: 'Bash', summary: 'sudo' }),
      ev(4, 'turn.cancelled'),
    ]);
    expect(t.items.find((i) => i.kind === 'tool')).toMatchObject({ state: 'stopped' });
    expect(t.items.find((i) => i.kind === 'approval')).toMatchObject({ status: 'cancelled' });
    expect(t.items[t.items.length - 1]).toMatchObject({ kind: 'turn_end', status: 'cancelled' });
    expect(t.runningTurnId).toBeNull();
  });

  it('says why a turn failed', () => {
    const t = applyEvents(emptyTranscript(), [ev(1, 'turn.started', { prompt_text: 'x' }), ev(2, 'turn.failed', { error: 'quota used up' })]);
    expect(t.items[t.items.length - 1]).toMatchObject({ kind: 'turn_end', status: 'failed', error: 'quota used up' });
  });

  it('skips metadata events and shows one muted row for an unknown type', () => {
    const t = applyEvents(emptyTranscript(), [ev(1, 'memory.recalled'), ev(2, 'skill.used'), ev(3, 'context.compacted'), ev(4, 'something.new'), ev(5, 'turn.started', { prompt_text: 'x' })]);
    expect(t.items.map((i) => i.kind)).toEqual(['unsupported', 'user']);
    expect(t.items[0]).toMatchObject({ type: 'something.new' });
    expect(t.lastSeq).toBe(5);
  });

  it('survives events with missing or odd data', () => {
    const odd = { seq: 1, type: 'assistant.message', data: null } as unknown as ThreadEvent;
    const t = applyEvent(emptyTranscript(), odd);
    expect(t.items[0]).toMatchObject({ kind: 'assistant', text: '' });
  });
});

describe('cards and team changes', () => {
  const event = (seq: number, type: string, data: Record<string, unknown>) => ({ seq, type, turn_id: 1, data });
  const items = (...events: ReturnType<typeof event>[]) => applyEvents(emptyTranscript(), events).items;

  it('draws every newer event as something other than "cannot show"', () => {
    const drawn = items(
      event(1, 'turn.steered', { text: 'also this' }),
      event(2, 'signin.requested', { request_id: 'a', host: 'example.com', agent_name: 'Scout' }),
      event(3, 'app.connection.requested', { request_id: 'b', app: 'google_calendar', agent_name: 'Scout' }),
      event(4, 'setting.requested', { request_id: 'c', setting: 'gmail_drafts' }),
      event(5, 'card.check_back', { id: 'd', status: 'pending', due_at: '2026-12-30T09:00:00Z', note: 'Look again' }),
      event(6, 'card.auto_continue', { id: 'e', status: 'continued', n: 1, cap: 3 }),
      event(7, 'page.shown', { page_id: 'f', title: 'Report', html: '<p>x</p>' }),
      event(8, 'data.shown', { card_id: 'g', kind: 'chart', title: 'Sales' }),
      event(9, 'engine.notice', { text: 'No data tools this turn.' }),
      event(10, 'thread.engine_changed', { from: 'claude', to: 'codex' }),
    );
    expect(drawn.map((item) => item.kind)).toEqual(['user', ...Array(9).fill('card')]);
  });

  it('replaces a card in place when a newer event has the same id', () => {
    const drawn = items(event(1, 'card.check_back', { id: 'd', status: 'pending', note: 'n' }), event(2, 'card.check_back', { id: 'd', status: 'cancelled', note: 'n' }));
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toMatchObject({ key: 'e1', title: 'Check-back cancelled' });
  });

  it('follows a team change from proposal to decision, ignoring an older revision', () => {
    const plan = { operations: [{ op: 'create', name: 'Scout', instructions: 'Find leads', share_workspace: true }] };
    const proposed = event(1, 'team.setup.proposed', { request_id: 'r', version: 2, plan });
    const stale = event(2, 'team.setup.proposed', { request_id: 'r', version: 1, plan });
    expect(items(proposed, stale)).toEqual([expect.objectContaining({ kind: 'team_setup', version: 2, status: 'pending' })]);
    expect(items(proposed, event(3, 'team.setup.dismissed', { request_id: 'r', version: 2 }))[0]).toMatchObject({ status: 'rejected' });
    expect(items(proposed, event(3, 'team.setup.applied', { request_id: 'r', results: [] }))[0]).toMatchObject({ status: 'applied' });
  });

  it('does not offer a plan it can only partly read', () => {
    const plan = { operations: [{ op: 'create', name: 'Scout' }, { op: 'delete', agent_id: 4 }] };
    expect(items(event(1, 'team.setup.proposed', { request_id: 'r', version: 1, plan }))[0].kind).toBe('unsupported');
  });

  it('offers Continue only on a last, idle line stopped for a reason a retry can get past', () => {
    const failed = (code: string) => [event(1, 'turn.started', { prompt_text: 'go' }), event(2, 'turn.failed', { error_code: code })];
    const key = (events: ReturnType<typeof event>[]) => continuableKey(applyEvents(emptyTranscript(), events));
    expect(key(failed('timeout'))).toBe('e2');
    expect(key(failed('engine_signed_out'))).toBeNull();
    expect(key([...failed('timeout'), event(3, 'turn.started', { prompt_text: 'again' })])).toBeNull();
  });
});

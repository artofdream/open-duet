import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  accountChoices, accountLabel, autoSortText, sortResultText, lastSyncedAt, lastSyncedText, countsFor, errorText, FILTERS, inState, parseTicketChat, parseTicketList, parseTicketSettings, parseTicketSort,
  AUTO_SYNC_OPTIONS, autoSyncLabel, syncScheduleText, AUTO_SYNC_HELP, AUTO_SORT_COST_NOTE,
  parseTicketSync, parseTicketThread, plural, refreshedText, searchTickets, showTicketsTab, sortTickets, STATUS_LABEL, syncText,
  STATUS_HINT, ticketAgents, titleOf, visibleTickets,
  chipStatuses, parseConversations, boxThreadFor, withConversation, ownConversationLine, openConversationsText, relativeAge, syncedShort, contextPrefix, withContext, displayPrompt, examplePrompts, parseReceipts, freshReceipt, receiptText, undoResultText, chatLines,
  EXAMPLES_QUEUE, EXAMPLES_TICKET, connectedLine, parseNames, savedAnswersText, suggestAgainProblem, parseReferenceSources, referenceSourceText, referenceSourcesText, REFERENCE_HELP, REFERENCE_MAX,
} from './support-tickets.ts';

const ticket = (over = {}) => ({
  id: 1, agent_id: 4, account_id: 'ca_1', thread_id: 't1', subject: 'Where is my order?', customer: 'Ada <ada@example.com>', status: 'open',
  summary: null, summary_by: null, last_message_at: '2026-12-01T09:00:00+00:00', last_customer_at: null, status_changed_at: null,
  resolved_at: null, reopened_count: 0, chat_thread_id: null, ...over,
});
const list = (tickets) => ({ agent_id: 4, counts: { open: 1, waiting: 0, resolved: 0 }, tickets });

test('a good list is kept and unknown fields are dropped', () => {
  const parsed = parseTicketList(list([ticket({ body: 'SECRET' })]));
  assert.equal(parsed.tickets.length, 1);
  assert.equal(JSON.stringify(parsed).includes('SECRET'), false);
  assert.equal(parsed.tickets[0].account_id, 'ca_1');
});

test('anything off-shape is refused, not drawn half-way', () => {
  for (const bad of [null, 'x', [], {}, list('x'), list([null]), list([ticket({ status: 'closed' })]), list([ticket({ thread_id: '' })]),
    { ...list([]), counts: { open: -1, waiting: 0, resolved: 0 } }, { ...list([]), counts: null }, list([ticket({ reopened_count: 1.5 })])]) {
    assert.equal(parseTicketList(bad), null);
  }
});

test('titles, grouping and sort', () => {
  assert.equal(titleOf(ticket({ subject: null })), '(no subject)');
  const rows = [ticket({ id: 1 }), ticket({ id: 2, last_message_at: '2026-12-02T09:00:00+00:00' }), ticket({ id: 3, status: 'resolved' })];
  assert.deepEqual(inState(rows, 'open').map((t) => t.id), [2, 1]);
  assert.deepEqual(inState(rows, 'waiting'), []);
});

test('sync and chat answers are checked', () => {
  const sync = { created: 2, reopened: 1, waiting: 0, checked: 9, accounts: 1, partial: false, error: null };
  assert.deepEqual(parseTicketSync(sync), { ...sync, sort: null });
  assert.equal(parseTicketSync({ ...sync, partial: 'no' }), null);
  assert.deepEqual(parseTicketChat({ thread_id: 5, created: true, started: false }), { thread_id: 5, created: true, started: false });
  assert.equal(parseTicketChat({ thread_id: '5', created: true, started: false }), null);
});

test('refresh text says what changed and what could not be read', () => {
  const base = { created: 2, reopened: 1, waiting: 0, checked: 9, accounts: 1, partial: false, error: null };
  assert.equal(syncText(base), 'Synced: 2 new tickets, 1 ticket reopened by a customer reply.');
  assert.match(syncText({ ...base, partial: true }), /newest mail/);
  assert.match(syncText({ ...base, error: 'unavailable' }), /could not be read/);
  assert.match(syncText({ ...base, error: 'no_gmail' }), /Turn on Gmail/);
  assert.equal(plural(1, 'ticket'), '1 ticket');
  assert.match(errorText(404, ''), /share/);
  assert.equal(errorText(500, 'boom'), 'boom');
});

test('the ignored status and its count are read, and an older server without the count still parses', () => {
  const parsed = parseTicketList({ agent_id: 4, counts: { open: 0, waiting: 0, resolved: 0, ignored: 2 }, tickets: [ticket({ status: 'ignored' })] });
  assert.equal(parsed.counts.ignored, 2);
  assert.equal(parsed.tickets[0].status, 'ignored');
  assert.equal(parseTicketList(list([])).counts.ignored, 0);
  assert.equal(parseTicketList({ agent_id: 4, counts: { open: 0, waiting: 0, resolved: 0, ignored: -1 }, tickets: [] }), null);
});

test('search needs every word and looks at subject, customer and summary', () => {
  const rows = [ticket({ id: 1 }), ticket({ id: 2, subject: 'Refund', customer: 'Bo <bo@x.example>', summary: 'sent tracking' })];
  assert.deepEqual(searchTickets(rows, '').map((t) => t.id), [1, 2]);
  assert.deepEqual(searchTickets(rows, 'ORDER ada').map((t) => t.id), [1]);
  assert.deepEqual(searchTickets(rows, 'tracking bo').map((t) => t.id), [2]);
  assert.deepEqual(searchTickets(rows, 'nothing'), []);
  assert.deepEqual(visibleTickets([...rows, ticket({ id: 3, status: 'ignored' })], 'ignored', '').map((t) => t.id), [3]);
});

test('only agents with Gmail on are offered', () => {
  const agents = [{ id: 1, connector_scopes: { gmail: 'read' } }, { id: 2, connector_scopes: { gmail: 'off' } }, { id: 3 },
    { id: 4, connector_scopes: { gmail: 'write' }, archived_at: '2026-01-01' }, { id: 5, connector_scopes: { gmail: 'labels' } }];
  assert.deepEqual(ticketAgents(agents).map((a) => a.id), [1, 5]);
});

test('refresh texts', () => {
  const now = 10_000_000_000;
  assert.equal(refreshedText(null, now), 'Not refreshed yet');
  assert.equal(refreshedText(now - 30_000, now), 'Last refreshed just now');
  assert.equal(refreshedText(now - 5 * 60_000, now), 'Last refreshed 5 minutes ago');
  assert.equal(refreshedText(now - 3 * 3_600_000, now), 'Last refreshed 3 hours ago');
});

const ranked = (id, priority, at, over = {}) => ticket({ id, priority, last_message_at: at, ...over });

test('priority order: urgent first, then the customer who waited longest, unranked last', () => {
  const rows = [
    ranked(1, 'normal', '2026-12-01T09:00:00+00:00'), ranked(2, 'urgent', '2026-12-03T09:00:00+00:00'), ranked(3, 'urgent', '2026-12-02T09:00:00+00:00'),
    ranked(4, null, '2026-11-01T09:00:00+00:00'), ranked(5, 'low', '2026-10-01T09:00:00+00:00'), ranked(6, 'high', '2026-12-05T09:00:00+00:00'),
  ];
  assert.deepEqual(sortTickets(rows, 'priority').map((t) => t.id), [3, 2, 6, 1, 5, 4]);
  assert.deepEqual(sortTickets(rows, 'newest').map((t) => t.id), [6, 2, 3, 1, 4, 5]);
  assert.deepEqual(sortTickets(rows, 'waiting').map((t) => t.id), [5, 4, 1, 3, 2, 6]);
  assert.deepEqual(rows.map((t) => t.id), [1, 2, 3, 4, 5, 6]); // the input is not reordered
  assert.deepEqual(visibleTickets(rows, 'open', '', null, 'priority').map((t) => t.id), [3, 2, 6, 1, 5, 4]);
});

test('every status is always offered, review and Not support included, with neutral names', () => {
  assert.deepEqual(FILTERS, ['review', 'open', 'attention', 'waiting', 'resolved', 'ignored', 'skipped']);
  assert.equal(STATUS_LABEL.review, 'To review');
  assert.equal(STATUS_LABEL.ignored, 'Not support');
  const parsed = parseTicketList({ agent_id: 4, counts: { review: 3, open: 0, waiting: 0, resolved: 0, ignored: 1 }, tickets: [ticket({ status: 'review', priority: 'urgent', priority_reason: 'Locked out', priority_stale: true })] });
  assert.equal(parsed.counts.review, 3);
  assert.deepEqual([parsed.tickets[0].priority, parsed.tickets[0].priority_reason, parsed.tickets[0].priority_stale], ['urgent', 'Locked out', true]);
  assert.equal(parseTicketList(list([ticket({ priority: 'asap' })])).tickets[0].priority, null);
  assert.equal(countsFor([ticket({ status: 'review' })], null).open, 0); // a review ticket is never counted as open
});

test('counts and lists follow the selected account, and the account filter shows only for more than one account', () => {
  const rows = [ticket({ id: 1, account_id: 'ca_a' }), ticket({ id: 2, account_id: 'ca_b' }), ticket({ id: 3, account_id: 'ca_b', status: 'ignored' })];
  assert.deepEqual(countsFor(rows, 'ca_b'), { review: 0, open: 1, attention: 0, waiting: 0, resolved: 0, ignored: 1, skipped: 0 });
  assert.equal(countsFor(rows, null).open, 2);
  assert.deepEqual(visibleTickets(rows, 'open', '', 'ca_a').map((t) => t.id), [1]);
  const accounts = [{ id: 'ca_a', label: 'a@x.example', alias: null }, { id: 'ca_b', label: null, alias: 'work' }];
  assert.deepEqual(accountChoices(rows, accounts), [{ id: 'ca_a', label: 'a@x.example' }, { id: 'ca_b', label: 'work' }]);
  assert.deepEqual(accountChoices([rows[0]], accounts), []);
  assert.equal(accountLabel(accounts, 'ca_a'), 'a@x.example');
  assert.equal(accountLabel(accounts, 'ca_zzz'), 'ca_zzz');
});

test('the Tickets tab shows only for a support worker with Gmail on', () => {
  const gmail = { gmail: 'read' };
  assert.equal(showTicketsTab({ is_support_worker: true, connector_scopes: gmail }), true);
  assert.equal(showTicketsTab({ is_support_worker: false, connector_scopes: gmail }), false);
  assert.equal(showTicketsTab({ connector_scopes: gmail }), false);
  assert.equal(showTicketsTab({ is_support_worker: true, connector_scopes: { gmail: 'off' } }), false);
  assert.equal(showTicketsTab({ is_support_worker: true, connector_scopes: null }), false);
  assert.equal(showTicketsTab({ is_support_worker: true, connector_scopes: gmail, archived_at: '2026-01-01' }), false);
});

test('thread, settings and sort answers are checked', () => {
  const msg = { sender: 'Ada <a@x.example>', at: '2026-12-01T09:00:00+00:00', from_owner: false, text: 'Hello', truncated: false };
  assert.deepEqual(parseTicketThread({ ticket_id: 1, messages: [msg], older_not_shown: true }), { ticket_id: 1, messages: [msg], older_not_shown: true });
  assert.equal(parseTicketThread({ ticket_id: 1, messages: [{ ...msg, text: 5 }] }), null);
  assert.equal(parseTicketThread({ ticket_id: 1, messages: 'x' }), null);
  assert.deepEqual(parseTicketSettings({ filter: 'label:support', ignored_senders: ['a@x.example'] }),
    { filter: 'label:support', ignored_senders: ['a@x.example'], auto_draft: false, auto_draft_cap: 10, auto_draft_used: 0, auto_sort: false, auto_sort_cap: 200, auto_sort_used: 0, last_synced_at: null, auto_sync: 0, next_sync_at: null, last_sort: null, reference_sources: [], suggest_replies: 'on_sort', suggest_cap: 100, suggest_used: 0, chat_thread_id: null, ticket_conversations: [], open_conversations: 0 });
  assert.equal(parseTicketSettings({ filter: 1, ignored_senders: [] }), null);
  assert.deepEqual(parseTicketSort({ thread_id: 9, count: 30, batches: 2, started: true }), { thread_id: 9, count: 30, batches: 2, started: true });
  assert.equal(parseTicketSort({ count: 1, batches: 1, started: 'yes' }), null);
});


test('automatic sorting is off unless the server says it is on, with a cap and a last-synced time', () => {
  const off = parseTicketSettings({ filter: '', ignored_senders: [] });
  assert.equal(off.auto_sort, false);
  const on = parseTicketSettings({ filter: '', ignored_senders: [], auto_sort: true, auto_sort_cap: 20, auto_sort_used: 5, last_synced_at: '2026-12-22T10:00:00+00:00' });
  assert.deepEqual([on.auto_sort, on.auto_sort_cap, on.auto_sort_used, on.last_synced_at], [true, 20, 5, Date.parse('2026-12-22T10:00:00+00:00')]);
  assert.equal(parseTicketSettings({ filter: '', ignored_senders: [], auto_sort: 'yes', auto_sort_cap: 9999 }).auto_sort, false);
  assert.equal(parseTicketSettings({ filter: '', ignored_senders: [], auto_sort_cap: 99999 }).auto_sort_cap, 200);
  assert.match(autoSortText(off, 3), /off\. 3 tickets waiting in To review/);
  assert.match(autoSortText(off, 0), /New tickets wait in To review/);
  assert.match(autoSortText(on, 0), /on: 5 of 20 threads sorted today\.$/);
  assert.match(autoSortText({ ...on, auto_sort_used: 20 }, 0), /until tomorrow/);
});

test('last synced uses the newest of the server time and this screen', () => {
  const now = Date.parse('2026-12-22T10:10:00Z');
  const server = Date.parse('2026-12-22T10:00:00Z');
  assert.equal(lastSyncedAt(null, null), null);
  assert.equal(lastSyncedAt({ last_synced_at: server }, now - 60_000), now - 60_000);
  assert.equal(lastSyncedAt({ last_synced_at: server }, null), server);
  assert.equal(lastSyncedText(null, now), 'Not synced yet');
  assert.equal(lastSyncedText(server, now), 'Last synced 10 minutes ago');
});

test('the result of a sort is always said: how many were sorted, or that nothing was recorded', () => {
  const at = '2026-12-22T10:00:00+00:00';
  const read = (over) => parseTicketSettings({ filter: '', ignored_senders: [], last_sort: { state: 'done', requested: 126, sorted: 126, followup: false, at, ...over } }).last_sort;
  assert.equal(sortResultText(read({})), 'Sorted 126 of 126 threads.');
  assert.equal(sortResultText(read({ requested: 1, sorted: 1 })), 'Sorted 1 of 1 thread.');
  assert.equal(sortResultText(read({ requested: 10, sorted: 7, followup: true })), 'Sorted 7 of 10 threads. 3 still wait in To review.');
  assert.equal(sortResultText(read({ sorted: 0 })), "The worker did not record any verdicts. Try again, or check that the agent's engine can use the support tools.");
  assert.match(sortResultText(read({ state: 'running', sorted: 0 })), /sorting/);
  assert.match(sortResultText(read({ state: 'running', sorted: 0, followup: true })), /finishing/);
  assert.match(sortResultText(read({ state: 'unknown', sorted: 0 })), /could not tell/);
  assert.equal(sortResultText(null), null);
  assert.equal(sortResultText(read({ requested: 0, sorted: 0 })), null);
  assert.equal(read({ at: 'nonsense' }), null);   // a result this tab cannot read is no result
  assert.equal(read({ sorted: 200 }), null);
  assert.equal(read({ state: 'finished' }), null);
});

test('the Needs your attention state is a tab with a count, a hint and its own list', () => {
  assert.ok(FILTERS.includes('attention') && STATUS_LABEL.attention === 'Needs your attention');
  assert.ok(STATUS_HINT.attention.length > 0 && STATUS_HINT.attention.length < 200);
  const parsed = parseTicketList({ agent_id: 4, counts: { review: 0, open: 1, attention: 2, waiting: 0, resolved: 0, ignored: 0 }, tickets: [ticket({ id: 7, status: 'attention', summary: 'API usage paused', priority: 'urgent' })] });
  assert.equal(parsed.counts.attention, 2);
  assert.equal(parseTicketList(list([])).counts.attention, 0); // an older server sends no attention count
  assert.equal(parseTicketList({ agent_id: 4, counts: { open: 0, waiting: 0, resolved: 0, attention: -1 }, tickets: [] }), null);
  const rows = [ticket({ id: 1 }), ticket({ id: 2, status: 'attention' })];
  assert.equal(countsFor(rows, null).attention, 1);
  assert.deepEqual(visibleTickets(rows, 'attention', '').map((t) => t.id), [2]);
  assert.deepEqual(visibleTickets(rows, 'open', '').map((t) => t.id), [1]);
});

const zero = { review: 0, open: 0, attention: 0, waiting: 0, resolved: 0, ignored: 0, skipped: 0 };

test('the Tickets conversation id is kept only when it is a positive whole number', () => {
  const base = { filter: '', ignored_senders: [] };
  assert.equal(parseTicketSettings({ ...base, chat_thread_id: 9 }).chat_thread_id, 9);
  for (const bad of [0, -1, 1.5, '9', null]) assert.equal(parseTicketSettings({ ...base, chat_thread_id: bad }).chat_thread_id, null);
});

test('the chip row hides empty states except Open and Not support, Needs attention first', () => {
  assert.deepEqual(chipStatuses(zero, 'open'), ['open', 'ignored']);
  assert.deepEqual(chipStatuses({ ...zero, review: 3, attention: 1, resolved: 2 }, 'open'), ['attention', 'open', 'review', 'resolved', 'ignored']);
  assert.deepEqual(chipStatuses(zero, 'waiting'), ['open', 'waiting', 'ignored']); // the selected one stays visible
});

test('ages and the synced line are short', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  assert.equal(relativeAge(null, now), '');
  assert.equal(relativeAge('nonsense', now), '');
  assert.equal(relativeAge('2026-12-01T11:59:40Z', now), 'now');
  assert.equal(relativeAge('2026-12-01T11:54:00Z', now), '6 min');
  assert.equal(relativeAge('2026-12-01T09:00:00Z', now), '3 h');
  assert.equal(relativeAge('2026-11-28T12:00:00Z', now), '3 d');
  assert.equal(syncedShort(null, now), 'not synced yet');
  assert.equal(syncedShort(now - 6 * 60_000, now), 'synced 6 min ago');
  assert.equal(syncedShort(now - 5_000, now), 'synced just now');
});

test('a message sent with a ticket open carries its id, account and subject; without one it is queue-wide', () => {
  const t = { id: 12, subject: 'Refund   please\nnow' };
  assert.equal(contextPrefix(t, 'me@shop.com'), '[Ticket #12 · me@shop.com · Refund please now]\n');
  assert.equal(withContext('resolve it', t, null), '[Ticket #12 · Refund please now]\nresolve it');
  assert.equal(withContext('show urgent', null, 'x'), 'show urgent');
  assert.equal(contextPrefix({ id: 3, subject: null }, null), '[Ticket #3 · no subject]\n');
  assert.ok(contextPrefix({ id: 3, subject: 'x'.repeat(500) }, null).length < 120);
});

test('the stored prompt is shown as what the owner typed', () => {
  const stored = "This is the owner's Tickets conversation...\n\nOwner's message:\n[Ticket #12 · a · Hi]\nresolve it";
  assert.equal(displayPrompt(stored), '[Ticket #12 · a · Hi] resolve it');
  assert.equal(displayPrompt('show urgent'), 'show urgent');
});

test('the empty chat box offers example prompts for the queue or the open ticket', () => {
  assert.equal(examplePrompts(false), EXAMPLES_QUEUE);
  assert.equal(examplePrompts(true), EXAMPLES_TICKET);
  assert.ok(EXAMPLES_QUEUE.length >= 3 && EXAMPLES_TICKET.length >= 3);
});

test('receipts are parsed strictly and told with an undo hint', () => {
  const good = { receipts: [{ id: 'abc', at: '2026-12-01T10:00:00+00:00', by: 'agent', text: '3 tickets moved to resolved', tickets: 3, undoable: true, undone: false, old: 'SECRET' }] };
  const parsed = parseReceipts(good);
  assert.equal(parsed.length, 1);
  assert.equal(JSON.stringify(parsed).includes('SECRET'), false);
  for (const bad of [null, {}, { receipts: 'x' }, { receipts: [null] }, { receipts: [{ id: '', text: 'x', tickets: 1 }] }, { receipts: [{ id: 'a', text: 'x', tickets: -1 }] }]) assert.equal(parseReceipts(bad), null);
  assert.equal(receiptText(parsed[0]), '3 tickets moved to resolved.');
  assert.equal(receiptText({ ...parsed[0], undoable: false }), '3 tickets moved to resolved. This cannot be undone.');
  assert.equal(receiptText({ ...parsed[0], undone: true }), 'Undone: 3 tickets moved to resolved.');
  const since = Date.parse('2026-12-01T10:00:01Z');
  assert.equal(freshReceipt(parsed, since)?.id, 'abc');
  assert.equal(freshReceipt(parsed, since + 60_000), null);
  assert.equal(undoResultText({ restored: 2, skipped: [] }), 'Undone: 2 tickets put back.');
  assert.match(undoResultText({ restored: 1, skipped: [{ id: 5, reason: 'x' }] }), /1 ticket put back.*1 ticket skipped/);
  assert.match(undoResultText({ restored: 0, skipped: [{ id: 5, reason: 'x' }] }), /Nothing was undone/);
});

test('the last turns become chat lines', () => {
  const turn = (n, status, result, error = null) => ({ prompt_text: `m${n}`, status, result, error });
  const lines = chatLines([turn(1, 'succeeded', 'a'), turn(2, 'succeeded', 'b'), turn(3, 'running', ''), turn(4, 'failed', null, 'boom')], 3);
  assert.deepEqual(lines.map((l) => `${l.who}:${l.text}`), ['you:m2', 'agent:b', 'you:m3', 'agent:', 'you:m4', 'agent:boom']);
  assert.equal(lines[3].running, true);
  assert.equal(lines[5].failed, true);
});

test('the Tickets tab has no per-ticket action buttons any more: it is a viewer plus a chat box', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../components/tickets/AgentTicketsTab.tsx', import.meta.url), 'utf8');
  for (const gone of ['Chat about this ticket', 'Resolve with', 'Waiting on customer</button>', 'Move to', 'all from this sender', 'Merge duplicates', 'Clean up', 'Send all open to review', 'Save limit', 'setTicketPriority']) {
    assert.equal(source.includes(gone), false, gone);
  }
  assert.ok(source.includes('TicketsChatBox') && source.includes('Tickets settings') && source.includes('Stop ignoring'));
});

test('after a refresh the line says Synced and Sorting…, and what waits for the daily limit', () => {
  const base = { created: 3, reopened: 0, waiting: 0, checked: 9, accounts: 1, partial: false, error: null };
  const sort = (state, count, waiting) => ({ ...base, sort: { state, count, waiting } });
  assert.equal(syncText(sort('started', 3, 0)), 'Synced: 3 new tickets. Sorting…');
  assert.equal(syncText({ ...base, created: 1, sort: { state: 'started', count: 1, waiting: 0 } }), 'Synced: 1 new ticket. Sorting…');
  assert.equal(syncText(sort('started', 12, 8)), "Synced: 3 new tickets. Sorting… 8 wait for tomorrow's limit or ask me to sort them.");
  assert.equal(syncText(sort('limit', 0, 5)), "Synced: 3 new tickets. 5 wait for tomorrow's limit or ask me to sort them.");
  assert.match(syncText(sort('busy', 0, 3)), /already running/);
  assert.match(syncText(sort('failed', 0, 3)), /could not start/);
  assert.match(syncText(sort('off', 0, 3)), /Automatic sorting is off/);
  assert.equal(syncText({ ...base, created: 0, sort: { state: 'none', count: 0, waiting: 0 } }), 'Synced: 0 new tickets.');
  assert.equal(syncText(base), 'Synced: 3 new tickets.'); // an older server: no sort answer
});

test('the sync answer is parsed strictly', () => {
  const ok = { created: 1, reopened: 0, waiting: 0, checked: 1, accounts: 1, partial: false, error: null };
  assert.equal(parseTicketSync({ ...ok, sort: { state: 'started', count: 1, waiting: 0 } }).sort.state, 'started');
  assert.equal(parseTicketSync({ ...ok, sort: { state: 'bogus', count: 1, waiting: 0 } }).sort, null);
  assert.equal(parseTicketSync({ ...ok, sort: { state: 'limit', count: -1, waiting: 0 } }).sort, null);
  assert.equal(parseTicketSync(ok).sort, null);
});

test('the final sort line uses the sort result and adds what waits for the limit or why the run stopped', () => {
  const at = '2026-12-22T10:00:00+00:00';
  const read = (over) => parseTicketSettings({ filter: '', ignored_senders: [], last_sort: { state: 'done', requested: 12, sorted: 12, followup: false, at, ...over } }).last_sort;
  assert.equal(sortResultText(read({}), 8), "Sorted 12 of 12 threads. 8 wait for tomorrow's limit or ask me to sort them.");
  assert.equal(sortResultText(read({}), 0), 'Sorted 12 of 12 threads.');
  assert.equal(sortResultText(read({ sorted: 5, reason: 'needs approval for chrome.open_url' })), 'Sorted 5 of 12 threads. 7 still wait in To review. Stopped: needs approval for chrome.open_url.');
  assert.equal(sortResultText(read({ sorted: 0, reason: 'needs approval for Bash' })), 'The worker could not sort: needs approval for Bash.');
  assert.equal(read({ reason: 'x'.repeat(500) }).reason, null);
});

test('automatic sync: the interval choices, the helper text and the last/next line', () => {
  assert.deepEqual(AUTO_SYNC_OPTIONS.map((o) => o.minutes), [0, 15, 30, 60, 240]);
  assert.deepEqual(AUTO_SYNC_OPTIONS.map((o) => o.label), ['Off', 'Every 15 minutes', 'Every 30 minutes', 'Every hour', 'Every 4 hours']);
  assert.equal(autoSyncLabel(30), 'Every 30 minutes');
  assert.equal(autoSyncLabel(7), 'Off');
  assert.match(AUTO_SYNC_HELP, /on a timer/);
  assert.match(AUTO_SYNC_HELP, /only while the app is open/);
  assert.match(AUTO_SORT_COST_NOTE, /engine/);
  const now = Date.parse('2026-12-22T10:00:00+00:00');
  const read = (over) => parseTicketSettings({ filter: '', ignored_senders: [], auto_sync: 15, last_synced_at: new Date(now - 6 * 60_000).toISOString(), next_sync_at: new Date(now + 9 * 60_000).toISOString(), ...over });
  assert.equal(syncScheduleText(read({}), null, now), 'Last synced 6 minutes ago · next sync in 9 minutes');
  assert.equal(syncScheduleText(read({ auto_sync: 0 }), null, now), null);
  assert.equal(syncScheduleText(null, null, now), null);
  assert.equal(syncScheduleText(read({ next_sync_at: null }), null, now), 'Last synced 6 minutes ago · next sync soon');
  assert.equal(syncScheduleText(read({ last_synced_at: null }), null, now), 'Not synced yet · next sync in 9 minutes');
  assert.equal(syncScheduleText(read({ last_synced_at: new Date(now - 30_000).toISOString(), next_sync_at: new Date(now + 20_000).toISOString() }), null, now), 'Last synced just now · next sync in under a minute');
  assert.equal(syncScheduleText(read({ last_synced_at: new Date(now - 3 * 3600_000).toISOString(), next_sync_at: new Date(now + 2 * 3600_000).toISOString() }), null, now), 'Last synced 3 hours ago · next sync in 2 hours');
  assert.equal(syncScheduleText(read({ last_synced_at: new Date(now - 3 * 3600_000).toISOString() }), now - 60_000, now), 'Last synced 1 minute ago · next sync in 9 minutes'); // this screen's own refresh is newer
  assert.equal(parseTicketSettings({ filter: '', ignored_senders: [], auto_sync: 7 }).auto_sync, 0); // not one of the choices
  assert.equal(parseTicketSettings({ filter: '', ignored_senders: [], auto_sync: 240 }).auto_sync, 240);
});

test('the example prompts cover sync, the sync interval and automatic sorting', () => {
  for (const text of ['Sync my tickets', 'Sync every 30 minutes', 'Stop automatic sorting']) assert.ok(EXAMPLES_QUEUE.includes(text), text);
});

test('skipped is a status with a label, a count that older servers may omit, and a chip shown only when it has tickets', () => {
  assert.equal(STATUS_LABEL.skipped, 'Skipped');
  const parsed = parseTicketList({ agent_id: 4, counts: { open: 0, waiting: 0, resolved: 0, skipped: 2 }, tickets: [ticket({ status: 'skipped', summary: 'Logo change; not for us' })] });
  assert.equal(parsed.counts.skipped, 2);
  assert.equal(parsed.tickets[0].status, 'skipped');
  assert.equal(parseTicketList(list([])).counts.skipped, 0);
  assert.equal(parseTicketList({ agent_id: 4, counts: { open: 0, waiting: 0, resolved: 0, skipped: -1 }, tickets: [] }), null);
  assert.deepEqual(visibleTickets([ticket({ id: 5, status: 'skipped' }), ticket({ id: 6 })], 'skipped', '').map((t) => t.id), [5]);
  assert.equal(chipStatuses(zero, 'open').includes('skipped'), false);
  assert.deepEqual(chipStatuses({ ...zero, skipped: 1 }, 'open'), ['open', 'ignored', 'skipped']);
  assert.equal(chipStatuses(zero, 'skipped').includes('skipped'), true);
});

test('the example prompts offer to skip, and never assume a refund', () => {
  assert.ok(EXAMPLES_QUEUE.includes('Skip the branding and logo requests'));
  assert.ok(EXAMPLES_TICKET.includes('Skip this one') && EXAMPLES_TICKET.includes('Draft a reply'));
});

// -- after a draft is saved ----------------------------------------------------------------------------------------------

import {
  AFTER_DRAFT_CHIPS, afterDraftChips, afterDraftMessage, DRAFT_SAVED_LINE, draftedTicketOf, draftSavedLine, messageShown, FOLD_CHARS,
} from './support-tickets.ts';

const ev = (type, turn_id, data) => ({ type, turn_id, data });
const drafted = (turn, call, ticket, ok = true) => [
  ev('turn.started', turn, {}),
  ev('tool.started', turn, { call_id: call, name: 'mcp__memory__support_ticket_draft_reply', input: { ticket_id: ticket, body: 'x' } }),
  ev('tool.completed', turn, { call_id: call, ok, output: JSON.stringify({ drafted: true, ticket_id: ticket }) }),
];

test('a saved draft is found in the newest turn only, for its ticket, and a failed or refused call is not one', () => {
  assert.deepEqual(draftedTicketOf(drafted(3, 'c1', 152)), { turnId: 3, ticketId: 152 });
  assert.equal(draftedTicketOf([...drafted(3, 'c1', 152), ev('turn.started', 4, {})]), null);
  assert.equal(draftedTicketOf(drafted(3, 'c1', 152, false)), null);
  const refused = [ev('turn.started', 5, {}), ev('tool.started', 5, { call_id: 'c', name: 'support_ticket_draft_reply', input: { ticket_id: 1 } }), ev('tool.completed', 5, { call_id: 'c', ok: true, output: '{"error":"not_allowed"}' })];
  assert.equal(draftedTicketOf(refused), null);
  assert.equal(draftedTicketOf([]), null);
  const other = [ev('turn.started', 6, {}), ev('tool.started', 6, { call_id: 'z', name: 'support_tickets_list', input: {} }), ev('tool.completed', 6, { call_id: 'z', ok: true, output: '{"drafted": true}' })];
  assert.equal(draftedTicketOf(other), null);
});

test('a draft is also recognised from the memory server text line', () => {
  const text = [ev('turn.started', 9, {}), ev('tool.started', 9, { call_id: 'q', name: 'mcp:memory.support_ticket_draft_reply', input: { ticket_id: 156 } }),
    ev('tool.completed', 9, { call_id: 'q', ok: true, output: 'Saved a Gmail draft reply for ticket #156 (nothing was sent; the owner reviews and sends it from Gmail drafts).\nEnd your message with one short question.' })];
  assert.deepEqual(draftedTicketOf(text), { turnId: 9, ticketId: 156 });
});

test('a draft is recognised whatever way the engine spells the tool and whatever the result wrapper', () => {
  const line = 'Saved a Gmail draft reply for ticket #77 (nothing was sent).';
  for (const name of ['mcp__memory__support_ticket_draft_reply', 'mcp:memory.support_ticket_draft_reply', 'memory/support_ticket_draft_reply', 'support_ticket_draft_reply (memory MCP Server)', 'Memory: Support_Ticket_Draft_Reply']) {
    for (const output of [line, `Gmail drafts: https://mail.google.com/#drafts\n${line}`, `tool result: ${line}`, JSON.stringify({ drafted: true, ticket_id: 77 })]) {
      const events = [ev('turn.started', 1, {}), ev('tool.started', 1, { call_id: 'k', name, input: { ticket_id: '77' } }), ev('tool.completed', 1, { call_id: 'k', ok: true, output })];
      assert.deepEqual(draftedTicketOf(events), { turnId: 1, ticketId: 77 }, `${name} / ${output.slice(0, 20)}`);
    }
  }
});

test('the approval card reads the draft tool in every spelling', () => {
  for (const tool of ['mcp__memory__support_ticket_draft_reply', 'mcp:memory.support_ticket_draft_reply', 'memory/support_ticket_draft_reply', 'support_ticket_draft_reply (memory MCP Server)']) {
    assert.equal(approvalTitle({ tool, summary: '', input: { ticket_id: 12 } }), 'Save a Gmail draft on ticket #12', tool);
    assert.equal(approvalPreview({ tool, input: { ticket_id: 12, body: 'Hello' } }, false)?.text, 'Hello', tool);
  }
  assert.equal(approvalPreview({ tool: 'mcp__memory__support_tickets_list', input: { body: 'x' } }, false), null);
});

test('the three chips show only for the drafted open ticket until dismissed', () => {
  const draft = { turnId: 3, ticketId: 152 };
  assert.deepEqual(afterDraftChips(draft, { id: 152, status: 'open' }, null), ['Resolve it now', 'Wait for their reply', 'Leave it open']);
  assert.deepEqual(AFTER_DRAFT_CHIPS.length, 3);
  assert.deepEqual(afterDraftChips(draft, { id: 152, status: 'waiting' }, null), []);
  assert.deepEqual(afterDraftChips(draft, { id: 152, status: 'resolved' }, null), []);
  assert.deepEqual(afterDraftChips(draft, { id: 9, status: 'open' }, null), []);
  assert.deepEqual(afterDraftChips(draft, null, null), []);
  assert.deepEqual(afterDraftChips(null, { id: 152, status: 'open' }, null), []);
  assert.deepEqual(afterDraftChips(draft, { id: 152, status: 'open' }, '3:152'), []);
  assert.equal(afterDraftChips(draft, { id: 152, status: 'open' }, '2:152').length, 3);
});

test('the chips send plain messages, and leaving it open sends nothing', () => {
  assert.equal(afterDraftMessage('Resolve it now'), 'Resolve this ticket: the reply is drafted');
  assert.equal(afterDraftMessage('Wait for their reply'), 'Mark this ticket as waiting on the customer');
  assert.equal(afterDraftMessage('Leave it open'), null);
});

test('the draft line shows for an open ticket whose newest receipt for it is a draft', () => {
  const receipts = parseReceipts({ receipts: [
    { id: 'b', at: null, by: 'agent', text: 'saved a draft', tickets: 1, undoable: false, undone: false, kind: 'draft', ticket_ids: [152] },
    { id: 'a', at: null, by: 'agent', text: 'moved', tickets: 1, undoable: true, undone: false, kind: 'fields', ticket_ids: [152] },
  ] });
  assert.equal(draftSavedLine({ id: 152, status: 'open' }, receipts), DRAFT_SAVED_LINE);
  assert.equal(draftSavedLine({ id: 152, status: 'waiting' }, receipts), null);
  assert.equal(draftSavedLine({ id: 7, status: 'open' }, receipts), null);
  assert.equal(draftSavedLine({ id: 152, status: 'open' }, [receipts[1]]), null);
  assert.equal(draftSavedLine({ id: 152, status: 'open' }, null), null);
  assert.equal(parseReceipts({ receipts: [{ id: 'o', text: 't', tickets: 1 }] })[0].kind, null);
});

test('long messages fold with Show more and a cut message says so', () => {
  const short = { text: 'hello', truncated: false };
  assert.deepEqual(messageShown(short, false), { text: 'hello', folded: false, cut: false });
  assert.equal(messageShown({ text: 'hello', truncated: true }, false).cut, true);
  const long = { text: 'y'.repeat(FOLD_CHARS + 500), truncated: true };
  const folded = messageShown(long, false);
  assert.equal(folded.folded, true);
  assert.equal(folded.cut, false);
  assert.ok(folded.text.length < long.text.length);
  const open = messageShown(long, true);
  assert.equal(open.text, long.text);
  assert.equal(open.cut, true);
  assert.equal(parseTicketThread({ ticket_id: 1, messages: [{ sender: null, at: null, from_owner: false, text: 'z'.repeat(20000), truncated: true }] }).messages[0].text.length, 20000);
});

test('reference sources: only well-formed github entries, no duplicates, at most 10', () => {
  const ok = { kind: 'github', repo: 'acme/docs', path: 'help', label: 'Help' };
  assert.deepEqual(parseReferenceSources([ok, { ...ok }, { kind: 'github', repo: 'acme/docs' }, { kind: 'github', repo: 'bad' }, { kind: 'github', repo: 'a/b', path: '../x' },
    { kind: 'web', repo: 'a/b' }, 'junk', null]),
  [{ kind: 'github', repo: 'acme/docs', path: 'help', label: 'Help' }, { kind: 'github', repo: 'acme/docs', path: null, label: null }, { kind: 'github', repo: 'a/b', path: null, label: null }]);
  assert.deepEqual(parseReferenceSources('x'), []);
  assert.equal(parseReferenceSources(Array.from({ length: 15 }, (_, n) => ({ kind: 'github', repo: `a/r${n}` }))).length, REFERENCE_MAX);
  assert.equal(parseTicketSettings({ filter: '', ignored_senders: [], reference_sources: [ok] }).reference_sources[0].repo, 'acme/docs');
});

test('reference source rows and the settings section text', () => {
  assert.equal(referenceSourceText({ kind: 'github', repo: 'acme/docs', path: 'help', label: 'Help' }), 'Help · acme/docs · help/');
  assert.equal(referenceSourceText({ kind: 'github', repo: 'acme/docs', path: null, label: null }), 'acme/docs');
  assert.match(referenceSourcesText([]), /only your saved answers and the conversation/);
  assert.equal(referenceSourcesText([{ kind: 'github', repo: 'a/b', path: null, label: null }]), '1 of 10 reference sources chosen.');
  assert.match(REFERENCE_HELP, /reads only these/);
  assert.match(REFERENCE_HELP, /use acme\/docs as the reference/);
});

// -- suggested replies and approvals in the Tickets box ---------------------------------------------------------------------
import {
  parseSuggestion, suggestionPollAction, suggestionView, sourcesLine, gapsLine, suggestionFolded, saveDraftMessage, SAVE_DRAFT_MESSAGE, suggestionEligible,
  pendingApprovalOf, approvalTitle, approvalPreview, boxStatusLine, WAITING_FOR_APPROVAL, APPROVAL_PREVIEW_CHARS, SUGGEST_POLL_MAX_MS, SUGGEST_SAVE_MAX,
} from './support-tickets.ts';

const sug = (over = {}) => parseSuggestion({ state: 'ready', text: 'Hi', sources: [], gaps: [], edits_count: 0, stale: false, reason: null, busy: false, generated_at: null, ...over });

test('a suggestion is parsed strictly and junk is dropped', () => {
  assert.equal(parseSuggestion(null), null);
  assert.equal(parseSuggestion({ state: 'bogus' }), null);
  const s = parseSuggestion({ state: 'ready', text: 'x', sources: [{ kind: 'web', ref: 'a' }, { kind: 'thread', ref: 'thread' }, 'junk'], gaps: ['a', '', 3], edits_count: -1 });
  assert.deepEqual(s.sources, [{ kind: 'thread', ref: 'thread' }]);
  assert.deepEqual(s.gaps, ['a']);
  assert.equal(s.edits_count, 0);
});

test('only open and attention tickets get a suggestion card', () => {
  for (const s of ['open', 'attention']) assert.equal(suggestionEligible(s), true);
  for (const s of ['review', 'waiting', 'resolved', 'ignored', 'skipped']) {
    assert.equal(suggestionEligible(s), false);
    assert.equal(suggestionView(sug(), s, false), 'hidden');
  }
});

test('the card state: preparing, ready, failed, dismissed, limit, hidden', () => {
  assert.equal(suggestionView(null, 'open', true), 'working');
  assert.equal(suggestionView(null, 'open', false), 'hidden');
  assert.equal(suggestionView(sug({ state: 'working', text: '' }), 'open', false), 'working');
  assert.equal(suggestionView(sug({ state: 'none', busy: true, text: '' }), 'open', false), 'working');
  assert.equal(suggestionView(sug(), 'attention', false), 'ready');
  assert.equal(suggestionView(sug({ text: '  ' }), 'open', false), 'hidden');
  assert.equal(suggestionView(sug({ state: 'failed', text: '' }), 'open', false), 'failed');
  assert.equal(suggestionView(sug({ state: 'dismissed' }), 'open', false), 'dismissed');
  assert.equal(suggestionView(sug({ state: 'none', reason: 'limit', text: '' }), 'open', false), 'limit');
  for (const reason of ['off', 'not_eligible']) assert.equal(suggestionView(sug({ state: 'none', reason, text: '' }), 'open', false), 'hidden');
});

test('polling: read while preparing, ask again when busy, stop when done or after 90 seconds', () => {
  assert.equal(suggestionPollAction(sug({ state: 'working' }), 0), 'get');
  assert.equal(suggestionPollAction(null, 0), 'get');
  assert.equal(suggestionPollAction(sug({ state: 'none', busy: true }), 4000), 'post');
  for (const state of ['ready', 'failed', 'dismissed', 'none']) assert.equal(suggestionPollAction(sug({ state }), 1000), 'stop');
  assert.equal(suggestionPollAction(sug({ state: 'working' }), SUGGEST_POLL_MAX_MS - 1), 'get');
  assert.equal(suggestionPollAction(sug({ state: 'working' }), SUGGEST_POLL_MAX_MS), 'stop');
});

test('the sources and gaps lines', () => {
  const sources = [{ kind: 'knowledge', ref: 'Refunds' }, { kind: 'knowledge', ref: 'Shipping' }, { kind: 'reference', ref: 'acme/docs docs/x.md' }, { kind: 'reference', ref: 'acme/docs docs/x.md' }, { kind: 'thread', ref: 'thread' }];
  assert.equal(sourcesLine(sources), 'Based on: saved answer, docs/x.md in acme/docs, the thread');
  assert.equal(sourcesLine([]), null);
  assert.equal(sourcesLine([{ kind: 'reference', ref: 'a/1 p1' }, { kind: 'reference', ref: 'a/2 p2' }, { kind: 'reference', ref: 'a/3 p3' }, { kind: 'reference', ref: 'a/4 p4' }]), 'Based on: p1 in a/1, p2 in a/2, p3 in a/3, 1 more');
  assert.equal(gapsLine(['refund window not found.', ' no reference source chosen ']), 'Could not find: refund window not found; no reference source chosen');
  assert.equal(gapsLine([]), null);
});

test('long text folds; the save message carries the exact text and a too-long one is refused', () => {
  assert.equal(suggestionFolded('short'), false);
  assert.equal(suggestionFolded('x'.repeat(400)), true);
  assert.equal(suggestionFolded('a\nb\nc\nd\ne\nf'), true);
  assert.equal(saveDraftMessage('  Hello Ada  '), `${SAVE_DRAFT_MESSAGE}.\n\nReply text:\nHello Ada`);
  assert.equal(saveDraftMessage(''), null);
  assert.equal(saveDraftMessage('x'.repeat(SUGGEST_SAVE_MAX + 1)), null);
  assert.ok(withContext(saveDraftMessage('x'.repeat(SUGGEST_SAVE_MAX)), { id: 158, subject: 'y'.repeat(200) }, 'me@example.com').length <= 4000);
});

const evt = (type, data, turn = 5) => ({ type, turn_id: turn, data });
const requested = (id, tool = 'mcp__memory__support_ticket_draft_reply', input = { ticket_id: 158, body: 'Hi Ada' }, turn = 5) => evt('approval.requested', { approval_id: id, tool, kind: 'other', summary: '', input }, turn);

test('a pending approval is a request with no later answer, and ends with its turn', () => {
  assert.equal(pendingApprovalOf([]), null);
  assert.equal(pendingApprovalOf([evt('turn.started', {})]), null);
  const a = pendingApprovalOf([evt('turn.started', {}), requested('a1')]);
  assert.equal(a.approvalId, 'a1');
  assert.equal(pendingApprovalOf([requested('a1'), evt('approval.resolved', { approval_id: 'a1', status: 'allowed' })]), null);
  assert.equal(pendingApprovalOf([requested('a1'), requested('a2'), evt('approval.resolved', { approval_id: 'a2', status: 'denied' })]).approvalId, 'a1');
  assert.equal(pendingApprovalOf([requested('a1'), evt('turn.cancelled', {})]), null);
  assert.equal(pendingApprovalOf([requested('a1', undefined, undefined, 5), evt('turn.completed', {}, 4)]).approvalId, 'a1');
  assert.equal(pendingApprovalOf([evt('approval.requested', { tool: 'x' })]), null);
});

test('the approval in plain words, with the draft text previewed', () => {
  assert.equal(approvalTitle({ tool: 'mcp__memory__support_ticket_draft_reply', summary: '', input: { ticket_id: 158 } }), 'Save a Gmail draft on ticket #158');
  assert.equal(approvalTitle({ tool: 'mcp__memory__support_ticket_draft_reply', summary: '', input: {} }), 'Save a Gmail draft');
  assert.equal(approvalTitle({ tool: 'mcp__composio__github_get_file', summary: '', input: { owner: 'acme', repo: 'docs', path: 'help/refunds.md' } }), 'Read help/refunds.md in acme/docs');
  assert.equal(approvalTitle({ tool: 'mcp__composio__github_list_commits', summary: '', input: { owner: 'acme', repo: 'docs' } }), 'Read from acme/docs');
  assert.equal(approvalTitle({ tool: 'Bash', summary: 'Run ls', input: {} }), 'Run ls');
  assert.equal(approvalTitle({ tool: 'mcp__memory__support_ticket_update', summary: '', input: {} }), 'Allow support ticket update');
  const long = 'w'.repeat(APPROVAL_PREVIEW_CHARS + 50);
  const t = { tool: 'mcp__memory__support_ticket_draft_reply', input: { body: long } };
  assert.equal(approvalPreview(t, false).folded, true);
  assert.ok(approvalPreview(t, false).text.length <= APPROVAL_PREVIEW_CHARS + 1 && approvalPreview(t, false).text.endsWith('…'));
  assert.equal(approvalPreview(t, true).text, long);
  assert.deepEqual(approvalPreview({ tool: 'mcp__memory__support_ticket_draft_reply', input: { body: 'short' } }, false), { text: 'short', folded: false });
  assert.equal(approvalPreview({ tool: 'mcp__composio__github_get_file', input: { body: 'x' } }, false), null);
});

test('the status line says waiting for your approval instead of working', () => {
  const pending = pendingApprovalOf([requested('a1')]);
  assert.equal(boxStatusLine(true, pending), WAITING_FOR_APPROVAL);
  assert.equal(boxStatusLine(false, pending), WAITING_FOR_APPROVAL);
  assert.equal(boxStatusLine(true, null), 'The agent is working…');
  assert.equal(boxStatusLine(false, null), null);
});

test('the settings carry the suggested reply mode and cap', () => {
  const base = { filter: '', ignored_senders: [] };
  assert.deepEqual([parseTicketSettings(base).suggest_replies, parseTicketSettings(base).suggest_cap, parseTicketSettings(base).suggest_used], ['on_sort', 100, 0]);
  const s = parseTicketSettings({ ...base, suggest_replies: 'off', suggest_cap: 5, suggest_used: 2 });
  assert.deepEqual([s.suggest_replies, s.suggest_cap, s.suggest_used], ['off', 5, 2]);
  assert.equal(parseTicketSettings({ ...base, suggest_replies: 'x', suggest_cap: 500 }).suggest_replies, 'on_sort');
});

// -- one conversation per ticket ----------------------------------------------------------------------------------------------

test('the box follows the open ticket\'s own conversation, or the queue conversation when none is open', () => {
  const list = [{ ticket_id: 156, thread_id: 41, closed: false }, { ticket_id: 7, thread_id: 12, closed: true }];
  assert.equal(boxThreadFor(156, list, 5), 41);
  assert.equal(boxThreadFor(7, list, 5), 12);      // a closed one is still readable
  assert.equal(boxThreadFor(99, list, 5), null);   // no conversation yet: the first message creates it, never the queue's
  assert.equal(boxThreadFor(null, list, 5), 5);
  assert.equal(boxThreadFor(null, list, null), null);
});

test('a new conversation replaces the ticket\'s old one in the list', () => {
  const list = [{ ticket_id: 156, thread_id: 41, closed: true }, { ticket_id: 7, thread_id: 12, closed: false }];
  assert.deepEqual(withConversation(list, 156, 50), [{ ticket_id: 7, thread_id: 12, closed: false }, { ticket_id: 156, thread_id: 50, closed: false }]);
  assert.equal(boxThreadFor(156, withConversation(list, 156, 50), null), 50);
  assert.deepEqual(withConversation([], 3, 9), [{ ticket_id: 3, thread_id: 9, closed: false }]);
});

test('the conversations from the server are read defensively', () => {
  assert.deepEqual(parseConversations(undefined), []);
  assert.deepEqual(parseConversations([{ ticket_id: 1, thread_id: 2 }, { ticket_id: 0, thread_id: 2 }, { ticket_id: 1, thread_id: 'x' }, null, { ticket_id: 3, thread_id: 4, closed: true }]),
    [{ ticket_id: 1, thread_id: 2, closed: false }, { ticket_id: 3, thread_id: 4, closed: true }]);
  const base = { filter: '', ignored_senders: [] };
  assert.deepEqual(parseTicketSettings({ ...base, ticket_conversations: [{ ticket_id: 1, thread_id: 2, closed: false }], open_conversations: 1 }).ticket_conversations, [{ ticket_id: 1, thread_id: 2, closed: false }]);
  assert.equal(parseTicketSettings({ ...base, open_conversations: -3 }).open_conversations, 0);
});

test('the muted line and the open-conversations count', () => {
  assert.equal(ownConversationLine(false, false), null);
  assert.equal(ownConversationLine(true, true), 'This ticket has its own conversation.');
  assert.match(ownConversationLine(true, false), /first message starts/);
  assert.equal(openConversationsText(0), 'No ticket has an open conversation.');
  assert.equal(openConversationsText(1), '1 ticket has an open conversation.');
  assert.equal(openConversationsText(3), '3 tickets have an open conversation.');
});

test('knowledge sources: what is connected, and why Suggest again started nothing', () => {
  assert.deepEqual(parseNames(['a/b', '', 3, null]), ['a/b']);
  assert.equal(savedAnswersText(0), 'No saved answers are shared with this agent.');
  assert.equal(savedAnswersText(1), 'This agent can read 1 saved answer.');
  assert.equal(connectedLine(3, []), 'Connected now: 3 saved answers, no GitHub repository.');
  assert.equal(connectedLine(1, [{ kind: 'github', repo: 'a/b', path: 'docs', label: null }, { kind: 'github', repo: 'a/b', path: null, label: null }]), 'Connected now: 1 saved answer, a/b.');
  assert.equal(connectedLine(null, []), null);
  const base = { state: 'ready', reason: null, busy: false };
  assert.equal(suggestAgainProblem({ ...base, state: 'working' }), null);
  assert.match(suggestAgainProblem({ ...base, reason: 'limit' }), /limit/);
  assert.equal(suggestAgainProblem({ ...base, busy: true }), null);   // it waits its turn instead
  assert.match(suggestAgainProblem(null), /could not be started/);
});

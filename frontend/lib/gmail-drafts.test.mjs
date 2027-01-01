import assert from 'node:assert/strict';
import { test } from 'node:test';
import { settingContinueText, parseSettingRequest } from './app-connection.ts';
import {
  DRAFTS_ALLOW, DRAFTS_DECLINE, DRAFTS_OFFER, DRAFTS_OTHER_NOTE, draftsDoneText, draftsOfferTitle, draftsRequestOf,
} from './gmail-drafts.ts';
import {
  ALLOW_DRAFTS_CHIP, AUTO_DRAFT_LABEL, autoDraftText, chipMessage, draftsAllowed, examplePrompts, gmailLevel, parseTicketSettings,
} from './support-tickets.ts';
import { applyEvent, emptyTranscript } from './transcript.ts';

const request = { request_id: 'setting-11-gmail_drafts', setting: 'gmail_drafts', state: 'pending', reason: 'To save your reply.', agent_id: 4, agent_name: 'Customer support' };
const event = (data) => ({ thread_id: 1, seq: 1, type: 'setting.requested', turn_id: 11, data, ts: '2026-01-01T00:00:00+00:00' });

test('the card states plainly what it allows and has the two buttons', () => {
  assert.equal(draftsOfferTitle('Customer support'), 'Customer support wants to save reply drafts in Gmail.');
  assert.equal(draftsOfferTitle('  '), 'This agent wants to save reply drafts in Gmail.');
  assert.equal(DRAFTS_OFFER, 'It can create drafts only: it never sends mail and never changes, labels, archives or deletes anything.');
  assert.match(DRAFTS_OTHER_NOTE, /still needs your approval/);
  assert.deepEqual([DRAFTS_ALLOW, DRAFTS_DECLINE], ['Allow drafts', 'Not now']);
  assert.equal(draftsDoneText(false), 'Drafts are allowed.');
  assert.match(draftsDoneText(true), /asked to continue/);
});

test('the gmail_drafts request parses, becomes the same transcript item as other setting requests and continues with its own message', () => {
  assert.equal(parseSettingRequest(request).setting, 'gmail_drafts');
  assert.equal(parseSettingRequest({ ...request, setting: 'approval_mode' }), null);
  const item = applyEvent(emptyTranscript(), event(request)).items.find((i) => i.kind === 'setting_request');
  assert.deepEqual([item.setting, item.requestId, item.agentId, item.agentName], ['gmail_drafts', 'setting-11-gmail_drafts', 4, 'Customer support']);
  assert.match(settingContinueText('gmail_drafts'), /allowed Gmail drafts/);
  assert.match(settingContinueText('history_learning'), /past replies/);
});

test('the chat box finds the request in the stored events and ignores everything else', () => {
  assert.deepEqual(draftsRequestOf(event(request)), { requestId: 'setting-11-gmail_drafts', agentId: 4, agentName: 'Customer support', reason: 'To save your reply.' });
  assert.equal(draftsRequestOf(event({ ...request, setting: 'history_learning' })), null);
  assert.equal(draftsRequestOf({ type: 'text.delta', data: request }), null);
});

test('the Draft a reply chip asks first when the agent may only read Gmail', () => {
  assert.equal(gmailLevel({ gmail: 'read' }), 'read');
  assert.equal(gmailLevel({ github: 'read' }), null);
  assert.equal(gmailLevel(null), null);
  assert.equal(draftsAllowed('read'), false);
  assert.equal(draftsAllowed('labels'), false);
  assert.equal(draftsAllowed('write'), true);
  assert.equal(draftsAllowed(null), true);
  assert.ok(examplePrompts(true, false).includes(ALLOW_DRAFTS_CHIP) && !examplePrompts(true, false).includes('Draft a reply'));
  assert.ok(examplePrompts(true, true).includes('Draft a reply') && !examplePrompts(true).includes(ALLOW_DRAFTS_CHIP));
  assert.equal(ALLOW_DRAFTS_CHIP, 'Allow drafts, then draft a reply');
  assert.equal(chipMessage(ALLOW_DRAFTS_CHIP), 'Draft a reply');
  assert.equal(chipMessage('Skip this one'), 'Skip this one');
  assert.deepEqual(examplePrompts(false, false), examplePrompts(false, true));
});

test('automatic drafts are off by default and the switch text is the owner-approved text', () => {
  const base = { filter: '', ignored_senders: [] };
  assert.equal(parseTicketSettings(base).auto_draft, false);
  assert.equal(parseTicketSettings(base).auto_draft_cap, 10);
  const on = parseTicketSettings({ ...base, auto_draft: true, auto_draft_cap: 3, auto_draft_used: 2 });
  assert.deepEqual([on.auto_draft, on.auto_draft_cap, on.auto_draft_used], [true, 3, 2]);
  assert.equal(parseTicketSettings({ ...base, auto_draft: 'yes', auto_draft_cap: 9999 }).auto_draft, false);
  assert.equal(AUTO_DRAFT_LABEL, 'Save a draft reply when a new ticket closely matches a saved answer. Drafts only, never sent. Uses your engine.');
  assert.equal(autoDraftText({ auto_draft: false, auto_draft_cap: 10, auto_draft_used: 0 }, 'write'), 'Automatic drafts are off.');
  assert.match(autoDraftText(on, 'read'), /may only read Gmail/);
  assert.match(autoDraftText(on, 'write'), /2 of 3 saved today\. Nothing is sent/);
});

test('a MuAPI request carries what it needs and the tools to allow', () => {
  const parsed = parseSettingRequest({ request_id: 'setting-1-muapi', setting: 'muapi', needs: ['media', 4], tools: ['muapi_media_search'], agent_id: 3 });
  assert.deepEqual([parsed.needs, parsed.tools, parsed.agentId], [['media'], ['muapi_media_search'], 3]);
  assert.equal(settingContinueText('muapi'), 'I connected MuAPI and allowed you to use it. Please continue.');
  assert.equal(parseSettingRequest({ request_id: 'r', setting: 'gmail_drafts' }).tools, undefined);
});

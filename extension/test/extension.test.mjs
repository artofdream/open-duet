import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CONTRACT_VERSION,
  decodeSharingEnabled,
  looksLikeOAuthConsentUrl,
  nextReconnectDelayMs,
  normalizePresenceTabs,
  sanitizePresenceUrl,
} from "../src/chrome/messages.ts";
import { normalizeServerUrl, serverPermissionPattern } from "../src/chrome/server.ts";

test("contract version matches backend chrome-v1", () => {
  assert.equal(CONTRACT_VERSION, "chrome-v1");
});

test("sharing defaults OFF when storage value is missing (Decision D2 / Rule A1)", () => {
  assert.equal(decodeSharingEnabled(undefined), false);
  assert.equal(decodeSharingEnabled(null), false);
  assert.equal(decodeSharingEnabled(false), false);
  assert.equal(decodeSharingEnabled(true), true);
});

test("presence sanitizes http(s) URLs, strips query/fragment/userinfo, and rejects non-http schemes (Rule A2)", () => {
  assert.equal(sanitizePresenceUrl("https://user:pw@x.test/p?token=1#frag"), "https://x.test/p");
  assert.equal(sanitizePresenceUrl("http://localhost:3000/chat?a=1"), "http://localhost:3000/chat");
  assert.equal(sanitizePresenceUrl("chrome://settings"), null);
  assert.equal(sanitizePresenceUrl("file:///etc/passwd"), null);
  assert.equal(sanitizePresenceUrl("javascript:alert(1)"), null);
});

test("normalizePresenceTabs caps at 50 and puts active tab first", () => {
  const input = Array.from({ length: 55 }, (_, idx) => ({
    id: idx + 1,
    url: `https://example.com/${idx}?s=${idx}`,
    title: `Tab ${idx}`,
    active: idx === 5,
  }));
  const cleaned = normalizePresenceTabs(input);
  assert.equal(cleaned.length, 50);
  assert.equal(cleaned[0].id, 6);
  assert.equal(cleaned[0].url, "https://example.com/5");
});

test("OAuth consent detector flags authorize URLs with client_id (Rule A8)", () => {
  assert.equal(looksLikeOAuthConsentUrl("https://accounts.example.com/oauth/authorize?client_id=123"), true);
  assert.equal(looksLikeOAuthConsentUrl("https://example.com/home"), false);
});

test("reconnect backoff stays bounded with jitter", () => {
  assert.equal(nextReconnectDelayMs(0, 0), 1000);
  assert.equal(nextReconnectDelayMs(10, 0), 30000);
});

test("server URL validation and optional host permission scope", () => {
  const url = normalizeServerUrl("https://agents.example.com:8443/base/");
  assert.equal(url.toString(), "https://agents.example.com:8443/base");
  assert.equal(serverPermissionPattern(url), "https://agents.example.com/*");
  assert.throws(() => normalizeServerUrl("javascript:alert(1)"), /HTTP or HTTPS/);
  assert.throws(() => normalizeServerUrl("https://user:secret@example.com"), /username and password/);
  assert.throws(() => normalizeServerUrl("https://example.com/?token=secret"), /query string/);
});

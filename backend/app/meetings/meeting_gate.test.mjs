import test from "node:test";
import assert from "node:assert/strict";
import { callEnded, confirmDisclosureBeforeCapture, isActuallyAdmitted, muteBeforeJoin } from "./meeting_gate.mjs";

function fakePage({ waitingForHost = false, leaveVisible = false } = {}) {
  return {
    getByText() {
      return { first: () => ({ isVisible: async () => waitingForHost }) };
    },
    getByRole() {
      return { first: () => ({ isVisible: async () => leaveVisible }) };
    },
  };
}

test("host-wait lobby is not treated as admission even when Leave call is visible", async () => {
  assert.equal(await isActuallyAdmitted(fakePage({ waitingForHost: true, leaveVisible: true })), false);
});

test("Leave call confirms admission after the host-wait lobby is gone", async () => {
  assert.equal(await isActuallyAdmitted(fakePage({ leaveVisible: true })), true);
});

test("failed disclosure verification never starts transcription", async () => {
  const events = [];
  await assert.rejects(
    confirmDisclosureBeforeCapture({
      postAndVerify: async () => { throw new Error("Chat isn't available"); },
      onConfirmed: () => events.push("notice"),
      startCapture: async () => events.push("capture"),
    }),
    /Chat isn't available/,
  );
  assert.deepEqual(events, []);
});

test("local audio capture starts only after the disclosure is verified", async () => {
  const events = [];
  await confirmDisclosureBeforeCapture({
    postAndVerify: async () => events.push("verified"),
    onConfirmed: () => events.push("notice"),
    startCapture: async () => events.push("local microphone capture"),
  });
  assert.deepEqual(events, ["verified", "notice", "local microphone capture"]);
});

test("only active devices are muted at join, and unmute remains available", async () => {
  const controls = ["Turn off microphone (Ctrl + D)", "Turn on camera"];
  const clicks = [];
  const page = {
    getByRole(role, { name }) {
      const index = controls.findIndex((label) => name.test(label));
      return {
        filter() { return this; },
        first() { return this; },
        isVisible: async () => index !== -1,
        click: async () => { clicks.push(index); controls[index] = "Turn on microphone"; },
        waitFor: async () => assert.equal(name.test(controls[index]), false),
      };
    },
  };
  await muteBeforeJoin(page);
  await muteBeforeJoin(page);
  assert.deepEqual(clicks, [0]);
  assert.deepEqual(controls, ["Turn on microphone", "Turn on camera"]);
});

test("temporary hidden controls do not end a call, but exit, navigation and closed tabs do", async () => {
  const url = new URL("https://meet.google.com/abc-defg-hij");
  let ended = false;
  const page = {
    isClosed: () => false,
    url: () => url.href + "?authuser=0",
    getByRole: (_, { name }) => ({ first: () => ({ isVisible: async () => ended && name.test("You left the meeting") }) }),
  };
  assert.equal(await callEnded(page, url), false);
  ended = true;
  assert.equal(await callEnded(page, url), true);
  ended = false;
  page.url = () => "https://meet.google.com/home";
  assert.equal(await callEnded(page, url), true);
  assert.equal(await callEnded({ isClosed: () => true }, url), true);
});

// One Chromium context per meeting. Only normalized audio and chat events go to the parent.
import { chromium } from "playwright";
import { createInterface } from "node:readline";
import { registerAudio } from "./meeting_audio.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { confirmDisclosureBeforeCapture, isActuallyAdmitted, muteBeforeJoin, callEnded } from "./meeting_gate.mjs";

const emit = (event) => process.stdout.write(JSON.stringify(event) + "\n");
const input = createInterface({ input: process.stdin });
const commands = input[Symbol.asyncIterator]();
let stopping = false;
let page;
const replies = [];
const leave = () => page?.getByRole("button", { name: /^(leave call|hang up)$/i }).first();

async function visible(locator) {
  try {
    return await locator.first().isVisible();
  } catch {
    return false;
  }
}

async function join({ url, name, urlOrigin, interactive }) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  const guest = page.getByRole("button", { name: "Continue as guest" }).filter({ visible: true }).first();
  const nameBox = page.getByRole("textbox", { name: /your name|enter.*name/i })
    .or(page.getByPlaceholder(/your name/i))
    .filter({ visible: true }).first();
  const ask = page.getByRole("button", { name: /^(ask to join|join now|join)$/i })
    .filter({ visible: true }).first();
  const rejection = page.getByText(/you can't join this (?:video )?(?:call|meeting)|access to this meeting is restricted/i);
  const signIn = page.getByRole("button", { name: /sign in/i }).first();
  const deadline = Date.now() + 10 * 60_000;
  let submitted = false;
  let authenticationRequested = false;
  while (!stopping && Date.now() < deadline) {
    if (page.isClosed()) throw new Error("The meeting browser closed before the assistant could join.");
    const currentUrl = new URL(page.url());
    const onGoogleLogin = currentUrl.hostname === "accounts.google.com" || currentUrl.hostname === "consent.google.com";
    const joinControlsVisible = await visible(guest) || await visible(nameBox) || await visible(ask);
    const loginPrompt = onGoogleLogin || (currentUrl.origin === urlOrigin && !joinControlsVisible && await visible(signIn));
    if (loginPrompt) {
      if (!interactive) throw new Error("Sign in to Google in the agent's Browser workspace, then retry the meeting.");
      if (!authenticationRequested) {
        authenticationRequested = true;
        emit({ type: "state", state: "authenticating" });
      }
      await delay(500);
      continue;
    }
    if (authenticationRequested) {
      authenticationRequested = false;
      emit({ type: "state", state: "joining" });
    }
    if (await visible(rejection)) {
      throw new Error("Google Meet rejected this signed-in account. Invite that account to the meeting or allow it to join.");
    }
    if (await visible(guest)) await guest.click({ timeout: 3000 });
    if (await visible(ask)) {
      if (await visible(nameBox)) await nameBox.fill(name, { timeout: 5000 });
      await muteBeforeJoin(page);
      if (stopping) return false;
      await ask.click({ timeout: 5000 });
      submitted = true;
      break;
    }
    await delay(400);
  }
  if (stopping) return false;
  if (!submitted) {
    if (authenticationRequested) throw new Error("Google sign-in was not completed in the meeting browser.");
    throw new Error("Google Meet did not offer a join option for this account. Check the meeting access settings.");
  }
  emit({ type: "state", state: "waiting" });
  const lobbyEnd = Date.now() + 15 * 60_000;
  const declined = page.getByText(/denied your request|nobody responded/i);
  while (!stopping && Date.now() < lobbyEnd) {
    if (page.isClosed()) throw new Error("The meeting browser closed before Meet admitted the assistant.");
    if (await visible(rejection)) throw new Error("Google Meet rejected this signed-in account. Invite that account to the meeting or allow it to join.");
    if (await visible(declined)) throw new Error("Google Meet declined the request to join.");
    if (await isActuallyAdmitted(page)) return true;
    await delay(750);
  }
  if (stopping) return false;
  throw new Error("The host did not admit the assistant within 15 minutes.");
}

const messages = () => page.locator("[data-message-id]");
async function sendChat(text) {
  const composer = page.locator("textarea[aria-label='Send a message'], textarea[placeholder='Send a message']");
  if (!await visible(composer)) {
    await page.locator("button[data-panel-id='2']").or(page.getByRole("button", { name: /chat with everyone/i }))
      .first().click({ timeout: 8000 });
  }
  const before = await messages().evaluateAll((rows) => rows.map((row) => row.getAttribute("data-message-id")));
  await composer.first().fill(text, { timeout: 8000 });
  await page.getByRole("button", { name: "Send a message", exact: true }).first().click({ timeout: 8000 });
  await page.waitForFunction(({ text, before }) => [...document.querySelectorAll("[data-message-id]")].some((row) =>
    !before.includes(row.getAttribute("data-message-id")) &&
    (row.querySelector('[jsname="dTKtvb"]') ?? row).textContent.trim() === text),
  { text, before }, { timeout: 10000 });
}

async function run(config) {
  const url = new URL(config.url);
  if (url.origin !== "https://meet.google.com" || !/^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(url.pathname)) {
    throw new Error("The worker requires a Google Meet link.");
  }
  const port = Number(config.cdp_port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("The agent's authenticated browser is not available.");
  }
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  if (!context) {
    await browser.close();
    throw new Error("The agent's authenticated browser has no active profile.");
  }
  let captureEnabled = false;
  let audioAck;
  let finishing = false;
  function finishCapture() {
    // Let the last buffered segment reach stdout and close the tab immediately.
    // The parent can finish transcribing after this worker has exited.
    finishing = true;
    audioAck?.resolve();
    audioAck = undefined;
  }
  try {
    page = await context.newPage();
    page.on("close", finishCapture);
    await page.addInitScript(registerAudio);
    const urlOrigin = new URL(config.url).origin;
    await page.route("**/*", (route) => {
      const request = route.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        const target = new URL(request.url());
        const authOrigin = target.hostname === "accounts.google.com" || target.hostname === "consent.google.com";
        if (target.origin !== url.origin && !authOrigin) return route.abort();
      }
      return route.continue();
    });
    let sequence = 0;
    await page.exposeFunction("openDotsAudio", (samples) => {
      if (!captureEnabled || !Array.isArray(samples) || samples.length > 262144 || !samples.length) return;
      const pcm = Buffer.alloc(samples.length * 2);
      samples.forEach((sample, i) => pcm.writeInt16LE(sample, i * 2));
      const id = ++sequence;
      emit({ type: "audio", id, pcm: pcm.toString("base64") });
      if (finishing) return;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          audioAck = undefined;
          reject(new Error("Audio transcription timed out."));
        }, 20000);
        audioAck = { id, resolve() { clearTimeout(timer); resolve(); } };
      });
    });
    const listener = (async () => {
      for await (const line of commands) {
        const command = JSON.parse(line);
        if (command.action === "leave") {
          stopping = true;
          finishCapture();
        }
        if (command.action === "reply" && replies.length < 10) replies.push(command.text);
        if (command.action === "audio_ack" && audioAck?.id === command.id) {
          audioAck.resolve();
          audioAck = undefined;
        }
      }
      stopping = true;
      finishCapture();
    })();
    listener.catch(() => { stopping = true; });
    if (!await join({ ...config, urlOrigin }) || stopping) return;
    await confirmDisclosureBeforeCapture({
      postAndVerify: async () => {
        try {
          await sendChat(config.disclosure);
        } catch {
          throw new Error("The assistant could not confirm its transcription notice in meeting chat.");
        }
      },
      onConfirmed: () => emit({ type: "notice" }),
      startCapture: async () => {
        if (!stopping) await page.evaluate(() => window.openDotsStartAudio());
      },
    });
    if (stopping) return;
    emit({ type: "state", state: "live" });
    captureEnabled = true;

    const seen = new Set(await messages().evaluateAll((rows) => rows.map((row) => row.getAttribute("data-message-id"))));
    const own = new Set([config.disclosure]);
    let lastInCall = Date.now();
    const end = Date.now() + 120 * 60_000;
    while (!stopping && Date.now() < end) {
      if (await callEnded(page, url)) break;
      if (await visible(leave())) lastInCall = Date.now();
      if (Date.now() - lastInCall > 30000) throw new Error("The assistant lost the Google Meet call controls.");
      const fault = await page.evaluate(() => window.openDotsAudioFault?.());
      if (fault) throw new Error("The assistant could not continue sending audio for transcription.");
      for (const message of await messages().evaluateAll((rows) => rows.slice(-100).map((row) => ({
        id: row.getAttribute("data-message-id"),
        text: (row.querySelector('[jsname="dTKtvb"]') ?? row).textContent.trim().slice(0, 2000),
        sender: row.closest(".Ss4fHf")?.querySelector(".poVWob")?.textContent.trim().slice(0, 160),
      })))) {
        if (seen.has(message.id)) continue;
        seen.add(message.id);
        if (message.text && message.sender !== "You" && !own.has(message.text)) {
          emit({ type: "chat", text: message.text, speaker: message.sender || "Participant" });
        }
      }
      const reply = replies.shift();
      if (reply && !stopping) {
        own.add(reply);
        try {
          await sendChat(reply);
        } catch {
          emit({ type: "reply_failed" });
        }
      }
      await delay(750);
    }
    emit({ type: "finishing" });
    finishCapture();
    if (!page.isClosed()) await page.evaluate(() => window.openDotsStopAudio?.()).catch(() => {});
    captureEnabled = false;
  } catch (error) {
    if (!page?.isClosed() || !captureEnabled) throw error;
  } finally {
    finishCapture();
    captureEnabled = false;
    if (page && !page.isClosed() && await visible(leave()).catch(() => false)) {
      await leave().click({ timeout: 2500 }).catch(() => {});
    }
    if (page && !page.isClosed()) await page.close().catch(() => {});
    await browser.close();
  }
}

try {
  const first = await commands.next();
  if (!first.done) {
    await run(JSON.parse(first.value));
    emit({ type: "complete" });
  }
} catch (error) {
  emit({ type: "failed", detail: String(error?.message || error).split("\n")[0].slice(0, 300) });
  process.exitCode = 1;
} finally {
  input.close();
  process.stdin.destroy();
}

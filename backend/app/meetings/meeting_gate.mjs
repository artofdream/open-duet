async function visible(locator) {
  try {
    return await locator.first().isVisible();
  } catch {
    return false;
  }
}

// Meet can expose a Leave call control while the account is still in the
// admission lobby. The explicit host-wait message must take precedence over
// that control; chat and transcription are unavailable until the lobby ends.
export async function isActuallyAdmitted(page) {
  const waitingForHost = page.getByText(/please wait until a meeting host brings you into the call/i);
  if (await visible(waitingForHost)) return false;
  const leave = page.getByRole("button", { name: /^(leave call|hang up)$/i });
  return visible(leave);
}

// Meet can hide its toolbar briefly, even in an active call. Prefer a positive
// end signal so a quiet room or a transient UI change doesn't hang up the call.
export async function callEnded(page, url) {
  if (page.isClosed()) return true;
  const current = new URL(page.url());
  if (current.origin !== url.origin || current.pathname !== url.pathname) return true;
  return visible(page.getByRole("heading", {
    name: /^(?:you left the meeting|you've left the meeting|the meeting has ended|you've been removed from the meeting)/i,
  }));
}

export async function muteBeforeJoin(page) {
  for (const label of [/^(?:turn off (?:your )?microphone|mute microphone)/i, /^turn off (?:your )?camera/i]) {
    const toggle = page.getByRole("button", { name: label }).filter({ visible: true }).first();
    if (await toggle.isVisible()) {
      await toggle.click({ timeout: 3000 });
      await toggle.waitFor({ state: "hidden", timeout: 3000 });
    }
  }
}

// Keep capture behind successful posting and verification of the disclosure.
// A failed chat send must never emit a confirmed notice or start transcription.
export async function confirmDisclosureBeforeCapture({ postAndVerify, onConfirmed, startCapture }) {
  await postAndVerify();
  onConfirmed();
  await startCapture();
}

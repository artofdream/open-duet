const { test, expect, chromium } = require("@playwright/test");
const { launchApp } = require("../e2e/app");

// Like the saved-app checks, use a dedicated signed-in dev profile. A fresh
// profile stops at account login before the workspace is available.
test("Browser workspace keeps control, tabs and profiles inside Electron", async () => {
  const dataDir = process.env.SUPARAGENT_E2E_PROFILE;
  test.skip(!process.env.TEST_BROWSER_PANEL || !dataDir, "requires Chrome and a dedicated signed-in dev profile");
  const app = await launchApp({ dataDir, mode: "dev" });
  let browser;
  try {
    await app.page();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${app.debugPort}`);
    const page = browser.contexts()[0].pages().find((p) => p.url().startsWith("http://127.0.0.1:"));
    await page.goto(new URL("/chat/", page.url()).href);
    await exercisePanel(page);
  } finally {
    await browser?.close().catch(() => {});
    app.destroy();
  }
});

async function exercisePanel(page) {
  await page.getByRole("button", { name: /^Workspace(, Live)?$/ }).click();
  await page.getByRole("tab", { name: "Browser" }).click();
  const panel = page.locator("[data-browser-panel]");
  const button = (name) => panel.getByRole("button", { name, exact: true });
  const menu = panel.getByLabel("Browser menu");
  const tabs = panel.getByRole("tab");
  await expect(panel.getByText("Hand back", { exact: true })).toBeVisible({ timeout: 30000 });
  await button("New tab").click();
  await expect(tabs).toHaveCount(2);
  await menu.click();
  await panel.getByText("Phone (390 × 844)").click();
  await expect(panel.locator("canvas")).toHaveAttribute("width", "390");
  await menu.click();
  await button("Zoom in").click();
  await expect(panel.getByText("100%", { exact: true })).toBeHidden();
  await button("Reset zoom").click();
  await expect(panel.getByText("100%", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(button("Zoom in")).toBeHidden();
  await button("Maximize").click();
  await button("Restore panel size").click();
  await button("Fullscreen").click();
  await button("Exit fullscreen").click();
  await button("New tab").click();
  await expect(tabs).toHaveCount(3);
  await expect(panel.locator("canvas")).toHaveAttribute("width", "390");
  await panel.getByRole("button", { name: "Close New tab" }).first().click();
  await expect(tabs).toHaveCount(2);
  await menu.click();
  await panel.getByText("Reconnect view").click();
  await expect(panel.getByText("Hand back", { exact: true })).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
}

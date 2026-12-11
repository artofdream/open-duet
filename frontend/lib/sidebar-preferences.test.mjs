import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isSidebarToggleShortcut,
  parseInterfaceMode,
  parseRememberedRightPanel,
  parseSidebarDensity,
  parseSidebarViewMode,
  readInterfaceMode,
  readRememberedRightPanel,
  readSidebarDensity,
  readSidebarViewMode,
  saveInterfaceMode,
  saveRememberedRightPanel,
  saveSidebarDensity,
  saveSidebarViewMode,
  toggleCollapsedSectionList,
} from "./sidebar-preferences.ts";

test("sidebar density and view mode read/write safely", () => {
  const store = {};
  const mock = {
    getItem: (k) => store[k] ?? null,
    setItem: (k, v) => { store[k] = String(v); },
  };
  assert.equal(parseSidebarDensity("icons"), "icons");
  assert.equal(parseSidebarDensity("other"), "comfortable");
  assert.equal(parseSidebarViewMode("compact"), "compact");
  assert.equal(parseSidebarViewMode(null), "expanded");

  saveSidebarDensity("icons", mock);
  saveSidebarViewMode("compact", mock);
  assert.equal(readSidebarDensity(mock), "icons");
  assert.equal(readSidebarViewMode(mock), "compact");
  assert.deepEqual(toggleCollapsedSectionList(["a"], "b"), ["a", "b"]);
  assert.deepEqual(toggleCollapsedSectionList(["a", "b"], "a"), ["b"]);
});

test("cached snapshot readers return identical references across repeated reads", async () => {
  const { readCollapsedSections, readSectionOrder, readAgentMapPref, SIDEBAR_EXPANDED_AGENTS_KEY } = await import("./sidebar-preferences.ts");
  assert.equal(readCollapsedSections(), readCollapsedSections());
  assert.equal(readSectionOrder(), readSectionOrder());
  assert.equal(readAgentMapPref(SIDEBAR_EXPANDED_AGENTS_KEY), readAgentMapPref(SIDEBAR_EXPANDED_AGENTS_KEY));
});

test("Ctrl+B / Cmd+B triggers sidebar toggle shortcut", () => {
  assert.equal(isSidebarToggleShortcut({ key: "b", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }), true);
  assert.equal(isSidebarToggleShortcut({ key: "B", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }), true);
  assert.equal(isSidebarToggleShortcut({ key: "b", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }), false);
});

test("interface mode defaults to simple and switches cleanly", () => {
  const store = {};
  const mock = {
    getItem: (k) => store[k] ?? null,
    setItem: (k, v) => { store[k] = String(v); },
  };
  assert.equal(parseInterfaceMode(null), "simple");
  assert.equal(parseInterfaceMode("advanced"), "advanced");
  assert.equal(readInterfaceMode(mock), "simple");
  saveInterfaceMode("advanced", mock);
  assert.equal(readInterfaceMode(mock), "advanced");
});

test("remembered right panel persists and clears cleanly", () => {
  const store = {};
  const mock = {
    getItem: (k) => store[k] ?? null,
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  assert.equal(parseRememberedRightPanel("skills"), null);
  assert.equal(parseRememberedRightPanel("inbox"), "inbox");
  assert.equal(parseRememberedRightPanel("agent"), "agent");
  assert.equal(readRememberedRightPanel(mock), null);
  saveRememberedRightPanel("inbox", mock);
  assert.equal(readRememberedRightPanel(mock), "inbox");
  saveRememberedRightPanel("agent", mock);
  assert.equal(readRememberedRightPanel(mock), "agent");
  saveRememberedRightPanel(null, mock);
  assert.equal(readRememberedRightPanel(mock), null);
});

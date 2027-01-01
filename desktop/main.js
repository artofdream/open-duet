// The Suparagent desktop shell, run from a source checkout (D-012) or installed.
//
// Order of events: take the single-instance lock, show a window straight away,
// get the encryption key from the operating system's secret storage, start the
// backend and give it the launch token, and only when the backend has proved
// itself (its ready line carries an HMAC made with the token) load its address.
// The token reaches the backend over its stdin and the backend's address over
// the session's request headers; the page itself never sees it.
//
// Everything that can be tested without Electron is in src/. This file only
// connects those pieces to Electron.

const { app, BrowserWindow, WebContentsView, Menu, Tray, desktopCapturer, dialog, nativeImage, safeStorage, session, ipcMain, shell, systemPreferences, clipboard, Notification, net, screen, powerSaveBlocker, powerMonitor, globalShortcut } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const { layout, packagedLayout } = require("./src/paths");
const { choosePasswordStore } = require("./src/password-store");
const { createKeyStore, KeyStoreError } = require("./src/keystore");
const { startBackend, backendEnvironment, newToken } = require("./src/backend");
const { attachTokenTo, lockDown, sameOrigin } = require("./src/origin");
const { registerPointAndAsk } = require("./src/point-and-ask");
const { registerExternalLinks } = require("./src/external-links");
const { SCHEME: DEEP_LINK_SCHEME, deepLinkFromArgv, createDeepLinkHandler } = require("./src/deep-link");
const { registerPathPicker } = require("./src/path-picker");
const { createAppWindows } = require("./src/app-windows");
const { createLauncher } = require("./src/app-install/launchers");
const { createInstaller } = require("./src/app-install/installer");
const { registerAppInstall } = require("./src/app-install/ipc");
const { registerOpenExternal } = require("./src/open-external");
const { registerDesktopPermissions } = require("./src/desktop-permissions");
const { registerGoogleSignIn } = require("./src/google-sign-in");
const { registerEngineSignIn } = require("./src/engine-sign-in");
const { registerComposioLink } = require("./src/composio-link");
const { lastReason, describeFailure, describeUnexpectedExit } = require("./src/messages");
const { NativeControl, registerNativeControl, screenPreviewAllowed } = require("./src/native-control");
const { createUpdater } = require("./src/updater");
const { createAutoUpdater } = require("./src/auto-updater");
const { registerUpdates } = require("./src/updates-ipc");
const { registerApplicationMenu } = require("./src/application-menu");
const { createHostedWorkspace, createWorkspaceStore, PLAN_URL } = require("./src/hosted-workspace");
const { HEADER } = require("./src/origin");
const { registerHostedWorkspace } = require("./src/hosted-workspace-ipc");
const { createLocalProfileStore } = require("./src/local-profiles");
const { ENVIRONMENTS_FILE, createEnvironmentStore, createRemoteWorkspaceManager } = require("./src/environments");
const { registerEnvironmentsIpc } = require("./src/environments-ipc");
const { trayIconPath, installTrayLifecycle } = require("./src/tray");
const { ALWAYS_ON_FILE, createAlwaysOn, registerAlwaysOnIpc } = require("./src/always-on");

// Chromium fixes its Linux password store before the app is ready. Pick a real
// keyring on desktops it does not recognise; without this, safeStorage reports
// encryption as unavailable there even though GNOME Keyring is running.
if (!app.commandLine.hasSwitch("password-store")) {
  const passwordStore = choosePasswordStore();
  if (passwordStore) app.commandLine.appendSwitch("password-store", passwordStore);
}

const mode = process.argv.includes("--mode=dev") ? "dev" : "start";
// Running from source: use the app icon for the window and the dock. Installers carry the icon in the
// executable (build/icon.icns and build/icon.ico), and build/ is not packed, so this is a no-op there.
const iconPath = path.join(__dirname, "build", "icon.png");
const hasIcon = fs.existsSync(iconPath);
// An installed app carries its own frozen backend and page; a checkout uses its own folders.
const paths = app.isPackaged ? packagedLayout(process.resourcesPath) : layout();

// Where this launch keeps its data. `dev` has its own, so developing never touches
// the data of the app that is used for real. SUPARAGENT_DATA_DIR is a launcher
// variable (not a backend setting) for tests and for keeping a second copy apart.
function chooseUserData() {
  const given = (process.env.SUPARAGENT_DATA_DIR ?? "").trim();
  if (given) {
    if (!path.isAbsolute(given)) throw new Error("SUPARAGENT_DATA_DIR must be a full path.");
    return given;
  }
  // The folder keeps the name from before the rename to Suparagent: it holds the
  // database and the encrypted key, and the key store is tied to the app name.
  return path.join(app.getPath("appData"), mode === "dev" ? "Suparagent (dev)" : "Suparagent");
}

let window = null;
let deepLinkReady = () => {};
let backend = null;
let quitting = false;
let backendStopped = false;
let shutdown = null;
let backendOrigin = null;
let workspaceController = null; // set while the hosted workspace feature is on
let localProfiles = null;
let environmentStore = null;
let remoteManager = null;
let nativeControl = null;
let alwaysOnService = null;
let pointAndAsk = null;
let updater = null;
let tray = null;
let launchToken = null; // given to every window onto the backend, never to a page
let appWindows = null; // saved apps in their own windows; none of them is the main window

// Stops what this launch started, once: this app's own connections first (the
// backend waits for its connected clients, and idle keep-alive sockets held here
// would hold it up), then the backend. Safe to call again and again.
function stopEverything() {
  shutdown ??= (async () => {
    quitting = true;
    try {
      tray?.destroy();
    } catch {
      /* already destroyed */
    }
    tray = null;
    appWindows?.closeAll();
    alwaysOnService?.close();
    await nativeControl?.close();
    try {
      await session.defaultSession?.closeAllConnections?.();
    } catch {
      /* nothing left to close */
    }
    if (backend && !backendStopped) {
      try {
        await backend.stop();
      } finally {
        backendStopped = true;
      }
    }
  })();
  return shutdown;
}

function relaunchApp() {
  app.relaunch();
  app.exit(0);
}

// Leave once everything is stopped. `app.exit` ends the process directly: a
// second `app.quit()` after a cancelled quit is not reliable.
function leave() {
  return stopEverything().then(() => app.exit(process.exitCode ?? 0));
}

function fatal({ title, body }) {
  quitting = true;
  process.exitCode = 1;
  dialog.showErrorBox(title, body);
  return leave();
}

function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (process.platform === "darwin") app.dock?.show();
  if (!window.isVisible()) window.show();
  if (window.isMinimized()) window.restore();
  window.focus();
}

function createTray() {
  if (process.env.SUPARAGENT_DISABLE_TRAY === "1") return null;
  let created = null;
  try {
    const iconFile = trayIconPath({
      appDir: __dirname,
      resourcesPath: process.resourcesPath,
      isPackaged: app.isPackaged,
      platform: process.platform,
    });
    if (!iconFile) return null;
    const image = nativeImage.createFromPath(iconFile);
    if (image.isEmpty()) return null;
    created = new Tray(image);
    installTrayLifecycle({
      app,
      window,
      tray: created,
      Menu,
      appName: app.getName(),
      platform: process.platform,
      isQuitting: () => quitting,
      setQuitting: (value) => { quitting = value; },
    });
    return created;
  } catch {
    try {
      created?.destroy();
    } catch {
      /* nothing to clean up */
    }
    return null;
  }
}

function createWindow() {
  const created = new BrowserWindow({
    width: 1100,
    height: 800,
    minWidth: 480,
    minHeight: 480,
    title: mode === "dev" ? "Suparagent (dev)" : "Suparagent",
    backgroundColor: "#ffffff",
    ...(hasIcon ? { icon: iconPath } : {}),
    webPreferences: {
      // The sandboxed preload exposes only the validated native path picker.
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // The window keeps the app's name; the page's own <title> is for browser tabs.
  created.on("page-title-updated", (event) => event.preventDefault());
  created.loadFile(path.join(__dirname, "splash.html"));
  return created;
}

function claudePathFromEnvironment() {
  const given = (process.env.SUPARAGENT_CLAUDE_PATH ?? "").trim();
  if (given && !path.isAbsolute(given)) {
    throw new Error("SUPARAGENT_CLAUDE_PATH must be the full path of the claude executable.");
  }
  return given;
}

// Saved apps as launchers on this computer. Windows and Linux launchers run the installed executable, so they
// are only offered from an installed app; macOS launchers go through the app's bundle id.
function createAppInstaller(userData) {
  let launcher = null;
  try {
    const { execFile } = require("node:child_process");
    launcher = createLauncher({
      platform: process.platform,
      fs,
      homedir: require("node:os").homedir(),
      env: process.env,
      shell,
      exec: (file, args) => new Promise((resolve, reject) => {
        execFile(file, args, { timeout: 30_000 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
      }),
      execPath: app.isPackaged ? process.env.APPIMAGE || process.execPath : null,
      userData,
    });
  } catch {
    launcher = null;
  }
  return createInstaller({ fs, userData, launcher });
}

async function main() {
  const userData = chooseUserData();
  // Same stored identity as the data folder above; the window title says Suparagent.
  app.setName(mode === "dev" ? "Suparagent (dev)" : "Suparagent");
  app.setPath("userData", userData);

  if (process.platform === "win32") {
    app.setAppUserModelId(app.isPackaged ? "app.suparagent.desktop" : process.execPath);
  }

  if (!app.requestSingleInstanceLock()) {
    app.exit(0);
    return;
  }
  // suparagent://chat?thread=<id> opens one chat or room (BL-118). Links that arrive before the app is up wait for it.
  appWindows = createAppWindows({
    BrowserWindow,
    screen,
    fs,
    userData,
    preloadPath: path.join(__dirname, "preload.js"),
    getOrigin: () => backendOrigin,
    getToken: () => launchToken,
    iconPath: hasIcon ? iconPath : undefined,
    onWebContents: (contents, win) => registerExternalLinks(contents, {
      Menu,
      clipboard,
      openExternal: (url) => shell.openExternal(url),
      getWindow: () => win,
    }),
  });
  const deepLinks = createDeepLinkHandler({
    openAppWindow: (id) => appWindows.open(id),
    navigate: (pagePath) => (window && backendOrigin ? window.loadURL(`${backendOrigin}${pagePath}`) : undefined),
    focus: showWindow,
  });
  deepLinkReady = () => deepLinks.ready();
  try {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
  } catch {
    // Registration can fail in a sandbox or a development run; links then just do not open the app.
  }
  app.on("open-url", (event, url) => {
    event.preventDefault();
    deepLinks.open(url);
  });
  app.on("second-instance", (_event, argv) => {
    const link = deepLinkFromArgv(argv);
    if (link) deepLinks.open(link);
    showWindow();
  });
  const startupLink = deepLinkFromArgv(process.argv);
  if (startupLink) deepLinks.open(startupLink);

  await app.whenReady();
  registerApplicationMenu({
    Menu,
    appName: app.getName(),
    platform: process.platform,
    getWindow: () => window,
    getOrigin: () => backendOrigin,
    openExternal: (url) => void shell.openExternal(url),
  });
  if (hasIcon && process.platform === "darwin" && app.dock) app.dock.setIcon(iconPath);
  const nativeControlRoot = app.isPackaged ? path.join(process.resourcesPath, "native-control") : path.join(__dirname, "native-control");
  nativeControl = new NativeControl({
    root: nativeControlRoot,
    pin: require("./src/native-control-pin.json"),
    userData,
    available: fs.existsSync(path.join(nativeControlRoot, "manifest.json")),
    permissions: (prompt) => {
      if (process.platform === "darwin") {
        return systemPreferences.isTrustedAccessibilityClient(prompt) && systemPreferences.getMediaAccessStatus("screen") === "granted";
      }
      if (process.platform === "win32") return true;
      if (process.platform === "linux") {
        // No Linux driver pin is committed, so native control stays off there until one is (see native-control.js pinned()).
        if (!nativeControl?.pinned()) return false;
        const sessionType = String(process.env.XDG_SESSION_TYPE || "").toLowerCase();
        return sessionType === "" || sessionType === "x11" || Boolean(process.env.DISPLAY);
      }
      return false;
    },
  });
  registerNativeControl({ ipcMain, dialog, service: nativeControl, getWindow: () => window, getOrigin: () => backendOrigin });
  alwaysOnService = createAlwaysOn({
    file: path.join(userData, ALWAYS_ON_FILE),
    app,
    powerSaveBlocker,
    powerMonitor,
  });
  registerAlwaysOnIpc({ ipcMain, service: alwaysOnService, getWindow: () => window, getOrigin: () => backendOrigin });
  const nativeConnection = await nativeControl.listen();
  registerDesktopPermissions({ ipcMain, systemPreferences, requestScreenAccess: () => desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }), openExternal: url => shell.openExternal(url), getWindow: () => window, getOrigin: () => backendOrigin });
  pointAndAsk = registerPointAndAsk({ ipcMain, desktopCapturer, systemPreferences, screen, globalShortcut, getWindow: () => window, getOrigin: () => backendOrigin });
  registerPathPicker({ ipcMain, dialog, getWindow: () => window, getOrigin: () => backendOrigin });
  registerOpenExternal({ ipcMain, openExternal: (url) => shell.openExternal(url), getWindow: () => window, getOrigin: () => backendOrigin });
  registerAppInstall({ ipcMain, installer: createAppInstaller(userData), getWindow: () => window, getOrigin: () => backendOrigin });
  registerEngineSignIn({ ipcMain, openExternal: url => shell.openExternal(url), getWindow: () => window, getOrigin: () => backendOrigin });
  registerGoogleSignIn({ ipcMain, openExternal: (url) => shell.openExternal(url), getWindow: () => window, getOrigin: () => backendOrigin });
  registerHostedWorkspace({ ipcMain, getController: () => workspaceController, getWindow: () => window, getOrigin: () => backendOrigin });
  registerComposioLink({ ipcMain, openExternal: (url) => shell.openExternal(url), getWindow: () => window, getOrigin: () => backendOrigin });
  ipcMain.handle("suparagent:screen-frame", async (event) => {
    const senderUrl = event?.senderFrame?.url;
    if (!window || !backendOrigin || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || typeof senderUrl !== "string" || !sameOrigin(senderUrl, backendOrigin)) {
      throw new Error("Screen preview is only available in the Suparagent window.");
    }
    if (!screenPreviewAllowed(nativeControl)) {
      throw new Error("Enable native desktop control for an agent to preview this screen.");
    }
    if (process.platform !== "darwin" && process.platform !== "win32") return null;
    if (process.platform === "darwin" && systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      throw new Error("Allow Screen Recording for Suparagent in System Settings.");
    }
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 1280, height: 800 },
    });
    const shot = sources[0]?.thumbnail;
    return shot && !shot.isEmpty() ? shot.toDataURL() : null;
  });
  ipcMain.handle("suparagent:copy-text", (_event, text) => {
    if (typeof text === "string") {
      clipboard.writeText(text);
      return true;
    }
    return false;
  });
  ipcMain.handle("suparagent:show-notification", (_event, payload) => {
    if (!payload || typeof payload.title !== "string") return false;
    if (Notification.isSupported()) {
      const notif = new Notification({
        title: payload.title,
        body: typeof payload.body === "string" ? payload.body : "",
        silent: payload.silent === true,
        icon: hasIcon ? iconPath : undefined,
      });
      notif.on("click", () => {
        if (window && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore();
          window.show();
          window.focus();
          if (payload.thread_id != null) {
            window.webContents.send("suparagent:notification-clicked", { thread_id: payload.thread_id });
          }
        }
      });
      try {
        notif.show();
        return true;
      } catch (err) {
        console.error("desktop notification show failed:", err);
        return false;
      }
    }
    return false;
  });
  const sendUpdateState = (state) => {
    if (window && !window.isDestroyed()) window.webContents.send("suparagent:update-state", state);
  };
  // An installed build replaces itself in place (electron-updater); anything else
  // (a source checkout) falls back to the assisted download-and-open flow.
  const selfUpdating = app.isPackaged && (process.platform === "darwin" || process.platform === "win32");
  updater = selfUpdating
    ? createAutoUpdater({
        autoUpdater: require("electron-updater").autoUpdater,
        currentVersion: app.getVersion(),
        beforeInstall: stopEverything,
        // The update did not install and everything is already stopped, so start the app again.
        onInstallFailed: (message) => {
          dialog.showErrorBox("The update could not be installed", `${message}\n\nSuparagent will restart on the current version.`);
          relaunchApp();
        },
        onSlowRestart: async () => {
          const { response } = await dialog.showMessageBox({
            type: "warning",
            message: "The update is taking longer than expected",
            detail: "You can keep waiting, or restart Suparagent now and try the update again later.",
            buttons: ["Keep waiting", "Restart Suparagent"],
            defaultId: 0,
            cancelId: 0,
          });
          if (response === 1) relaunchApp();
        },
        onState: sendUpdateState,
      })
    : createUpdater({
        currentVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        cacheDir: path.join(userData, "updates"),
        downloadsDir: app.getPath("downloads"),
        openFile: (file) => shell.openPath(file),
        onState: sendUpdateState,
      });
  registerUpdates({
    ipcMain,
    openExternal: (url) => shell.openExternal(url),
    updater,
    getWindow: () => window,
    getOrigin: () => backendOrigin,
  });
  window = createWindow();
  window.on("closed", () => {
    window = null;
  });
  tray = createTray();

  const localProfileStore = createLocalProfileStore({ userDataDir: userData });
  localProfiles = localProfileStore;
  const activeProfile = localProfileStore.state();
  const dataDir = localProfileStore.dataDirFor(activeProfile.activeId);
  const logFile = path.join(userData, "logs", "backend.log");

  let key;
  try {
    key = createKeyStore({ dir: path.join(userData, "secrets"), safeStorage }).ensure().key;
  } catch (error) {
    if (error instanceof KeyStoreError) {
      return fatal({ title: "Suparagent cannot keep its encryption key", body: error.message });
    }
    throw error;
  }

  let claudePath;
  try {
    claudePath = claudePathFromEnvironment();
  } catch (error) {
    return fatal({ title: "Suparagent cannot start", body: error.message });
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const token = newToken();
  backend = startBackend({
    python: paths.python,
    script: paths.backendScript,
    cwd: dataDir,
    env: backendEnvironment(process.env),
    message: {
      token,
      encryption_key: key,
      data_dir: dataDir,
      ui_dir: paths.ui,
      native_control: nativeConnection,
      ...(claudePath ? { claude_cli_path: claudePath } : {}),
    },
    token,
    logFile,
  });
  key = undefined; // the backend has it; nothing here needs it again

  let started;
  try {
    started = await backend.ready;
  } catch (failure) {
    // The window was closed while the backend was starting: that is a quit, not a failure.
    if (quitting) return;
    const code = failure.kind === "exit" ? failure.code : null;
    // A backend that could not be run wrote nothing, so the launcher's error is the reason.
    const reason = failure.kind === "spawn" ? failure.message : lastReason(logFile);
    const description = describeFailure({ code, logFile, reason, kind: failure.kind });
    if (failure.kind === "timeout") {
      description.body = `The backend did not become ready in time.\n\n${description.body}`;
    }
    backendStopped = true;
    return fatal(description);
  }

  backend.exited.then(({ code }) => {
    backendStopped = true;
    if (!quitting) fatal(describeUnexpectedExit({ code, logFile, reason: lastReason(logFile) }));
  });

  if (!window) return; // closed while the backend was starting
  backendOrigin = started.origin;
  launchToken = token;
  attachTokenTo(window.webContents.session, started.origin, token);
  lockDown(window.webContents, started.origin, window.webContents.session);
  registerExternalLinks(window.webContents, {
    Menu,
    clipboard,
    openExternal: (url) => shell.openExternal(url),
    getWindow: () => window,
  });
  try {
    await window.loadURL(`${started.origin}/chat/`);
  } catch (error) {
    // Closing the window while the page loads aborts the load: not an error to report.
    // A same-origin navigation (for example opening Settings) can also replace
    // the initial load. It must not open a fatal, blocking startup dialog.
    const replaced = error?.code === "ERR_ABORTED" && window && sameOrigin(window.webContents.getURL(), started.origin);
    if (!quitting && !replaced) throw error;
  }
  deepLinkReady();
  setUpWorkspaces(token);
  startUpdateChecks();
}

// Local and hosted workspaces share this one window (BL-143). The local page stays the window's own
// contents; the hosted page is a separate sandboxed view with no preload, no token and its own session.
function setUpWorkspaces(token) {
  const win = window;
  const userDataDir = app.getPath("userData");
  const hostedDisabled = process.env.SUPARAGENT_HOSTED_WORKSPACE === "0";
  const store = createWorkspaceStore(path.join(userDataDir, "workspace.json"));
  const state = { signedIn: false, email: null, status: "" };
  let hosted = null;

  environmentStore = createEnvironmentStore({ filePath: path.join(userDataDir, ENVIRONMENTS_FILE) });

  const baseTitle = () => (mode === "dev" ? "Suparagent (dev)" : "Suparagent");
  const renderMenu = () => {
    const localState = localProfiles?.state() ?? { activeId: "default", profiles: [] };
    registerApplicationMenu({
      Menu,
      appName: app.getName(),
      platform: process.platform,
      getWindow: () => window,
      getOrigin: () => backendOrigin,
      openExternal: (url) => void shell.openExternal(url),
      workspace: hostedDisabled && environmentStore.list().length === 0 && localState.profiles.length <= 1
        ? null
        : {
            active: hosted?.current() ?? "local",
            signedIn: state.signedIn,
            email: state.email,
            status: state.status,
            activeLocalProfileId: localState.activeId,
            localProfiles: localState.profiles,
            activeRemoteId: remoteManager?.currentRemoteId() ?? null,
            remotes: environmentStore.list(),
            onSelect: async (which) => {
              remoteManager?.hideAll();
              if (which === "hosted" && !state.signedIn) await refresh(true);
              if (which === "hosted" && !state.signedIn) {
                void shell.openExternal(PLAN_URL);
                renderMenu();
                return;
              }
              hosted?.show(which);
            },
            onSignOut: () => void hosted?.signOut(),
            onSelectLocalProfile: (id) => {
              remoteManager?.hideAll();
              hosted?.show("local");
              if (id !== localState.activeId) {
                localProfiles.setActive(id);
                app.relaunch();
                void leave();
              }
            },
            onSelectRemote: (id) => {
              hosted?.show("local");
              void remoteManager?.showRemote(id).catch((err) => {
                dialog.showErrorBox("Could not connect to server", String(err?.message ?? err));
                renderMenu();
              });
            },
          },
    });
  };

  remoteManager = createRemoteWorkspaceManager({
    window: win,
    WebContentsView,
    session,
    openExternal: (url) => shell.openExternal(url),
    store: environmentStore,
    onChange: (remote) => {
      if (remote) win.setTitle(`Suparagent \u2014 ${remote.name}`);
      else if (hosted?.current() !== "hosted") win.setTitle(baseTitle());
      renderMenu();
    },
  });
  win.on("closed", () => {
    remoteManager?.destroy();
    remoteManager = null;
  });

  registerEnvironmentsIpc({
    ipcMain,
    getWindow: () => window,
    getOrigin: () => backendOrigin,
    localProfiles,
    environmentStore,
    getRemoteManager: () => remoteManager,
    onMenuUpdate: renderMenu,
    onShowLocal: () => {
      hosted?.show("local");
      win.setTitle(baseTitle());
    },
    onRestart: () => {
      app.relaunch();
      void leave();
    },
  });

  if (hostedDisabled) {
    renderMenu();
    return;
  }

  hosted = createHostedWorkspace({
    window: win,
    WebContentsView,
    session,
    openExternal: (url) => shell.openExternal(url),
    store,
    // The title says which data is on screen: native chrome the hosted page cannot read or draw.
    onChange: (which) => {
      if (!remoteManager?.currentRemoteId()) {
        win.setTitle(which === "hosted" ? "Suparagent \u2014 Hosted workspace (cloud data; local agents are not shown here)" : baseTitle());
      }
      renderMenu();
    },
    onStatus: (status) => {
      if (status === state.status) return;
      state.status = status;
      renderMenu();
    },
  });
  win.on("closed", () => hosted.destroy());

  // Account state comes from the local backend with the launch token; the hosted page never sees either.
  let lastRefresh = 0;
  const refresh = async (force = false) => {
    if (!force && Date.now() - lastRefresh < 60_000) return;
    lastRefresh = Date.now();
    try {
      const response = await net.fetch(`${backendOrigin}/api/v1/desktop-account/status`, { headers: { [HEADER]: token } });
      const body = response.ok ? await response.json() : null;
      if (!response.ok) console.error("hosted workspace: account status returned", response.status);
      const signedIn = body?.signed_in === true;
      const email = signedIn && typeof body.email === "string" ? body.email : null;
      if (signedIn !== state.signedIn || email !== state.email) {
        state.signedIn = signedIn;
        state.email = email;
        renderMenu();
      }
    } catch (error) {
      // Offline or unavailable: keep the last known state.
      console.error("hosted workspace: account status check failed:", error?.message ?? error);
    }
  };
  workspaceController = {
    status: () => ({ available: true, signedIn: state.signedIn, active: hosted.current() === "hosted" }),
    open: async () => {
      await refresh(true);
      if (state.signedIn) hosted.show("hosted");
      return workspaceController.status();
    },
  };
  win.on("closed", () => { workspaceController = null; });
  win.on("focus", () => void refresh());
  renderMenu();
  void refresh().then(() => {
    if (state.signedIn && store.read() === "hosted") hosted.show("hosted");
  });
}

// Background checks only run in an installed app, and can be switched off.
function startUpdateChecks() {
  if (!app.isPackaged || process.env.SUPARAGENT_DISABLE_UPDATE_CHECK === "1") return;
  setTimeout(() => void updater?.check(), 15_000).unref();
  setInterval(() => void updater?.check(), 6 * 60 * 60 * 1000).unref();
}

app.on("window-all-closed", () => {
  leave();
});

// A quit that comes from anywhere else (the system, a menu, DevTools): stop the
// backend, then go.
app.on("before-quit", (event) => {
  quitting = true;
  pointAndAsk?.dispose();
  if (!backend || backendStopped) return;
  event.preventDefault();
  leave();
});

main().catch((error) => {
  if (!quitting) fatal({ title: "Suparagent could not start", body: String(error?.stack ?? error) });
});

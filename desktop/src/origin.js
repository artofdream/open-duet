// Where the launch token may go (D-012 decision 5): to the backend this launcher
// started, and nowhere else. The page never sees it: the browser session adds the
// header to requests on their way out.

const HEADER = "X-Suparagent-Token";

function sameOrigin(url, origin) {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

// Adds the token to a request's headers, but only if the request is for `origin`.
// Returns the headers to send.
function withToken(details, origin, token) {
  const headers = { ...details.requestHeaders };
  const wsOrigin = origin.replace(/^http/, "ws");
  if (sameOrigin(details.url, origin) || sameOrigin(details.url, wsOrigin)) headers[HEADER] = token;
  return headers;
}

// Wires the rule into an Electron session.
function attachTokenTo(session, origin, token) {
  session.webRequest.onBeforeSendHeaders({ urls: [`${origin}/*`, `${origin.replace(/^http/, "ws")}/*`] }, (details, callback) => {
    callback({ requestHeaders: withToken(details, origin, token) });
  });
}

// What a window may do beyond its own origin: nothing.
function lockDown(webContents, origin, session) {
  const stay = (event, url) => {
    if (!sameOrigin(url, origin)) event.preventDefault();
  };
  webContents.on("will-navigate", stay);
  webContents.on("will-redirect", stay);
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  // Only the app's own window may expand the panel. Remote pages are canvas pixels.
  const fullscreen = (contents, permission, url, details) =>
    permission === "fullscreen" && contents === webContents && details?.isMainFrame !== false && sameOrigin(url, origin);
  session?.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(fullscreen(contents, permission, details?.requestingUrl, details) || microphoneOnly(permission, details, origin)));
  // Electron's check handler reports one `mediaType`; its request handler reports a `mediaTypes` list.
  session?.setPermissionCheckHandler?.((contents, permission, requestingOrigin, details) =>
    fullscreen(contents, permission, requestingOrigin, details) ||
    microphoneOnly(permission, { mediaTypes: [details?.mediaType], requestingUrl: requestingOrigin }, origin));
}

function microphoneOnly(permission, details, origin) {
  if (permission !== "media") return false;
  const types = details?.mediaTypes;
  if (!Array.isArray(types) || types.length !== 1 || types[0] !== "audio") return false;
  return sameOrigin(details?.requestingUrl ?? "", origin);
}

module.exports = { HEADER, sameOrigin, withToken, attachTokenTo, lockDown };

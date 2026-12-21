/** Validate and normalize the user-selected Suparagent server URL. */
export function normalizeServerUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a valid server URL, such as https://agents.example.com.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Server URL must use HTTP or HTTPS.");
  }
  if (url.username || url.password) {
    throw new Error("Remove the username and password from the server URL.");
  }
  if (url.search || url.hash) {
    throw new Error("Remove the query string and fragment from the server URL.");
  }

  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

/** Host patterns deliberately omit the port: Chrome grants access by origin host/scheme. */
export function serverPermissionPattern(url: URL): string {
  return `${url.protocol}//${url.hostname}/*`;
}

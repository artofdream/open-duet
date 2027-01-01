// Content shared from another app arrives as `suparagent://expo-sharing`; show the screen that asks
// where to send it. Every other link is left as it is.
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }) {
  // The answer from Google sign-in belongs to the browser session that is waiting for it, not to the router.
  // Opening the app afresh with it (the app was closed meanwhile) goes back to the sign-in screen.
  if (/^(suparagent:\/\/)?\/?hosted-auth(\?|$)/.test(path)) return initial ? '/hosted' : '';
  try {
    if (new URL(path).hostname === 'expo-sharing') return '/share';
  } catch {
    // Not a full URL, so not a share.
  }
  return path;
}

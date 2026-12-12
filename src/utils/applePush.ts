// An Apple push service identifies a provider, not a physical device or even an OS.
export function isApplePushEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'https:' &&
      (url.hostname === 'push.apple.com' || url.hostname.endsWith('.push.apple.com'));
  } catch {
    return false;
  }
}

export function isApplePushSubscription(row: { subscription: string; isSafari?: boolean | null }): boolean {
  if (row.isSafari) return true;
  try {
    return isApplePushEndpoint(JSON.parse(row.subscription)?.endpoint);
  } catch {
    return false;
  }
}

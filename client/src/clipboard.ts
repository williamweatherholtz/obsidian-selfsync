// The one clipboard write. False when the text did not reach the clipboard (no clipboard API, no permission,
// an older mobile webview), so a caller never reports a copy that did not happen.
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

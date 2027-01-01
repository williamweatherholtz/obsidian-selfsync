// Local helpers for the cov-settings-* suites. Extends the shared obsidian stub only from here.
import { Setting, __opened, __notices } from "./obsidian-stub";
import { buttonByText, flush } from "./ui-dom-harness";

// The shared stub has no Setting.clear() (MountEditModal repaints its Direction row with it).
(Setting.prototype as any).clear ??= function (this: any) { this.controlEl.empty(); return this; };

export const opened = __opened as any[];
export const notices = __notices;
export function resetStub() { __opened.length = 0; __notices.length = 0; }

/** The most recently opened modal, rendered (the stub's open() does not call onOpen). */
export async function openLast(): Promise<any> {
  const m = opened[opened.length - 1];
  await m.onOpen();
  await flush();
  return m;
}

/** Click a labelled button inside a modal. */
export async function press(root: any, label: string): Promise<void> {
  const b = buttonByText(root, label);
  if (!b) throw new Error(`no button "${label}" in: ${root.textContent}`);
  b.click();
  await flush();
}

/** The stub's createEl drops `value`; apply it so datalist options are observable. */
export function keepOptionValues(el: any): void {
  const orig = el.createEl;
  el.createEl = (tag: string, opts?: any) => {
    const child = orig(tag, opts);
    if (opts?.value !== undefined) child.setAttribute("value", opts.value);
    keepOptionValues(child);
    return child;
  };
}

export function choose(select: any, value: string): void {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

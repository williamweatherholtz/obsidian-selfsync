// Shared local extensions for the cov-ui-* DOM tests. The shared obsidian stub's Modal.open/close do not
// run the lifecycle and its Setting has no then(); real Obsidian does both, so bridge them here.
import { Modal, Setting } from "obsidian";
import { __opened, __notices } from "./obsidian-stub";
import { flush } from "./ui-dom-harness";

export function bridgeObsidian(): void {
  (Modal.prototype as any).open = function (this: any) { __opened.push(this); this.onOpen(); };
  (Modal.prototype as any).close = function (this: any) { this.closed = true; this.onClose(); };
  (Setting.prototype as any).then = function (this: any, cb: (s: any) => void) { cb(this); return this; };
}

export { __opened, __notices };
export const lastModal = (): any => __opened[__opened.length - 1];
export const text = (m: any): string => m.contentEl.textContent ?? "";
export const title = (m: any): string => m.titleEl.textContent ?? "";
// Let both promise chains and zero-delay timers (deferred focus) run.
export const settle = async (): Promise<void> => {
  await flush();
  await new Promise((r) => setTimeout(r, 1));
  await flush();
};
export const mount = (m: any): any => { document.body.appendChild(m.contentEl); return m; };
export const key = (el: Element, k: string): KeyboardEvent => {
  const e = new KeyboardEvent("keydown", { key: k, cancelable: true, bubbles: true });
  el.dispatchEvent(e);
  return e;
};
export function deferred<T = void>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

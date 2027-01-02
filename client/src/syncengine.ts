// The AUTHORITATIVE operational state machine for the sync lifecycle.
//
// Before this, the client's real control state lived in a pile of imperative booleans
// (`applying`, `connecting`, `remoteDirty`, `pendingLocal`, `persisting`) and every async entry
// point (local edit / delete / rename, remote poke, poll tick, reconnect) re-implemented the same
// check-set-dispatch-work-drain dance by hand — six copies, each a place to forget a step. That
// hand-rolled event loop was the source of a whole family of races (leaked `applying` guard,
// dropped mid-reconcile remote poke, stranded drain, WS-redial-vs-reconnect). syncstate.ts's FSM
// only ever drove the status LIGHT; nothing branched on it.
//
// This engine makes the operational state the ONE authoritative machine: a single serial event
// queue with run-to-completion semantics. Exactly one effect runs at a time; events that arrive
// during an effect are enqueued (coalesced) and processed when it settles. That makes the old race
// class structurally impossible — a remote poke mid-reconcile is just a queued event; there is one
// drain site, not six; recovery has one path. Effects (connect / reconcile / re-dial WS / teardown)
// are INJECTED, so the whole thing is unit-testable without Obsidian. The status light is a pure
// PROJECTION of this machine's state (see phase()).

import { Phase } from "./syncstate";
import { LinkState, LINK_OK, LinkKind, LinkEventKind, linkNext, recoveryFor, Recovery, FailureClass, linkPhase } from "./connstate";
import { defineMachine, identity } from "./fsm";

// The operational (work-queue) state. ITS ONLY CONCERN — the failure taxonomy lives in the separate,
// single-concern LinkState machine (connstate.ts). `disconnected` = "the link is down"; the WHY (retrying
// vs blocked-and-why) is LinkState, projected together into the display Phase.
export type EngineState = "off" | "connecting" | "reconciling" | "idle" | "disconnected" | "unloading";

export type EngineEvent =
  | { kind: "connect" }                             // (re)establish: token, health, initial reconcile, WS+poll
  | { kind: "remote" }                              // a remote change (WS poke or poll tick) → reconcile all
  | { kind: "path"; path: string; size: number }    // a local file change → reconcile just that path
  | { kind: "task"; run: () => Promise<void> }      // run a base-mutating job SERIALLY with reconciles (a held-review resolver — issuePrimaryHeldResolverSerialization)
  | { kind: "rews" }                                // re-establish ONLY the WS socket (no reconcile)
  | { kind: "disconnect" }                          // user disconnect → off, stop timers (stays signed in)
  | { kind: "unload" };                             // plugin teardown

// Injected side-effects. All async ones REJECT on failure; the engine turns that into `offline`
// + a scheduled reconnect. None of them manage state or re-entrancy — the engine owns that.
export interface EngineEffects {
  connect(): Promise<void>;                    // acquire token, health-check, initial reconcileAll, spin up WS + poll
  reconcileAll(): Promise<void>;               // full reconcile (remote poke / poll)
  reconcilePath(path: string, size: number): Promise<void>; // single-path reconcile (local event)
  rews(): Promise<void>;                       // re-dial the WS socket only; rejects if it can't open
  teardown(): void;                            // stop timers + close WS (disconnect/unload)
  onPhase(p: Phase): void;                     // projection sink for the status light
  onError(where: string, e: unknown): void;    // logging
  classify(e: unknown): FailureClass;          // pure transport-error → failure class (injected: needs settings context)
  scheduleRecovery(rec: Recovery): void;       // arm the recovery timer (backoff / retry-after / slow / self-heal re-probe) → enqueues {connect}
}

// The STATE transitions of the engine as one rule table on the shared primitive (fsm.ts) — STPA process model
// pmSyncEngine (engineFsmOnPrimitive). These are the engine's OWN state events, distinct from the work-queue
// EngineEvents the pump processes: the pump/handlers decide WHEN to fire one (after an effect resolves, when
// the queue drains), the table decides WHAT state follows. `unloading` is TERMINAL with no exit: an effect that
// resolves or fails after teardown can no longer flip the state back (UCA-26) — previously setState() would.
export type EngineStateEvent =
  | { kind: "unload" }                                  // teardown (enqueue-time or queued)
  | { kind: "disconnect" }                              // user disconnect → off (stays re-connectable)
  | { kind: "connectStart"; linkRetrying: boolean }     // a connect effect begins; a backoff retry keeps showing down
  | { kind: "connected"; queued: boolean }              // the connect effect succeeded; work queued → reconciling
  | { kind: "failed" }                                  // an effect failed (link advanced separately) → disconnected
  | { kind: "work" }                                    // genuine transfer work / a local path event → reconciling
  | { kind: "drained" };                                // the queue emptied while reconciling → idle

export const ENGINE_STATES: readonly EngineState[] = ["off", "connecting", "reconciling", "idle", "disconnected", "unloading"];
export const ENGINE_STATE_EVENTS = ["unload", "disconnect", "connectStart", "connected", "failed", "work", "drained"] as const;

export const engineMachine = defineMachine<EngineState, EngineStateEvent>({
  name: "pmSyncEngine",
  states: ENGINE_STATES,
  events: ENGINE_STATE_EVENTS,
  kindOf: identity,
  eventKindOf: (e) => e.kind,
  terminal: { states: ["unloading"], exits: [] },
  transition(s, e) {
    switch (e.kind) {
      case "unload":       return "unloading";
      case "disconnect":   return "off";
      case "connectStart": return e.linkRetrying ? "disconnected" : "connecting";
      case "connected":    return e.queued ? "reconciling" : "idle";
      case "failed":       return "disconnected";
      case "work":         return s === "idle" || s === "connecting" || s === "disconnected" ? "reconciling" : undefined;
      case "drained":      return s === "reconciling" ? "idle" : undefined;
    }
  },
});

// State-only projection. `disconnected` defaults to `retrying`; SyncEngine.phase() REFINES it with the
// LinkState (blocked / lockedOut / retrying). Kept for callers/tests that only have an EngineState.
export function engineStateToPhase(s: EngineState): Phase {
  switch (s) {
    case "connecting": return "connecting";
    case "reconciling": return "syncing";
    case "idle": return "idle";
    case "disconnected": return "retrying";
    case "off":
    case "unloading": return "off";
  }
}

export class SyncEngine {
  private queue: EngineEvent[] = [];
  // `running` is the pump's run-to-completion guard (exactly one processor loop at a time) — a CONCURRENCY
  // control, NOT lifecycle state: it spans many events while `state` changes per-event, so it is deliberately
  // NOT folded into EngineState. The other two former aux booleans WERE redundant with the state and are now
  // DERIVED from it (D4, issueStateMachineOrphanedAndImplicit), eliminating the flag-vs-state desync class:
  //   connected ⟺ state ∈ {reconciling, idle}  (a connect() completed → one of those two post-connect states)
  //   down      ⟺ state === "disconnected"       (failWith sets it; connect-success/disconnect clear it). The
  //             failure TAXONOMY (retrying vs blocked-and-why) lives in the separate `link` LinkState machine.
  private running = false;
  private state: EngineState = "off";
  // The connection-HEALTH machine (single-concern, separate from the work-queue `state`). Mutated ONLY
  // inside failWith / the connect handler — both run under the pump, so it stays single-writer.
  private link: LinkState = LINK_OK;

  constructor(private fx: EngineEffects) {}

  getState(): EngineState { return this.state; }
  linkState(): LinkState { return this.link; }
  // Display Phase = the two machines composed: the work-queue state, refined by LinkState when the link is
  // down (disconnected → retrying | lockedOut | blocked). The specific tip comes from linkPhase(link).detail.
  phase(): Phase { return this.state === "disconnected" ? linkPhase(this.link).phase : engineStateToPhase(this.state); }

  // Has a connect() completed? DERIVED from the state — the two post-connect states are exactly the
  // connected ones. Gates path/remote/rews (an event before/after a live connection is dropped).
  private isConnected(): boolean { return this.state === "reconciling" || this.state === "idle"; }

  // Called by the reconcile EFFECT the instant it has genuine TRANSFER work — a non-empty delta, a history
  // reset, a config mutation, or a pending>0 progress tick. Escalates to "reconciling" (→ "Syncing…") from a
  // settled idle OR from an in-flight connect ("connecting" / "disconnected"-retrying). This is the ONLY way
  // into "reconciling": the connect effect no longer optimistically pre-flips (the removed markReconciling),
  // so the INITIAL reconcile shows "Syncing…" ONLY while it is actually transferring — a failing or empty
  // connect reconcile stays "Connecting…" / "Reconnecting…" and can NEVER collapse to a FALSE "Synced"
  // (field 2026-08-02: a DNS-failing 'upload' switch transferred nothing → reconciling-0-pending → idle →
  // "Synced (polling)"). A no-op poll never calls it, so a settled idle STAYS idle (no "Syncing…" blip).
  // pump() returns it to idle when work drains.
  beginReconcile(): void { this.transition({ kind: "work" }); }
  /** Test/introspection helper: pending event kinds in order. */
  pending(): string[] { return this.queue.map((e) => e.kind); }

  // Enqueue an event and kick the processor. Coalescing keeps the queue bounded and idempotent:
  // one pending `remote` reconciles everything, one `connect`/`rews` is enough, and a path dedups
  // by path. Terminal states swallow further input.
  // @audit r2 2026-07-18 — FIXED (idiom): the path-coalesce used a hand-retyped `as {kind;path;size}` cast
  // that bypassed the checker and would drift if EngineEvent's path variant changed; now a typed predicate
  // narrowing on the union itself. (The keep-the-larger-size coalesce is correct — its stale-in-the-wrong-
  // direction interaction with the size gate is fixed in reconcilePath, not here.)
  // @audit-hash sha256:a2d4edee4c8b574c
  enqueue(ev: EngineEvent): void {
    if (this.state === "unloading") return;
    if (ev.kind === "unload") { this.link = LINK_OK; this.transition({ kind: "unload" }); this.queue = []; this.fx.teardown(); return; }
    // A repeat {path} for a path already queued coalesces — but keep the LARGER size, so a save
    // that grew the file past the RAM/size gate between the two events isn't judged on the stale
    // smaller size (which would bypass the pre-read skip). (Round-6 CONC)
    if (ev.kind === "path") {
      const q = this.queue.find((x): x is Extract<EngineEvent, { kind: "path" }> => x.kind === "path" && x.path === ev.path);
      if (q) { if (ev.size > q.size) q.size = ev.size; return; }
    }
    const dup =
      (ev.kind === "remote" && this.queue.some((q) => q.kind === "remote")) ||
      (ev.kind === "connect" && this.queue.some((q) => q.kind === "connect")) ||
      (ev.kind === "rews" && this.queue.some((q) => q.kind === "rews"));
    if (dup) return;
    this.queue.push(ev);
    void this.pump();
  }

  // The ONLY writer of `state`: one event through engineMachine; the phase projection repaints on a real change.
  private transition(ev: EngineStateEvent): void {
    const next = engineMachine.next(this.state, ev);
    if (next !== this.state) { this.state = next; this.fx.onPhase(this.phase()); }
  }

  // On any effect failure: go offline, log, arm the backoff reconnect, and DROP pending
  // path/remote/rews work — the reconnect's connect() does a full reconcileAll that subsumes all of
  // it (local edits are recovered via base comparison, remote via changes(0)). No tight retry loop,
  // no lost data. disconnect/unload events are preserved.
  // On any effect failure: CLASSIFY it (the injected pure classifier), advance the LinkState machine, go
  // `disconnected` (so isConnected() is false and the path/remote/rews guards short-circuit — the same
  // single-recovery-path property the old "offline" gave), and arm the recovery the CLASS dictates:
  //   transient → jittered backoff; lockedOut → the server's Retry-After window; serverDegraded → a slow
  //   cadence; a blocked class (auth/version/vault) → a SLOW self-heal re-probe only (no tight loop — that
  //   was the field bug — and no dead end — a transient server-side cause still recovers). The LinkState is
  //   updated BEFORE setState so the phase projection reflects the new health. Terminal events preserved.
  private failWith(where: string, e: unknown): void {
    const cls = this.fx.classify(e);
    this.link = linkNext(this.link, { kind: LinkEventKind.Failed, cls });
    this.transition({ kind: "failed" });
    this.fx.onError(where, e);
    // Drop pending reconcile work (connect's reconcileAll subsumes it) but PRESERVE a queued `task`: it is a
    // held-review resolver's LOCAL base mutation (no network), so it must still run after a link failure — else
    // its awaiting promise would hang forever + the user's accept/keep would silently no-op (issuePrimaryHeld-
    // ResolverSerialization HIGH critique). disconnect/unload are preserved as before.
    // A `connect` asked for while a pass was running is kept too: dropping it made a user's Reconnect wait out the
    // recovery timer. Not after a failed connect, whose own retry is the timer (no tight loop).
    this.queue = this.queue.filter((q) => q.kind === "disconnect" || q.kind === "unload" || q.kind === "task" || (q.kind === "connect" && where !== "connect"));
    this.fx.scheduleRecovery(recoveryFor(cls));
  }

  private async pump(): Promise<void> {
    if (this.running) return;              // exactly one processor at a time (run-to-completion)
    this.running = true;
    try {
      while (this.queue.length && this.state !== "unloading") {
        const ev = this.queue.shift()!;
        await this.handle(ev);
      }
      // Settle to idle only if we're connected and nothing failed us into offline. "reconciling" is a
      // connected state, so the old `connected &&` guard is subsumed (a failure would have left "offline").
      if (this.queue.length === 0) this.transition({ kind: "drained" }); // only `reconciling` has a rule for it
    } finally {
      this.running = false;
    }
  }

  // @audit r2 2026-07-18 — the state machine (run-to-completion pump, coalescing, injected effects,
  // failToOffline's drop-in-flight-preserve-terminal) is exemplary. (D4 2026-07-19: the connect success/
  // catch no longer touch aux booleans — `connected`/`retrying` are now DERIVED from the state, so the
  // offline/connected transitions have exactly one source, the state itself. @audit-hash intentionally
  // stale until re-audited.)
  // @audit-hash sha256:2c9ea45b2a8cd0de
  private async handle(ev: EngineEvent): Promise<void> {
    switch (ev.kind) {
      case "unload":
        this.link = LINK_OK; this.transition({ kind: "unload" }); this.queue = []; this.fx.teardown(); return;
      case "disconnect":
        // F2: reset the health machine — a user-initiated disconnect is not a failure, so getLastIssue/
        // isVaultGone (which read LinkState directly) must not keep reporting the stale blocked reason
        // (e.g. 'this vault no longer exists') after the user has already disconnected.
        // PRESERVE a queued `task` (a held-review resolver's LOCAL base mutation): teardown only stops the sync
        // timers/WS, not the vault adapter, so the resolver still completes + its promise settles (pump drains it
        // after this returns) — else it would hang like the failWith case (issuePrimaryHeldResolverSerialization).
        this.link = LINK_OK; this.queue = this.queue.filter((q) => q.kind === "task"); this.fx.teardown(); this.transition({ kind: "disconnect" }); return; // "off" is not-connected + not-retrying
      case "connect": {
        // A transient backoff RETRY (link=retrying) keeps showing the down state so the light doesn't flash
        // connecting↔disconnected every attempt; a fresh connect, a self-heal re-probe, or a user reconnect
        // (link ok or blocked) shows "Connecting…". On success the link machine goes back to `ok`.
        this.transition({ kind: "connectStart", linkRetrying: this.link.kind === LinkKind.Retrying });
        try {
          await this.fx.connect();
          this.link = linkNext(this.link, { kind: LinkEventKind.Connected });
          this.transition({ kind: "connected", queued: this.queue.length > 0 }); // → a connected state
        } catch (e) { this.failWith("connect", e); }
        return;
      }
      case "rews":
        if (!this.isConnected()) return;
        try { await this.fx.rews(); } catch (e) { this.fx.onError("rews", e); this.enqueue({ kind: "connect" }); }
        return;
      case "remote":
        if (!this.isConnected()) return;   // ignored until connected; connect() reconciles anyway
        // Do NOT flip to "reconciling" up front — a routine poll is usually a no-op. The reconcile
        // effect calls beginReconcile() the moment it has genuine work, so an idle poll stays "idle"
        // (the light doesn't blip "Syncing…" every few seconds). pump() settles back to idle after.
        try { await this.fx.reconcileAll(); } catch (e) { this.failWith("remote", e); }
        return;
      case "path":
        if (!this.isConnected()) return;   // a local edit while disconnected is caught by connect()'s reconcileAll
        this.transition({ kind: "work" });
        try { await this.fx.reconcilePath(ev.path, ev.size); } catch (e) { this.failWith("path", e); }
        return;
      case "task":
        // A held-review resolver's base mutation, run SERIALLY with reconciles so it can't interleave with an
        // in-flight pass (issuePrimaryHeldResolverSerialization). Local work — runs regardless of link state, and
        // a failure is ISOLATED (the job self-isolates per-file; never take the engine offline over a resolver).
        try { await ev.run(); } catch (e) { this.fx.onError("task", e); }
        return;
    }
  }
}

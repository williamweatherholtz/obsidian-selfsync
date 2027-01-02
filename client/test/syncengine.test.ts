import { describe, it, expect } from "vitest";
import { SyncEngine, EngineEffects, engineStateToPhase } from "../src/syncengine";
import { FailureKind, LinkKind, RecoveryKind } from "../src/connstate";

const tick = () => new Promise((r) => setTimeout(r, 0));
function deferred() {
  let resolve!: () => void; let reject!: (e?: unknown) => void;
  const p = new Promise<void>((res, rej) => { resolve = () => res(); reject = (e) => rej(e); });
  return { p, resolve, reject };
}

// A harness whose effects resolve immediately by default; a test can `block(name)` to hold an
// effect in-flight (returns the deferred to resolve/reject later) to probe serialization + ordering.
function harness() {
  const calls: string[] = [];
  const phases: string[] = [];
  const errors: string[] = [];
  let reconnects = 0;
  const blocks: Record<string, ReturnType<typeof deferred>[]> = {};
  const run = (name: string): Promise<void> => {
    calls.push(name);
    const q = blocks[name];
    if (q && q.length) return q.shift()!.p; // held by a test
    return Promise.resolve();
  };
  let e: SyncEngine;
  const fx: EngineEffects = {
    connect: () => run("connect"),
    // Models a remote reconcile that HAS work: the real effect (doReconcileAll) calls beginReconcile
    // only when there's a genuine delta; a no-op poll doesn't. Tests exercise the has-work path.
    reconcileAll: () => { e.beginReconcile(); return run("reconcileAll"); },
    reconcilePath: (p) => run("path:" + p),
    rews: () => run("rews"),
    teardown: () => { calls.push("teardown"); },
    onPhase: (p) => phases.push(p),
    onError: (w) => errors.push(w),
    classify: () => ({ kind: FailureKind.Transient }), // default: a failure is transient → schedules a backoff recovery
    scheduleRecovery: () => { reconnects++; },
  };
  const block = (name: string) => { const d = deferred(); (blocks[name] ??= []).push(d); return d; };
  e = new SyncEngine(fx);
  return { e, calls, phases, errors, block, get reconnects() { return reconnects; } };
}

describe("SyncEngine — serial run-to-completion", () => {
  it("connect settles to idle, then a remote poke reconciles and returns to idle", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" });
    await tick();
    expect(h.e.getState()).toBe("idle");
    h.e.enqueue({ kind: "remote" });
    await tick();
    expect(h.calls).toEqual(["connect", "reconcileAll"]);
    expect(h.e.getState()).toBe("idle");
  });

  it("the initial reconcile shows Connecting until it has real work, then Syncing (no optimistic pre-flip)", async () => {
    const h = harness();
    const g = h.block("connect");                 // hold connect in-flight (models the initial reconcile inside it)
    h.e.enqueue({ kind: "connect" });
    await tick();
    expect(engineStateToPhase(h.e.getState())).toBe("connecting"); // no transfer work yet → honest "Connecting…"
    h.e.beginReconcile();                         // the reconcile effect found genuine work
    expect(engineStateToPhase(h.e.getState())).toBe("syncing");    // NOW shows Syncing (escalated from connecting)
    g.resolve(); await tick();
    expect(h.e.getState()).toBe("idle");          // settles once connect returns
  });

  it("a connect whose initial reconcile transfers NOTHING never shows a false syncing/idle (field 2026-08-02)", async () => {
    const h = harness();
    const g = h.block("connect");
    h.e.enqueue({ kind: "connect" }); await tick();
    expect(engineStateToPhase(h.e.getState())).toBe("connecting"); // no beginReconcile → stays connecting, NOT syncing/idle
    g.reject(new Error("UnknownHostException")); await tick();
    expect(h.e.getState()).toBe("disconnected");                   // failed → retrying — never a false "Synced (polling)"
  });

  // A 'task' (a held-review resolver's base mutation) is run-to-completion serialised with reconciles, so a
  // settings-UI button can't interleave with an in-flight primary pass (issuePrimaryHeldResolverSerialization).
  it("a 'task' waits behind an in-flight reconcile — never overlapping it — then runs", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();     // → idle
    const g = h.block("reconcileAll");                  // hold a reconcile in-flight
    h.e.enqueue({ kind: "remote" }); await tick();      // reconcileAll starts + blocks
    let ran = false;
    h.e.enqueue({ kind: "task", run: async () => { ran = true; } });
    await tick();
    expect(ran).toBe(false);                            // BLOCKED behind the in-flight reconcile (no overlap)
    g.resolve(); await tick();
    expect(ran).toBe(true);                             // runs once the reconcile settles
    expect(h.e.getState()).toBe("idle");
  });

  it("a queued 'task' SURVIVES a preceding reconcile FAILURE and still runs — no hang, no silent no-op (HIGH critique)", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();     // → idle
    const g = h.block("reconcileAll");                  // hold a reconcile in-flight
    h.e.enqueue({ kind: "remote" }); await tick();      // reconcileAll starts + blocks
    let ran = false;
    h.e.enqueue({ kind: "task", run: async () => { ran = true; } });
    await tick();
    expect(ran).toBe(false);                            // queued behind the in-flight reconcile
    g.reject(new Error("server dropped")); await tick();// the reconcile FAILS → failWith drops reconcile work…
    expect(h.e.getState()).toBe("disconnected");        // …engine went offline…
    expect(ran).toBe(true);                             // …but the task was PRESERVED + ran (the resolver never hangs)
  });

  it("a queued 'task' SURVIVES a user DISCONNECT and still runs (disconnect drops reconcile work, keeps the resolver)", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    const g = h.block("reconcileAll");
    h.e.enqueue({ kind: "remote" }); await tick();      // a reconcile in flight
    let ran = false;
    h.e.enqueue({ kind: "disconnect" });                // user disconnects (queued behind the reconcile)…
    h.e.enqueue({ kind: "task", run: async () => { ran = true; } }); // …then clicks a review resolver
    await tick();
    expect(ran).toBe(false);
    g.resolve(); await tick();                          // reconcile finishes → disconnect processes → task preserved
    expect(h.e.getState()).toBe("off");
    expect(ran).toBe(true);                             // the resolver's task ran (no hang)
  });

  it("a throwing 'task' is ISOLATED — logged, engine stays connected (a resolver never takes the link offline)", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    h.e.enqueue({ kind: "task", run: async () => { throw new Error("boom"); } });
    await tick();
    expect(h.errors).toContain("task");                 // logged via onError
    expect(h.e.getState()).toBe("idle");                // NOT disconnected
  });

  it("beginReconcile escalates idle→reconciling only when connected (a no-op poll can't blip it)", async () => {
    const h = harness();
    h.e.beginReconcile();
    expect(h.e.getState()).toBe("off");             // not connected yet → no escalation
    h.e.enqueue({ kind: "connect" }); await tick();
    expect(h.e.getState()).toBe("idle");
    h.e.beginReconcile();
    expect(engineStateToPhase(h.e.getState())).toBe("syncing"); // work found → escalates from idle
  });

  it("a poke that finds NO work leaves the light at idle (no Syncing blip)", async () => {
    // A reconcile effect that does NOT call beginReconcile models an idle poll — nothing to sync.
    const calls: string[] = []; const phases: string[] = [];
    const fx: EngineEffects = {
      connect: () => { calls.push("connect"); return Promise.resolve(); },
      reconcileAll: () => { calls.push("reconcileAll"); return Promise.resolve(); }, // no beginReconcile → no work
      reconcilePath: () => Promise.resolve(), rews: () => Promise.resolve(),
      teardown: () => {}, onPhase: (p) => phases.push(p), onError: () => {}, classify: () => ({ kind: FailureKind.Transient }), scheduleRecovery: () => {},
    };
    const e = new SyncEngine(fx);
    e.enqueue({ kind: "connect" }); await tick();
    expect(e.getState()).toBe("idle");
    phases.length = 0;
    e.enqueue({ kind: "remote" }); await tick();
    expect(e.getState()).toBe("idle");              // stayed idle across the no-op poll
    expect(phases).toEqual([]);                     // and NEVER projected "syncing"
    expect(calls).toContain("reconcileAll");         // (the effect did run)
  });

  it("a backoff retry stays 'offline' — it never flashes 'connecting' while the server is down", async () => {
    const h = harness();
    const g1 = h.block("connect");
    h.e.enqueue({ kind: "connect" }); await tick();
    expect(engineStateToPhase(h.e.getState())).toBe("connecting"); // first attempt: honest "Connecting…"
    g1.reject(new Error("down")); await tick();
    expect(h.e.getState()).toBe("disconnected");
    // The backoff fires another connect while the server is still down.
    const g2 = h.block("connect");
    h.e.enqueue({ kind: "connect" }); await tick();
    expect(engineStateToPhase(h.e.getState())).toBe("retrying");    // stays offline — NOT "connecting"
    g2.reject(new Error("still down")); await tick();
    expect(h.e.getState()).toBe("disconnected");
    expect(h.phases.filter((p) => p === "connecting").length).toBe(1); // "connecting" projected exactly once
  });

  it("a retry that reaches the server upgrades to syncing when it finds work, then idle", async () => {
    const h = harness();
    const g1 = h.block("connect");
    h.e.enqueue({ kind: "connect" }); await tick();
    g1.reject(new Error("down")); await tick();
    expect(h.e.getState()).toBe("disconnected");
    const g2 = h.block("connect");
    h.e.enqueue({ kind: "connect" }); await tick();
    expect(engineStateToPhase(h.e.getState())).toBe("retrying");
    h.e.beginReconcile();                                          // the reconcile found genuine work (server reachable again)
    expect(engineStateToPhase(h.e.getState())).toBe("syncing");    // recovery shows Syncing only when actually transferring
    g2.resolve(); await tick();
    expect(h.e.getState()).toBe("idle");
  });

  it("runs exactly one effect at a time — a poke during a reconcile waits, never overlaps (CONC-R3#3)", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    const g = h.block("reconcileAll");              // hold the first reconcile in-flight
    h.e.enqueue({ kind: "remote" }); await tick();
    expect(h.calls.filter((c) => c === "reconcileAll").length).toBe(1); // in-flight
    expect(h.e.getState()).toBe("reconciling");
    // Two more pokes arrive mid-reconcile: coalesced to ONE queued follow-up.
    h.e.enqueue({ kind: "remote" });
    h.e.enqueue({ kind: "remote" });
    expect(h.e.pending()).toEqual(["remote"]);
    g.resolve(); await tick();
    expect(h.calls.filter((c) => c === "reconcileAll").length).toBe(2); // the queued follow-up ran
    expect(h.e.getState()).toBe("idle");            // no poke dropped, no overlap
  });

  it("dedups QUEUED path events by path but keeps distinct paths", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    const g = h.block("path:a.md");
    h.e.enqueue({ kind: "path", path: "a.md", size: 1 }); await tick(); // a.md in-flight
    h.e.enqueue({ kind: "path", path: "b.md", size: 1 });               // b.md queued
    h.e.enqueue({ kind: "path", path: "b.md", size: 2 });               // dup of QUEUED b.md → dropped
    h.e.enqueue({ kind: "path", path: "c.md", size: 1 });               // distinct → queued
    expect(h.e.pending()).toEqual(["path", "path"]);                    // b.md, c.md
    g.resolve(); await tick();
    expect(h.calls).toEqual(["connect", "path:a.md", "path:b.md", "path:c.md"]);
  });

  it("a re-edit of a path already IN-FLIGHT enqueues a fresh reconcile (new content)", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    const g = h.block("path:a.md");
    h.e.enqueue({ kind: "path", path: "a.md", size: 1 }); await tick(); // a.md in-flight
    h.e.enqueue({ kind: "path", path: "a.md", size: 2 });               // changed AGAIN → must re-reconcile
    expect(h.e.pending()).toEqual(["path"]);
    g.resolve(); await tick();
    expect(h.calls).toEqual(["connect", "path:a.md", "path:a.md"]);
  });
});

describe("SyncEngine — gating on connection", () => {
  it("ignores local/remote events until connected (connect's reconcile subsumes them)", async () => {
    const h = harness();
    h.e.enqueue({ kind: "path", path: "a.md", size: 1 });
    h.e.enqueue({ kind: "remote" });
    await tick();
    expect(h.calls).toEqual([]);            // nothing ran — not connected
    expect(h.e.getState()).toBe("off");
  });
});

describe("SyncEngine — failure funnels to offline + reconnect", () => {
  it("a failed reconcile goes offline, schedules a reconnect, and drops pending work", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    const g = h.block("reconcileAll");
    h.e.enqueue({ kind: "remote" }); await tick();
    h.e.enqueue({ kind: "path", path: "a.md", size: 1 }); // queued behind the failing reconcile
    g.reject(new Error("server down")); await tick();
    expect(h.e.getState()).toBe("disconnected");
    expect(h.reconnects).toBe(1);
    expect(h.e.pending()).toEqual([]);       // pending path dropped — the reconnect's reconcileAll covers it
    expect(h.errors).toContain("remote");
  });

  it("a failed connect goes offline + reconnect and stays disconnected", async () => {
    const h = harness();
    const g = h.block("connect");
    h.e.enqueue({ kind: "connect" }); await tick();
    expect(h.e.getState()).toBe("connecting");
    g.reject(new Error("no token")); await tick();
    expect(h.e.getState()).toBe("disconnected");
    expect(h.reconnects).toBe(1);
    // While disconnected, a local edit is ignored (recovered by the next connect's reconcile).
    h.e.enqueue({ kind: "path", path: "a.md", size: 1 }); await tick();
    expect(h.calls.some((c) => c.startsWith("path:"))).toBe(false);
  });
});

describe("SyncEngine — WS re-dial folds into the one queue (no parallel recovery race)", () => {
  it("rews re-dials the socket; if it can't open, it escalates to a full connect", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    const g = h.block("rews");
    h.e.enqueue({ kind: "rews" }); await tick();
    g.reject(new Error("upgrade rejected")); await tick();
    expect(h.calls).toEqual(["connect", "rews", "connect"]); // escalated, serially
  });
});

describe("SyncEngine — terminal transitions", () => {
  it("unload tears down, projects off, and swallows further events", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    h.e.enqueue({ kind: "unload" });
    expect(h.calls).toContain("teardown");
    expect(h.e.getState()).toBe("unloading");
    h.e.enqueue({ kind: "remote" }); await tick();
    expect(h.calls.filter((c) => c === "reconcileAll").length).toBe(0);
  });

  it("disconnect stops everything and returns to off (stays re-connectable)", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    h.e.enqueue({ kind: "disconnect" }); await tick();
    expect(h.e.getState()).toBe("off");
    expect(h.calls).toContain("teardown");
  });
});

describe("SyncEngine — Round-6 CONC fixes", () => {
  it("failToOffline drops `connected`, so a WS redial/poke in the offline window is IGNORED (one recovery path)", async () => {
    const h = harness();
    h.e.enqueue({ kind: "connect" }); await tick();
    const g = h.block("reconcileAll");
    h.e.enqueue({ kind: "remote" }); await tick();
    g.reject(new Error("blip")); await tick();
    expect(h.e.getState()).toBe("disconnected");
    // A WS `close` in the offline→reconnect window enqueues {rews}; it must be ignored now that
    // connected=false, and a stray poll {remote} too — ONLY the scheduled backoff reconnect recovers.
    h.e.enqueue({ kind: "rews" }); await tick();
    h.e.enqueue({ kind: "remote" }); await tick();
    expect(h.calls.filter((c) => c === "rews").length).toBe(0);         // redial did not run
    expect(h.calls.filter((c) => c === "reconcileAll").length).toBe(1); // stray poke ignored
    expect(h.reconnects).toBe(1);                                       // exactly one recovery path
  });

  it("coalescing a queued path keeps the LARGER size (stale small size can't bypass the RAM/size gate)", async () => {
    const sizes: number[] = [];
    const fx: EngineEffects = {
      connect: () => Promise.resolve(),
      reconcileAll: () => Promise.resolve(),
      reconcilePath: (_p, s) => { sizes.push(s); return Promise.resolve(); },
      rews: () => Promise.resolve(), teardown: () => {}, onPhase: () => {}, onError: () => {}, classify: () => ({ kind: FailureKind.Transient }), scheduleRecovery: () => {},
    };
    const e = new SyncEngine(fx);
    e.enqueue({ kind: "connect" });                       // in-flight; the paths below queue behind it
    e.enqueue({ kind: "path", path: "big.md", size: 100 });
    e.enqueue({ kind: "path", path: "big.md", size: 900_000_000 }); // grew past the gate
    e.enqueue({ kind: "path", path: "big.md", size: 500 });          // smaller → must NOT lower it
    await tick();
    expect(sizes).toEqual([900_000_000]);                 // ran once, with the MAX size observed
  });
});

describe("SyncEngine — typed failure via LinkState (connfsm)", () => {
  const mk = (cls: any) => {
    let recovery: any;
    const fx: EngineEffects = {
      connect: () => Promise.reject(new Error("boom")),
      reconcileAll: () => Promise.resolve(), reconcilePath: () => Promise.resolve(),
      rews: () => Promise.resolve(), teardown: () => {}, onPhase: () => {}, onError: () => {},
      classify: () => cls, scheduleRecovery: (rec) => { recovery = rec; },
    };
    const e = new SyncEngine(fx);
    return { e, get recovery() { return recovery; } };
  };

  it("LOOP-PREVENTION: a blocked class (authRejected) leaves the link BLOCKED + a self-heal re-probe (not a tight retry)", async () => {
    const h = mk({ kind: FailureKind.AuthRejected });
    h.e.enqueue({ kind: "connect" });
    await tick();
    expect(h.e.getState()).toBe("disconnected");
    expect(h.e.linkState().kind).toBe(LinkKind.Blocked);
    expect((h.e.linkState() as { reason: string }).reason).toBe(FailureKind.AuthRejected);
    expect(h.e.phase()).toBe("blocked");             // display: NOT "retrying"
    expect(h.recovery.kind).toBe(RecoveryKind.AwaitUser);        // self-heal re-probe, never a tight backoff
    expect(h.recovery.reprobeSecs).toBeGreaterThan(0);
  });

  it("a transient failure leaves the link retrying with a backoff recovery, phase 'retrying'", async () => {
    const h = mk({ kind: FailureKind.Transient });
    h.e.enqueue({ kind: "connect" });
    await tick();
    expect(h.e.linkState().kind).toBe(LinkKind.Retrying);
    expect(h.recovery.kind).toBe(RecoveryKind.Backoff);
    expect(h.e.phase()).toBe("retrying");
  });

  it("a successful connect resets the link to ok (idle, no lingering block)", async () => {
    let cls: any = { kind: FailureKind.AuthRejected };
    let ok = false;
    const fx: EngineEffects = {
      connect: () => ok ? Promise.resolve() : Promise.reject(new Error("boom")),
      reconcileAll: () => Promise.resolve(), reconcilePath: () => Promise.resolve(),
      rews: () => Promise.resolve(), teardown: () => {}, onPhase: () => {}, onError: () => {},
      classify: () => cls, scheduleRecovery: () => {},
    };
    const e = new SyncEngine(fx);
    e.enqueue({ kind: "connect" }); await tick();
    expect(e.linkState().kind).toBe(LinkKind.Blocked);
    ok = true; // user reconfigured → next connect succeeds
    e.enqueue({ kind: "connect" }); await tick();
    expect(e.linkState().kind).toBe(LinkKind.Ok);
    expect(e.getState()).toBe("idle");
  });
});

describe("engineStateToPhase — light projection", () => {
  it("maps operational state to the display phase", () => {
    expect(engineStateToPhase("connecting")).toBe("connecting");
    expect(engineStateToPhase("reconciling")).toBe("syncing");
    expect(engineStateToPhase("idle")).toBe("idle");
    expect(engineStateToPhase("disconnected")).toBe("retrying");
    expect(engineStateToPhase("off")).toBe("off");
    expect(engineStateToPhase("unloading")).toBe("off");
  });
});

describe("a reconnect asked for while a pass is running", () => {
  const run = async (fail: "remote" | "connect") => {
    const calls: string[] = [];
    let release = () => {}, connects = 0;
    const held = () => new Promise<void>((_, reject) => { release = () => reject(new Error("cut off")); });
    const e = new SyncEngine({
      connect: () => { calls.push("connect"); return ++connects === 1 && fail === "connect" ? held() : Promise.resolve(); },
      reconcileAll: () => { calls.push("remote"); return held(); }, reconcilePath: () => Promise.resolve(),
      rews: () => Promise.resolve(), teardown: () => {}, onPhase: () => {}, onError: () => {},
      classify: () => ({ kind: FailureKind.ServerDegraded }), scheduleRecovery: () => { calls.push("recovery"); },
    });
    e.enqueue({ kind: "connect" });
    await tick();
    if (fail === "remote") { e.enqueue({ kind: "remote" }); await tick(); }
    e.enqueue({ kind: "connect" });
    release();
    await tick();
    return { calls, state: e.getState() };
  };
  it("runs when that pass fails, without waiting for the recovery timer", async () => {
    expect(await run("remote")).toEqual({ calls: ["connect", "remote", "recovery", "connect"], state: "idle" });
  });
  it("does not run after a failed connect: that would be a tight retry loop", async () => {
    expect(await run("connect")).toEqual({ calls: ["connect", "recovery"], state: "disconnected" });
  });
});

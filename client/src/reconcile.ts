import { SyncApi, VaultIo, SyncState, ChunkCache, pushFile, pushBytes, fetchFileBytes, streamFileToDisk, mapPool } from "./sync";
// E2EE (D0104): every content identity goes through the codec (sha256 on a plain vault, the cid on an
// encrypted one), never a bare sha256hex. The lint test in test/e2ee/lint.test.ts pins that this file
// imports no hash primitive.
import { codecOf } from "./sync";
import { ContentCodec, remoteIdentity } from "./e2ee/codec";
import { BaseStore, BaseEntry, conflictCopyName, isConflictCopy } from "./base";
import { PathFs, adoptFolderSpelling, folderIndex, identityIndex, identityKey, identityGroups, pathViolation } from "./pathidentity";
import { isMergeable, merge3 } from "./merge";
import { ChangesResponse, CommitConflictError, CommitRejectedError, Deletion, FileMeta } from "./protocol";
import { isEnabledListConfig, mergeEnabledPluginsJson } from "./configsync";
import { isExcluded } from "./excludedFolders";
import { normalizedHash, neutralizeTimestamps, restoreTimestamps, ignoredTimestampKeysPresent } from "./frontmatter";

export type Presence = { hash: string } | null;
export type Action =
  | "in-sync" | "push" | "pull" | "delete-local" | "delete-remote"
  | "merge" | "conflict-copy" | "edit-wins-keep-local" | "edit-wins-pull";

// Pure decision: given the local, base (last-synced), and remote hashes for one
// path (null = absent on that side), what should happen? No branch ever silently
// overwrites when both sides changed — divergence is merged or conflict-copied.
export function decide(local: Presence, base: { hash: string } | null, remote: Presence): Action {
  const L = local?.hash ?? null, B = base?.hash ?? null, R = remote?.hash ?? null;
  if (L === null && R === null) return "in-sync";
  if (L !== null && R !== null && L === R) return "in-sync";
  if (L !== null && R === null) {
    if (B === null) return "push";                 // local-only new
    return L === B ? "delete-local" : "edit-wins-keep-local";
  }
  if (L === null && R !== null) {
    if (B === null) return "pull";                 // remote-only new
    return R === B ? "delete-remote" : "edit-wins-pull";
  }
  // both present, L !== R
  if (B === null) return "conflict-copy";          // no common base -> never clobber
  if (B === L) return "pull";                       // only remote changed
  if (B === R) return "push";                       // only local changed
  return "merge";                                   // both changed
}

// The IO-free side of reconcileOne (issueFunctionalCoreShellsReDecide): once decide() has named the
// Action, WHICH effect to run is a pure function of the Action + a handful of already-resolved facts
// (read-only share? real tombstone? a bulk-delete guard tripped? confirmed local-absence?). Lifting that
// choice out of the imperative switch makes the SAFETY-CRITICAL decisions — restore-vs-remove, delete-
// remote-vs-guard, the read-only refusals — an exhaustively unit-testable table (finalize.test), while the
// shell keeps only the awaited IO. The shell resolves the async probes (io.exists / probePresence) to
// booleans as needed and executes the returned effect; no decision is re-made in the shell.
export type ReconcileEffect =
  | { kind: "noop" }                          // nothing to do (e.g. both sides absent, no stale base)
  | { kind: "setBaseInSync" }                 // in-sync + both present → record base from the local bytes
  | { kind: "clearBase" }                     // in-sync + both absent but a stale base lingers → drop it
  | { kind: "reportReadOnly" }                // a read-only share can't perform this write → surface it
  | { kind: "reportGuard" }                   // a bulk-delete guard tripped → refuse + surface, keep data
  | { kind: "reportReadOnlyCopy" }            // a conflict copy sitting on a READ-ONLY scope: un-syncable, offered to the mount keeper flow (panel CV7)
  | { kind: "reportPushGuard" }               // a bulk-PUSH-to-shared-source guard tripped → refuse the push, keep local, surface for confirmation (F2)
  | { kind: "push"; version: number; allowStamp: boolean } // upload local at CAS base `version`
  | { kind: "pull" }                          // download remote (guarded against a racing local edit)
  | { kind: "restore" }                       // delete-local w/o a tombstone → re-push (+ report kept-absent)
  | { kind: "keptAbsentReadOnly" }            // same, but read-only → can't restore; report kept-absent + read-only
  | { kind: "removeLocal" }                   // delete-local with a real tombstone, not guarded → remove
  | { kind: "deleteRemote"; version: number } // delete-remote, not guarded → executor re-probes absence, then CAS-deletes at `version`
  | { kind: "mergeOrConflict" };              // both sides diverged → three-way merge or conflict-copy

// Does this effect move BYTES (or a deletion) between the vault and the server? The report-only and
// base-bookkeeping outcomes are not work the user is waiting on, and counting them would make the status
// light blip on passes where nothing happened.
export function isTransferEffect(kind: ReconcileEffect["kind"]): boolean {
  switch (kind) {
    case "push": case "pull": case "restore": case "removeLocal": case "deleteRemote": case "mergeOrConflict":
      return true;
    case "noop": case "setBaseInSync": case "clearBase": case "reportReadOnly": case "reportReadOnlyCopy":
    case "reportGuard": case "reportPushGuard": case "keptAbsentReadOnly":
      return false;
  }
}

// Facts the shell resolves BEFORE finalize (all synchronous booleans / counts — no IO inside finalize):
export interface FinalizeFacts {
  readOnly: boolean;          // this vault is a read-only share (owner's version canonical; we push nothing)
  noResurrect: boolean;       // a SHARED source: keep a local-present/absent-without-tombstone file, but do NOT re-push it — re-pushing would resurrect a PEER's tombstone-pruned deletion on their vault (issueMountSharedSourceResurrection). Distinct from readOnly: genuine local EDITS still push.
  hasTombstone: boolean;      // the server holds a REAL deletion tombstone for this path (delete-local needs it)
  guardDelete: boolean;       // this pass's incoming delete-LOCAL batch exceeded the user threshold → HOLD for confirmation (D0041)
  guardBulkPush: boolean;     // this pass's local-only-NEW push batch TO A SHARED SOURCE exceeded the user threshold → HOLD for confirmation (issueMountSharedSourceResurrection F2). A base-loss re-first-contact makes every peer-deleted-but-still-local file look "brand-new local" → a mass push would resurrect the peer's whole deletion set; the same guard also confirms a legitimate large SEED of a shared folder. Only ever consulted for a local-only-new push (R absent, B null) on a noResurrect source.
  isConflictCopy: boolean;    // path is a conflict-copy file (a deliberately-local file on a read-only share)
  hasLocalBytes: boolean;     // local content is present (for the in-sync base-record)
  hasRmeta: boolean;          // the server has this path (for the in-sync base-record)
  hasBaseEntry: boolean;      // a base entry exists (for the in-sync stale-base clear)
  remoteVersion: number;      // rmeta?.version ?? 0 — the CAS base for push / edit-wins-keep-local
}

// Pure: Action + resolved facts → the single effect the shell executes. Mirrors reconcileOne's switch
// branch-for-branch; the ONLY behavioural subtlety preserved is that a plain `push` caches the scan-skip
// stat hint (allowStamp) while edit-wins-keep-local's re-push does not.
export function finalize(action: Action, f: FinalizeFacts): ReconcileEffect {
  switch (action) {
    case "in-sync":
      if (f.hasLocalBytes && f.hasRmeta) return { kind: "setBaseInSync" };
      if (!f.hasLocalBytes && !f.hasRmeta && f.hasBaseEntry) return { kind: "clearBase" };
      return { kind: "noop" };
    case "push":
      // A conflict copy on a read-only scope is ALSO an un-syncable local file. It used to be a silent noop (the 2026-07
      // noise-suppression choice: the primary's onReadOnly LOGS per pass), so the mount keeper flow ("Keep my edits")
      // never offered it and it stayed single-device until the mount was removed (panel CV7). It now has its OWN
      // report: a mount collects it into its read-only edits (offered to the keeper), the primary ignores it (quiet).
      if (f.readOnly) return f.isConflictCopy ? { kind: "reportReadOnlyCopy" } : { kind: "reportReadOnly" };
      // A LOCAL-ONLY-NEW push (R absent ⇒ !hasRmeta; decide only yields "push" with R absent when B is null) TO A
      // SHARED SOURCE. Two sub-cases, both of which avoid resurrecting a peer's deletion (issueMountSharedSource-
      // Resurrection). An "only-local-changed" push (R PRESENT ⇒ hasRmeta) is normal collaboration, never touched.
      if (f.noResurrect && !f.hasRmeta) {
        // A LIVE tombstone ⇒ the source EXPLICITLY deleted this path; a base-loss re-first-contact lost our base
        // so decide() mis-reads the still-local file as "new". KEEP it local, never push (would resurrect) and
        // never delete. This ALSO keeps it OUT of the F2 hold: routing a live-tombstoned path through the push-
        // hold, then a "Keep local" that stamps a base, would let the tombstone re-assert as removeLocal on the
        // next pass — silently deleting a file the user chose to keep (F2 HIGH critique). So the held set only
        // ever contains NO-tombstone paths, for which keepHeldPushes's base-stamp reaches a clean kept-local fixed point.
        if (f.hasTombstone) return { kind: "keptAbsentReadOnly" };
        // No tombstone but a MASS batch tripped the guard: a base-loss re-first-contact makes every peer-deleted-
        // but-still-local file look brand-new, so an un-held mass push would resurrect the peer's whole deletion
        // set — HOLD for confirmation (the same guard also confirms a legitimate large seed of a shared folder).
        if (f.guardBulkPush) return { kind: "reportPushGuard" };
      }
      return { kind: "push", version: f.remoteVersion, allowStamp: true };
    case "pull":
    case "edit-wins-pull":
      return { kind: "pull" };
    case "delete-local":
      // No tombstone ⇒ mere absence, never proof of deletion — restore to the server (or KEEP local without a
      // re-push when read-only, OR when noResurrect: a SHARED source where re-pushing would resurrect a peer's
      // tombstone-pruned deletion on their vault, issueMountSharedSourceResurrection). WITH a tombstone: refuse
      // if a mass-delete guard tripped, else remove. (onKeptAbsent fires in both no-tombstone-keep effects.)
      if (!f.hasTombstone) return (f.readOnly || f.noResurrect) ? { kind: "keptAbsentReadOnly" } : { kind: "restore" };
      if (f.guardDelete) return { kind: "reportGuard" };
      return { kind: "removeLocal" };
    case "delete-remote":
      // OUTGOING (your local delete → server): honored EXACTLY, no bulk gate (D0041 — genuine user input). The
      // executor still per-file re-probes real absence before tombstoning (issueFalseAbsenceDelete) — that's
      // correctness, not pushback: it only skips a file that actually still exists on disk.
      if (f.readOnly) return { kind: "reportReadOnly" };
      return { kind: "deleteRemote", version: f.remoteVersion }; // CAS base: the remote version this delete is based on (issueDeleteNoCasLostUpdate)
    case "edit-wins-keep-local":
      if (f.readOnly) return { kind: "reportReadOnly" };
      // edit-wins-keep-local fires ONLY when the REMOTE is ABSENT (decide: L present, R null, B present, L≠B) —
      // i.e. the source no longer has this file but our local copy diverged from base. On a SHARED source that
      // means a PEER deleted it (tombstone pruned) while we happened to edit our stale copy; pushing would
      // RESURRECT the peer's deletion (F1, issueMountSharedSourceResurrection). Keep our edited copy LOCALLY,
      // never re-push. (Live collaboration — the peer still HAS the file, R present — routes through push/merge
      // at decide()'s both-present branch, never here, so this never suppresses a genuine collaborative edit.)
      if (f.noResurrect) return { kind: "keptAbsentReadOnly" };
      return { kind: "push", version: f.remoteVersion, allowStamp: false };
    case "merge":
    case "conflict-copy":
      return { kind: "mergeOrConflict" };
  }
}

// The IO-free side of reconcileMergeOrConflict (same functional-core widening): once the remote is fetched
// and the current local re-read, the CHOICE among adopt-remote / keep-a-read-only-copy / push-a-clean-merge
// / conflict-copy is a pure function of a few booleans. The shell computes them (running merge3 only when a
// clean merge is even possible — it needs the fetched bytes) and executes the returned plan's writes.
export type MergePlan = "adoptRemote" | "readOnlyKeepCopy" | "pushMerged" | "conflictCopy";
export function planMerge(f: { cosmetic: boolean; readOnly: boolean; action: Action; canMerge: boolean; mergeClean: boolean; firstContactKeepCopy?: boolean }): MergePlan {
  if (f.cosmetic) return "adoptRemote";                             // EOL/trailing-newline-only diff → not a real conflict
  // Read-only: the source is canonical and we push nothing, so a divergence keeps the LOCAL version as a copy
  // on a KNOWN-base divergence (action==="merge") — and, for a scope composed over existing local data
  // (firstContactKeepCopy, a mount), ALSO on a NO-base first contact, so we never silently adopt-over-local
  // (R2-F1). A fresh read-only SHARE leaves the flag off and still adopts the owner's copy on first contact.
  if (f.readOnly) return (f.action === "merge" || f.firstContactKeepCopy) ? "readOnlyKeepCopy" : "adoptRemote";
  if (f.canMerge && f.mergeClean) return "pushMerged";              // both changed, non-overlapping → clean 3-way merge
  return "conflictCopy";                                            // overlapping / non-mergeable → remote wins, local kept as a copy
}

// Two text blobs are "cosmetically equal" if they differ ONLY by line-ending style (CRLF/CR vs LF)
// and/or trailing blank lines — i.e. the SAME note authored/saved on different OSes (Windows CRLF vs
// mobile LF). Such a pair must NEVER be treated as a conflict: on a first sync / adopt of two
// independent-but-identical copies, decide() has no common base and returns conflict-copy, which
// previously spawned a spurious conflict copy per file (the "46 false conflicts" report). Minimal +
// safe normalization: normalize EOL, strip trailing newlines. Real content differences still conflict.
export function sameIgnoringEol(a: Uint8Array, b: Uint8Array): boolean {
  const norm = (u: Uint8Array) => new TextDecoder().decode(u).replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  return norm(a) === norm(b);
}

// A CONNECTION-level failure — DNS can't resolve the host, connection refused/reset, network
// unreachable — means the SERVER is unreachable, so it hits EVERY file identically. Isolating it
// per-file (skip + log + continue) turns one outage into a flood of ~one-error-per-file and churns
// the whole vault pointlessly (field: a mobile resume that started syncing before DNS was ready
// logged 200+ "UnknownHostException" lines). Detect it so the reconcile loops ABORT the pass instead
// — the engine then goes offline + backs off ONCE. Matches only host-resolution + connection-
// establishment failures, NEVER a per-file content/read error (a corrupt chunk, a locked file, a
// full disk), which must stay isolated. Kept deliberately narrow (no bare "timeout"/"socket": a
// single huge-file read timeout is a per-file problem, not a whole-connection outage).
export function isConnectionError(e: unknown): boolean {
  const m = (e instanceof Error ? e.message : String(e)).toLowerCase(); // identity-exempt: an error message, not a path
  return /unknownhostexception|unable to resolve host|no address associated with hostname|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|enetunreach|network is unreachable|failed to fetch|fetch failed|err_name_not_resolved|err_internet_disconnected|err_connection_(refused|reset)|err_address_unreachable/.test(m);
}

// Files above this size are skipped (not synced) — reading them whole into RAM would
// OOM a mobile device (Obsidian's adapter/requestUrl don't stream). Overridable per deps.
export const DEFAULT_MAX_SYNC_BYTES = 200 * 1024 * 1024; // 200 MiB

// Bulk-delete guard (C2, widened): refuse to propagate deletions when the server manifest has
// LOST a suspicious fraction of our synced history — not just when it's exactly empty. A partial
// index (a restored-from-backup or reindexed-over-an-incomplete-dir manifest) advertises some
// files and silently drops others; treating those drops as deletions would wipe them on every
// device. Recoverable (re-delete to force); silent mass-loss is not, so we bias to guard.
export const BULK_DELETE_MIN = 6;      // don't second-guess tiny vaults
export const BULK_DELETE_RATIO = 0.5;  // >= half of base missing from a non-empty manifest = suspicious

// D0041: the user's INCOMING bulk-delete confirmation policy. Replaces the fixed ratio/empty-manifest
// heuristic + the cumulative rate guard (dropped: the paced-malicious-server threat it defended is outside
// the trusted-server model, D0007). The old `isSuspiciousBulkDelete` above is retained ONLY for the
// vault-SWITCH + single-path routes (different operations, not steady-state incoming sync).
export type BulkDeleteStrategy = "off" | "count" | "percent";
// HOLD an incoming delete-local batch for user confirmation? Pure. `deleteCount` = accepted base paths this
// pass would delete-local (a server/source tombstone batch); `baseCount` = accepted base size (the % base).
// off ⇒ never hold (apply immediately). count ⇒ hold when deleteCount > threshold files. percent ⇒ hold when
// deleteCount > threshold% of baseCount. A non-positive/invalid threshold or zero deletes ⇒ never hold.
export function bulkDeleteHold(strategy: BulkDeleteStrategy | undefined, threshold: number | undefined, deleteCount: number, baseCount: number): boolean {
  if (!strategy || strategy === "off" || deleteCount <= 0) return false;
  // Fail CLOSED on an invalid threshold (an ACTIVE gate with a broken number HOLDS for confirmation rather
  // than silently applying — the safe bias for a data gate; parseSettings normally prevents this). (R11-F4)
  if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) return true;
  if (strategy === "count") return deleteCount > threshold;
  return baseCount > 0 && (deleteCount / baseCount) * 100 > threshold; // percent
}

// Should a mass local-only-NEW push TO A SHARED SOURCE be HELD for confirmation? (F2, issueMountSharedSource-
// Resurrection). Only on a noResurrect (shared) source — own vaults seed freely. The batch = accepted local
// files with NO base AND absent from the source manifest: a base-loss re-first-contact makes every peer-
// deleted-but-still-local file look brand-new, so an un-held mass push would resurrect the peer's whole
// deletion set (and it equally confirms a legitimate large first seed). Reuses the incoming bulk-delete
// threshold knob (off / > N files / > N%); the % denominator is the ACCEPTED-LOCAL set, not the base — on a
// re-first-contact the base is empty, so a base denominator would divide by zero and never fire the percent gate.
// A built-in FLOOR (in FILES) for the bulk-push-to-shared guard. The push guard protects a PEER's data (a mass
// resurrection on their vault), so it must hold at AT LEAST this count no matter the LOCAL incoming-delete
// toggle — a different decision that happens to share a knob (issueMountPushGuardThresholdCoupling). This is a
// TRUE floor, not a fallback: it applies even when the delete guard is OFF *and* when the user set a HIGHER
// delete threshold (a partial base loss of, say, 30 files must not slip under a delete threshold of 50).
export const SHARED_PUSH_FLOOR = 10;
function computeBulkPushHold(d: ReconcileDeps, local: Map<string, unknown>, remote: Map<string, unknown>, tombstoned: Set<string>): boolean {
  if (!d.noResurrect) return false;
  // A live-tombstoned path is NOT a push candidate (finalize keeps it local, never held), so exclude it from
  // BOTH the numerator AND the percent denominator — else it inflates the count (over-hold) OR pads the base so
  // a sizable pruned-tombstone resurrection batch slips UNDER the percent threshold (un-held). Consistent on both.
  const notTombstoned = [...local.keys()].filter((p) => accepts(d, p) && !tombstoned.has(p));
  const wouldPushNew = notTombstoned.filter((p) => !d.base.get(p) && !remote.has(p)).length;
  // Hold if the user's ACTIVE incoming-delete gate trips (so a user who TIGHTENED it also tightens the push
  // guard) OR the raw count exceeds the built-in floor — whichever is stricter. The floor can't be weakened by
  // "off", a higher user threshold, or percent mode, since it protects someone else's vault (Finding-2 critique).
  const userHold = d.bulkDeleteStrategy && d.bulkDeleteStrategy !== "off"
    ? bulkDeleteHold(d.bulkDeleteStrategy, d.bulkDeleteThreshold, wouldPushNew, notTombstoned.length)
    : false;
  return userHold || wouldPushNew > SHARED_PUSH_FLOOR;
}

// At/above this size a DOWNLOAD is streamed to disk (never buffered whole) when the io
// supports it — which also lets it bypass the buffered size gate. Uploads still buffer
// (chunking reads the whole local file), so they stay gated.
export const STREAM_MIN_BYTES = 8 * 1024 * 1024; // 8 MiB

// How many files a whole-vault / delta reconcile processes concurrently (perf: the file loop was
// strictly sequential, so an initial sync of N notes cost ~N × 3 serial round-trips — minutes on a
// WAN). Each file is independent; JS is single-threaded so the shared base/cache/state mutations
// don't race (state.version is set once AFTER the pass, and pushFile deliberately never touches it).
// Kept MODEST so at most this many files buffer at once (per-file size gate bounds each) — safe on
// mobile. Within a file, chunk transfer is separately parallel (TRANSFER_CONCURRENCY). (Finding 1)
export const FILE_CONCURRENCY = 4;

// The whole-vault reconcile's SCAN-MODE decision, extracted as a pure total function (crit R+1,
// issueStateMachineOrphanedAndImplicit D2): doReconcileAll picked one of four modes from a 2^4 boolean
// space (forceConfigScan / forceFullScan / reset / noChange) with nested ifs. Naming the modes + the
// decision makes the selection exhaustively unit-testable in isolation (the model is decide()'s table).
//   noop         — nothing changed and no scan is due → record the floor + return, no reconcile.
//   full         — a history reset OR the slow full-scan cadence → whole-vault reconcileAll.
//   delta        — remote changes only → incremental reconcileDelta.
//   delta+config — a delta PLUS a due config-only re-hash (reconcileDelta then reconcileLocalConfig).
export type ReconcileMode = "noop" | "full" | "delta" | "delta+config";
export function decideReconcileMode(o: { forceConfigScan: boolean; forceFullScan: boolean; reset: boolean; noChange: boolean }): ReconcileMode {
  if (!o.forceConfigScan && !o.forceFullScan && !o.reset && o.noChange) return "noop";
  if (o.forceFullScan || o.reset) return "full";
  return o.forceConfigScan ? "delta+config" : "delta";
}

// After this many CONSECUTIVE failed pulls of the same (path, server-version), stop holding the poll
// cursor open for it — a genuinely-corrupt server copy would otherwise re-download every poll forever
// (R18). It's still re-attempted by the slow full scan and immediately re-tried when the server
// commits a NEW version for the path.
export const MAX_PULL_RETRIES = 5;

// Decide whether to HOLD the poll cursor for a file whose pull just failed. Returns true while the
// file is under its retry budget (hold → retried next poll); false once exhausted (let the cursor
// advance past it, and fire onPullExhausted once). A new server version for the path resets the count.
function holdForRetry(d: ReconcileDeps, path: string, version: number): boolean {
  if (!d.retryBudget) return true; // no budget wired → unbounded hold (pre-R18)
  const cur = d.retryBudget.get(path);
  const count = cur && cur.version === version ? cur.count + 1 : 1;
  d.retryBudget.set(path, { version, count });
  if (count >= MAX_PULL_RETRIES) { d.onPullExhausted?.(path); return false; }
  return true;
}

export interface ReconcileDeps {
  api: SyncApi; io: VaultIo; base: BaseStore; cache: ChunkCache; state: SyncState;
  // E2EE (D0104): the content codec. Absent ⇒ PLAIN_CODEC (today's bytes and hashes exactly). The base and
  // decide() hold IDENTITIES through it: sha256 on a plain vault, the cid on an encrypted one.
  codec?: ContentCodec;
  device: string;
  // Timestamp-ignore (the redesigned feature). SelfSync NEVER writes timestamps; `ignorePatterns` is the set
  // of frontmatter key patterns (e.g. "updated", "updated-*", "date modified") whose TIMESTAMP-VALUED lines
  // are excluded from content identity, so a timestamp-only diff isn't a change. Empty/undefined ⇒ masking
  // off (but EOL/BOM normalization in normalizedHash is ALWAYS on regardless). `excludedFolders` opts .md
  // paths out of masking (they still sync, and still get EOL normalization).
  ignorePatterns?: string[];
  excludedFolders?: string[];
  // Live on-disk stat for one path (scan-skip hint source; whole-vault uses io.list()).
  statOf?: (path: string) => { size: number; mtime: number } | undefined;
  maxSyncBytes?: number;
  readOnly?: boolean; // a read-only shared vault: pull only, NEVER mutate the server
  noResurrect?: boolean; // a SHARED mount source: keep an absent-without-tombstone file locally but do NOT re-push it (would resurrect a peer's tombstone-pruned deletion). Genuine local EDITS still push (unlike readOnly). issueMountSharedSourceResurrection.
  // A read-only scope COMPOSED OVER EXISTING LOCAL DATA (a composed-vault mount) — unlike a fresh whole-vault
  // read-only SHARE, its mount point may already hold the user's own notes, so a no-base first-contact
  // divergence must PRESERVE the local version as a copy (readOnlyKeepCopy), never silently adopt-over-it
  // (adoptRemote). Default false: a fresh read-only share still adopts the owner's canonical copy on first
  // contact without spamming copies. (R2-F1: pull-mount-over-existing-file silent data loss.)
  preserveLocalFirstContact?: boolean;
  // Panel H2 (2026-09-11): is the plugin instance that started this pass still alive? Checked between items in
  // isolatedPass so an in-flight pass stops writing the vault (and persisting its base) once the host has unloaded
  // the instance — otherwise a torn-down instance's pass ran to completion beside the NEW instance, two writers of
  // one vault and one data.json (the engine's terminal `unloading` guarded only the state repaint, not the effect).
  alive?: () => boolean;
  // Per-device selective-sync filter. A path this returns false for is skipped ENTIRELY
  // (no pull, no base, no delete): a replica that doesn't ACCEPT a path must never record a
  // base for it, or a dropped/filtered write turns into a phantom deletion of the device that
  // DOES hold it (the data-resurrection twin). Notes always accept; `.obsidian/` is opt-in.
  accepts?: (path: string) => boolean;
  onConflict?: (path: string, copy: string) => void;
  onBaseChanged?: () => void;
  onGuard?: (path: string) => void; // fired per path HELD by the incoming bulk-delete confirmation (D0041) — the plugin collects these into the pending-review set
  // SR-47 rewrite-loop breaker: asked before every push with the content about to go up; true ⇒ HOLD (nothing written
  // anywhere, onFlipHeld fired, re-evaluated next pass). The caller's FlipGuard recognises content RETURNING to an
  // earlier value — the signature of two writers bouncing one file — and lifts the hold on a genuinely new value.
  pushFlipHold?: (path: string, hash: string, bytes?: Uint8Array) => boolean; // bytes (when text) let the caller compare SHAPES too (a stamper's rounds)
  onFlipHeld?: (path: string) => void;
  onPushGuard?: (path: string) => void; // fired per LOCAL-ONLY-NEW path HELD by the bulk-push-to-shared-source guard (F2) — the plugin collects these into a pending-push-review set (never resurrect a peer's mass deletion, never blind-seed a shared folder). Reuses the bulkDeleteStrategy/Threshold knob.
  // D0041: user-configurable INCOMING bulk-delete confirmation. When a full/delta pass would delete-LOCAL more
  // than the chosen threshold (off ⇒ never; count ⇒ > N files; percent ⇒ > N% of the accepted base), those
  // deletions are HELD (reportGuard) for the user to confirm, instead of a fixed ratio heuristic. Undefined ⇒
  // treated as "off" (apply immediately). OUTGOING (local→server) deletes are never gated here (exact).
  bulkDeleteStrategy?: BulkDeleteStrategy;
  bulkDeleteThreshold?: number;
  onSkip?: (path: string, bytes: number) => void; // fired when a too-large file is skipped
  onReadOnly?: (path: string) => void; // fired when a local change can't sync (read-only vault)
  onReadOnlyCopy?: (path: string) => void; // fired for a CONFLICT COPY on a read-only scope (panel CV7) — a mount offers it to the keeper flow
  // Progress feedback: the number of files still PENDING transfer this pass (drives to 0). Fired at
  // the start and as each pending file completes — the consumer should throttle. Files that don't need
  // syncing are never counted, so this is "work left", not "files examined". Used for the "N pending" text.
  onProgress?: (pending: number) => void;
  // A SINGLE-PATH transfer is starting / has finished, `failed` telling the consumer the pass THREW (so a
  // status surface can hold its state rather than flash a false resting one). onProgress
  // counts a BULK pass and leaves a one-file save at 0 pending, which effectivePhase reads as idle - so
  // the status light sat on green for the whole upload of your own edit. This is the one-file equivalent:
  // true just before a real transfer effect runs, false when the route returns, THROWN OR NOT. Silent for
  // a no-op pass, so an unchanged re-save cannot blip the light (that is the flicker the pending gate kills).
  onPathWork?: (busy: boolean, failed?: boolean) => void;
  // This path has been reconciled against the server - transfer, no-op or refusal alike - so whatever the
  // consumer believed was outstanding for it is now settled. Fires once per reconcilePath, on every exit.
  onPathSettled?: (path: string) => void;
  // Per-file DECISION trace (level: trace). Without it the log could say a pass ran but never what it
  // decided for which file - the first question anyone asks of a sync bug.
  onDecision?: (path: string, action: string, effect: string) => void;
  // Coarse SUB-PHASE of a full reconcile (fetching the remote manifest → scanning local files →
  // reconciling), so a caller can surface WHERE a long initial pass is (the connect path drives the
  // "Connecting…" detail + a timed log from this). Fires only on the paths that wire it; a no-op otherwise.
  onStage?: (stage: string) => void;
  // A config file whose reconcile can't be resolved additively — a removal (base present →
  // gone) or a same-file divergence. NEVER auto-deleted (could lose data a device merely
  // couldn't hold) and NEVER auto-pulled-back (would resurrect a genuine removal); recorded
  // for user adjudication instead. `reason` is the decided action, for the UI/log.
  onConfigConflict?: (path: string, reason: string) => void;
  // A config path that reconciled CLEANLY (added/edited/removed/in-sync, not a divergence) —
  // so any stale "config difference" recorded for it can be pruned. Keeps the pending set current.
  onConfigResolved?: (path: string) => void;
  // A remote `.obsidian/` change being APPLIED to this device, with its server-recorded provenance
  // (meta.author/deviceId/deviceName). Recorded so the post-apply reload notice can attribute the change
  // to its SOURCE — the trigger for whether to notify (another person / another device), never the
  // vault's shared/private status. Config-only (gated to CONFIG_PREFIX in applyPull) so note pulls don't
  // pay for it; fires before the write, so a subsequent race-abort just leaves an unread entry.
  onRemoteConfig?: (path: string, meta: FileMeta) => void;
  // A config/plugin path this device is DELETING because a peer removed it (an incoming tombstone → removeLocal).
  // Carries the tombstone's provenance so the plugin can fire the same source-of-change notice as an upsert
  // (issueDeletionProvenanceUnnotified). Config-only (gated to CONFIG_PREFIX in the removeLocal branch).
  onRemoteConfigDelete?: (path: string, provenance: { author?: string; deviceId?: string; deviceName?: string }) => void;
  // One file failed to reconcile. Logged and skipped — a single file must never abort the
  // whole sync (a filtered conflict-copy push once threw here and killed every file's sync).
  onFileError?: (path: string, err: unknown) => void;
  // Pushes the server REJECTED (CommitRejectedError: bad path / size / hash — not a race), keyed by path
  // to the local content hash that was refused. While the file's content is unchanged the push is HELD
  // (onPushHeld) instead of re-chunked, re-uploaded and re-refused on every pass: with ~500 such files a
  // no-op reconcile took minutes and starved the UI (owner report 2026-09-07). Owned by the caller so it
  // spans passes and resets on plugin reload; an edit changes the hash and the push is tried again.
  // Keyed by pathidentity.identityKey, so a hold survives a change of spelling for the same file.
  rejectedPushes?: Map<string, string>;
  onPushHeld?: (path: string) => void;
  // CASE-AWARE PATH IDENTITY (issueCasePathDivergence). On a case-insensitive filesystem (Windows, macOS, iOS)
  // `4 Archive/x.md` and `4 archive/x.md` are ONE file, but the server's index and this base are exact-case.
  // When a folder's capitalisation diverges (a case-only rename on one device), the local listing shows a
  // path with no exact server/base key while a case-fold match exists: decide() then sees a brand-new local
  // file (push -> the server refuses it: 'a path differing only in case or Unicode form already exists') plus a server file
  // the presence re-probe says is still present - so the two never converge, and EDITS under the local
  // spelling never sync. Owner's vault 2026-09-07: ~500 such files, every pass. With this flag the local
  // spelling is ALIASED to the existing server/base key for sync identity (reads/writes go through the
  // adapter, which resolves either spelling on such a filesystem); nothing is renamed anywhere. Off on a
  // case-SENSITIVE filesystem (Linux, Android), where the two spellings really are two files.
  caseInsensitivePaths?: boolean;
  // NFC and NFD spellings of one name are ONE file (macOS / iOS). Never set on Windows: NTFS keeps both forms
  // as distinct files. Read together with caseInsensitivePaths through pathFs(d) — see pathidentity.ts.
  normalizationInsensitivePaths?: boolean;
  onPathAliased?: (localPath: string, canonicalPath: string) => void;
  // Identity keys (pathidentity.identityKey) of files held because the server or the base holds two spellings of
  // them. The caller owns the Set so it outlives a pass: a full pass REBUILDS it (it sees the whole truth), a delta
  // pass only adds, and the event path only reads — an event on a held file is refused, never reconciled.
  ambiguousPaths?: Set<string>;
  // Remote files present on the server that this device is set NOT to sync (a config surface is off, or
  // a community plugin isn't in the allowlist). Reported so the UI can tell the user WHAT is waiting and
  // how to adopt it — otherwise these look like "stuck" pending work that never transfers.
  onDeclined?: (paths: string[]) => void;
  // The community-plugin ids present ON THE SERVER (from the full manifest). Reported so a device that
  // doesn't have those plugins installed — e.g. a brand-new vault adopting an existing one — can still
  // SEE and adopt them (ticking one pulls its files, which installs it). Fires on the full-scan path.
  // Community-plugin ids the server holds + the AUTHENTICATED committer of each plugin's main.js (the
  // EXECUTABLE — not manifest.json, which a peer could leave alone while overwriting the code). Sourced from
  // the manifest this reconcile already fetched, so the autopilot classifies own-vs-peer without extra
  // network + always against the current code. author undefined = unknown (pre-provenance / no main.js).
  onRemotePlugins?: (plugins: { id: string; author?: string }[]) => void;
  // O(1) local size for one path (RS-3 incremental reconcile), so the size gate works without a
  // whole-vault io.list(). Absent ⇒ 0 (reconcileOne reads the file to hash it anyway).
  localSizeOf?: (path: string) => number;
  // D0019: fired for a local file KEPT + pushed back because it was absent from the server with NO
  // deletion tombstone (the tombstone-authoritative "restore, never destroy" branch). Normally this
  // is a legitimate keep; when the server's deletion history was RESET (history_floor advanced past
  // the client's stored floor, or the version rewound), these are AMBIGUOUS — a pruned deletion or a
  // never-synced file — so main batches them into ONE notice for the user to review, instead of
  // silently resurrecting them. Purely observational: it never changes the keep-and-push behavior.
  onKeptAbsent?: (path: string) => void;
  // Bounded-retry budget for a remote file whose pull keeps FAILING (R18): a genuinely-corrupt server
  // copy (bad manifest / bit-rot) fails its integrity check every time, and the cursor-hold (R14
  // sync#1) would otherwise re-download it on EVERY poll forever. Keyed by path → {version, count} of
  // CONSECUTIVE failures at that server version; after MAX_PULL_RETRIES the cursor is allowed to
  // advance past it (stop re-pulling) and onPullExhausted fires once. A NEW version for the path (the
  // server re-committed → likely fixed) resets the count; a success clears it. In-memory, plugin-owned
  // so it persists across passes. Absent ⇒ unbounded hold (the pre-R18 behavior).
  retryBudget?: Map<string, { version: number; count: number }>;
  onPullExhausted?: (path: string) => void; // a file's server copy failed to download MAX times — surface it
}

// ---- Shared reconcile primitives (B1: these were copy-pasted across reconcileAll / reconcileDelta /
// reconcilePath / switchTo / reconcileLocalConfig with subtle drift; one home each so the safety-critical
// contracts — selective sync, bulk-delete guarding, cursor holding, per-file error isolation — can't diverge.)

// Selective-sync predicate: a path is accepted unless a per-device filter is set and rejects it. A path
// this device doesn't accept is skipped ENTIRELY (no pull, no base, no delete) — see ReconcileDeps.accepts.
function accepts(d: ReconcileDeps, path: string): boolean { return !d.accepts || d.accepts(path); }

// The accepted-only base set — the ONE denominator every bulk-delete guard measures against (B1): a stale
// base entry for a path this device no longer accepts is never a deletion candidate, so counting it would
// dilute the ratio and let a genuine mass delete slip under the guard (DI-R2). One home so the three guard
// sites (reconcileAll / reconcileDelta / reconcilePath) can't drift on how the denominator is computed.
function acceptedBasePaths(d: ReconcileDeps): string[] { return d.base.paths().filter((p) => accepts(d, p)); }

// The STATELESS per-pass bulk-delete ratio predicate — RETAINED only for the vault-SWITCH + single-path
// routes (a switch is a one-shot repoint; a single-path event is one file). The steady-state INCOMING sync
// paths (reconcileAll/reconcileDelta) now use the user-configurable bulkDeleteHold (D0041) instead. True when
// this pass would delete a suspicious fraction of `universe` — a wholesale-empty manifest (index-loss signal)
// or >= BULK_DELETE_RATIO of a non-tiny universe.
function isSuspiciousBulkDelete(universe: number, deletes: number, emptyManifest: boolean): boolean {
  return universe > 0 && (emptyManifest
    || (universe >= BULK_DELETE_MIN && deletes / universe >= BULK_DELETE_RATIO));
}

// Set the poll cursor to the server's authoritative version, but NEVER advance past the earliest change
// that FAILED this pass — hold it just below so the next incremental poll re-fetches + retries it (R14
// sync#1). ASSIGN, not max: a server rewind (reindex/restore, V_s < V_c) must converge, not pin the
// cursor high forever and re-run a full reconcile every idle poll (CONC-R2#3).
function advanceCursor(d: ReconcileDeps, authoritativeVersion: number, failedVersions: number[]): void {
  const minFailed = failedVersions.length ? Math.min(...failedVersions) : Infinity;
  d.state.version = Number.isFinite(minFailed) ? Math.min(authoritativeVersion, minFailed - 1) : authoritativeVersion;
}

// Run each file op under the shared error-isolation contract (Finding 1 / R14 / R18): a whole-CONNECTION
// failure ABORTS the pass (isConnectionError → the engine goes offline+backoff ONCE, not one-error-per-
// file); any other per-file error is ISOLATED (logged, and the cursor held below it for retry until its
// budget runs out). `run` does the work for one path; `versionOf` maps a failed path to the server
// version to hold; `onDone` fires per completed path (progress). Held versions are pushed into `failed`.
async function isolatedPass(
  d: ReconcileDeps,
  items: string[],
  failed: number[],
  run: (p: string) => Promise<void>,
  versionOf: (p: string) => number | undefined,
  onDone: (p: string) => void,
): Promise<void> {
  let connAbort: unknown = null; // a server-unreachable error aborts the whole pass
  await mapPool(items, FILE_CONCURRENCY, async (p) => {
    if (connAbort) throw connAbort; // server unreachable — stop; don't per-file-log the remaining files
    if (d.alive && !d.alive()) return;   // the instance was unloaded mid-pass — touch nothing further (panel H2, SR-44)
    try {
      await run(p);
      d.retryBudget?.delete(p); // reconciled cleanly → reset any failure budget for this path (R18)
    } catch (e) {
      if (isConnectionError(e)) { connAbort = e; throw e; } // whole-connection failure → abort → engine offline+backoff
      d.onFileError?.(p, e);
      const v = versionOf(p);
      if (v !== undefined && holdForRetry(d, p, v)) failed.push(v); // hold below a failed change; stop after MAX (R18)
    } finally {
      onDone(p);
    }
  });
}

// (size,mtime) match the base's stamp ⇒ the file is unchanged since we last confirmed it equals base,
// so its content is still base.hash — the scan-skip heuristic shared by reconcileLocalConfig + reconcileOne
// (a write bumps mtime). Lets a pass run OFTEN without re-hashing every synced file.
function baseStatUnchanged(be: { size?: number; mtime?: number } | null | undefined, st: { size: number; mtime: number } | undefined): boolean {
  return !!(be && st && be.size === st.size && be.mtime === st.mtime);
}

// decide() yields pull / edit-wins-pull / merge / conflict-copy ONLY when the remote is present, but it
// returns an opaque Action string, so the compiler can't correlate that with rmeta. Assert the invariant
// with a clear message (B3) instead of a bare `rmeta!` — which would throw a cryptic "cannot read
// properties of undefined" if the invariant ever broke. Keeps decide() a pure hash-only truth table
// (carrying the FileMeta in a discriminated Action would degrade that; the value here is a CHECKED access).
function requireRemote(rmeta: FileMeta | undefined, action: Action): FileMeta {
  if (!rmeta) throw new Error(`reconcile invariant: decide()=${action} requires a remote file, but none was present`);
  return rmeta;
}

// The hidden config surface. Config paths follow additive + adjudicated semantics, distinct
// from the note reconcile's auto-delete/conflict-copy behavior (see reconcileOne).
const CONFIG_PREFIX = ".obsidian/";
function isConfig(path: string): boolean { return path.startsWith(CONFIG_PREFIX); }

async function readOrNull(io: VaultIo, path: string): Promise<Uint8Array | null> {
  try { return await io.read(path); } catch { return null; }
}

// The three DISTINGUISHABLE outcomes of reading a local file for reconciliation. Modeling them as a
// TAGGED union (not `Uint8Array | null` + a separate presence flag) makes the C1/R10 invariant a
// first-class, named state: "present but unreadable" (an AV lock / unhydrated cloud placeholder / FS
// hiccup on a file the vault reports PRESENT) is `unreadable`, NEVER `absent` — so it can't be silently
// forged into the deletion decide() would draw from a null local. The dangerous case now has a name the
// reconcile boundary must branch on, instead of a null that reads identically to a real deletion.
type LocalContent =
  | { kind: "present"; bytes: Uint8Array }
  | { kind: "absent" }
  | { kind: "unreadable" };

// Read a local file into a LocalContent. `reportedPresent` is the vault's own presence answer (io.exists):
// a null read while the vault says PRESENT is `unreadable` (transient, never a deletion); a null read
// while genuinely absent is `absent`. The type-level form of the old C1 read-failure guard.
async function readLocalContent(io: VaultIo, path: string, reportedPresent: boolean | undefined): Promise<LocalContent> {
  const bytes = await readOrNull(io, path);
  if (bytes !== null) return { kind: "present", bytes };
  return reportedPresent ? { kind: "unreadable" } : { kind: "absent" };
}

// The three distinguishable outcomes of a DIRECT per-path presence probe — the delete-REMOTE analogue of
// LocalContent (issueBoolPredicatesNoRefinedType). `indeterminate` (the probe threw, or none is available)
// is a NAMED state, never folded into `present` via a bool: it means "couldn't tell", which is DISTINCT
// from "confirmed here". Only a definitive `absent` may drive a tombstone, so the caller branches on the
// type rather than on a boolean that had erased that difference.
export type ProbedPresence = "present" | "absent" | "indeterminate";

// Probe whether `path` is on disk via a DIRECT per-path check (io.exists, else a read) — NEVER the
// directory LISTING. A listing UNDER-REPORTS when a directory fails to enumerate (io.list swallows a
// per-dir error), a cloud-drive placeholder (OneDrive Files-On-Demand) isn't hydrated, or an OS/AV lock
// hides a file — so a file that is STILL THERE looks absent. Any uncertainty (probe throws, or no probe
// available) is `indeterminate`, so a transient / placeholder absence is never mistaken for a deletion.
// This is the delete-REMOTE analogue of delete-local's "a real tombstone, not mere absence" (issueFalseAbsenceDelete).
export async function probePresence(io: VaultIo, path: string): Promise<ProbedPresence> {
  try {
    if (io.exists) return (await io.exists(path)) ? "present" : "absent";
    return (await readOrNull(io, path)) === null ? "absent" : "present";
  } catch {
    return "indeterminate"; // couldn't determine → treat as present; never tombstone on uncertainty
  }
}

function nowUtc(): Date { return new Date(); }

// RS-4 (Round-7 scale): cap the merge-ancestor TEXT kept in the base. The base stored full text for
// every mergeable file, so a large-text vault held a second full copy in RAM and re-serialized all
// of it to data.json on every base change. Keep text only for reasonably-sized text files (the
// common note); a larger text file falls back to hash-only base — it can still sync, it just
// conflict-copies instead of 3-way-merging on divergence (fine for a 1 MB+ note, which is rare).
export const MAX_BASE_TEXT_BYTES = 1024 * 1024; // 1 MiB

// Record a file's post-sync state as the new base (text kept only if mergeable AND under the cap).
function setBase(d: ReconcileDeps, path: string, bytes: Uint8Array, hash: string): void {
  const keepText = isMergeable(path, bytes) && bytes.length <= MAX_BASE_TEXT_BYTES;
  d.base.set(path, keepText ? { hash, text: new TextDecoder().decode(bytes) } : { hash });
  d.onBaseChanged?.();
}

// The timestamp-ignore patterns that apply to THIS path: the configured set for a managed markdown note
// (feature on, `.md`, not `.obsidian/` config, not an excluded folder), else []. Note EOL/BOM normalization
// in normalizedHash is ALWAYS applied regardless of this — only frontmatter timestamp-key MASKING is gated
// here. Config (`.json`/`.css`, or any `.md` under `.obsidian/`) is never masked (a `created:` in a config
// must stay significant).
function ignorePatternsFor(d: ReconcileDeps, path: string): readonly string[] {
  if (!d.ignorePatterns || d.ignorePatterns.length === 0) return [];
  if (!path.endsWith(".md") || isConfig(path) || isExcluded(path, d.excludedFolders ?? [])) return [];
  return d.ignorePatterns;
}

// The base's CONTENT-IDENTITY hash (EOL/BOM normalized; timestamp keys masked where they apply): prefer the
// ALWAYS recomputed from the stored base text (present for every mergeable text note under the 1 MiB
// cap) — never read from a cached field. A stored hash would depend on both the user's ignore keys and
// the normalisation algorithm, so a persisted value goes stale silently (1.8.x wrote one; 1.9.0 stopped;
// 1.30.6 changed the algorithm), and this function used to TRUST it over recomputation
// (issueNormHashDeadPersistedField). Undefined ⇒ no identity available (a >1 MiB / non-text base) so the
// cosmetic override can't fire for it — it conflict-copies on a raw diff as before (rare; documented).
async function baseNormHash(d: ReconcileDeps, path: string, baseEntry: BaseEntry | null): Promise<string | undefined> {
  if (!baseEntry) return undefined;
  if (baseEntry.text !== undefined) return normalizedHash(new TextEncoder().encode(baseEntry.text), ignorePatternsFor(d, path));
  return undefined;
}

// Bring a remote file down. Large files stream straight to disk (never held whole in RAM)
// when the io supports it; otherwise fetch + write buffered. Base is set to the remote hash;
// the mergeable base TEXT is kept only on the buffered path (streamed files are large and
// non-mergeable, so their base is hash-only).
// If the on-disk content no longer matches what the reconcile decision was based on
// (`expectLocalHash`, null = "expected absent"), a local edit/CREATE raced this pull — preserve
// it as a conflict copy before we overwrite. Covers a racing edit of a present file AND a racing
// create of an expected-absent path (DI-3 / DI-R2#2 / DI-R2#4).
// Returns the conflict-copy path it wrote (so a caller whose subsequent write FAILS can remove the
// now-orphaned copy), or null if no race was detected. The copy name is tagged with the CURRENT
// content's hash — never a stale pre-fetch hash — so the tag always matches the copy's bytes.
// A discriminated union, NOT an overloaded `string|null` channel (issuePatternUntaggedShouldAdopt): a
// raced CONFIG path (`config-race`) is type-distinct from a written note conflict-copy (`copy`), so a
// caller can never conflate the adjudication marker with a real copy path (the old design smuggled a
// magic leading-NUL sentinel through the path return — a representable-illegal state). (R13-CR1 / DI-3)
type RaceOutcome = { kind: "none" } | { kind: "config-race" } | { kind: "copy"; path: string };
async function conflictCopyIfRaced(d: ReconcileDeps, path: string, expectLocalHash: string | null): Promise<RaceOutcome> {
  const cur = await readOrNull(d.io, path);
  const curHash = cur ? await codecOf(d).fileIdentity(path, cur) : null;
  if (curHash !== expectLocalHash && cur) {
    // Panel ID1 (2026-09-11): the push→in-sync override stamps the scan-skip hint on a file whose RAW hash differs
    // from base (a cosmetic / timestamp-only local change). The next full pass trusts the hint (localHash := base
    // hash); a remote edit decides `pull`; and this seam then saw raw(cur) ≠ expected → a conflict copy of a
    // stamp-only local — the "phantom copy" UCA-49 was supposed to have closed, reappearing on reconnect. If the
    // current bytes are IDENTITY-equal to base there is nothing genuine to preserve: no copy, the pull proceeds.
    if (!isConfig(path) && isMergeable(path, cur)) {
      const be = d.base.get(path);
      const bn = be ? await baseNormHash(d, path, be) : undefined;
      if (bn !== undefined && (await normalizedHash(cur, ignorePatternsFor(d, path))) === bn) return { kind: "none" };
    }
    if (isConfig(path)) {
      // A local `.obsidian/` file was rewritten (by its own plugin) DURING this clean pull → a genuine
      // config divergence. Config uses ADJUDICATION, never note-style copies: a stray `(conflict …).json`
      // would be pushed as junk config AND the resolver can't surface it. Record it + tell the caller
      // to leave the raced local edit in place for the user to adjudicate. (R13-CR1)
      d.onConfigConflict?.(path, "local edit raced a pull");
      return { kind: "config-race" };
    }
    const copy = conflictCopyName(path, d.device, nowUtc(), curHash?.slice(0, 6) ?? "");
    await d.io.write(copy, cur);
    d.onConflict?.(path, copy);
    return { kind: "copy", path: copy };
  }
  return { kind: "none" };
}

// Thrown from the streamed-pull seam guard when the racing edit is a CONFIG file: config uses ADJUDICATION
// (onConfigConflict), never a note-style conflict copy, so the pull must ABORT (leave the local edit in
// place) rather than overwrite. Caught in applyPull → return; it never escapes applyPull, so a caller's
// isConnectionError check can't misread it. (Only reachable for a >8 MiB `.obsidian/` file.)
class StreamRaceAbort extends Error { constructor() { super("stream race: config adjudication"); this.name = "StreamRaceAbort"; } }

// `expectLocalHash` is the local content hash the reconcile decision was based on. `guardRace`
// is true for reconcile-driven pulls (a racing local edit/create must be preserved) and false for
// explicit overwrites (a switch or user adjudication, where adopting remote IS the intent).
async function applyPull(d: ReconcileDeps, path: string, rmeta: FileMeta, expectLocalHash: string | null = null, guardRace = false): Promise<void> {
  // Record the incoming change's provenance (config only) BEFORE any write, so the post-reload notice can
  // attribute it to its source. Cheap map-set; the plugin filters + consumes it on flush.
  if (path.startsWith(CONFIG_PREFIX)) d.onRemoteConfig?.(path, rmeta);
  if (rmeta.size >= STREAM_MIN_BYTES && d.io.appendWrite) {
    // Streamed large file. The racing-edit check runs in the temp-write→rename SEAM (beforeRename), NOT
    // before streaming: streamFileToDisk writes to a temp and only renames over `path` in close(), so `path`
    // is UNTOUCHED until the rename — a save landing DURING the multi-second stream is caught here and
    // preserved, closing the large-file loss window (issueStreamedPullMidEditLoss; the buffered path already
    // re-checks after the fetch). conflictCopyIfRaced reads the ORIGINAL on-disk file (which still holds the
    // racing edit), NEVER the post-rename result — so it can't relaunder wrong bytes into base like the
    // retired post-write re-read; base is set ONLY to rmeta.hash.
    let seamRace: RaceOutcome = { kind: "none" };
    const beforeRename = guardRace
      ? async () => {
          seamRace = await conflictCopyIfRaced(d, path, expectLocalHash);
          if (seamRace.kind === "config-race") throw new StreamRaceAbort(); // >8 MiB config: adjudicate, never overwrite
        }
      : undefined;
    try {
      if (await streamFileToDisk(d, path, rmeta.chunks, rmeta.size, rmeta.hash, beforeRename, rmeta.cid, rmeta.path)) {
        d.base.set(path, { hash: remoteIdentity(codecOf(d), rmeta) });
        d.onBaseChanged?.();
        return;
      }
    } catch (e) {
      if (e instanceof StreamRaceAbort) return; // config-race adjudicated: no copy written, local intact, onConfigConflict already fired
      // Do NOT delete a seam conflict copy on failure (issueStreamedPullMidEditLoss / critic finding).
      // beforeRename runs AFTER the hash-verify, so once a copy exists the only thing that can throw is
      // close(); if it throws AFTER the rename applied, `path` is already REMOTE and the copy is the SOLE
      // surviving racing edit — deleting it would LOSE the user's data. A redundant conflict copy (bytes ==
      // the current file) is cosmetic + recoverable; a lost edit is not. (close() must never throw after the
      // rename succeeds — see openAppend's contract — so a normal before-rename failure leaves a harmless dup.)
      throw e;
    }
    // Defensive fallback: streamFileToDisk returns false ONLY when io.appendWrite is absent, which the branch
    // guard already excluded — unreachable today. Kept as a safe buffered pull with its own racing-edit check.
    const bytes = await fetchVerified(d, rmeta);
    const race: RaceOutcome = guardRace ? await conflictCopyIfRaced(d, path, expectLocalHash) : { kind: "none" };
    if (race.kind === "config-race") return;
    try {
      await d.io.write(path, bytes);
    } catch (e) {
      if (race.kind === "copy") { try { await d.io.remove(race.path); } catch { /* best-effort cleanup */ } } // path untouched on a buffered-write throw → the copy is a redundant dup
      throw e;
    }
    setBase(d, path, bytes, remoteIdentity(codecOf(d), rmeta));
    return;
  }
  const bytes = await fetchVerified(d, rmeta);
  // Buffered path: check AFTER the fetch (catches a save that landed during the multi-chunk fetch).
  const race: RaceOutcome = guardRace ? await conflictCopyIfRaced(d, path, expectLocalHash) : { kind: "none" };
  if (race.kind === "config-race") return; // config race → adjudicate, don't overwrite
  try {
    await d.io.write(path, bytes);
  } catch (e) {
    // Orphan cleanup, matching the streamed path (R14 sync#4): the write failed and nothing was
    // overwritten, so a racing-edit conflict copy is just a redundant duplicate of the unchanged
    // local file — remove it before propagating, so we don't surface a spurious conflict.
    if (race.kind === "copy") { try { await d.io.remove(race.path); } catch { /* best-effort cleanup */ } }
    throw e;
  }
  setBase(d, path, bytes, remoteIdentity(codecOf(d), rmeta));
}

// R13: cheap periodic pass — re-hash ONLY `.obsidian/` config files (small + few) to catch a LOCAL
// config edit/removal that fired no reliable event (esp. mobile, which lacks the `raw` watcher),
// WITHOUT re-hashing the whole vault. Remote config changes arrive via the delta; a missed local
// NOTE edit is caught by the slower whole-vault scan (doReconcileAll's forceFullScan), not here.
export async function reconcileLocalConfig(d: ReconcileDeps): Promise<void> {
  const local = aliasLocalPaths(d, await d.io.list(), d.base.paths(), d.base.paths());
  const candidates = new Set<string>();
  for (const p of local.keys()) if (isConfig(p)) candidates.add(p);
  for (const p of d.base.paths()) if (isConfig(p)) candidates.add(p); // catch a LOCAL removal (base present, file gone)
  for (const p of candidates) {
    if (!accepts(d, p)) continue;
    const be = d.base.get(p);
    const st = local.get(p);
    // Fast-path (perf): if the on-disk (size, mtime) match the stamp from the last time we confirmed
    // this file equals its base, it hasn't changed — skip the read + SHA-256 entirely. This is what
    // lets the scan run OFTEN (mobile has no live `raw` event) without re-hashing every synced plugin's
    // bytes each pass. Same (size,mtime) heuristic the whole-vault scan uses (a write bumps mtime).
    if (baseStatUnchanged(be, st)) continue;
    const cur = await readOrNull(d.io, p);
    const curHash = cur ? await codecOf(d).fileIdentity(p, cur) : null;
    if (curHash === (be?.hash ?? null)) {
      // Unchanged vs base, but the stat stamp was missing/stale — record it so the NEXT scan skips
      // the hash (the stamp is dropped on restart, so the first post-restart scan re-hashes once).
      if (st && cur) d.base.stampStat(p, st.size, st.mtime);
      continue;
    }
    try {
      const rmeta = await d.api.fileMeta(p);
      await reconcileOne(d, p, { rmeta: rmeta ?? undefined, localSize: cur?.length ?? 0, locallyPresent: local.has(p) });
    } catch (e) {
      if (isConnectionError(e)) throw e; // server unreachable → abort the config pass (for-loop) → engine offline
      // Isolate EVERY per-file error (R14 sync#2), matching reconcileAll/reconcileDelta — not only
      // CommitConflictError. A momentarily-unreadable config file (AV lock, cloud-drive placeholder)
      // throws the "present but couldn't be read" guard, and re-throwing it here escaped to
      // doReconcileAll → drove the whole engine offline + forced a full re-hash every ~120s.
      d.onFileError?.(p, e);
    }
  }
}

// Fetch a remote file's chunks and VERIFY the reassembly hashes to the claimed value before it's
// used anywhere (written, merged, or adopted on a switch). A corrupt chunk blob (bit rot / bad
// restore) would otherwise be written to the user's note and laundered into "known-good" base, then
// re-served to every device. On mismatch we throw; reconcileAll's per-file guard logs + skips it,
// leaving the good local copy untouched while the rest of the sync proceeds.
async function fetchVerified(d: ReconcileDeps, meta: FileMeta): Promise<Uint8Array> {
  const codec = codecOf(d);
  // E2EE (D0101, spec section 4.3): a row without cid in an encrypted vault is never written; the whole-file
  // check is the cid over the plaintext (the cache holds plaintext, so the frame hash cannot be recomputed).
  if (codec.encrypted && !meta.cid) {
    throw new Error(`'${meta.path}' has no cid in an encrypted vault — not applying (a pre-E2EE row or a buggy client)`);
  }
  const bytes = await fetchFileBytes(d.api, d.cache, meta.chunks, codec);
  const got = await codec.fileIdentity(meta.path, bytes);
  const expected = remoteIdentity(codec, meta);
  if (got !== expected) {
    throw new Error(`integrity check failed for '${meta.path}': got ${got.slice(0, 12)}, expected ${expected.slice(0, 12)} — not applying (corrupt download?)`);
  }
  // Also enforce the SIZE contract on the buffered path (the streamed path already does, sync.ts) — a
  // FileMeta whose size disagrees from the assembled bytes is a self-inconsistent server response; reject it
  // per-file rather than write it (R7-F2). Mobile mounts always take this buffered path.
  if (bytes.length !== meta.size) {
    throw new Error(`integrity check failed for '${meta.path}': size ${bytes.length} != declared ${meta.size} — not applying (inconsistent server metadata?)`);
  }
  return bytes;
}

// Returns the ChangesResponse it fetched (version + history_floor) so the caller can run the D0019
// reset detection on the CONNECT path too, not just the poll path.
// This device's filesystem identity rules, read from the two deps flags. The ONLY way reconcile asks "is this the
// same file" — see pathidentity.ts for why a raw `.toLowerCase()` must not reappear here.
export function pathFs(d: ReconcileDeps): PathFs {
  return { caseInsensitive: !!d.caseInsensitivePaths, normInsensitive: !!d.normalizationInsensitivePaths };
}
function aliasing(fs: PathFs): boolean { return fs.caseInsensitive || fs.normInsensitive; }

// The tombstoned paths that are really spelling-only RENAMES this pass: a same-file sibling of theirs is a remote key
// (the re-spelled upsert). Only where both spellings are one on-disk file (panel H1).
function caseRenamedTombstones(d: ReconcileDeps, tombstoned: Iterable<string>, remoteKeys: Iterable<string>): Set<string> {
  const out = new Set<string>();
  const fs = pathFs(d);
  if (!aliasing(fs)) return out;
  const fold = identityIndex(remoteKeys, fs);
  for (const p of tombstoned) { const k = fold.get(identityKey(p, fs)); if (k && k !== p) out.add(p); }
  return out;
}

// Re-key the LOCAL listing onto the canonical spelling wherever a local path has no exact canonical match but a
// same-file one. A local path that already IS a canonical key is untouched. A path with no same-file match is a NEW
// file: it takes its folder's spelling from `inFolders` (issue037). The full pass passes the LIVE server paths there,
// so a folder the server has renamed wins over the old spelling still in the base.
function aliasLocalPaths<T>(d: ReconcileDeps, local: Map<string, T>, canonical: Iterable<string>, inFolders: Iterable<string>): Map<string, T> {
  const fs = pathFs(d);
  if (!aliasing(fs)) return local;
  const exact = new Set(canonical);
  const fold = identityIndex(exact, fs);
  const folders = folderIndex(inFolders, fs);
  let out: Map<string, T> | null = null;
  for (const [p, v] of local) {
    if (exact.has(p)) continue;
    const k = fold.get(identityKey(p, fs)) ?? adoptFolderSpelling(p, folders, fs);
    if (k === p) continue;
    if (local.has(k)) {
      // The listing names BOTH spellings of one file — a filesystem with these rules cannot hold that, so either
      // the rules are wrong for this device or the adapter lies. Merging would silently pick one; say so instead.
      pathViolation({ kind: "listing-two-spellings", site: "aliasLocalPaths", paths: [p, k], detail: "the local listing reports both spellings of one file; neither is re-keyed" });
      continue;
    }
    if (!out) out = new Map(local);
    out.delete(p); out.set(k, v);
    d.onPathAliased?.(p, k);
  }
  return out ?? local;
}

// The single-path (event) form: a locally reported path adopts the base's spelling when it names the same file.
export function canonicalLocalPath(d: ReconcileDeps, path: string): string {
  const fs = pathFs(d);
  if (!aliasing(fs) || d.base.get(path)) return path;
  const k = d.base.foldSibling(path, fs) ?? d.base.adoptFolder(path, fs); // both memoized on the BaseStore (panel H6)
  if (k === path) return path;
  d.onPathAliased?.(path, k);
  return k;
}

// Groups of distinct spellings in `keys` that are ONE file on this device. Each group is reported (loud) and its
// identity returned, so the caller HOLDS every spelling in it: writing or deleting one of them would silently
// decide which of two server/base records owns the single file on disk (owner choice 2026-09-29: refuse the risky
// write, keep syncing everything else). Also recorded in d.ambiguousPaths so the event path holds them too.
function holdAmbiguous(d: ReconcileDeps, site: string, keys: Iterable<string>, into: Set<string>): void {
  const fs = pathFs(d);
  for (const g of identityGroups(keys, fs)) {
    const id = identityKey(g[0], fs);
    if (into.has(id)) continue;
    into.add(id);
    pathViolation({ kind: "duplicate-identity", site, paths: g, detail: "these are one file on this device, so none of them is written or deleted until only one spelling remains" });
  }
}
function isHeldAmbiguous(d: ReconcileDeps, held: Set<string>, path: string): boolean {
  return held.size > 0 && held.has(identityKey(path, pathFs(d)));
}

export async function reconcileAll(d: ReconcileDeps): Promise<ChangesResponse> {
  d.onStage?.("fetching changes from the server"); // the remote manifest fetch — can be the slow first hop
  const resp = await d.api.changes(0);
  const remote = new Map<string, FileMeta>();
  for (const f of resp.upserts) remote.set(f.path, f);
  // Report the community-plugin ids the server holds, so the settings UI can offer plugins this device
  // doesn't have installed yet (a fresh vault adopting an existing one). Derived from the full manifest.
  if (d.onRemotePlugins) {
    const byId = new Map<string, string | undefined>();
    for (const [p, meta] of remote) {
      const m = /^\.obsidian\/plugins\/([^/]+)\//.exec(p);
      if (!m) continue;
      const id = m[1];
      if (!byId.has(id)) byId.set(id, undefined);
      if (p === `.obsidian/plugins/${id}/main.js`) byId.set(id, meta.author); // the executable's committer = who wrote the code
    }
    d.onRemotePlugins([...byId].map(([id, author]) => ({ id, author })));
  }
  // Two live server/base records that are ONE file here: reported and held for the whole pass (holdAmbiguous).
  // A tombstoned base key is excluded — the tombstone + re-spelled upsert pair is the legitimate rename that
  // caseRenamedTombstones handles (panel H1), not an ambiguity.
  const held = new Set<string>();
  const tombstonedNow = new Set(resp.deletes.map((x) => x.path));
  holdAmbiguous(d, "reconcileAll", [...remote.keys(), ...d.base.paths().filter((p) => !tombstonedNow.has(p))], held);
  if (d.ambiguousPaths) { d.ambiguousPaths.clear(); for (const id of held) d.ambiguousPaths.add(id); }
  d.onStage?.("scanning local files"); // enumerate + (below) hash the local vault — the other big initial cost
  const local = aliasLocalPaths(d, await d.io.list(), [...remote.keys(), ...d.base.paths()], remote.keys());
  // INCOMING bulk-delete CONFIRMATION (D0041): count the base paths this pass would delete-LOCAL (missing
  // from the server manifest, still local, accepted by this device) and HOLD the batch for the user to
  // confirm if it exceeds their chosen threshold (off / > N files / > N% of the accepted base). The accepted
  // base is the % denominator (a stale entry for a no-longer-accepted path is never a deletion candidate).
  // OUTGOING deletes (your local removals → server) are NOT gated — they propagate exactly (finalize). The
  // always-on integrity FLOOR (don't sync a not-ready/degraded source at all) is enforced at connect/mount.
  const basePaths = acceptedBasePaths(d);
  // Positive deletion evidence: only a path the server actually TOMBSTONED may be delete-local'd.
  const tombstoned = new Set(resp.deletes.map((x) => x.path));
  const delByPath = new Map(resp.deletes.map((x) => [x.path, x])); // for the incoming config-delete provenance notice
  // Count ONLY the paths that would actually be HELD delete-locals — a tombstoned base path still present
  // locally. (A base path merely ABSENT from the manifest without a tombstone is `restore`, not a delete, so
  // it must not inflate the threshold count / diverge from the surfaced set — R11-F5.)
  const wouldDelete = basePaths.filter((p) => tombstoned.has(p) && local.has(p)).length;
  const guardBulkDelete = bulkDeleteHold(d.bulkDeleteStrategy, d.bulkDeleteThreshold, wouldDelete, basePaths.length);
  // OUTGOING bulk-push CONFIRMATION to a SHARED source (F2, issueMountSharedSourceResurrection): count the
  // local-only-NEW files bound for the source (present locally, accepted, no base, absent from the manifest) —
  // a base-loss re-first-contact makes every peer-deleted-but-still-local file look brand-new, so a mass push
  // would RESURRECT the peer's whole deletion set; the same guard also confirms a legitimate large seed. Held
  // via the SAME user threshold as incoming deletes. Only on a noResurrect (shared) source; own vaults seed freely.
  const guardBulkPush = computeBulkPushHold(d, local, remote, tombstoned);
  // Held paths are dropped HERE, before pending is counted, so a held file is neither reconciled nor left as a
  // phantom pending count that never drains (which would itself latch the light on "Syncing…").
  const paths = [...new Set<string>([...local.keys(), ...remote.keys(), ...d.base.paths()])].filter((p) => !isHeldAmbiguous(d, held, p));
  const failedRemote: number[] = []; // server versions whose PULL failed this pass (R14 sync#1)
  // Progress = files that actually need TRANSFER, not files examined (a 900-file vault with 3 changes
  // should show "3 pending", not "897"). Cheaply pre-classify from the maps we already have (remote
  // hash vs base hash, real tombstones, brand-new local) — no local hashing. A same-size local edit
  // isn't detectable here and just isn't counted (minor under-count); it drives honestly to 0.
  const pendingPaths = new Set<string>();
  const declined: string[] = []; // remote files this device is set NOT to sync (config surface off / plugin not allowlisted)
  for (const p of paths) {
    // Only count work this device will ACTUALLY do. A remote file this device doesn't accept (a config
    // surface that's off, or a community plugin not in the allowlist) is skipped by reconcileOne, so
    // counting it as "pending" produced a phantom count that never drains (field: "20+ pending that
    // never do anything"). Track those separately as DECLINED so we can tell the user what's waiting.
    if (!accepts(d, p)) { if (remote.has(p)) declined.push(p); continue; }
    const r = remote.get(p); const b = d.base.get(p);
    if (r) { if ((b?.hash ?? null) !== r.hash) pendingPaths.add(p); }        // remote new/changed → pull/merge
    else if (tombstoned.has(p) && local.has(p)) pendingPaths.add(p);         // a real tombstone to apply
    else if (!b && local.has(p)) pendingPaths.add(p);                        // brand-new local → push
  }
  if (declined.length) d.onDeclined?.(declined); // surface "N files on the server aren't in your sync selection"
  let pending = pendingPaths.size; d.onProgress?.(pending);
  // "checking", NOT "reconciling": this pass EXAMINES every file to detect changes but transfers only what
  // changed — with nothing changed it does 0 work and completes to "Fully synced". The old "reconciling N
  // files" read as "syncing N" and looked like work when there was none (owner: "says reconciling but not
  // doing anything"). Real transfer work shows separately as "Syncing… N pending" via onProgress.
  const total = paths.length;
  d.onStage?.(`checking ${total} files for changes`);
  const caseRenamed = caseRenamedTombstones(d, tombstoned, remote.keys()); // panel H1
  // Files are reconciled with bounded CONCURRENCY (Finding 1) under the shared error-isolation contract:
  // per-file errors stay isolated (one bad file never aborts the pass); a whole-connection failure aborts.
  // Hold the cursor below any failed change so it's retried next poll (R14 sync#1) — covering a failed
  // TOMBSTONE (delete-local) path too (R15 sync#2) — until its retry budget runs out (R18).
  let examined = 0;
  await isolatedPass(d, paths, failedRemote,
    (p) => reconcileOne(d, p, { rmeta: remote.get(p), guardDelete: guardBulkDelete, guardBulkPush, localSize: local.get(p)?.size ?? 0, hasTombstone: (pp) => tombstoned.has(pp), deletionOf: (pp) => delByPath.get(pp), locallyPresent: local.has(p), localStat: local.get(p), caseRenamed: caseRenamed.has(p) }),
    (p) => remote.get(p)?.version ?? resp.deletes.find((x) => x.path === p)?.version,
    (p) => {
      if (pendingPaths.has(p)) d.onProgress?.(--pending);
      // Examination progress: a SLOW full pass (a first-run re-hash before the scan-skip stamps persist)
      // then shows MOVEMENT instead of a frozen "checking N" (owner: "stuck on label"), and a genuine hang
      // is pinpointed — the count freezes at the stuck file. Coarse (every 250) to bound the log noise.
      if (++examined % 250 === 0) d.onStage?.(`checked ${examined}/${total} files`);
    },
  );
  advanceCursor(d, resp.version, failedRemote); // authoritative server version, held below the earliest failure
  return resp;
}

// Incremental remote reconcile (RS-3): reconcile ONLY the paths the server reports changed since
// our cursor (delta.upserts + delta.deletes) — NOT the whole vault. A remote poke previously ran
// the full reconcileAll (changes(0) + a re-hash of EVERY local file), which is seconds of CPU +
// battery on a large vault on mobile for a one-file change. Local-only edits are handled by the
// event path; the mass-loss / version-rewind cases route to the full reconcileAll (which carries
// the restore-on-absence + empty-manifest guard). Deletes here arrive as EXPLICIT tombstones
// (positive deletion evidence); a suspicious fraction of accepted base tombstoned at once is still
// guarded. Per-file errors are isolated (one bad file never aborts the batch).
export async function reconcileDelta(d: ReconcileDeps, delta: ChangesResponse): Promise<void> {
  const remote = new Map<string, FileMeta>();
  for (const f of delta.upserts) remote.set(f.path, f);
  const tombstoned = new Set(delta.deletes.map((x) => x.path));
  const delByPath = new Map(delta.deletes.map((x) => [x.path, x])); // incoming config-delete provenance notice
  const baseSet = new Set(acceptedBasePaths(d));
  const wouldDelete = [...tombstoned].filter((p) => baseSet.has(p)).length;
  // Same INCOMING confirmation as reconcileAll (D0041): the delta path also delete-locals on tombstones, so
  // an over-threshold tombstone batch is HELD for user confirmation here too.
  const guardBulkDelete = bulkDeleteHold(d.bulkDeleteStrategy, d.bulkDeleteThreshold, wouldDelete, baseSet.size);
  const versionOf = (p: string) => remote.get(p)?.version ?? delta.deletes.find((x) => x.path === p)?.version;
  const failed: number[] = []; // change versions that failed to apply this pass (R14 sync#1)
  const changedAll = [...new Set<string>([...remote.keys(), ...tombstoned])];
  // Only count + process what this device will ACTUALLY sync. A remote change this device doesn't
  // accept (surface off / plugin not allowlisted) would be skipped by reconcileOne anyway; excluding
  // it here keeps "pending" honest (no phantom count). The DECLINED notice is NOT fired from the delta —
  // a delta sees only the CHANGED declined subset, so firing here churns the "N plugins not synced" notice
  // (a different subset each poll). The FULL pass (reconcileAll) has the complete set + fires it once.
  // Same ambiguity hold as reconcileAll, over what this delta can see: its upserts against the live base. Adds to
  // d.ambiguousPaths (a delta never sees the whole truth, so it never clears a hold — the next full pass does).
  const held = new Set<string>(d.ambiguousPaths ?? []);
  holdAmbiguous(d, "reconcileDelta", [...remote.keys(), ...d.base.paths().filter((p) => !tombstoned.has(p))], held);
  if (d.ambiguousPaths) for (const id of held) d.ambiguousPaths.add(id);
  const changed = changedAll.filter((p) => accepts(d, p) && !isHeldAmbiguous(d, held, p)); // the delta IS the pending set (accepted-only, unheld)
  const caseRenamed = caseRenamedTombstones(d, tombstoned, remote.keys()); // panel H1
  let pending = changed.length; d.onProgress?.(pending);
  await isolatedPass(d, changed, failed,
    async (p) => {
      // crit-round (data-integrity + sync critics, same root cause): the delta path MUST supply
      // `locallyPresent`, or the C1 "present-but-unreadable ≠ deleted" guard in reconcileOne is inert
      // here — a momentarily-unreadable file (AV lock / unhydrated cloud placeholder) during a poll
      // delta was mis-decided as a deletion (unguarded delete-remote) or cleared-then-resurrected.
      // Default to `true` (assume present) when the io can't answer, so we skip-and-retry rather than
      // destroy; a genuine local deletion still propagates via the event path / full scan (which have
      // authoritative presence). Matches reconcilePath's own io.exists probe.
      const present = d.io.exists ? await d.io.exists(p) : true;
      await reconcileOne(d, p, { rmeta: remote.get(p), guardDelete: guardBulkDelete, localSize: d.localSizeOf?.(p) ?? 0, hasTombstone: (pp) => tombstoned.has(pp), deletionOf: (pp) => delByPath.get(pp), locallyPresent: present, caseRenamed: caseRenamed.has(p) });
    },
    versionOf,
    () => d.onProgress?.(--pending),
  );
  advanceCursor(d, delta.version, failed); // authoritative delta version, held below the earliest failure
}

// D0041 — resolve a HELD incoming bulk-delete batch (the paths that reportGuard surfaced via onGuard). Both
// actions converge so the confirmation clears and doesn't re-nag next pass:
//   APPLY (delete them): perform the removals — remove local + drop the base — so they're gone everywhere,
//   matching the server's tombstone. (io.remove routes to .trash where the adapter supports it.)
export async function applyHeldDeletions(d: ReconcileDeps, paths: readonly string[]): Promise<void> {
  for (const p of paths) {
    try { await d.io.remove(p); d.base.delete(p); }
    catch (e) { d.onFileError?.(p, e); } // per-file isolated — one failure never aborts the batch
  }
  if (paths.length) d.onBaseChanged?.();
}
//   KEEP (keep them): drop the base ancestor so the NEXT reconcile treats each as a fresh LOCAL file — a
//   writable scope re-pushes it (resurrecting it on the server, overriding the tombstone), a read-only scope
//   keeps it as a local-only file. Either way it stops being a delete-local candidate. Caller triggers a pass.
export function keepHeldDeletions(d: ReconcileDeps, paths: readonly string[]): void {
  for (const p of paths) d.base.delete(p);
  if (paths.length) d.onBaseChanged?.();
}

// F2 (issueMountSharedSourceResurrection) — resolve a HELD bulk-PUSH-to-shared-source batch (the local-only-
// new paths reportPushGuard surfaced via onPushGuard). Both actions converge so the confirmation clears and
// doesn't re-nag next pass:
//   PUSH (they're mine — add them to the shared source): upload each at CAS base 0 (expected-absent; a peer
//   that created it meanwhile 409s → next reconcile merges), recording the committed base. This is the user
//   explicitly authorizing the seed/re-push.
export async function applyHeldPushes(d: ReconcileDeps, paths: readonly string[]): Promise<void> {
  for (const p of paths) {
    try { const { hash, bytes } = await pushFile(d, p, 0); setBase(d, p, bytes, hash); }
    catch (e) { d.onFileError?.(p, e); } // per-file isolated — one failure never aborts the batch
  }
  if (paths.length) d.onBaseChanged?.();
}
//   KEEP-LOCAL (a peer deleted them — don't resurrect): record a base from the local bytes so each becomes an
//   ESTABLISHED kept-local file. The next reconcile then reads L===B / remote-absent as delete-local, which on
//   a noResurrect source finalizes to keptAbsentReadOnly (kept, never pushed) — so it stops being a push
//   candidate AND is never resurrected on the peer's vault. A file whose local copy vanished before we resolve
//   is simply skipped (nothing to keep).
export async function keepHeldPushes(d: ReconcileDeps, paths: readonly string[]): Promise<void> {
  // Screen the CURRENT source tombstones FIRST: a path the source now holds a LIVE tombstone for must NOT get a
  // base stamped — that would let the next pass read delete-local + tombstone → removeLocal, silently deleting a
  // file the user chose to keep (F2 HIGH race: a peer's deletion becoming visible in the window between the hold
  // and this resolve). A still-tombstoned path is left base-NULL, so it routes back through finalize's push case
  // where a live tombstone → keptAbsentReadOnly (kept, never pushed, never deleted, never re-held). If the screen
  // can't run (offline), stamp NONE: leaving every path base-null never deletes LOCAL data (it re-enters the push
  // case — kept, or re-held at worst). (It does NOT immunize a below-threshold pruned-deletion from a later push;
  // that residue is inherent to a mass-only threshold, tracked separately, not something the base-null state changes.)
  let tombstoned: Set<string>;
  try { tombstoned = new Set((await d.api.changes(0)).deletes.map((x) => x.path)); }
  catch { tombstoned = new Set(paths); }
  for (const p of paths) {
    if (tombstoned.has(p)) continue; // leave base-null → keptAbsentReadOnly next pass (never removeLocal)
    try {
      const bytes = await readOrNull(d.io, p);
      if (bytes === null) continue; // gone locally before resolution → nothing to stabilize
      setBase(d, p, bytes, await codecOf(d).fileIdentity(p, bytes));
    } catch (e) { d.onFileError?.(p, e); }
  }
  if (paths.length) d.onBaseChanged?.();
}

// @audit r2 2026-07-18 — FIXED (correctness, bounded): the queued `localSize` hint can be stale in the
// WRONG direction — event coalescing keeps the LARGER of two queued sizes (so a grow-past-cap isn't
// judged on a stale small size), but a subsequent shrink/delete then inherits that large size and the
// SYMMETRIC size gate in reconcileOne skips propagating it until the next full scan. Refresh the gate
// from the live O(1) stat here so it's correct in both directions (still no read). Self-healed before,
// but now immediate. (Was delayed up to FULL_SCAN_INTERVAL_MS.)
// @audit-hash sha256:e9a08a0dfa9d3dbf
export async function reconcilePath(d: ReconcileDeps, path: string, localSize = 0): Promise<void> {
  // Kept so the settle below can also name the spelling the EVENT reported: the caller's unsynced-edit claim
  // is keyed by that spelling, and settling only the canonical one left the claim open (issue005).
  const reported = path;
  path = canonicalLocalPath(d, path); // a case-only spelling difference is the SAME file here (see caseInsensitivePaths)
  // A file held for ambiguity (two server/base spellings of it, see holdAmbiguous) is REFUSED here, before any
  // read, write or network call: the full pass already reported it loudly. Settled like any other refusal, so the
  // unsynced-edit claim does not latch the light on a path that no pass will ever transfer.
  if (d.ambiguousPaths && isHeldAmbiguous(d, d.ambiguousPaths, path)) {
    d.onPathSettled?.(path);
    if (reported !== path) d.onPathSettled?.(reported);
    return;
  }
  // Single-path fetch — no whole-manifest pull per file event.
  const rmeta = await d.api.fileMeta(path);
  const liveSize = d.localSizeOf?.(path) ?? localSize; // refresh from the live stat; the queued hint can be coalesce-stale
  // C2 on the event path too: if this would delete a previously-synced file, first
  // confirm the server isn't wholesale-empty (server data loss) — only then does the
  // extra manifest fetch happen, so the common case stays a single /meta call.
  let guardDelete = false;
  let hasTombstone: (p: string) => boolean = () => false;
  let deletionOf: ((p: string) => Deletion | undefined) | undefined; // provenance for an incoming config-delete notice
  // reconcilePath is the PRIMARY vault's single-event route (always this.deps(), never noResurrect — composed-
  // mount folders are excluded from the primary scope and driven poll-only by reconcileAll/reconcileDelta, D0040),
  // so the F2 bulk-push-to-shared guard is not needed here — a mount's local-only-new push is only ever emitted
  // by the full scan, which carries it (issueMountReconcilePathPushUnguarded — not reachable here; see the
  // mountReconcilePathPushUnreachable analysis).
  if (rmeta === null && d.base.get(path)) {
    // DI-5: apply the SAME widened bulk-delete guard reconcileAll uses — not just the
    // empty-manifest case. A PARTIAL server index loss (restore-from-backup / reindex over an
    // incomplete dir) that drops many-but-not-all files is exactly what the ratio guard exists
    // to catch, and deletions frequently route through this per-event path under live editing.
    const manifest = await d.api.changes(0);
    const remoteSet = new Set(manifest.upserts.map((f) => f.path));
    const tombstoned = new Set(manifest.deletes.map((x) => x.path));
    hasTombstone = (p) => tombstoned.has(p); // delete-local requires a real deletion tombstone
    const delByPath = new Map(manifest.deletes.map((x) => [x.path, x])); // carry the tombstone's provenance to the config-delete notice (issueDeletionProvenanceUnnotified)
    deletionOf = (p) => delByPath.get(p);
    const basePaths = acceptedBasePaths(d); // accepted-only denominator (DI-R2 note)
    const wouldDelete = basePaths.filter((p) => !remoteSet.has(p)).length;
    // Per-pass ratio ONLY, no cumulative DeleteRateGuard (A5): a paced SERVER drain propagates via the
    // poll/delta/full-scan paths (which feed the cumulative guard), not this local-event path — so the
    // per-pass partial-index-loss guard is the applicable protection here. emptyManifest = server empty.
    guardDelete = isSuspiciousBulkDelete(basePaths.length, wouldDelete, remoteSet.size === 0);
  }
  // C1 (R10): if the server still has this path (rmeta present), a null local read could yield a
  // destructive delete-remote — so confirm the file is truly gone (not just unreadable) before
  // deciding. O(1) exists check, only when the server-has-it precondition holds.
  const locallyPresent = rmeta && d.io.exists ? await d.io.exists(path) : undefined;
  // Bracket the work signal HERE, not inside reconcileOne: the busy flag must clear on every exit —
  // success, an isolated CAS conflict, or a thrown connectivity failure — or the light would latch on
  // syncing forever. `signalled` keeps a no-op pass silent: only a path that actually reached a transfer
  // effect reports, and only such a path clears.
  let signalled = false, failed = false;
  try {
    await reconcileOne(d, path, {
      onWork: d.onPathWork && (() => { signalled = true; d.onPathWork!(true); }),
      rmeta: rmeta ?? undefined, guardDelete, localSize: liveSize, hasTombstone, deletionOf, locallyPresent, localStat: d.statOf?.(path),
    });
  } catch (e) {
    // A CAS 409 (a peer committed this path first) is NOT a connectivity failure. reconcileAll
    // isolates it per-file (skip → next reconcile merges); this single-path event path had no such
    // guard, so the engine turned a routine concurrent-edit conflict into an offline+backoff flap
    // (Round-6 CONC). Isolate it the same way: leave base unchanged so the next reconcile sees the
    // advanced remote and MERGES. Any OTHER error propagates → the engine goes offline + reconnects.
    if (e instanceof CommitConflictError) { d.onFileError?.(path, e); return; } // isolated, not a failure of the pass
    failed = true;
    throw e;
  } finally {
    if (signalled) d.onPathWork?.(false, failed);
    // Settled even when nothing transferred: an in-sync pass is exactly the case where the server HAS seen
    // this content. Not on a thrown pass - the path is still outstanding and will be retried. An isolated
    // CAS conflict RETURNS rather than throws, so it does settle; the next reconcile merges the advanced remote.
    if (!failed) {
      d.onPathSettled?.(path);
      // Same on-disk file under both spellings (canonicalLocalPath only aliases on a case-folding filesystem),
      // so this pass settled the reported spelling too.
      if (reported !== path) d.onPathSettled?.(reported);
    }
  }
}

// community-plugins.json is a SET of enabled plugin ids (and gates whether installed plugins RUN), not
// an opaque blob. Adopting a shorter synced copy whole (pull / divergence) would DISABLE a plugin that's
// installed+enabled on THIS device (issueConfigListDisable, the "all my plugins vanished" class). On the
// branches that would overwrite/merge remote INTO local, union-merge it as a grow-only set instead: keep
// every locally-enabled id, add the remote's — so a sync can never disable your plugins. Enables still
// propagate; a disable does not (you toggle it off per device) — the correct, catastrophe-proof asymmetry.
// Returns true if it handled the path (caller returns); false ⇒ wrong action or not a valid string[], so
// fall through to normal opaque-config handling. (Caller pre-checks isEnabledListConfig + rmeta present.)
async function reconcileEnabledPluginList(d: ReconcileDeps, path: string, rmeta: FileMeta, action: Action, onWork?: () => void): Promise<boolean> {
  if (!(action === "pull" || action === "merge" || action === "conflict-copy" || action === "edit-wins-pull")) return false;
  const remoteBytes = await fetchVerified(d, rmeta);
  const remoteStr = new TextDecoder().decode(remoteBytes);
  const liveLocal = await readOrNull(d.io, path);
  const localStr = liveLocal ? new TextDecoder().decode(liveLocal) : "";
  const merged = mergeEnabledPluginsJson(localStr, remoteStr);
  if (merged === null) return false; // not a valid string[] → fall through to normal opaque-config handling (applyPull records provenance there)
  // Committed to handling this path, and every branch below writes locally (most also push), so this IS a
  // transfer — it just bypasses finalize, which is why the switch arms cannot report it (critique F2).
  onWork?.();
  // Provenance for the source-driven reload notice: community-plugins.json is handled HERE, not in applyPull,
  // so record the incoming change's author/device ourselves — else every plugin enable/disable (the most
  // common config event) would read as "unknown source" and notify even for your OWN change (crit finding 1).
  d.onRemoteConfig?.(path, rmeta);
  const localIds = JSON.parse(localStr.trim() || "[]") as string[];
  const remoteIds = JSON.parse(remoteStr.trim() || "[]") as string[];
  const localHasExtra = localIds.some((id) => !remoteIds.includes(id));
  if (!localHasExtra) {
    await d.io.write(path, remoteBytes); // remote ⊇ local → adopt it; nothing is disabled, nothing to push
    setBase(d, path, remoteBytes, remoteIdentity(codecOf(d), rmeta));
  } else {
    const mergedBytes = new TextEncoder().encode(merged); // local has ids the server lacks → preserve them
    await d.io.write(path, mergedBytes);
    if (d.readOnly) {
      setBase(d, path, remoteBytes, remoteIdentity(codecOf(d), rmeta)); // can't push on a read-only share; keep the union locally (reads as a kept local edit next pass)
    } else {
      const { hash: mh, bytes: mb } = await pushBytes(d, path, mergedBytes, rmeta.version); // converge the server to the union
      setBase(d, path, mb, mh);
    }
  }
  d.onConfigResolved?.(path);
  return true;
}

// Both sides changed (action "merge") or diverged with no common base (action "conflict-copy"): verify
// the remote, re-read the CURRENT local (a save may have raced the multi-chunk fetch), adopt-on-cosmetic-
// EOL-only, else attempt a clean 3-way merge, else conflict-copy (remote becomes canonical, the current
// local is preserved as a copy). Read-only shares keep the reader's version as a LOCAL copy only for a
// genuine both-sides divergence (action "merge"), never for a no-base first-contact reconciliation.
async function reconcileMergeOrConflict(
  d: ReconcileDeps, path: string, rmeta: FileMeta, action: Action,
  baseEntry: { hash: string; text?: string } | null, localBytes: Uint8Array | null,
): Promise<void> {
  const remoteBytes = await fetchVerified(d, rmeta); // verify before merge/write (a corrupt blob must not be merged in)
  // DI-R3#1: re-read the CURRENT on-disk local AFTER the (multi-chunk, possibly slow) remote fetch and
  // use it for the WHOLE decision — a save that raced the fetch must feed both the auto-merge (latest
  // edit, not a stale snapshot) AND the conflict copy (so it's preserved).
  const liveLocal = (await readOrNull(d.io, path)) ?? localBytes!;
  // Tag the conflict copy with the hash of the bytes we actually write into it (liveLocal), NOT a stale
  // pre-fetch hash — a save racing the fetch changes liveLocal, and a stale tag would mislabel the copy.
  const liveLocalHash = await codecOf(d).fileIdentity(path, liveLocal);
  // Same CONTENT IDENTITY (EOL/BOM normalized; timestamp-valued keys masked where they apply) ⇒ NOT a real
  // conflict, even when raw bytes differ. Adopt the remote copy, record base, spawn NO copy — covers cross-OS
  // EOL/BOM diffs AND timestamp-only diffs uniformly. We never rewrite timestamp VALUES (SelfSync doesn't own
  // them); adopting remote's bytes converges cleanly and is stable (a later local re-stamp is caught by the
  // push-cosmetic override, never re-pushed).
  if (isMergeable(path, liveLocal) && isMergeable(path, remoteBytes)) {
    const patterns = ignorePatternsFor(d, path);
    const dec = new TextDecoder();
    // Panel ID4 (2026-09-11): identity MASKS a timestamp-valued ignored key, so two files that differ by the PRESENCE of
    // such a line (`created: 2024-01-01` on one side, no key on the other) are identity-equal — and adopting the remote
    // would silently drop that line. The auto-sweep already refuses exactly this (ignoredTimestampKeysPresent); the
    // engine must too: an automatic action loses nothing at all. A presence difference falls through to the
    // ordinary divergence handling (merge / conflict copy), where nothing is discarded.
    const sameMaskedKeys = ignoredTimestampKeysPresent(dec.decode(liveLocal), patterns) === ignoredTimestampKeysPresent(dec.decode(remoteBytes), patterns);
    const localNorm = await normalizedHash(liveLocal, patterns), remoteNorm = await normalizedHash(remoteBytes, patterns);
    if (localNorm === remoteNorm && sameMaskedKeys) {
      await d.io.write(path, remoteBytes);
      setBase(d, path, remoteBytes, remoteIdentity(codecOf(d), rmeta));
      return;
    }
    // Panel ID2 (2026-09-11): identity was ONE-SIDED — the push→in-sync override recognised a cosmetic LOCAL change, but
    // a "merge" (both hashes moved) was never demoted when one side had moved only cosmetically. A macOS NFD re-save
    // (or Metadata Menu's `key: ` → `key:`) plus ONE genuine remote edit read as both-changed, every folded line as a
    // local change, and the overlap became a conflict copy. If exactly one side is identity-equal to base, the other
    // side's edit is the only real one: adopt it as a plain pull / push. (The masked-key presence guard applies to the
    // side being discarded, as above.)
    if (action === "merge" && baseEntry) {
      const bnorm = await baseNormHash(d, path, baseEntry);
      if (bnorm !== undefined) {
        const keysL = ignoredTimestampKeysPresent(dec.decode(liveLocal), patterns), keysR = ignoredTimestampKeysPresent(dec.decode(remoteBytes), patterns);
        const keysB = baseEntry.text !== undefined ? ignoredTimestampKeysPresent(baseEntry.text, patterns) : undefined;
        if (localNorm === bnorm && remoteNorm !== bnorm && (keysB === undefined || keysL === keysB)) {
          await d.io.write(path, remoteBytes); setBase(d, path, remoteBytes, remoteIdentity(codecOf(d), rmeta)); return; // only the remote really changed → pull
        }
        if (remoteNorm === bnorm && localNorm !== bnorm && !d.readOnly && (keysB === undefined || keysR === keysB)) {
          if (d.pushFlipHold?.(path, liveLocalHash, liveLocal)) { d.onFlipHeld?.(path); return; } // SR-47
          const { hash: h, bytes } = await pushBytes(d, path, liveLocal, rmeta.version); setBase(d, path, bytes, h); return; // only we really changed → push
        }
      }
    }
  }
  // Cosmetic-only difference (line endings / trailing newline) is NOT a real conflict. TEXT ONLY:
  // isMergeable is extension- AND fatal-UTF-8-gated, so a binary attachment is excluded (else the lossy
  // TextDecoder could map two different binaries to one string and silently clobber a local attachment —
  // critique F1 / issueFalseEolConflict).
  const cosmetic = isMergeable(path, liveLocal) && isMergeable(path, remoteBytes) && sameIgnoringEol(liveLocal, remoteBytes);
  // A clean 3-way merge is POSSIBLE only for a both-sides-changed ("merge") divergence over mergeable text
  // with a known base text — compute it (and its cleanliness) only then, since merge3 needs the fetched bytes.
  const canMerge = !cosmetic && !d.readOnly && action === "merge"
    && isMergeable(path, liveLocal) && isMergeable(path, remoteBytes) && baseEntry?.text !== undefined;
  // A real body merge must not be spoiled by a timestamp line that moved on both sides: neutralize the
  // ignored+timestamp-valued frontmatter lines (sentinel anchor) in all three inputs so they never conflict,
  // then restore LOCAL's values in the merged output (§3.4). With no patterns this is a no-op passthrough.
  const mergePatterns = ignorePatternsFor(d, path);
  const localTextForMerge = canMerge ? new TextDecoder().decode(liveLocal) : "";
  const rawMerge = canMerge
    ? merge3(
        neutralizeTimestamps(baseEntry!.text!, mergePatterns),
        neutralizeTimestamps(localTextForMerge, mergePatterns),
        neutralizeTimestamps(new TextDecoder().decode(remoteBytes), mergePatterns),
      )
    : null;
  const mergeResult = rawMerge
    ? { merged: restoreTimestamps(rawMerge.merged, localTextForMerge, mergePatterns), clean: rawMerge.clean }
    : null;
  switch (planMerge({ cosmetic, readOnly: !!d.readOnly, action, canMerge, mergeClean: !!mergeResult?.clean, firstContactKeepCopy: !!d.preserveLocalFirstContact })) {
    case "adoptRemote":
      // cosmetic-only, OR a read-only NO-base first-contact — adopt the remote, record base, spawn NO copy.
      await d.io.write(path, remoteBytes);
      setBase(d, path, remoteBytes, remoteIdentity(codecOf(d), rmeta));
      return;
    case "readOnlyKeepCopy": {
      // Read-only share, known-base divergence: the owner's version is canonical and we push nothing, so
      // preserve the reader's version as a LOCAL copy (a read-only copy can never sync).
      const copy = conflictCopyName(path, d.device, nowUtc(), liveLocalHash.slice(0, 6));
      await d.io.write(copy, liveLocal);
      // NOT onReadOnly: the reader's edit is ALREADY preserved (the conflict copy) and the source restored, so
      // this is a resolved conflict, not an un-kept edit — onConflict surfaces it (the RO-edit keep-flow, which
      // reads the local path expecting the edit, would otherwise copy the just-restored SOURCE — F1).
      d.onConflict?.(path, copy);
      await d.io.write(path, remoteBytes);
      setBase(d, path, remoteBytes, remoteIdentity(codecOf(d), rmeta));
      return;
    }
    case "pushMerged": {
      // DI-R2#3: base from the COMMITTED bytes pushBytes returns, not the pre-write merged bytes. CAS
      // base = the remote version we merged against; a server advance between fetch and push 409s → re-merge.
      const mergedBytes = new TextEncoder().encode(mergeResult!.merged);
      if (d.pushFlipHold?.(path, await codecOf(d).fileIdentity(path, mergedBytes), mergedBytes)) { d.onFlipHeld?.(path); return; } // SR-47: a merge that keeps producing an already-seen result is the same two-writer loop
      const { hash: h, bytes: committed } = await pushBytes(d, path, mergedBytes, rmeta.version);
      setBase(d, path, committed, h);
      return;
    }
    case "conflictCopy": {
      // Overlapping edits / non-mergeable: remote becomes canonical, the current local is kept as a copy.
      const copy = conflictCopyName(path, d.device, nowUtc(), liveLocalHash.slice(0, 6));
      await d.io.write(copy, liveLocal);
      // C4 (R10): register the conflict NOW — the copy is on disk and preserved. pushFile below can throw
      // (network); if onConflict fired only after it, the copy would never reach the "needs review" list.
      d.onConflict?.(path, copy);
      await d.io.write(path, remoteBytes);
      const { hash: ch, bytes: cb } = await pushFile(d, copy);
      d.base.set(copy, isMergeable(copy, cb) ? { hash: ch, text: new TextDecoder().decode(cb) } : { hash: ch });
      setBase(d, path, remoteBytes, remoteIdentity(codecOf(d), rmeta));
      return;
    }
  }
}

interface ReconcileOneOpts {
  // Called ONCE, with no argument, when this path commits to a REAL transfer (single-path route; see
  // ReconcileDeps.onPathWork). Deliberately NOT (busy: boolean): reconcileOne never says "finished" -
  // reconcilePath's finally owns the clear, and a symmetric signature invited a caller to wire it straight
  // through and latch the light on a `true` with no matching `false` (critique F4).
  onWork?: () => void;
  rmeta?: FileMeta;                            // the server's meta for this path (undefined = server-absent)
  guardDelete?: boolean;                       // this pass's incoming delete-LOCAL batch exceeded the user threshold → HOLD for confirmation (D0041)
  guardBulkPush?: boolean;                     // this pass's local-only-new push batch to a SHARED source exceeded the user threshold → HOLD (F2)
  localSize?: number;                          // O(1) local size for the size gate (0 when unknown; reconcileOne reads to hash anyway)
  hasTombstone?: (p: string) => boolean;       // does the server hold a real deletion tombstone for p? (delete-local requires it)
  deletionOf?: (p: string) => Deletion | undefined; // the tombstone record for p (carries deletion provenance) → the removeLocal config-delete notice
  locallyPresent?: boolean;                    // does the vault report the file present? (C1: present-but-unreadable ≠ deleted)
  localStat?: { size: number; mtime: number; ctime?: number }; // on-disk stat (scan-skip fast path + first-seed source)
  // Panel H1 (2026-09-11): on a case-insensitive filesystem a tombstone for `Note.md` arriving together with an
  // upsert for `note.md` (a case-only rename made on a case-SENSITIVE peer) names the SAME on-disk file as the
  // upsert. Removing it would delete the file the upsert just adopted, and the host's delete event would then
  // tombstone the NEW key fleet-wide. Set when the tombstoned path has a fold-sibling among this pass's remote keys:
  // the delete-local becomes a base rename (drop the old key; the upsert's in-sync path records the new one).
  caseRenamed?: boolean;
}

// Reconcile ONE path against the server — a dispatcher: selective-sync + size gate, decide(), then the
// enabled-plugin-list special-case, the config-divergence adjudication, and the per-action switch (the
// two large arms — plugin-list union and merge/conflict-copy — live in the helpers above).
// @audit r3 2026-07-18 — IMPROVED (invariant-safety, runtimeGuarded->parsed): the local read is now a
// tagged LocalContent (present/absent/unreadable) so "present-but-unreadable" is a named state that can't
// be forged into the deletion decide() draws from a null local (the C1/R10 guard, now expressed at the
// read boundary instead of a null + a separate presence flag + a runtime if).
// @audit-hash sha256:b688b74935495e56
async function reconcileOne(d: ReconcileDeps, path: string, opts: ReconcileOneOpts): Promise<void> {
  const { rmeta, guardDelete = false, guardBulkPush = false, localSize = 0, hasTombstone = () => false, deletionOf, locallyPresent, localStat, caseRenamed = false } = opts;
  // Selective-sync gate FIRST: a path this device doesn't accept (a `.obsidian/` category it
  // opted out of) is skipped entirely — no pull, no base, no delete. This is the root-cause
  // fix for phantom deletions: if we recorded a base for a filtered path, the next sync would
  // read base-present + local-absent as a deletion and destroy it on the device that holds it.
  if (!accepts(d, path)) return;
  // Size gate: skip a file too large to hold in RAM — BEFORE reading it — and skip the
  // path ENTIRELY (no push, no pull, no delete), so a skipped huge file is never mistaken
  // for a deletion. A large DOWNLOAD (no local file → resolves to a pull) can be STREAMED
  // to disk when the io supports it, so it bypasses the ceiling; large uploads/edits still
  // buffer (chunking reads the whole local file), so they stay gated.
  const max = d.maxSyncBytes ?? DEFAULT_MAX_SYNC_BYTES;
  const remoteSize = rmeta?.size ?? 0;
  const streamableDownload = remoteSize >= STREAM_MIN_BYTES && localSize === 0 && !!d.io.appendWrite;
  if (localSize > max || (remoteSize > max && !streamableDownload)) {
    d.onSkip?.(path, Math.max(localSize, remoteSize));
    return;
  }
  const baseEntry = d.base.get(path) ?? null;
  // SCAN-SKIP (Finding 2): if the file is present and its (size, mtime) are UNCHANGED since we last
  // confirmed it equals `base`, its content is still `base.hash` — skip the read + SHA-256 entirely.
  // This turns each whole-vault pass from O(vault bytes) into O(changed files) (the recurring 15-min
  // full-reconcile re-hash was a real battery/CPU drain on large/mobile vaults). Turns each pass from
  // O(vault bytes) into O(changed files). GATED ON rmeta PRESENT (R15 DI#1): the only branch that acts
  // DESTRUCTIVELY on the assumed hash without a live re-read is delete-local (io.remove), and decide()
  // yields delete-local only when the REMOTE is absent (rmeta undefined). Requiring rmeta present means
  // a scan-hit can reach only in-sync or pull — both safe on an assumed hash (pull re-reads live via
  // conflictCopyIfRaced and conflict-copies a masked edit rather than clobbering it). A real edit
  // updates mtime AND fires a vault event → reconcilePath (always reads), so this only weakens the
  // missed-event backstop for a same-size-AND-same-mtime edit — the standard rsync/Syncthing residual.
  const scanHit = !!(locallyPresent && rmeta && baseStatUnchanged(baseEntry, localStat));
  let localBytes: Uint8Array | null;
  let localHash: string | null;
  if (scanHit) {
    localBytes = null;              // present + unchanged → content is baseEntry.hash; not read
    localHash = baseEntry!.hash;
  } else {
    // C1 (R10): read into a TAGGED LocalContent so "present-but-unreadable" is a distinct, named state,
    // not a null that reads identically to a deletion. `unreadable` (a file the vault reports PRESENT that
    // fails to read — AV lock / unhydrated cloud placeholder / FS hiccup) fed to decide() as absent would
    // yield the unguarded delete-remote, propagating a phantom deletion to every peer. It is DANGEROUS only
    // with a base (decide draws delete-remote from base==remote), so: skip the path this pass when a base
    // exists (the per-file handler logs + retries); a base-less unreadable is safely treated as absent (no
    // destructive branch is reachable). The type makes this case impossible to handle by accident.
    const local = await readLocalContent(d.io, path, locallyPresent);
    if (local.kind === "unreadable" && baseEntry) {
      throw new Error(`'${path}' is present but couldn't be read right now — skipping (won't be treated as deleted)`);
    }
    localBytes = local.kind === "present" ? local.bytes : null;
    localHash = localBytes ? await codecOf(d).fileIdentity(path, localBytes) : null;
  }
  let action = decide(
    localHash ? { hash: localHash } : null,
    baseEntry ? { hash: baseEntry.hash } : null,
    rmeta ? { hash: remoteIdentity(codecOf(d), rmeta) } : null,
  );
  // CONTENT-IDENTITY OVERRIDE (post-decide, client-side; the raw manifest/CAS axis is untouched). A change
  // whose only difference vs base is cosmetic (EOL/BOM) or a timestamp-only frontmatter diff is NOT genuine.
  // Two safety-critical corrections fall out of the same normHash-equality test (never on raw hashes):
  //   • push → in-sync: don't push cosmetic/timestamp churn (kills the CRLF false-positives + the per-device
  //     timestamp re-push flood). Keep local bytes AS-IS — no rewrite, so an auto-timestamp plugin can't be
  //     re-triggered into a loop; stamp the scan-skip hint so we don't re-hash it every pass; leave base
  //     unchanged (its raw hash stays the last-synced server hash and its text stays a truthful merge
  //     ancestor). Nothing is pushed.
  //   • edit-wins-keep-local → delete-local: a peer legitimately deleted this note and only a masked
  //     timestamp drifted locally — honor the deletion instead of resurrecting it fleet-wide (Finding C).
  // Config is excluded (it never masks, and its edit-vs-delete divergence has its own adjudication below).
  if (!isConfig(path) && localBytes && baseEntry && (action === "push" || action === "edit-wins-keep-local")) {
    const bnorm = await baseNormHash(d, path, baseEntry);
    if (bnorm !== undefined && (await normalizedHash(localBytes, ignorePatternsFor(d, path))) === bnorm) {
      if (action === "edit-wins-keep-local") {
        action = "delete-local";
      } else {
        if (localStat) d.base.stampStat(path, localStat.size, localStat.mtime);
        return;
      }
    }
  }
  // community-plugins.json is the enabled-plugin SET — union-merge it so a sync can never disable a
  // locally-enabled plugin (issueConfigListDisable). Handled in reconcileEnabledPluginList; on false
  // (wrong action or not a valid string[]) fall through to normal opaque-config handling below.
  if (isEnabledListConfig(path) && rmeta && await reconcileEnabledPluginList(d, path, rmeta, action, opts.onWork)) return;
  // Config sync: adds, edits, and REMOVALS propagate like ordinary sync (auto-remove everywhere,
  // D0013). This is safe because the accepts() gate above guarantees only a device that genuinely
  // holds a path reaches here, so a delete is an EVIDENCED removal (a real tombstone), never a
  // phantom from a filtered/never-had replica — and we never auto-pull a removed file back, so
  // nothing resurrects. The ONE case still adjudicated is genuine DIVERGENCE — the same file
  // edited differently on both sides (merge / conflict-copy) — because a note-style conflict-copy
  // of a config file is filtered out and crashed the whole sync; the user picks which side wins.
  if (isConfig(path)) {
    // Adjudicate genuine divergence (same file edited both sides) AND edit-vs-delete (one side
    // removed, the other edited) — the latter would otherwise silently RESURRECT a removal
    // (edit-wins-pull pulls a locally-deleted config back) or REVERT one (edit-wins-keep-local
    // re-pushes a remotely-deleted config), contradicting the "never auto-resurrect" invariant.
    // Clean adds/edits/removals still propagate.
    if (action === "merge" || action === "conflict-copy" || action === "edit-wins-pull" || action === "edit-wins-keep-local") {
      d.onConfigConflict?.(path, action); return;
    }
    d.onConfigResolved?.(path); // clean (add/edit/remove/in-sync) — drop any stale pending entry, then apply below
  }
  // Decide the effect PURELY (finalize), then execute only the IO here. Every safety-critical branch
  // (restore-vs-remove, delete-remote-vs-guard, the read-only refusals) lives in finalize's table; the
  // shell resolves the async absence probe (probePresence) inside the one effect that needs it, so it
  // stays conditional. The rich per-branch rationale now lives beside finalize + on the effect variants.
  const eff = finalize(action, {
    readOnly: !!d.readOnly,
    noResurrect: !!d.noResurrect,
    hasTombstone: hasTombstone(path),
    guardDelete,
    guardBulkPush,
    isConflictCopy: isConflictCopy(path),
    hasLocalBytes: !!localBytes,
    hasRmeta: !!rmeta,
    hasBaseEntry: !!baseEntry,
    remoteVersion: rmeta?.version ?? 0,
  });
  // "Real work is starting" - signalled by the transferring arms THEMSELVES, after their own guards.
  // finalize() is NOT the last gate: rejectedPushes, the SR-47 pushFlipHold, a caseRenamed removeLocal and
  // an indeterminate deleteRemote re-probe all refuse INSIDE the switch, and signalling at the seam painted
  // "Syncing..." for those (sticky holds re-fire per touch, so it read as a permanent sync of a file that
  // never syncs - critique F1, probe-confirmed). The single-path caller owns the CLEAR, in its own finally,
  // so an arm that throws mid-transfer cannot leave the light stuck.
  const signalWork = () => opts.onWork?.();
  d.onDecision?.(path, action, eff.kind);
  switch (eff.kind) {
    case "noop":
      return;
    case "setBaseInSync":
      // issue017: the base holds the content IDENTITY (the cid on an encrypted vault), never the raw frame hash.
      // This site stored rmeta.hash and made every in-sync file read as changed on the next pass (a conflict cascade).
      setBase(d, path, localBytes!, remoteIdentity(codecOf(d), rmeta!));
      if (localStat) d.base.stampStat(path, localStat.size, localStat.mtime); // cache the scan-skip hint (Finding 2)
      return;
    case "clearBase":
      // Both sides absent but base still present: clear the stale base. Otherwise recreating the file
      // with content equal to the old base hash would read as delete-local and wipe it.
      d.base.delete(path); d.onBaseChanged?.();
      return;
    case "reportReadOnly":
      d.onReadOnly?.(path);
      return;
    case "reportReadOnlyCopy":
      d.onReadOnlyCopy?.(path); // collected by a mount runtime into its read-only edits; the primary has no handler (no per-pass log noise)
      return;
    case "reportGuard":
      d.onGuard?.(path); // a real tombstone / evidenced deletion, but a suspicious MASS delete — refuse, keep data
      return;
    case "reportPushGuard":
      d.onPushGuard?.(path); // a local-only-new file bound for a SHARED source, but part of a suspicious MASS push (re-first-contact signature) — refuse the push, keep local, surface for confirmation (F2)
      return;
    case "push": {
      // A genuine local change → push AS-IS (SelfSync no longer writes anything into the note — a cosmetic /
      // timestamp-only change was already recognized in-sync by the content-identity override above and never
      // reaches here). CAS on the remote version we saw (0 for a local-only create); a concurrent commit that
      // advanced the server 409s → per-file skip → next reconcile merges.
      if (localHash && d.rejectedPushes?.get(identityKey(path, pathFs(d))) === localHash) { d.onPushHeld?.(path); return; } // same content the server refused — hold
      if (localHash && d.pushFlipHold?.(path, localHash, localBytes ?? undefined)) { d.onFlipHeld?.(path); return; } // SR-47: content bouncing between versions — don't feed the loop
      signalWork(); // past every refusal — bytes are about to move
      let pushed: { hash: string; bytes: Uint8Array };
      try { pushed = await pushFile(d, path, eff.version); }
      catch (e) { if (e instanceof CommitRejectedError && localHash) d.rejectedPushes?.set(identityKey(path, pathFs(d)), localHash); throw e; }
      d.rejectedPushes?.delete(identityKey(path, pathFs(d)));
      const { hash: h, bytes } = pushed;
      setBase(d, path, bytes, h); // base from the COMMITTED bytes, never a separate read (DI-5)
      if (eff.allowStamp && localStat) d.base.stampStat(path, localStat.size, localStat.mtime); // cache the scan-skip hint
      return;
    }
    case "pull":
      signalWork();
      await applyPull(d, path, requireRemote(rmeta, action), localHash, true); // guard a local edit/create racing the fetch (DI-3)
      return;
    case "restore": {
      // delete-local with NO tombstone: mere absence isn't proof of deletion (wrong/fresh/restored server) —
      // RESTORE to the server, never destroy local data. onKeptAbsent is observational (D0019). CAS base = 0
      // (expected-absent): a peer that created it meanwhile 409s → next reconcile merges, no lost update.
      d.onKeptAbsent?.(path);
      if (localHash && d.rejectedPushes?.get(identityKey(path, pathFs(d))) === localHash) { d.onPushHeld?.(path); return; } // same content the server refused — hold
      if (localHash && d.pushFlipHold?.(path, localHash, localBytes ?? undefined)) { d.onFlipHeld?.(path); return; } // SR-47: content bouncing between versions — don't feed the loop
      signalWork(); // past every refusal — bytes are about to move
      let restored: { hash: string; bytes: Uint8Array };
      try { restored = await pushFile(d, path, 0); }
      catch (e) { if (e instanceof CommitRejectedError && localHash) d.rejectedPushes?.set(identityKey(path, pathFs(d)), localHash); throw e; }
      d.rejectedPushes?.delete(identityKey(path, pathFs(d)));
      const { hash: rh, bytes: rb } = restored;
      setBase(d, path, rb, rh);
      return;
    }
    case "keptAbsentReadOnly":
      // Same no-tombstone case on a read-only share: can't restore; keep local + report (observational). NOT
      // onReadOnly — this is a locally-DELETED file, not an editable "edit" the keep-flow could copy (F7).
      d.onKeptAbsent?.(path);
      return;
    case "removeLocal":
      if (caseRenamed) { d.base.delete(path); d.onBaseChanged?.(); return; } // the file lives on under its re-cased key (panel H1) — never remove it
      signalWork(); // a real local removal, not a base rename
      await d.io.remove(path); d.base.delete(path); d.onBaseChanged?.();
      // Attribute an incoming CONFIG/plugin removal to WHO deleted it (issueDeletionProvenanceUnnotified) — AFTER
      // the remove SUCCEEDS (a throw above propagates → no notice, no re-fire loop; the notice tracks the real
      // removal, unlike onRemoteConfig which fires provenance pre-write but gates its NOTICE on a post-write flag).
      if (isConfig(path)) { const del = deletionOf?.(path); d.onRemoteConfigDelete?.(path, { author: del?.author, deviceId: del?.deviceId, deviceName: del?.deviceName }); }
      return;
    case "deleteRemote":
      // EVIDENCED ABSENCE (issueFalseAbsenceDelete): the local LISTING under-reports (a dir that failed to
      // enumerate, an un-hydrated placeholder, an OS/AV lock), so re-probe real absence before tombstoning
      // FLEET-WIDE. Still present/unknowable ⇒ KEEP; the next reconcile syncs it. This per-file confirmation
      // is the OUTGOING-delete integrity check (D0041 removed the outgoing bulk guard — this is what remains,
      // and it only ever skips a file that actually still exists, so a genuine local delete propagates exactly).
      if ((await probePresence(d.io, path)) !== "absent") return; // present OR indeterminate → keep; only definitive absence tombstones
      signalWork(); // absence is evidenced — the tombstone is really going out
      // CAS-guarded (issueDeleteNoCasLostUpdate): send the version this delete-remote was based on. If a
      // peer edited the file since (server advanced), the delete 409s (CommitConflictError) → this file
      // is held + re-reconciled next pass, where remote≠base reads as edit-wins-pull and the edit survives.
      await d.api.deleteFile(path, eff.version); d.base.delete(path); d.onBaseChanged?.();
      return;
    case "mergeOrConflict":
      signalWork();
      await reconcileMergeOrConflict(d, path, requireRemote(rmeta, action), action, baseEntry, localBytes);
      return;
  }
}

// Resolve one adjudicated config conflict by the user's explicit choice. This is the ONLY
// place a config removal/divergence is acted on destructively or resurrectively — and only
// because the user chose it. "local" adopts this device's copy (push it canonical; if the
// local copy is gone, that IS the user choosing the removal → propagate it to the server).
// "remote" adopts the other device's copy (pull it; if the remote copy is gone, adopt that
// removal locally). Base is set to the winner so the next sync sees them agreeing.
export async function resolveConfigConflict(d: ReconcileDeps, path: string, choice: "local" | "remote"): Promise<void> {
  if (choice === "local") {
    const exists = await readOrNull(d.io, path);
    if (exists === null) { await d.api.deleteFile(path); d.base.delete(path); d.onBaseChanged?.(); return; }
    const { hash: h, bytes } = await pushFile(d, path);
    setBase(d, path, bytes, h); // base from the COMMITTED bytes (DI-5)
  } else {
    const rmeta = await d.api.fileMeta(path);
    if (rmeta === null) { await d.io.remove(path); d.base.delete(path); d.onBaseChanged?.(); return; }
    await applyPull(d, path, rmeta);
  }
}

// How to resolve a one-time switch of which remote vault this local vault syncs to.
export type SwitchMode =
  | "download"  // target wins: adopt the target, discard local divergence
  | "upload"    // local wins: overwrite the target with this vault's content
  | "merge";    // union both: three-way merge / conflict-copy, nothing lost

// Resolve a vault switch. The client's base (last-synced ancestor) belongs to the OLD
// vault and is meaningless against the target, so it is reset here and rebuilt per the
// chosen mode. Unlike reconcileAll (which never clobbers), upload/download are the
// EXPLICIT authoritative overwrites the user selected at switch time; merge defers to
// reconcileAll over an empty base (push local-only, pull remote-only, conflict-copy
// same-path divergence — no data lost). io.list() is already selective-sync-filtered,
// so a switch only ever touches syncable files, never SelfSync's own config.
export async function switchTo(d: ReconcileDeps, mode: SwitchMode): Promise<void> {
  // Snapshot the pre-switch base before clearing it (R19). A file whose authoritative adopt FAILS
  // below (transient chunk error) would otherwise be left with a NULL base, and the next generic
  // reconcile — with local present + base null + remote present — would CONFLICT-COPY it, contradicting
  // the chosen mode (spurious copy on download; local demoted under remote on upload). Restoring its
  // pre-switch base on failure lets the retry re-adopt it via the normal decide() path instead, which
  // is data-safe (never a silent delete) and mode-correct for the common in-sync case.
  const oldBase = new Map(d.base.paths().map((p) => [p, d.base.get(p)!]));
  for (const p of d.base.paths()) d.base.delete(p); // no common ancestor across vaults
  d.retryBudget?.clear(); // R20: the OLD vault's per-path failure counts are meaningless against the target
  d.onBaseChanged?.();
  // R13-SF4: defense-in-depth — never push/delete on the server for a read-only share, even if a
  // caller (or a fail-open `perm` from the server) asked for an upload. The UI already blocks this.
  if (mode === "upload" && d.readOnly) throw new Error("refusing to upload to a read-only shared vault");
  if (mode === "merge") { await reconcileAll(d); return; }

  const max = d.maxSyncBytes ?? DEFAULT_MAX_SYNC_BYTES;
  // DI-1: gate the RAW server manifest through the SAME selective-sync filter reconcileOne uses.
  // Without this, a device that filters out (or has disabled) a `.obsidian/` category would, on
  // an "upload" switch, DELETE every such file on the server (it isn't in the filtered io.list()),
  // wiping another device's plugins/themes/settings; and on a "download" switch it would record a
  // base for a filtered path it never wrote, later reading base-present + local-absent as a
  // delete-remote. A path this device doesn't accept must be untouched by a switch.
  const resp = await d.api.changes(0);
  const remote = new Map<string, FileMeta>();
  for (const f of resp.upserts) if (accepts(d, f.path)) remote.set(f.path, f);
  const local = await d.io.list();

  // Server versions whose adopt FAILED this switch (R18); held below the cursor so the next poll retries.
  const failedRemote: number[] = [];
  if (mode === "download") await switchDownload(d, remote, local, oldBase, max, failedRemote);
  else await switchUpload(d, remote, local, max);
  // HOLD the cursor below any remote file whose adopt FAILED this switch (R18) so the next delta poll
  // re-visits it. Combined with the R19 pre-switch-base RESTORE (a failed download keeps its old base,
  // not null), the retry re-adopts it via the normal decide() path rather than a spurious conflict copy.
  advanceCursor(d, resp.version, failedRemote);
}

// "download" switch — mirror the target INTO this device: adopt each accepted remote file (streaming a
// large one straight to disk, size-gating one we can't stream), then remove local files the target lacks
// (guarded against a partial-manifest mass delete). Each file op is ISOLATED (R17 MEDIUM-2), so one bad
// file can't throw out of the whole switch → OFFLINE → infinite retry loop. A failed adopt RESTORES its
// pre-switch base (R19) so the retry re-adopts cleanly rather than conflict-copying. Populates `failed`.
async function switchDownload(
  d: ReconcileDeps, remote: Map<string, FileMeta>, local: Map<string, { mtime: number; size: number }>,
  oldBase: Map<string, BaseEntry>, max: number, failed: number[],
): Promise<void> {
  // Report PROGRESS like reconcileAll (field 2026-08-02: a switch reported nothing, so a long/large switch
  // sat on a bare "Connecting…"/"Syncing…" with no count and looked HUNG). onProgress(pending) both drives
  // the "N pending" detail AND escalates the status to "Syncing…" (main's onProgress → beginReconcile).
  let pending = remote.size; d.onProgress?.(pending);
  for (const [p, meta] of remote) {
    // DI-6: adopt via applyPull — STREAMS a large file straight to disk (never buffered whole) and
    // buffer-verifies a small one, the same path reconcileAll uses. Only a large file we CAN'T stream
    // (no appendWrite) is size-gated + skipped.
    const streamable = meta.size >= STREAM_MIN_BYTES && !!d.io.appendWrite;
    if (meta.size > max && !streamable) { d.onSkip?.(p, meta.size); d.onProgress?.(--pending); continue; }
    try { await applyPull(d, p, meta); d.retryBudget?.delete(p); }
    catch (e) {
      // A WHOLE-SERVER outage (DNS can't resolve / connection refused) hits EVERY file identically. Abort
      // the switch (like reconcileAll's loop) so the engine goes offline+backoff ONCE and the status reads
      // "Reconnecting…" — NOT one-skip-per-file that "completes" the switch and settles to a false "synced"
      // (field 2026-08-02: an 'upload' switch during a DNS outage logged a flood of skips + showed polling-synced).
      if (isConnectionError(e)) throw e;
      d.onFileError?.(p, e);
      const prev = oldBase.get(p); if (prev) d.base.set(p, prev); // R19: restore pre-switch base → clean re-adopt, not a conflict-copy
      if (holdForRetry(d, p, meta.version)) failed.push(meta.version);
    }
    d.onProgress?.(--pending);
  }
  // BULK-DELETE GUARD (crit-round sync): mirroring removes local files the target lacks — but a target
  // reindexed over a PARTIAL directory reports status:"ready" while missing files, so mirroring it would
  // mass-delete legitimate local-only notes. Apply the same ratio guard reconcileAll uses (empty target
  // or >= RATIO of the accepted local set → refuse the removals; the remote files were still adopted).
  const acceptedLocal = [...local.keys()].filter((p) => accepts(d, p));
  const toRemove = acceptedLocal.filter((p) => !remote.has(p));
  // Per-pass ratio only (a switch is a one-shot op — no next pass to accumulate across, so no cumulative guard, A5).
  const guardMassDelete = isSuspiciousBulkDelete(acceptedLocal.length, toRemove.length, remote.size === 0);
  for (const p of toRemove) {
    if (guardMassDelete) { d.onGuard?.(p); continue; } // suspicious mass delete → keep local, don't mirror-delete
    const info = local.get(p)!;
    if (info.size > max) { d.onSkip?.(p, info.size); continue; }
    try { await d.io.remove(p); } catch (e) { d.onFileError?.(p, e); }
  }
}

// "upload" switch — make THIS device authoritative: push every accepted local file (base from the
// COMMITTED bytes, DI-5), then drop remote files this vault lacks. A failed push deliberately leaves
// base NULL (R20, NOT the download R19 restore) so the retry conflict-COPIES rather than letting the
// target silently overwrite the local file the user chose to keep. remote is already accepts-filtered.
async function switchUpload(
  d: ReconcileDeps, remote: Map<string, FileMeta>, local: Map<string, { mtime: number; size: number }>, max: number,
): Promise<void> {
  // Report PROGRESS (see switchDownload) so an active upload shows "Syncing… N pending" that DECREASES —
  // not a static "Connecting…" that reads as hung. Count = the accepted, within-size local files to push.
  let pending = [...local].filter(([p, info]) => accepts(d, p) && info.size <= max).length;
  d.onProgress?.(pending);
  for (const [p, info] of local) {
    if (!accepts(d, p)) continue;
    if (info.size > max) { d.onSkip?.(p, info.size); continue; }
    try {
      const { hash: h, bytes } = await pushFile(d, p);
      setBase(d, p, bytes, h);
    } catch (e) {
      if (isConnectionError(e)) throw e; // whole-server outage → abort the switch (see switchDownload) rather than skip every file into a false "synced"
      d.onFileError?.(p, e); // R20: leave base null → retry conflict-copies, never a silent overwrite
    }
    d.onProgress?.(--pending);
  }
  for (const p of remote.keys()) { // drop remote files this vault lacks
    if (local.has(p)) continue;
    // EVIDENCED ABSENCE (issueFalseAbsenceDelete): io.list() can UNDER-REPORT a still-present file (an
    // un-hydrated cloud placeholder, a dir that failed to enumerate, an OS/AV lock), so a file missing from
    // the switch's single list() snapshot is not proof the user deleted it. Re-probe before tombstoning it
    // FLEET-WIDE (deleteRemote → a server tombstone → delete-local on every peer) — exactly as reconcileOne's
    // delete-remote does. Present OR indeterminate ⇒ KEEP it on the server; the next reconcile syncs it once
    // the listing is accurate. (This was the one delete path that trusted the raw listing — sibling paths
    // reconcileOne/reconcileDelta re-probe and switchDownload's local-mirror is bulk-ratio-guarded.)
    if ((await probePresence(d.io, p)) !== "absent") continue;
    try { await d.api.deleteFile(p); } catch (e) { if (isConnectionError(e)) throw e; d.onFileError?.(p, e); }
  }
}

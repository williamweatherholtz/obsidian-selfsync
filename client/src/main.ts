import { App, Modal, Notice, Plugin, Platform, MarkdownView, TAbstractFile, TFile, TFolder, normalizePath, setIcon } from "obsidian";
import { HttpTransport, SharedVaultRef, SharePerm, ShareLinkInfo, VaultShares } from "./transport";
import { SyncState, VaultIo, ChunkCache, AppendHandle, SyncApi, fetchFileBytes } from "./sync";
import { sha256hex } from "./chunker"; // the main.js build fingerprint ONLY (buildDigest); every content identity goes through the codec
import { ContentCodec, E2eeCodec, PLAIN_CODEC, remoteIdentity } from "./e2ee/codec";
import { createKeyring, KeyringError, openKeyring, parseKeyring } from "./e2ee/keyring";
import { addAncestors, reencryptVault, ROTATE_ENDPOINT, stagingName } from "./e2ee/rotate";
import { deriveSubkeys } from "./e2ee/subkeys";
import { b64, fromB64, fromHex, hex } from "./e2ee/bytes";
import { e2eeBuildEnabled, UNSUPPORTED_BUILD_REASON } from "./e2ee/build";
import { createConflictDecision, postCreateCheck, UNSUPPORTED_BUILD_TEXT, type CreateConflictDecision } from "./e2ee/flows";
import { EncryptionPasswordModal, JoinVaultModal, CreateConflictModal, RecreateVaultModal } from "./e2eeui";
import { KdfCostModal } from "./kdfcostui";
import { classifyPushPull, lineDiff, stampsConverged, PushDirection, DiffLine, PluginPushPreview, FileChangeView, SideState } from "./pushpreview";
import { BaseStore, deriveNoteConflicts, isConflictCopy, keptBothName } from "./base";
import { walkConfigTree, WalkAdapter } from "./configwalk";
import { reconcileAll, reconcileDelta, reconcileLocalConfig, reconcilePath, switchTo, SwitchMode, ReconcileDeps, MAX_PULL_RETRIES, resolveConfigConflict, decideReconcileMode, applyHeldDeletions, keepHeldDeletions, applyHeldPushes, keepHeldPushes } from "./reconcile";
import { DEFAULT_SETTINGS, SelfSyncSettings, SelfSyncSettingTab, parseSettings } from "./settings";
import { SetupWizardModal } from "./setupwizard";
import { ConfigConflictModal } from "./configconflict";
import { NoteConflictModal } from "./noteconflict";
import { SwitchVaultModal } from "./vaultswitch";
import { RedeemShareLinkModal } from "./accountui";
import { encodeSetupLink } from "./connstr";
import { encodeShareLink, parseShareLink, redeemTargetError, resolveShareGrant } from "./sharelink";
import { Phase, light, isWsStale, effectivePhase } from "./syncstate";
import { transportTransition, TransportState, TransportEvent } from "./transportstate";
import { CommitRejectedError, FileMeta } from "./protocol";
import type { ResolveStep } from "./resolvefsm";
import { SyncEngine } from "./syncengine";
import { classifyConnectError, toConnErrorInfo, ConnError, linkPhase, Recovery, Endpoint, SyntheticKind, LinkKind, FailureKind, RecoveryKind, type BlockReason } from "./connstate";
import { shouldSync, pluginIdOf, configSurfaceOf, adjudicateConfigConflict, pluginFilePaths, isSelfPluginId, isJunkFile, ConfigSurface, ConfigDirection, shouldNotifyConfigChange, changeSourceLabel, ChangeProvenance, SelfIdentity } from "./configsync";
import { vaultKeyMismatch, switchAlreadyApplied, resumeAction } from "./connectdecisions"; // pure connect-effect decisions (functional-decoupling D0036)
import { EMBEDDED_SIGNATURE, SchemaResponse, hashCheck, signatureVerdict, FAIL_CLOSED_MESSAGE, UNVERIFIED_MESSAGE, incompatibleMessage } from "./wiresignature"; // D0042 wire-contract compatibility
import { asSafeVaultPath, SafeVaultPath } from "./pathsafe";
import { normalizedContent, ignoredTimestampKeysPresent } from "./frontmatter"; // content identity + ignored-key presence for the conflict paths
import { isTextExt, strictDecode } from "./merge"; // text gating for the cosmetic-conflict sweep
import { isExcluded } from "./excludedFolders";
import { FileLog, LogAdapter } from "./filelog";
import { PathFs, PathViolation, describePathViolation, identityKey, setPathViolationHandler } from "./pathidentity";
import { stallVerdict } from "./stall";
import type { RefreshScope } from "./settings";
import { isForeignArtefact, summarizeForeign, describeForeign, FOREIGN_ROOT_MARKERS } from "./foreigntools"; // SR-47: other sync tools' artefacts
import { FlipGuard, shapeOf } from "./flipguard"; // SR-47: two-writer rewrite-loop breaker (+ timestamp-shape return detection)
import { LightDisplay, LightEvent, lightDisplayInit, nextLightDisplay } from "./statuslight";
import { androidModelFromUA, platformDisplayName, usableModel } from "./devicename";
import { Mount, MountDirection, primaryExcludes, claimsLocal, localFromMountRel, normMountFolder, validMounts, validateMounts, nudgeTarget } from "./mounts";
import { foldersWithContent } from "./mountsettings";
import { MountRuntime, MountPersist, mountKey, parseMountState } from "./mountengine";
import { MountScope, reconcileMountScopes } from "./mountsync";
import { aggregateStatus, Health, MountState, mountTransition } from "./mountfsm";


// Max wall-clock between forced full config-aware reconciles. Local config changes fire no vault
// event and don't advance the server version, so only a periodic full reconcile catches them (the
// mobile fallback + safety net; desktop also has the live `raw` path). A wall-clock interval —
// rather than a poll COUNT — keeps detection latency stable regardless of how the poll cadence
// changes, and reads as an actual latency bound instead of an arbitrary tick count.
// Periodic full-config reconcile cadence — the mobile fallback for config edits (which fire no
// reliable `raw` event). Raised 32s → 120s: the scan re-hashes local files, so a tight cadence
// burns battery on a large mobile vault; config changes are infrequent so ~2-min latency is fine,
// and desktop gets instant config sync via the raw watcher regardless. (R11-#3; a config-ONLY scan
// that skips re-hashing notes is the deeper fix, planned for the config-sync round.)
const CONFIG_ENUM_CONCURRENCY = 12; // max concurrent adapter.list/stat calls in the .obsidian walk (issueConfigWalkSlow)
const CONFIG_WALK_SLOW_MS = 1000;   // log the config-walk shape (folders/files/seconds) only when it's this slow
const CONFIG_SCAN_INTERVAL_MS = 30_000; // config-only re-hash cadence — the BACKSTOP for a config change
// that fires no UI event. Cheap because reconcileLocalConfig skips unchanged files by (size, mtime).
// The primary detector is event-driven: the `raw` FS event (desktop) + css-change/layout-change proxies
// (mobile) trigger the scan on demand; this timer just catches the rare change nothing signalled.
const CONFIG_EVENT_MIN_GAP_MS = 5_000; // rate-limit UI-event-triggered scans (layout-change fires on plain navigation too)

// A v4 UUID that NEVER throws — used for the per-device provenance id, minted on the connect path where a
// throw would break sync entirely (crit finding 3). Prefers crypto.randomUUID (Electron/modern WebView),
// falls back to crypto.getRandomValues (Android System WebView < 92 lacks randomUUID but has this), and
// finally to a non-crypto id (identity/display only — not a security token) so it can never take down connect.
function randomUuid(): string {
  const c: Crypto | undefined = (globalThis as { crypto?: Crypto }).crypto;
  try {
    if (c?.randomUUID) return c.randomUUID();
    if (c?.getRandomValues) {
      const b = c.getRandomValues(new Uint8Array(16));
      b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80; // v4 + RFC-4122 variant
      const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    }
  } catch { /* fall through to the non-crypto id */ }
  return `dev-${Date.now().toString(36)}-${Math.floor(Math.random() * 0x100000000).toString(36)}`;
}
// The per-file sync cap is now the user-configurable setting `maxSyncMB` (default 200), resolved by
// maxSyncBytes(). NOTE the platform trade-off it exposes: mobile has no streamed I/O
// (ObsidianVaultIo.appendWrite is desktop-only), so a synced file is buffered whole in the WebView
// heap (~2× its size during fetch+concat) — a large value can OOM-crash the app. Desktop streams to
// disk, so it's safe higher. An over-cap file is SKIPPED, never deleted (the peer's copy is safe).
// Whole-vault re-hash cadence (R13): the config scan above is now CONFIG-ONLY (cheap), so a LOCAL
// note edit whose vault event was dropped (external/cloud write, missed event) is caught by this
// slower full pass instead of a costly full re-hash every config tick. 15 min balances safety vs
// battery. (A reconnect also does a full pass; this covers a device that stays connected for hours.)
const FULL_SCAN_INTERVAL_MS = 15 * 60 * 1000;
// Poll cadence (perf, Finding 3a): the WebSocket delivers remote changes INSTANTLY, so while it's
// healthy the poll is only a liveness backstop and runs slowly (spare the mobile radio — 4s was
// ~900 needless wakeups/hour). It upshifts to the fast cadence the moment the WS drops/closes so a
// WS-less client still converges quickly.
const POLL_ACTIVE_MS = 4000;        // WS down/unavailable — the poll is the primary change detector
const POLL_IDLE_MS = 60 * 1000;     // WS healthy — liveness backstop only
const MOBILE_MAX_SYNC_MB = 100; // hard per-file ceiling on mobile (panel H3); the user setting applies below it
const FLIP_SHAPE_MAX_BYTES = 256 * 1024; // shape-compare text up to this size (a decode + regex per push)
const PERSIST_DEBOUNCE_MS = 1_500;
// data.json carries the whole base, so a write is megabytes on a real vault. A field that changes every
// pass but only matters cosmetically rides this much slower carrier instead of forcing a write per pass.
const LAZY_PERSIST_MS = 60_000;
const STALL_TICK_MS = 1_000;  // heartbeat period for the main-thread stall detector
const STALL_WARN_MS = 2_000;  // a tick this late means the thread was blocked, not merely busy // trailing-edge coalescing of base persistence (panel H4)
const MOUNT_FAILED_RETRY_MS = 5 * 60 * 1000; // a FAILED composed-vault mount auto-retries this long after failing (R4-F2)
const MOUNT_MOBILE_MAX_BYTES = 50 * 1024 * 1024; // on mobile a mount buffers whole files (no streamed writer) — cap to avoid a WebView OOM (R6-Med2); files over this are skipped + noticed, never buffered
// Debounce before the status light PAINTS "Syncing…" (issueStatusLightFlicker): a reconcile that settles
// (or has no pending transfer) faster than this never shows — the light holds its steady state, so a
// sub-second poll/check can't flit the light. Only a sustained, genuine transfer paints "Syncing…".
// How long a visible `syncing` is HELD once painted (statuslight.ts). It used to be a delay BEFORE
// showing syncing; the pending gate now excludes no-work passes, so the delay only hid real one-file
// transfers, which finish in tens of milliseconds. Holding instead makes a save perceivable.
const SYNCING_MIN_SHOW_MS = 2_500;
// How long an unsynced-edit fact is trusted without the path being reconciled. Long enough to cover
// Obsidian's autosave (~2s) plus a slow push; short enough that a buffer that never reaches disk stops
// claiming. Expiry is checked on READ, so a suspended app cannot leave the claim standing.
const UNSYNCED_EDIT_MAX_MS = 15_000;
// A DISK-backed claim never expires on a clock (evidence clears it), so one that no pass settles holds the
// light yellow until the next whole-vault scan. At this age the path is enqueued ONCE more (a settle try,
// issue008); a claim that outlives a second bound is logged ONCE at warn with its path, so an info-level log
// names the holder (statusLightSelfExplaining, owner report st006 2026-10-30). Obsidian's autosave plus a slow
// push settles well inside one bound; a claim older than it is a question, not a transfer.
const CLAIM_STALE_WARN_MS = 60_000;

// How the pass log names WHERE a delta came from. The line used to read "remote change → reconciled" for
// every version advance, including this device's OWN pushes echoing back through the WS poke, which sent
// the st006 investigation looking for a peer that did not exist (339 such lines on 2026-10-30, every upsert
// this laptop's). Pure, so the label is unit-tested without a pass. Absent provenance is said to be absent,
// never guessed as "own": an older server omits deviceId on every row.
export function passProvenanceLabel(
  delta: { upserts: { deviceId?: string; deviceName?: string }[]; deletes: { deviceId?: string; deviceName?: string }[] },
  ownDeviceId: string,
): string {
  const rows = [...delta.upserts, ...delta.deletes];
  const foreign = rows.filter((r) => r.deviceId !== ownDeviceId);
  if (rows.length > 0 && foreign.length === 0) return "own changes acknowledged by the server";
  const names = [...new Set(foreign.map((r) => r.deviceName ?? (r.deviceId ? r.deviceId.slice(0, 8) : undefined)).filter((n): n is string => !!n))];
  const who = names.length > 0 ? `from ${names.join(", ")}` : "(unknown device)";
  const own = rows.length > foreign.length ? " plus own changes acknowledged" : "";
  return `remote change ${who}${own} → reconciled`;
}
// WS half-open liveness (crit-round residual): the server sends an app heartbeat every ~30s. If the
// client sees NO frame (heartbeat or change) for this long, the socket is silently dead → re-dial.
const WS_STALE_MS = 75 * 1000;      // ~2.5 missed heartbeats
const WS_LIVENESS_CHECK_MS = 20 * 1000;
// Coalesce the burst of "raw" events a single config change emits before reconciling.
const RAW_DEBOUNCE_MS = 600;
// Ignore a "raw" event for a path WE just wrote (the change echoing back) within this window.
const SELF_WRITE_WINDOW_MS = 4000;

// Best-effort fsync of a freshly-opened handle (file or directory), ALWAYS closing it. `open()` may
// throw (mobile / unsupported dir-fsync) and `.sync()` may throw (I/O error) — either way we swallow
// it (the content is already written; this only upgrades durability) but the `finally` guarantees the
// handle is closed so a sync-error path can't leak a file descriptor (R24). No-op if open() throws.
async function fsyncHandle(open: () => Promise<{ sync(): Promise<void>; close(): Promise<void> }>): Promise<void> {
  let fh: { sync(): Promise<void>; close(): Promise<void> } | undefined;
  try { fh = await open(); await fh.sync(); }
  catch { /* best-effort: durability upgrade only, never fatal */ }
  finally { try { await fh?.close(); } catch { /* already closed / never opened */ } }
}

// A path in the Obsidian config/plugin tree.
function isConfigPath(p: string): boolean { return p === ".obsidian" || p.startsWith(".obsidian/"); }

class ObsidianVaultIo implements VaultIo {
  // Desktop-only streamed writer (Electron Node fs); left undefined on mobile so the
  // reconciler falls back to buffered writes there (Obsidian's adapter has no incremental
  // binary write). Assigned only when Node's require is actually available.
  appendWrite?: (path: string) => Promise<AppendHandle>;
  private lastCfgCount = -1; // last-logged config-scope size; log only on change (list() runs every reconcile)
  // `forMount` = this adapter backs a composed-vault MOUNT scope (wrapped by MountedIo), not the primary.
  // A mount io is DATA-ONLY and must NOT apply the primary's mount-point exclusion (that boundary is
  // primary-only — applying it here would drop the mount's OWN files, silently no-op'ing every mount write and
  // then delete-remote'ing the source, the A1 defect). Scoping to the mount subtree is MountedIo's job.
  constructor(private plugin: SelfSyncPlugin, private forMount = false) {
    if (Platform.isDesktop && (window as unknown as { require?: unknown }).require) {
      this.appendWrite = (path: string) => this.openAppend(path);
    }
  }

  // Stream a file to disk via Node fs: append to a temp file, fsync, then atomically rename.
  private async openAppend(path: string): Promise<AppendHandle> {
    // An excluded path should never reach the writer (reconcile's accepts() gates it with the same
    // shouldSync as passes()). If it ever does, FAIL LOUD (R18): a silent no-op handle would let
    // streamFileToDisk's hash — computed from the FETCHED bytes, not what was persisted — pass, set
    // base for a file that was never written to disk, and then delete-remote it fleet-wide on the next
    // reconcile. Throwing is isolated per-file (onFileError); a silent no-op is a latent data-loss trap.
    if (!this.passes(path)) throw new Error(`refusing to stream-write an excluded path: '${path}'`);
    // R23 SEC: reject a server-supplied path that could escape the vault (traversal/absolute). Fail
    // loud (per-file isolated via onFileError) rather than write outside the vault via unsandboxed fs.
    // Parse into SafeVaultPath so the raw-fs join below can only be built from a checked path.
    const safe = asSafeVaultPath(path);
    if (!safe) throw new Error(`refusing to write an unsafe/traversing path: '${path}'`);
    const req = (window as unknown as { require: (m: string) => any }).require;
    const fs = req("fs");
    const nodePath = req("path");
    const adapter = this.plugin.app.vault.adapter as unknown as { getBasePath?: () => string; basePath?: string };
    const base = adapter.getBasePath ? adapter.getBasePath() : (adapter.basePath ?? "");
    const abs = this.rawFsAbs(nodePath, base, safe);
    await fs.promises.mkdir(nodePath.dirname(abs), { recursive: true });
    const tmp = abs + ".selfsync-part";
    const fh = await fs.promises.open(tmp, "w");
    return {
      // Panel H5: fh.write may write FEWER bytes than asked (ENOSPC mid-write returns a partial count and the next write
      // may not throw); the fetched-bytes hash would still verify and a truncated file would be renamed into place and
      // its base recorded. Loop until every byte is on disk; a zero-progress write is an error.
      append: async (bytes: Uint8Array) => {
        let off = 0;
        while (off < bytes.length) {
          const { bytesWritten } = await fh.write(bytes, off, bytes.length - off);
          if (bytesWritten <= 0) throw new Error(`short write to '${tmp}' (${off}/${bytes.length} bytes)`);
          off += bytesWritten;
        }
      },
      close: async () => {
        // CONTRACT (issueStreamedPullMidEditLoss): this must NEVER throw AFTER the rename succeeds. The
        // streamed-pull seam writes a racing-edit conflict copy just before calling close(); applyPull
        // deliberately does NOT delete that copy if close() throws, because a post-rename throw would mean
        // `path` is already overwritten and the copy is the sole surviving edit. Everything after the rename
        // here is therefore best-effort + non-throwing (fsyncHandle swallows errors; onConfigWritten is pure).
        await fh.sync(); await fh.close(); await fs.promises.rename(tmp, abs);
        // Fsync the PARENT DIRECTORY so the rename's directory entry is durable, not just the file
        // contents (R22-DI: the server's atomic_write/write_mirror already do this). Without it, a
        // power loss can land the persisted base map (data.json) on disk while the rename is still in
        // the page cache — on reboot the note is absent but base==remote, so decide() yields an
        // UNGUARDED delete-remote that propagates the loss fleet-wide. Best-effort: opening a dir as a
        // file works on Unix; on Windows/mobile it throws harmlessly (rename durability differs there).
        await fsyncHandle(() => fs.promises.open(nodePath.dirname(abs)));
        this.plugin.onConfigWritten(path);
      },
      abort: async () => { try { await fh.close(); } catch { /* already closed */ } try { await fs.promises.rm(tmp, { force: true }); } catch { /* gone */ } },
    };
  }

  // The single selective-sync gate: notes always pass; `.obsidian/` paths pass only
  // per the config selection, and SelfSync's own folder never passes (see configsync).
  // BOUNDARY (D0039): a path under any composed-vault MOUNT POINT is EXCLUDED from the PRIMARY scope — it is
  // synced by that mount's own scope instead, so a mounted file never double-syncs to the primary vault. A
  // MOUNT io is data-only and does the OPPOSITE — it must accept its own mount-subtree files (MountedIo scopes
  // them) and never applies the mount-exclusion, else it would drop its own writes (A1).
  private passes(path: string): boolean {
    // SR-47: another sync tool's bookkeeping (its conflict copies, version folders, markers, lock files) is that
    // tool's, not content — out of scope for EVERY scope (primary and mount), so never pushed, pulled, based or read
    // as a deletion. The listing counts what it skips so the settings row can name the tool (foreignToolsDescription).
    if (this.plugin.settings.skipForeignArtefacts && isForeignArtefact(path)) return false;
    if (this.forMount) return !isConfigPath(path); // data-only; subtree scoping is MountedIo's job
    return !primaryExcludes(this.plugin.activeMounts(), path) // exclude only mounts actually in effect (N1)
      && shouldSync(path, this.plugin.settings.configSync, this.plugin.selfFolderId());
  }

  async list() {
    const m = new Map<string, { mtime: number; size: number; ctime?: number }>();
    // getFiles() returns notes/attachments only (never .obsidian); passes() is a
    // belt-and-suspenders guard. ctime feeds first-seed of a managed note's `created`.
    const foreign: string[] = [];
    for (const f of this.plugin.app.vault.getFiles()) {
      if (this.passes(f.path)) m.set(f.path, { mtime: f.stat.mtime, size: f.stat.size, ctime: f.stat.ctime });
      else if (!this.forMount && isForeignArtefact(f.path)) foreign.push(f.path);
    }
    if (!this.forMount) {
      // SR-47: the host never indexes dot-prefixed paths, so a tool's root marker (.stfolder, .dropbox, .sync…) is
      // probed through the adapter — the only way the settings row can NAME a tool before it has caused a conflict.
      for (const marker of FOREIGN_ROOT_MARKERS) { try { if (await this.plugin.app.vault.adapter.exists(marker)) foreign.push(marker); } catch { /* unknowable → not claimed */ } }
      this.plugin.noteForeignArtefacts(foreign);
    }
    if (!this.forMount && this.plugin.settings.configSync.enabled) {
      // Enumerate the hidden .obsidian/ tree via a BOUNDED-PARALLEL walk (issueConfigWalkSlow): the old
      // recursion awaited every adapter.list/stat one at a time, so a plugin-heavy tree cost seconds on a
      // latency-bound (mobile) adapter — this runs the calls concurrently under a global cap. A dir that
      // can't be listed is skipped (NOT treated as empty — reconcile's per-file probe guards a false delete),
      // and logged so a cloud-drive placeholder / lock hiccup is diagnosable.
      const t0 = Date.now();
      const { entries, stats } = await walkConfigTree(
        ".obsidian",
        this.plugin.app.vault.adapter as unknown as WalkAdapter,
        (p) => this.passes(p),
        CONFIG_ENUM_CONCURRENCY,
        (dir, e: any) => this.plugin.log(`config enumeration couldn't list '${dir}' (${e?.message ?? e}) — files under it are left as-is, NOT treated as deleted`),
      );
      for (const [p, st] of entries) m.set(p, st);
      const ms = Date.now() - t0;
      const cfg = entries.size;
      // Log the scope only when it CHANGES — list() runs on every reconcile, so logging every time spams.
      if (cfg !== this.lastCfgCount) { this.plugin.log(`config sync on — syncing ${cfg} Obsidian settings file(s)`); this.lastCfgCount = cfg; }
      // Diagnostic: surface a SLOW config walk with its shape (folders/files/seconds) so a multi-second
      // scan is visible + attributable, and the parallelization's effect is measurable. Only when slow.
      if (ms >= CONFIG_WALK_SLOW_MS) this.plugin.log(`config scan: ${stats.dirs} folder(s) + ${stats.files} file(s) in ${(ms / 1000).toFixed(1)}s`);
    }
    return m;
  }

  async read(path: string): Promise<Uint8Array> {
    // R24 SEC: guard the READ sink too (R23 covered only write/remove). A traversing server-supplied
    // path — e.g. a tombstone `deletes:[{path:"../../../.ssh/id_rsa"}]` — resolves to a local read whose
    // `..` escapes the vault via the adapter; that read then feeds decide()→push, EXFILTRATING the
    // out-of-vault file to a malicious/compromised server. Fail loud (per-file isolated) so the read
    // never happens and decide() sees the file as absent.
    // R3-H2: a MOUNT io is data-only — refuse to READ a config path (a mount anchored under .obsidian must
    // never exfiltrate SelfSync's credential data.json or any config to the source). The write/remove/list
    // sinks + the config-segment rejection in validateMounts already block this; guarding read closes the
    // last (read→push) exfil vector as defense-in-depth. (No effect on the primary io — forMount is false.)
    if (this.forMount && !this.passes(path)) throw new Error(`mount io: refusing to read a non-data (config) path: '${path}'`);
    const safe = asSafeVaultPath(path);
    if (!safe) throw new Error(`refusing to read an unsafe/traversing path: '${path}'`);
    return new Uint8Array(await this.plugin.app.vault.adapter.readBinary(normalizePath(safe)));
  }
  async exists(path: string): Promise<boolean> {
    if (this.forMount && !this.passes(path)) return false; // R3-H2: a mount io never probes config (data-only)
    // A traversing path is treated as "not present" — never probe outside the vault (R24 SEC).
    const safe = asSafeVaultPath(path);
    if (!safe) return false;
    return this.plugin.app.vault.adapter.exists(normalizePath(safe));
  }
  async write(path: string, bytes: Uint8Array): Promise<void> {
    // R23 SEC: reject a traversing/absolute server-supplied path before touching the FS (see openAppend).
    const safe = asSafeVaultPath(path);
    if (!safe) throw new Error(`refusing to write an unsafe/traversing path: '${path}'`);
    if (!this.passes(path)) {
      // A synced config file this device hasn't opted into — dropped by design. Log it so
      // "plugins aren't syncing" is diagnosable: enable the matching category on THIS device.
      if (path.startsWith(".obsidian/")) this.plugin.log(`config write skipped — '${path}' isn't in this device's sync selection (enable the matching category here to receive it)`);
      return;
    }
    const p = normalizePath(safe);
    const dir = p.split("/").slice(0, -1).join("/");
    if (dir && !(await this.plugin.app.vault.adapter.exists(dir))) await this.plugin.app.vault.adapter.mkdir(dir);
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    // Embedded-timestamp: drive Obsidian's stored mtime/ctime (Dataview's file.mtime/ctime, and the real
    // FS mtime on desktop) from a managed note's embedded updated/created. Undefined for anything else.
    // EVERY local write is recorded, at the one chokepoint all twelve reconcile write sites pass through.
    // Obsidian reports an adapter-level write to an OPEN note as "File has been modified externally" - which
    // reads as false when the user believes the note is brand new (owner report 2026-09-18). It is our write,
    // so the log must be able to say so, with the path and size, at the second it happened.
    this.plugin.fileLog?.info(`local write ${path} (${bytes.byteLength} bytes) - Obsidian may report this as an external modification if the file is open`);
    await this.plugin.app.vault.adapter.writeBinary(p, buf);
    // R23-DI: fsync the note (and its parent dir) BEFORE returning so it is durable before the caller
    // records base + persists data.json. Round 8 gave the ≥8 MiB STREAMED path this guarantee; the
    // buffered path (all small notes / config / conflict copies on desktop) lacked it, leaving the same
    // window: base persisted while the note sits in the page cache → on crash the note is absent but
    // base==remote → unguarded delete-remote fleet-wide. Best-effort, desktop-only (Obsidian's adapter
    // and mobile expose no fsync — mobile remains a documented residual).
    await this.fsyncDurable(safe);
    this.plugin.onConfigWritten(path); // best-effort live-reload of the affected surface
  }

  // The ONLY place a server-supplied path is turned into an absolute UNSANDBOXED-fs path (openAppend +
  // fsyncDurable — the two raw Node-fs sinks; read/exists/write/remove go through Obsidian's vault-scoped
  // adapter). Takes SafeVaultPath, not string, so the vault-escape guard PROVABLY ran before any `..` can
  // be joined onto the vault base — the type makes "forgot to check" a compile error at the danger point.
  private rawFsAbs(nodePath: { join: (...p: string[]) => string }, base: string, safe: SafeVaultPath): string {
    return nodePath.join(base, normalizePath(safe));
  }
  // Desktop-only best-effort fsync of a vault-relative file + its parent directory, mirroring the
  // server's atomic_write/write_mirror durability bar. No-op (silently) on mobile / when Node fs is
  // unavailable, and swallows errors — the file content is already written; this only upgrades its
  // durability, so a failure here must never abort the write.
  private async fsyncDurable(safe: SafeVaultPath): Promise<void> {
    const require = (window as unknown as { require?: (m: string) => any }).require;
    if (!Platform.isDesktop || !require) return;
    try {
      const fs = require("fs"); const nodePath = require("path");
      const adapter = this.plugin.app.vault.adapter as unknown as { getBasePath?: () => string; basePath?: string };
      const base = adapter.getBasePath ? adapter.getBasePath() : (adapter.basePath ?? "");
      const abs = this.rawFsAbs(nodePath, base, safe);
      await fsyncHandle(() => fs.promises.open(abs, "r+")); // fsync the note contents
      await fsyncHandle(() => fs.promises.open(nodePath.dirname(abs))); // and its parent dir entry
    } catch { /* Node fs unavailable — mobile fallback, documented residual */ }
  }
  async remove(path: string): Promise<void> {
    // R23 SEC: never let a traversing server-supplied path drive a local delete outside the vault.
    const safe = asSafeVaultPath(path);
    if (!safe) throw new Error(`refusing to remove an unsafe/traversing path: '${path}'`);
    if (!this.passes(path)) return;
    this.plugin.markConfigSelfWrite(path); // suppress the "raw" echo of our own removal
    const p = normalizePath(safe);
    if (!(await this.plugin.app.vault.adapter.exists(p))) return;
    // SEC-DATA (audit): a sync-driven deletion goes to the vault's `.trash`, NOT a hard unlink. The
    // server is the most likely thing to be compromised on an internet-facing deployment; if a
    // malicious/buggy server ever drives a mass delete (e.g. paced tombstones), the user can RECOVER
    // from .trash instead of losing data irrecoverably. Fall back to a hard remove only if trashing
    // is unavailable on this adapter.
    const adapter = this.plugin.app.vault.adapter as unknown as { trashLocal?: (p: string) => Promise<void>; remove: (p: string) => Promise<void> };
    if (adapter.trashLocal) { try { await adapter.trashLocal(p); return; } catch { /* fall through to hard remove */ } }
    await adapter.remove(p);
  }
}

// The server no longer grants this account the shared vault. The connect catch keeps the reason already set.
class ShareRevokedError extends Error {}

/** A scrollable, copyable view of the recent sync log. */
class LogModal extends Modal {
  constructor(app: App, private plugin: SelfSyncPlugin) { super(app); }
  onOpen() {
    this.titleEl.setText("SelfSync — sync log");
    const pre = this.contentEl.createEl("pre", { text: this.plugin.getLogText() });
    pre.setAttribute("style", "max-height:60vh;overflow:auto;white-space:pre-wrap;user-select:text;font-size:12px;");
    const bar = this.contentEl.createEl("div");
    bar.setAttribute("style", "display:flex;gap:8px;margin-top:10px;");
    const copyBtn = bar.createEl("button", { text: "Copy to clipboard" });
    copyBtn.onclick = async () => {
      try { await navigator.clipboard.writeText(this.plugin.getLogText()); new Notice("SelfSync: sync log copied"); }
      catch { new Notice("SelfSync: copy failed — select the text manually"); }
    };
    const clearBtn = bar.createEl("button", { text: "Clear log" });
    clearBtn.onclick = () => { this.plugin.clearLogs(); pre.setText(this.plugin.getLogText()); new Notice("SelfSync: sync log cleared"); };
  }
  onClose() { this.contentEl.empty(); }
}

// The sync-server client the plugin talks to: the reconcile SyncApi plus the two transport extras
// main.ts uses directly. Narrowed to an interface (not the concrete HttpTransport) so tests can
// inject a fake via buildApi() — the seam that makes the orchestration wiring testable.
export type ApiClient = SyncApi & {
  connectWs(onChanged: () => void): WebSocket | null;
  status(): Promise<{ status: string; detail: string; version: number; apiVersion?: number; schemaHash?: string }>;
  schema(): Promise<SchemaResponse>; // D0042: the server's wire-contract signature + its hash (GET /schema)
  // E2EE (D0105): GET keyring, consumed as 200 (found) or 404 (not found); every other answer throws as
  // status() does. Optional so an injected test fake without it reads as a plaintext vault (404).
  keyring?(): Promise<{ found: true; text: string } | { found: false }>;
  // E2EE (D0104): flip the x-selfsync-e2ee header once the codec is decided. Optional for test fakes.
  setEncrypted?(on: boolean, keyId?: string): void;
};

/** The public id a keyring record carries, or undefined when the record does not parse. */
function keyringId(text: string): string | undefined { try { return parseKeyring(text).vault_id; } catch { return undefined; } }

export default class SelfSyncPlugin extends Plugin {
  settings!: SelfSyncSettings;
  private api?: ApiClient;
  private ws?: WebSocket;
  private io!: VaultIo; // set in onload via buildIo() (injectable for tests)
  private state: SyncState = { version: 0 };
  private base = new BaseStore();
  private cache: ChunkCache = new Map();
  // E2EE (D0104/D0105): the content codec of the PRIMARY vault. PLAIN_CODEC until the connect effect reads
  // GET keyring against this device's pin; never changed by a server answer alone (the pin wins). Mounts
  // stay plaintext in v1 (D0110).
  private codec: ContentCodec = PLAIN_CODEC;
  // Once-per-episode latch for the join prompt (spec section 4.8): from the first E2eeJoinRequired block until
  // a pin or Reconfigure, reset on a 404 and on Connected, like versionNoticeShown.
  private e2eeJoinPromptShown = false;
  // --- composed vaults (D0039) ---
  // Live mount scopes (one per settings.mounts entry): each an ISOLATED MountRuntime (own base/state/guard) +
  // its FSM state. Empty ⇒ the whole subsystem is dormant (zero behaviour change). Rebuilt on connect.
  private mountScopes: MountScope[] = [];
  private mountIo?: VaultIo; // the shared data-only io mounts wrap (built lazily via buildMountIo)
  private mountReconciling = false; // re-entrancy guard: only one mount pass in flight at a time (B1 detach)
  private mountReconcilePending = false; // a reconcile was requested while one was in flight → re-run on release (R1-F1/F5)
  // issueMountHeldResolverSerialization: a chained-promise MUTEX shared by mount reconcile PASSES and the held-
  // review RESOLVERS (accept/keep bulk push/delete), so a settings-UI button callback that mutates a scope's
  // base can never interleave with an in-flight poll-driven pass touching the same base. Both sides funnel their
  // base-mutating work through runMountExclusive; the pre-existing mountReconciling flag still coalesces
  // fire-and-forget pass requests, this serialises passes-vs-resolvers on top.
  private mountWork: Promise<unknown> = Promise.resolve();
  private async runMountExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mountWork;
    let release!: () => void;
    this.mountWork = new Promise<void>((r) => (release = r));
    try { await prev.catch(() => {}); return await fn(); }
    finally { release(); }
  }
  // Run a held-review resolver's base mutation for one scope, correctly serialised against that scope's reconcile
  // passes so a settings-UI button can't interleave with an in-flight pass touching the same base. A MOUNT scope
  // goes through runMountExclusive (vs the poll pass) AND re-resolves its deps INSIDE the lock — a rebuild while
  // we waited may have recreated the scope with a fresh BaseStore, so a deps captured before the wait would
  // mutate an orphaned base (Finding-4 critique). The PRIMARY scope joins the ENGINE's run-to-completion queue
  // (enqueuePrimaryTask), which already serialises its reconcile passes (issuePrimaryHeldResolverSerialization).
  // Returns false if the scope isn't live (caller surfaces the reconnecting notice). NOTE (Finding-3, accepted):
  // a MOUNT resolver now waits behind the in-flight pass — bounded by REQUEST_TIMEOUT_MS per request, so a
  // never-settling wait isn't reachable via the real HttpTransport (issueMountHeldResolverSerialization).
  private async runScopeExclusive(scope: string, fn: (d: ReconcileDeps) => Promise<void>): Promise<boolean> {
    // PRIMARY: push the base mutation through the engine's run-to-completion queue so it can't interleave with an
    // in-flight primary reconcile pass (issuePrimaryHeldResolverSerialization — the primary analogue of the mount
    // mutex; the primary has no boolean guard, its passes ARE serialised by the engine, so we join that queue).
    // The task runs even while disconnected (it's LOCAL base work, synced on reconnect) — the only state that
    // can't accept it is teardown (the queue is being cleared), so bail there → the caller's reconnecting notice.
    if (scope === "primary") {
      if (this.unloading) return false;
      return this.enqueuePrimaryTask(async () => { const d = this.depsForScope(scope); if (!d) return false; await fn(d); return true; });
    }
    return this.runMountExclusive(async () => {
      const d = this.depsForScope(scope); // fresh AFTER acquiring the lock (the scope may have been rebuilt while we waited)
      if (!d) return false;
      await fn(d);
      return true;
    });
  }
  // Run a base-mutating job SERIALLY with the primary reconcile passes via the engine's queue (a {kind:"task"}
  // event, run-to-completion). Resolves with the job's result once the engine runs it. If the engine is tearing
  // down (unloading), the event is swallowed and this never resolves — acceptable (the settings UI is closing).
  private enqueuePrimaryTask<T>(run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.engine.enqueue({ kind: "task", run: async () => { try { resolve(await run()); } catch (e) { reject(e); } } });
    });
  }
  private mountScopesToken = "";     // the session token the current mount transports were built with (R1-F2 staleness)
  // Persisted per-mount own-base + cursor, keyed by mountKey — the per-mount analogue of the single `base`
  // key. Loaded in loadSettings, snapshotted into saveData, updated as each mount reconciles.
  private mountStateStore: Record<string, MountPersist> = {};
  // The session token, stashed when the primary transport is built, so a mount transport (same server+token,
  // the SOURCE vault) can be constructed without re-login.
  private sessionToken = "";

  // --- observability + connection lifecycle ---
  // The OPERATIONAL state now lives in one authoritative machine (syncengine.ts): a serial event
  // queue with run-to-completion semantics. It replaces the old scattered flags (applying/
  // connecting/remoteDirty/pendingLocal) + the six duplicated try/finally/drain blocks — those
  // races are structurally impossible when there's one queue, one drain site, one recovery path.
  // Vault/WS/poll events are just PRODUCERS that enqueue; the reconcile/connect logic is injected
  // as EFFECTS; the status light is a pure PROJECTION of the engine's phase (renderLight).
  private engine!: SyncEngine; // created in onload (its effects close over `this`)
  private statusEl?: HTMLElement;
  private ribbonEl?: HTMLElement; // state-colored ribbon icon (the sync indicator on mobile)
  statusListener?: () => void;    // settings tab registers this to live-refresh its status card
  // The settings tab registers this to re-render. The REASON is required: it is logged, so a repeating
  // refresh names its own trigger instead of leaving a render loop anonymous (owner report 2026-09-16).
  settingsRefresh?: (scope: RefreshScope, reason: string) => void;
  private editorActionEls = new Set<HTMLElement>(); // optional in-editor indicators (opt-in)
  private editorViews = new WeakSet<MarkdownView>();
  private logs: string[] = [];
  // On-disk breadcrumbs. The in-memory ring above and console.debug are BOTH lost when the host is
  // force-killed — exactly the state a hang leaves the user in — so phase-level events also go to a file
  // inside this plugin's own folder (never synced: shouldSync hard-excludes the self folder).
  fileLog?: FileLog;
  // On desktop, hand the log a SYNCHRONOUS writer. The first two captured hangs both ended with a matched
  // pair and then silence: the async adapter append was still queued when the main thread stopped turning,
  // so the one line that mattered - the operation that never returned - was lost. appendFileSync puts it on
  // disk before returning. Mobile has no Node fs; there the async path stands.
  private syncLogAppender(): ((text: string) => void) | undefined {
    if (!Platform.isDesktop) return undefined;
    const req = (window as unknown as { require?: (m: string) => { appendFileSync?: (p: string, d: string) => void } }).require;
    if (!req) return undefined;
    const adapter = this.app.vault.adapter as unknown as { getBasePath?: () => string; basePath?: string };
    const base = adapter.getBasePath ? adapter.getBasePath() : (adapter.basePath ?? "");
    if (!base) return undefined;
    try {
      const fs = req("fs");
      if (!fs.appendFileSync) return undefined;
      const abs = `${base}/${this.fileLogPath()}`;
      return (text: string) => fs.appendFileSync!(abs, text);
    } catch { return undefined; }
  }
  fileLogPath(): string {
    const dir = this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`;
    return `${dir.replace(/[/\\]+$/, "")}/selfsync-debug.log`;
  }
  private reconnectTimer?: number;
  private pollTimer?: number;
  private lastConfigScanAt = 0; // wall-clock ms of the last CONFIG-ONLY scan (see doReconcileAll)
  private lastWsActivity = 0;        // ms of the last WS frame (heartbeat or change) — for half-open detection
  private wsLivenessTimer?: number;
  // Files still PENDING transfer this reconcile pass, for the "N pending" text. 0/null when nothing is
  // outstanding. Only counts files that actually need syncing (not files examined), so it drives to 0.
  private syncPending = 0;
  // In-flight SINGLE-PATH transfers (your own edit). onProgress counts a bulk pass and leaves a one-file
  // save at 0, which effectivePhase reads as idle — so the light stayed green while your keystrokes
  // uploaded. Counted, not a boolean: the engine pump serialises path events, but a count cannot be
  // left stuck true by an interleaving.
  private localWork = 0;
  // In-scope paths the user has EDITED in the editor that have not been reconciled with the server yet,
  // each with the wall-clock of its last keystroke. This is what closes the perceived-latency gap: Obsidian
  // autosaves ~2s after you stop typing, so a light driven only by transfers cannot react until then (owner
  // report 2026-09-16). It is a FACT, not an optimistic flag - "this edit is not on the server" is true from
  // the keystroke, it is cleared by the reconcile pass that settles the path (onPathSettled), and it EXPIRES
  // on read, so a buffer Obsidian never writes (typed then undone, or a crash) cannot latch a claim. No
  // timer: read-time expiry is immune to the mobile suspend that froze the hold timer.
  // Keyed by pathidentity.identityKey, NOT the raw path: a claim recorded under the spelling a vault event reported
  // must be found again by a settle issued under the base's spelling of the same file (issue005).
  // `path` is the spelling the producer reported (the key is folded); `warned` marks the one stale warn per claim.
  private unsyncedEdits = new Map<string, { at: number; onDisk: boolean; path?: string; warned?: boolean; triedAt?: number }>();
  private staleClaimPrompt?: number; // one repaint prompt per disk claim, so an idle window still logs a stale holder
  // Identity keys of files held because the server or base holds two spellings of them (reconcile holdAmbiguous).
  private ambiguousPaths = new Set<string>();
  private prevPathViolationHandler?: (v: PathViolation) => void;
  private pathViolationsShown = new Set<string>(); // one Notice per distinct violation per session
  private unsyncedPrompt?: number; // one repaint prompt so a buffer-only claim expires even with no events
  // The status-light DISPLAY FSM (statuslight.ts) + its debounce timer + a repaint-dedupe key. Entering the
  // visible "syncing" state is debounced so a transient reconcile never flits the light (issueStatusLightFlicker).
  private lightDisplay: LightDisplay = lightDisplayInit();
  private heldSince = 0; // wall-clock when the current minimum-show hold was armed (see dispatchLight)
  private lightTimer?: number;
  private lastLightKey = "";
  // Realtime WS channel lifecycle as an explicit FSM (transportstate.ts): offline/dialing/live/degraded —
  // replaces the old realtimeConnected bool + per-socket `opened` closure + scattered poll-cadence flips (crit R+1,
  // issueStateMachineOrphanedAndImplicit D1). `realtimeConnected` (state === "live") drives the status
  // light's realtime-vs-polling distinction so green "Fully synced" never shows over a dead socket.
  private transport: TransportState = "offline";
  get realtimeConnected(): boolean { return this.transport === "live"; } // public: the settings card reads it too, so its dot colour matches the ribbon (no green-over-polling divergence)
  private lastFullScanAt = 0;   // wall-clock ms of the last WHOLE-VAULT reconcile (note-drift safety net)
  private rawBuffer = new Set<string>();      // config paths from "raw" events, coalesced before reconcile
  private rawDebounce?: number;               // debounce timer for the raw-event burst
  private recentSelfWrites = new Map<string, number>(); // config path -> when WE wrote it, to ignore the echo
  private backoff = 3000;
  private unloading = false;
  private skipNotified = new Set<string>(); // paths we've already warned are too large (notice once)
  // R18 bounded-retry state (persists across reconcile passes): per-path consecutive pull-failure
  // budget, and the set of paths we've already surfaced as "server copy corrupt" (notice once).
  private pullRetries = new Map<string, { version: number; count: number }>();
  // D0041: paths HELD this pass by the incoming bulk-delete confirmation, keyed by scope ("primary" or a
  // mountKey). Derived each pass (not persisted) — self-converges once the user picks Delete/Keep. The
  // settings review surface reads this; acceptBulkDeletions/keepBulkDeletions act on it.
  private pendingBulkDeletes = new Map<string, string[]>();
  // F2 (issueMountSharedSourceResurrection): local-only-NEW paths HELD this pass by the bulk-push-to-shared-
  // source guard, keyed by scope (a mountKey — never "primary"; only shared MOUNTS are noResurrect). Derived
  // each pass (not persisted) — self-converges once the user picks Push/Keep. acceptBulkPushes/keepBulkPushes
  // act on it. Protects against resurrecting a peer's mass deletion after a base-loss re-first-contact.
  private pendingBulkPushes = new Map<string, string[]>();
  // issueMountRoLocalEditBehavior: mount-relative paths the user has edited locally on a READ-ONLY (pull) mount,
  // keyed by mountKey. A read-only mount can't push, so these edits won't sync — tracked (not persisted; re-
  // derived as the reconcile re-reports them) so the settings surface can offer "keep my edits in a folder".
  private roMountEdits = new Map<string, Set<string>>();
  private roEditNoticed = new Set<string>(); // "<key>\0<path>" already toasted, so we notice each edit once
  private pullExhaustedNotified = new Set<string>();
  private setupOpen = false; // R11-#8: guard against stacking a new setup wizard every backoff tick
  private versionNoticeShown = false; // R12-PB6: toast a protocol-version mismatch once, not every retry
  private verifiedWireHash?: string; // D0042: a server schemaHash we've diffed-and-accepted this session — the cheap re-check
  private lastIssue?: string;               // human reason for the current non-idle state (shown on the card)
  getLastIssue(): string | undefined {
    // A blocked/lockedOut link carries the SPECIFIC actionable reason (sign-in rejected / version mismatch
    // / vault gone / locked out) — prefer it over the transient "retrying" fallback text.
    const link = this.engine?.linkState();
    // D0042: a wire-incompat block carries a SPECIFIC field/endpoint reason in lastIssue that the generic
    // blockedTip can't — prefer it (the whole point is telling the user WHAT is incompatible).
    if (link && link.kind === LinkKind.Blocked && link.reason === FailureKind.VersionMismatch && this.lastIssue) return this.lastIssue;
    if (link && link.kind === LinkKind.Blocked && link.reason === FailureKind.E2eeLinkMismatch && this.lastIssue) return this.lastIssue;
    // E2EE (D0105): the three keyring blocks carry a SPECIFIC named reason in lastIssue (which id differed,
    // why the record failed to parse, which remedy) that the generic blockedTip cannot — prefer it the same way.
    if (link && link.kind === LinkKind.Blocked && this.lastIssue
        && (link.reason === FailureKind.E2eeKeyringChanged || link.reason === FailureKind.E2eeKeyringMissing || link.reason === FailureKind.E2eeUnsupportedBuild)) return this.lastIssue;
    if (link && (link.kind === LinkKind.Blocked || (link.kind === LinkKind.Retrying && link.recovery.kind === RecoveryKind.After))) return linkPhase(link).detail;
    return this.lastIssue;
  }

  // Injection seams (overridable in tests): the real Obsidian-backed io + HTTP transport, and the
  // two static auth calls. A test subclass returns in-memory fakes so the whole producer→engine→
  // effect→reconcile wiring runs without Obsidian or a server.
  protected buildIo(): VaultIo { return new ObsidianVaultIo(this); }
  // The data-only io a composed-vault MOUNT scope wraps (MountedIo over this) — NOT subject to the primary's
  // mount-exclusion, so the mount can read/write its own subtree (D0039; the A1 fix).
  protected buildMountIo(): VaultIo { return new ObsidianVaultIo(this, true); }
  protected buildApi(token: string): ApiClient {
    // The E2EE header follows the PIN (spec section 4.8): a pinned device sends it from the first request.
    return new HttpTransport(this.settings.serverUrl, token, this.settings.vaultId || "default", this.settings.vaultOwner || "", this.deviceId(), this.deviceLabel(), this.e2eePin() !== undefined, this.e2eePin()?.e2eeVaultId);
  }

  // ---- E2EE custody (D0105) ----
  /** This device's pin for the current primary vault, if it enrolled in an encrypted one. */
  // The pin is keyed by the HOST-qualified vault identity (`host|owner/vault`, the untagged base key), so a
  // repoint to another server that hosts the same owner/vault name never reuses this server's pin.
  private e2eePinKey(): string { return `${this.serverHost()}|${this.settings.vaultOwner ?? ""}/${this.settings.vaultId ?? ""}`; }
  e2eePin(): { e2eeVaultId: string; vk: string } | undefined { return this.settings.e2ee?.[this.e2eePinKey()]; }
  /** Pin {e2eeVaultId, vk} after a successful create or join (E3b calls this). Never the password. */
  async pinE2ee(e2eeVaultId: string, vk: string): Promise<void> {
    (this.settings.e2ee ??= {})[this.e2eePinKey()] = { e2eeVaultId, vk };
    this.pinnedCodecCache = undefined;
    this.e2eeJoinPromptShown = false;
    await this.saveSettings();
  }
  /** The codec of the primary vault as decided by the last connect (plain until then). */
  contentCodec(): ContentCodec { return this.codec; }
  /** The pin key of ANOTHER own vault on this server (a create, a share link, a mount source). */
  private e2eePinKeyFor(owner: string, vault: string): string { return `${this.serverHost()}|${owner}/${vault}`; }
  e2eePinFor(owner: string, vault: string): { e2eeVaultId: string; vk: string } | undefined { return this.settings.e2ee?.[this.e2eePinKeyFor(owner, vault)]; }
  // The keyring text the server answered on the last connect (200), kept so the Join card action can open the
  // prompt without a second fetch. A public record: it holds no secret.
  private e2eeServerKeyring?: string;
  // A vid a setup or share link named (D0106): that vault's next connect must see THIS vault id in the
  // unpinned-200 arm, and a 404 under the flag fails closed. Keyed to the vault the link named once that is
  // known (a share link learns it at redeem, a setup link carries it); an unkeyed vid binds to the next repoint.
  // Transient, never persisted; cleared by a connected link, a repoint to another vault, Setup and Sign out.
  private e2eeExpected?: { vid: string; key?: string };
  setExpectedVaultId(vid: string | undefined, owner?: string, vault?: string): void {
    this.e2eeExpected = vid ? { vid, key: vault !== undefined ? this.e2eePinKeyFor(owner ?? "", vault) : undefined } : undefined;
  }
  /** The link's vid for THIS primary vault, or undefined when the link named another vault or none. */
  private expectedVidHere(): string | undefined {
    const e = this.e2eeExpected;
    return e && (!e.key || e.key === this.e2eePinKey()) ? e.vid : undefined;
  }

  // The join prompt: called ONCE per episode by the connect effect when an unpinned device meets an
  // encrypted vault (the latch), and by the Join action on the card. Overridable in tests.
  protected openJoinPrompt(keyringText: string): void {
    if (!e2eeBuildEnabled()) { new Notice(`SelfSync: ${UNSUPPORTED_BUILD_TEXT}`, 9000); return; }
    if (this.joinModal) return; // a resume re-uses the open modal (E3b clause 12)
    const label = this.settings.vaultOwner ? `${this.settings.vaultOwner}/${this.settings.vaultId}` : this.settings.vaultId;
    this.joinModal = this.trackJoinModal(new JoinVaultModal(this.app, (pw, progress) => this.joinEncryptedVault(keyringText, pw, progress, this.expectedVidHere()), { vaultLabel: label }));
    this.joinModal.open();
  }
  private joinModal?: JoinVaultModal;
  /** One join modal at a time: a close (an interrupted join) leaves no state, and the next Join re-prompts. */
  private trackJoinModal(m: JoinVaultModal): JoinVaultModal {
    const close = m.onClose.bind(m);
    m.onClose = () => { close(); if (this.joinModal === m) this.joinModal = undefined; };
    return m;
  }
  /** The card's Join action: reopen the prompt with the record from the last connect. */
  openJoinFromCard(): void {
    if (!this.e2eeServerKeyring) { void this.reconnect(); return; }
    this.openJoinPrompt(this.e2eeServerKeyring);
  }
  /** Re-enrol (D0105): Reconfigure routed into the join path with the pin honoured. The pin's vault_id becomes the joined record's after the unwrap. */
  reenrol(): void {
    if (!e2eeBuildEnabled()) { new Notice(`SelfSync: ${UNSUPPORTED_BUILD_TEXT}`, 9000); return; }
    if (!this.e2eeServerKeyring) { void this.reconnect(); return; }
    if (this.joinModal) return;
    this.joinModal = this.trackJoinModal(new JoinVaultModal(this.app, (pw, progress) => this.joinEncryptedVault(this.e2eeServerKeyring!, pw, progress, undefined, true),
      { title: "Re-enrol this device", intro: "The vault's encryption key was changed. Enter the vault's new encryption password (ask the owner if you do not have it). Your local notes are kept and merged." }));
    this.joinModal.open();
  }

  // ---- E2EE flows (E3b, D0102, D0106, D0109) ----
  /**
   * Create an encrypted vault: mint the keyring, POST {name, keyring}, read GET keyring back and pin only when
   * the returned vault_id is the one sent. A 404 is an old server that created plaintext: delete the vault it
   * just created, discard VK, name the minimum version. Another id fails closed and deletes nothing. No commit
   * happens before the check passes (the pin is what lets the connect flow encrypt).
   */
  async createEncryptedVault(name: string, password: string, progress?: (f: number) => void): Promise<void> {
    if (!e2eeBuildEnabled()) throw new Error(UNSUPPORTED_BUILD_TEXT);
    const created = await createKeyring(password, { onProgress: progress });
    try {
      const text = JSON.stringify(created.keyring);
      await this.withAuth((t) => HttpTransport.createVault(this.settings.serverUrl, t, name, text));
      const answer = await this.withAuth((t) => HttpTransport.keyringOf(this.settings.serverUrl, t, name));
      const check = postCreateCheck(created.keyring.vault_id, answer);
      if (check.kind === "oldServer") {
        const older = `This server is older than ${check.minVersion}, the first release that supports encrypted vaults. It created a plaintext vault '${name}'`;
        try { await this.withAuth((t) => HttpTransport.deleteOwnVault(this.settings.serverUrl, t, name)); }
        catch (e: any) { throw new Error(`${older}, and deleting it failed (${e?.message ?? e}). Delete it from the server, then update the server before you retry.`); }
        throw new Error(`${older}, which was deleted again. Update the server first.`);
      }
      if (check.kind === "mismatch") {
        throw new Error(`The server returned a key record for a different vault id. Nothing was pinned and nothing was deleted. Check the server, then try again.`);
      }
      (this.settings.e2ee ??= {})[this.e2eePinKeyFor("", name)] = { e2eeVaultId: created.keyring.vault_id, vk: hex(created.vk) };
    } finally {
      created.vk.fill(0); // every exit: the pin holds its own hex copy on success, nothing holds VK otherwise
    }
    this.pinnedCodecCache = undefined;
    this.e2eeJoinPromptShown = false;
    await this.saveSettings();
    this.log(`created the encrypted vault '${name}' and pinned its key on this device`);
  }

  /**
   * Join (D0106): open the record with the password, tell the three outcomes apart (a KeyringError carries the
   * cell), check the link's vid when one was named, pin {e2eeVaultId, vk}, reconnect. No content is read before
   * the key verifies. `reenrol` replaces an existing pin with the joined record's vault_id.
   */
  async joinEncryptedVault(keyringText: string, password: string, progress?: (f: number) => void, expectedVid?: string, reenrol = false): Promise<void> {
    if (!e2eeBuildEnabled()) throw new Error(UNSUPPORTED_BUILD_TEXT);
    if (expectedVid) {
      let vid: string | undefined;
      try { vid = parseKeyring(keyringText).vault_id; } catch { vid = undefined; }
      if (vid !== expectedVid) throw new Error("The link named a different encrypted vault than the server holds. Not joining. Ask the owner for a current link.");
    }
    const opened = await openKeyring(password, keyringText, progress); // throws KeyringError: corrupt | unsupported | wrongPassword
    await this.pinE2ee(b64(opened.vaultId), hex(opened.vk));
    opened.vk.fill(0);
    this.e2eeExpected = undefined;
    this.log(reenrol ? "re-enrolled this device in the vault's current key record" : "joined the encrypted vault on this device");
    await this.reconnect();
  }

  // ---- Key rotation (D0125) ----
  private rotating = false;
  /** The dialog behind "Change key": a NEW password, because whoever is being locked out knows the current one. */
  openRotateKey(): void {
    if (!e2eeBuildEnabled()) { new Notice(`SelfSync: ${UNSUPPORTED_BUILD_TEXT}`, 9000); return; }
    new EncryptionPasswordModal(this.app, this.settings.password, (pw, progress) => this.rotateVaultKey(pw, progress), {
      title: "Change the encryption key", action: "Change key",
      intro: "Choose a new encryption password. Every file on the server is encrypted again under a new key, which takes a while on a large vault. Your other devices, and everyone you still share with, must then enter the new password. Unused share links are revoked.",
    }).open();
  }
  /** Re-encrypt this own vault under a new key and swap it in. Until the swap succeeds nothing has changed anywhere. */
  async rotateVaultKey(password: string, progress?: (f: number, doing?: string) => void): Promise<void> {
    if (!e2eeBuildEnabled()) throw new Error(UNSUPPORTED_BUILD_TEXT);
    const pin = this.e2eePin();
    if (!pin || this.settings.vaultOwner) throw new Error("Only the owner of an encrypted vault can change its key.");
    if (this.rotating) throw new Error("The key is already being changed on this device.");
    this.rotating = true;
    const { serverUrl, vaultId: vault } = this.settings, pinKey = this.e2eePinKey(), staging = stagingName(vault);
    const vidNow = async (): Promise<string | undefined> => {
      const k = await this.withAuth((t) => HttpTransport.keyringOf(serverUrl, t, vault));
      return k.found ? keyringId(k.text) : undefined;
    };
    const dropCopy = () => this.withAuth((t) => HttpTransport.deleteOwnVault(serverUrl, t, staging));
    let copyMade = false;
    try {
      const endpoints = await HttpTransport.freshSignatureEndpoints(serverUrl);
      if (!endpoints?.includes(ROTATE_ENDPOINT)) throw new Error("This server cannot change a vault's key yet. Update the server, then try again.");
      const current = await this.withAuth((t) => HttpTransport.keyringOf(serverUrl, t, vault));
      if (!current.found || keyringId(current.text) !== pin.e2eeVaultId) throw new Error("This vault's key was already changed on another device. Re-enrol this device first.");
      let reused = true;
      try { (await openKeyring(password, current.text, (f) => progress?.(f, "Checking the password…"))).vk.fill(0); }
      catch (e) { if (e instanceof KeyringError && e.outcome === "wrongPassword") reused = false; else throw e; }
      if (reused) throw new Error("That is the current encryption password. Choose a new one.");
      const created = await createKeyring(password, { onProgress: (f) => progress?.(f) });
      const next = { e2eeVaultId: created.keyring.vault_id, vk: hex(created.vk) };
      created.vk.fill(0);
      const from = E2eeCodec.fromKeys(await deriveSubkeys(fromHex(pin.vk), fromB64(pin.e2eeVaultId)));
      const to = E2eeCodec.fromKeys(await deriveSubkeys(fromHex(next.vk), fromB64(next.e2eeVaultId)));
      try { await dropCopy(); } catch (e) { if (!(e instanceof ConnError && e.info.status === 404)) throw e; } // an interrupted attempt's copy
      copyMade = true;
      await this.withAuth((t) => HttpTransport.createVault(serverUrl, t, staging, JSON.stringify(created.keyring)));
      const api = (t: string, name: string, id: string) => new HttpTransport(serverUrl, t, name, "", this.deviceId(), this.deviceLabel(), true, id);
      const token = await this.acquireToken();
      const { files, ids } = await reencryptVault({
        src: api(token, vault, pin.e2eeVaultId), dst: api(token, staging, next.e2eeVaultId), from, to,
        onProgress: (done, total) => progress?.(total ? done / total : 1, "Encrypting your files again…"),
        swap: async (version) => {
          try { await this.withAuth((t) => HttpTransport.rotateKey(serverUrl, t, vault, staging, pin.e2eeVaultId, version)); return true; }
          catch (e) {
            // A lost answer is not a failed swap: the key the server holds now decides.
            const vid = await vidNow();
            if (vid === next.e2eeVaultId) return true;
            if (vid !== pin.e2eeVaultId) throw new Error("This vault's key was changed on another device at the same time. Re-enrol this device.");
            if (e instanceof ConnError && e.info.status === 409) return false;
            throw e;
          }
        },
      });
      copyMade = false;
      (this.settings.e2ee ??= {})[pinKey] = next;
      await this.saveSettings(); // the new key first: whatever happens to this device next, it can still open the vault
      // In the engine's queue, so no pass runs half on the old key. The reconnect is queued from inside it: a pass the
      // swap cut off fails, and that failure would otherwise drop a reconnect already waiting.
      await this.enqueuePrimaryTask(async () => {
        if (this.e2eePinKey() !== pinKey) return;
        // Same content, new identities: carry the merge ancestors over, so an unsynced edit here still merges.
        await addAncestors(ids, this.base, from, to, (p) => this.io.read(p));
        this.base.rekey(ids);
        this.pinnedCodecCache = undefined;
        this.codec = to;
        this.api?.setEncrypted?.(true, next.e2eeVaultId);
        this.settings.baseVaultKey = this.vaultIdentityKey();
        this.state.version = 0;
        await this.saveSettings();
        await this.reconnect();
      });
      this.log(`changed the encryption key of '${vault}' (${files} files encrypted again)`);
      new Notice("SelfSync: the encryption key was changed. Enter the new password on your other devices and give it to the people you still share with.", 12000);
    } catch (e) {
      if (copyMade) await dropCopy().catch((err) => this.log(`could not remove the unfinished copy (${err?.message ?? err}); the server drops it at its next start`));
      throw e;
    } finally { this.rotating = false; }
  }

  /** The owner-scoped delete (D0109): DELETE /api/vault, every link state, only the token and the name. */
  async deleteVaultOnServer(name = this.settings.vaultId, opts: { reconnect?: boolean } = {}): Promise<void> {
    await this.withAuth((t) => HttpTransport.deleteOwnVault(this.settings.serverUrl, t, name));
    // The pin SURVIVES the delete (spec section 4.8): it changes only on a successful encrypted create's
    // vault_id. So a device mid-migration still refuses a plaintext create under the name, and the next
    // connect blocks with E2eeKeyringMissing until the encrypted re-create replaces the pin.
    this.log(`deleted the vault '${name}' on the server (grants and share links purged; re-share afterwards)`, true);
    if (opts.reconnect !== false && name === this.settings.vaultId && !this.settings.vaultOwner) void this.reconnect();
  }

  /** The 409 rule of spec section 6 for the plugin's create dialog: decide from GET keyring and a FRESH signature. */
  async createConflict(name: string): Promise<CreateConflictDecision> {
    const keyring = await this.withAuth((t) => HttpTransport.keyringOf(this.settings.serverUrl, t, name));
    if (keyring.found) return createConflictDecision(keyring, true);
    const endpoints = await HttpTransport.freshSignatureEndpoints(this.settings.serverUrl);
    return createConflictDecision(keyring, !!endpoints && endpoints.includes("GET /api/v/:vault/keyring"));
  }

  /**
   * The create-vault flow shared by the switch dialog and the VaultGone recovery (spec section 6): plaintext or
   * encrypted, and on a 409 the decision table. `onDone` runs after a successful create. A pinned name refuses
   * a plaintext create (spec section 4.8).
   */
  async createVaultFlow(name: string, encrypt: boolean, onDone: () => Promise<void>): Promise<void> {
    if (!encrypt && this.e2eePinFor("", name)) throw new Error(`This device pinned '${name}' as an encrypted vault. Create it encrypted, or clear the pin by deleting the vault on the server first.`);
    if (!encrypt) { await this.createRemoteVault(name); await onDone(); return; }
    if (!e2eeBuildEnabled()) throw new Error(UNSUPPORTED_BUILD_TEXT);
    await new Promise<void>((resolve, reject) => {
      new EncryptionPasswordModal(this.app, this.settings.password, async (pw, progress) => {
        try { await this.createEncryptedVault(name, pw, progress); }
        catch (e: any) {
          const conflict = (e instanceof ConnError && e.info.status === 409) || /vault exists|HTTP 409/i.test(String(e?.message ?? e));
          if (conflict) {
            const decision = await this.createConflict(name);
            new CreateConflictModal(this.app, name, decision, {
              join: () => { void this.openJoinForName(name); resolve(); },
              deleteThenRetry: async () => {
                // The password modal is closed by now: the retry's derivation reports into a Notice (DoD 1, progress).
                const n = new Notice("SelfSync: deleting the plaintext vault, then deriving the key…", 0);
                try {
                  await this.deleteVaultOnServer(name, { reconnect: false }); // onDone runs the one reconnect
                  await this.createEncryptedVault(name, pw, (f) => n.setMessage?.(`SelfSync: deriving the key… ${Math.round(f * 100)}%`));
                } catch (err) { reject(err); throw err; }
                finally { n.hide?.(); }
                await onDone(); resolve();
              },
              onCancel: () => reject(new Error("cancelled")),
            }).open();
            return; // the conflict modal carries the flow; the password modal closes clean
          }
          throw e;
        }
        await onDone(); resolve();
      }, { onCancel: () => reject(new Error("cancelled")) }).open();
    });
  }
  /** Join an encrypted vault by NAME (the 409 join arm): fetch its record, prompt, pin for that name, then switch. */
  private async openJoinForName(name: string): Promise<void> {
    try {
      const answer = await this.withAuth((t) => HttpTransport.keyringOf(this.settings.serverUrl, t, name));
      if (!answer.found) { new Notice("SelfSync: that vault is not encrypted after all — switch to it instead."); return; }
      new JoinVaultModal(this.app, async (pw, progress) => {
        const opened = await openKeyring(pw, answer.text, progress);
        (this.settings.e2ee ??= {})[this.e2eePinKeyFor("", name)] = { e2eeVaultId: b64(opened.vaultId), vk: hex(opened.vk) };
        opened.vk.fill(0); this.pinnedCodecCache = undefined;
        await this.saveSettings();
        await this.switchToVault(name, "merge");
      }, { vaultLabel: name }).open();
    } catch (e: any) {
      new Notice(`SelfSync: could not read the vault's key record — ${e?.message ?? e}`, 9000);
    }
  }
  /** A mount source that holds a keyring is refused in v1 (D0110). */
  async sourceVaultEncrypted(owner: string, vaultId: string): Promise<boolean> {
    try { return (await this.withAuth((t) => HttpTransport.keyringOf(this.settings.serverUrl, t, vaultId, owner))).found; }
    catch (e: any) {
      // The refusal-one 503 (spec section 4.4) is an encrypted vault whose sidecar is gone: still encrypted, refuse.
      if (e instanceof ConnError && e.info.endpoint === Endpoint.Keyring && e.info.status === 503) return true;
      return false; // any other failure is not a keyring; the mount's own connect reports the real state
    }
  }
  protected async loginRemote(): Promise<string> {
    // Re-login for an ALREADY-set-up account (its password was set at setup, so must-change is cleared);
    // we only need the token here. Forced-change is handled once, in the setup wizard.
    return (await HttpTransport.login(this.settings.serverUrl, this.settings.username, this.settings.password)).token;
  }

  async onload() {
    await this.loadSettings();
    // Breadcrumbs BEFORE anything else can block, so even a hang during startup leaves a trail. Default ON:
    // the cost is a few short appends per second against a data.json write that is megabytes, and a hang the
    // user cannot capture is worth more than the I/O. Toggle in Advanced → "Write a debug log file".
    this.fileLog = new FileLog(
      this.app.vault.adapter as unknown as LogAdapter,
      this.fileLogPath(),
      this.settings.logLevel ?? "info",
      this.syncLogAppender(), // desktop: fs.appendFileSync, so a freeze cannot swallow the decisive line
    );
    this.fileLog.line(`--- onload: SelfSync ${this.manifest.version} on ${Platform.isMobile ? "mobile" : "desktop"} ---`);
    // PATH IDENTITY violations (pathidentity.ts). Tests keep the default THROWING handler; a device logs every one
    // as an ERROR and shows each distinct one once, loud but never a sync-stopping throw (owner choice 2026-09-29 -
    // the detecting site also refuses the risky write). Installed before any pass can run.
    this.prevPathViolationHandler = setPathViolationHandler((v) => this.notePathViolation(v));
    // Nothing captured an uncaught exception or a dropped promise before this: a throw inside a render or
    // an unawaited effect vanished silently. Both now reach the file, with a stack.
    // MAIN-THREAD STALL DETECTOR. The decisive fact in the 2026-09-16 capture was a SIX MINUTE gap with no
    // poll pass, after which a 68-item config walk reported 109s - the walk was a victim of a starved main
    // thread, not its cause. A 1s heartbeat measures that directly: if far more than 1s of wall clock has
    // passed since the last tick, the thread was blocked, and the WRN line brackets the window with real
    // numbers. Cheap (one timer, one comparison) and it is the only instrument that can see a freeze that
    // logs nothing itself, because the stall is reported AFTER it ends.
    let lastTick = Date.now();
    this.stallTimer = window.setInterval(() => {
      const now = Date.now();
      const late = now - lastTick - STALL_TICK_MS;
      lastTick = now;
      // A hidden window is THROTTLED, not stalled: the host clamps timers to about once a minute there, so
      // a late tick says nothing about the main thread. The distinction is a pure function (stall.ts) and
      // unit-tested, because conflating the two produced ~1000 false warnings (owner log, 2026-09-18).
      const verdict = stallVerdict(late, typeof document !== "undefined" && document.hidden, STALL_WARN_MS);
      if (verdict === "throttled") this.fileLog?.trace(`timer throttled ${(late / 1000).toFixed(1)}s while the window was hidden (not a stall)`);
      else if (verdict === "stalled") this.fileLog?.warn(`main thread STALLED ${(late / 1000).toFixed(1)}s (window visible; whatever blocked it is the line ABOVE — or nothing, if it logged nothing)`);
    }, STALL_TICK_MS);
    this.registerDomEvent(window, "error", (e: ErrorEvent) => {
      const stack = e.error instanceof Error ? e.error.stack ?? e.error.message : String(e.message);
      this.fileLog?.error(`uncaught: ${stack} @ ${e.filename}:${e.lineno}:${e.colno}`);
    });
    this.registerDomEvent(window, "unhandledrejection", (e: PromiseRejectionEvent) => {
      const r: unknown = e.reason;
      this.fileLog?.error(`unhandled rejection: ${r instanceof Error ? r.stack ?? r.message : String(r)}`);
    });
    await this.ensureDeviceId(); // durably mint the provenance UUID before any commit can stamp it (crit finding 4)
    this.io = this.buildIo();
    void this.resolveUaChModel(); // async, fire-and-forget: upgrade the auto device name to the real Android model
    // The one operational state machine. Effects are the (previously inline) connect/reconcile/
    // teardown bodies; the engine owns state, serialization, coalescing, and recovery.
    this.engine = new SyncEngine({
      connect: () => this.doConnect(),
      reconcileAll: () => this.doReconcileAll(),
      reconcilePath: (p, size) => this.doReconcilePath(p, size),
      rews: () => this.doRews(),
      teardown: () => this.doTeardown(),
      onPhase: (p) => { this.fileLog?.debug(`engine phase → ${p} (state=${this.engine.getState()})`); this.renderLight(p); },
      onError: (where, e: any) => { this.fileLog?.error(`${where} FAILED: ${e?.stack ?? e?.message ?? e}`); this.log(`${where} FAILED: ${e?.message ?? e}`); },
      // Classify a transport failure into a typed class the engine's LinkState transitions on. Injected
      // because it needs settings context (is a password stored → can we silently re-login vs. must the
      // user reconfigure). Pure once the context is supplied.
      classify: (e) => classifyConnectError(toConnErrorInfo(e, this.hasStoredPassword())),
      scheduleRecovery: (rec) => this.scheduleRecovery(rec),
    });
    this.addSettingTab(new SelfSyncSettingTab(this.app, this));

    // ONE state indicator per platform — two would be redundant (the anti-pattern we're
    // avoiding): the quiet status-bar item on desktop (click → log), the ribbon icon on
    // mobile (which has no status bar). An optional in-editor indicator is opt-in below.
    if (Platform.isMobile) {
      this.ribbonEl = this.addRibbonIcon("refresh-cw", "SelfSync", () => this.showLog());
    } else {
      this.statusEl = this.addStatusBarItem();
      this.statusEl.addClass("mod-clickable");
      this.statusEl.addClass("selfsync-status-bar-item"); // styles.css targets this instead of a :has() rule
      this.statusEl.onClickEvent(() => this.showLog());
    }
    this.renderLight(this.engine.phase()); // initial: off

    this.addCommand({ id: "setup", name: "Set up / reconfigure connection", callback: () => this.openSetup() });
    this.addCommand({ id: "switch-vault", name: "Switch vault", callback: () => new SwitchVaultModal(this.app, this).open() });
    this.addCommand({ id: "redeem", name: "Redeem a share link", callback: () => this.openRedeem() });
    this.addCommand({ id: "resolve-conflicts", name: "Resolve conflicts", callback: () => this.openConflicts() });
    // On-demand TEXT readout of sync state — on mobile the persistent indicator is an icon in the sidebar
    // drawer with no reachable tooltip, so a one-tap "what's the status?" in words is the accessible path.
    this.addCommand({ id: "status", name: "Sync status", callback: () => { const d = this.statusDisplay(this.engine.phase()); new Notice(`SelfSync: ${d.label}${d.detail ? ` — ${d.detail}` : ""}`); } });
    this.addCommand({ id: "show-log", name: "Show sync log", callback: () => this.showLog() });
    this.addCommand({ id: "clear-log", name: "Clear sync log", callback: () => this.clearLogs() });
    this.addCommand({ id: "reconnect", name: "Reconnect now", callback: () => this.reconnect() });
    this.addCommand({ id: "measure-kdf", name: "Measure encryption password cost", callback: () => new KdfCostModal(this.app).open() });

    this.registerEvent(this.app.vault.on("modify", (f) => this.onLocalEvent(f)));
    this.registerEvent(this.app.vault.on("create", (f) => this.onLocalEvent(f)));
    this.registerEvent(this.app.vault.on("delete", (f) => this.onLocalDelete(f.path)));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.onLocalRename(file, oldPath)));
    // Event-driven config sync: the TFile events above never fire for hidden `.obsidian/` files,
    // but the low-level "raw" event does (desktop file-system watcher). This makes a plugin/theme/
    // settings add/edit/remove sync the moment it happens, not on the next poll. "raw" is not in
    // the public typings + is unreliable on mobile, so it's feature-detected and the periodic
    // config scan (onRemoteChanged) stays as the mobile fallback + safety net.
    try {
      const vaultEvents = this.app.vault as unknown as { on(name: string, cb: (path: string) => void): import("obsidian").EventRef };
      this.registerEvent(vaultEvents.on("raw", (path: string) => this.onRawConfigEvent(path)));
    } catch { /* "raw" unavailable on this build — periodic scan covers it */ }
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.applyEditorStatus()));
    // Per-keystroke, so the indicator can react at the keystroke instead of waiting for Obsidian's autosave.
    this.registerEvent(this.app.workspace.on("editor-change", (_editor, info) => this.noteEditorEdit((info as { file?: { path: string } } | undefined)?.file)));
    // Mobile suspends the app (freezing timers) when backgrounded, so a config change made just before
    // backgrounding — or on another device while this one slept — isn't caught until the next scan
    // tick. On resume, force a config re-scan immediately instead of waiting up to CONFIG_SCAN_INTERVAL_MS.
    // Quitting the app does not run onunload, so records still waiting on the save delay would be lost (issue039).
    this.registerEvent(this.app.workspace.on("quit", (tasks) => { tasks.addPromise(this.writeIfDirty()); }));
    if (typeof document !== "undefined") this.registerDomEvent(document, "visibilitychange", () => { if (document.visibilityState === "visible") this.onResume(); });
    // Event-driven config detection where the `raw` FS event is unreliable (mobile): Obsidian's UI events
    // are proxies for "config probably changed" — a theme/snippet/appearance edit fires css-change; a
    // plugin enable/disable (or pane change) fires layout-change. Each just TRIGGERS the cheap config
    // scan (which figures out the actual diff), so the common config edits sync near-instantly instead
    // of waiting for the periodic backstop. Rate-limited (layout-change also fires on plain navigation).
    this.registerEvent(this.app.workspace.on("css-change", () => this.scheduleConfigScan()));
    this.registerEvent(this.app.workspace.on("layout-change", () => this.scheduleConfigScan()));

    this.log("plugin loaded");
    this.app.workspace.onLayoutReady(() => {
      this.applyEditorStatus();
      // Sweep already-converged conflicts ONCE per load, so a plugin refresh auto-resolves everything
      // it safely can instead of leaving false conflicts in the count until someone opens the modal
      // (issueCosmeticConflictsNotSweptOnLoad). Runs after layout-ready because listNoteConflicts
      // reads the vault file index. Fire-and-forget and failure-tolerant: it must never delay or
      // break load, and every entry is isolated internally.
      void this.dismissCosmeticConflicts(() => !this.unloading)
        .then((n) => { if (n > 0) this.log(`cleared ${n} conflict${n > 1 ? "s" : ""} that had converged`, true); })
        .catch(() => { /* best effort — the modal sweeps again on open */ });
      if (!this.settings.vaultId || !this.settings.serverUrl || !this.settings.username) this.openSetup();
      else void this.reconnect();
    });
  }

  onunload() {
    this.unloading = true;
    if (this.stallTimer !== undefined) { window.clearInterval(this.stallTimer); this.stallTimer = undefined; }
    this.fileLog?.line("--- onunload ---");
    setPathViolationHandler(this.prevPathViolationHandler ?? null); // a reloaded instance installs its own
    void this.fileLog?.flush(); // get the queued breadcrumbs to disk before the instance goes away
    this.engine.enqueue({ kind: "unload" }); // → teardown (stops timers, closes ws), projects off
    // view.addAction() header buttons are NOT auto-cleaned by Obsidian on unload (unlike the ribbon /
    // status-bar items, which are). Without this, every plugin RELOAD/UPDATE orphans this instance's
    // in-editor icon and the next instance adds another — stacking a row of stale, frozen-phase sync
    // icons in the note header (field: 6 icons after several updates). Removing them here makes add
    // idempotent across reloads: unload leaves nothing behind, so the next load shows exactly one.
    for (const el of this.editorActionEls) el.remove();
    this.editorActionEls.clear();
    if (this.uiRefreshTimer !== undefined) { window.clearTimeout(this.uiRefreshTimer); this.uiRefreshTimer = undefined; }
    if (this.heldPushTimer !== undefined) { window.clearTimeout(this.heldPushTimer); this.heldPushTimer = undefined; }
    if (this.aliasTimer !== undefined) { window.clearTimeout(this.aliasTimer); this.aliasTimer = undefined; }
    // Panel H7: every one-shot timer this instance owns dies with it (C-44), not only the ones with side effects.
    for (const k of ["lightTimer", "flipHeldTimer", "configScanTimer", "rawDebounce", "mountUiTimer", "mountPokeTimer", "unsyncedPrompt", "staleClaimPrompt", "lazyPersistTimer"] as const) {
      const v = (this as unknown as Record<string, number | undefined>)[k];
      if (v !== undefined) { window.clearTimeout(v); (this as unknown as Record<string, number | undefined>)[k] = undefined; }
    }
    // Panel H4: a debounced base write must not be lost to the unload — flush it now (the write itself is async;
    // saveData is the host's own persistence and completes independently of this instance).
    if (this.persistTimer !== undefined) { window.clearTimeout(this.persistTimer); this.persistTimer = undefined; }
    void this.writeIfDirty();
    this.log("plugin unloaded");
  }

  // Coalesced settings/status repaint. resolveNoteConflict is called once PER FILE by the conflict
  // modal's cosmetic sweep, and each call used to force a FULL settings-tab re-render — which itself
  // re-derives the conflict list from vault.getFiles() over the whole vault — plus a status repaint.
  // Clearing a batch of 200 false conflicts therefore did 200 full repaints of a tab that only needs
  // the final state (issueConflictResolveRepaintsPerFile). One trailing repaint is enough; the UI is
  // still current within a frame or two, and nothing reads these callbacks for correctness.
  private uiRefreshTimer?: number;
  // Pushes the server refused (path → refused content hash), held until the file changes or the plugin
  // reloads (reconcile.rejectedPushes). The held count is logged ONCE per burst, not once per file.
  private rejectedPushes = new Map<string, string>();
  // SR-47: what the primary listing skipped as another sync tool's artefacts (summarised for the settings row; the
  // description is logged when it CHANGES, not on every pass), and the two-writer loop breaker with its burst log.
  private foreignDescription = "";
  private readonly flipGuard = new FlipGuard();
  private flipHeldBurst = 0;
  private flipHeldTimer?: number;
  noteForeignArtefacts(paths: string[]): void {
    const desc = describeForeign(summarizeForeign(paths));
    if (desc === this.foreignDescription) return;
    this.foreignDescription = desc;
    if (desc && !this.unloading) this.log(`other sync tool: ${desc}`);
  }
  foreignToolsDescription(): string { return this.settings.skipForeignArtefacts ? this.foreignDescription : ""; }
  heldFlipPaths(): string[] { return this.flipGuard.held(Date.now()); }
  // The timestamp-masked SHAPE of text content, so a stamper's rounds (a never-seen value each time) read as a
  // return too (monotonicRewriteDetection). Text only, bounded — a big attachment gets no shape (exact-return only).
  private flipShape(path: string, bytes?: Uint8Array): string | undefined {
    if (!bytes || bytes.length > FLIP_SHAPE_MAX_BYTES || !isTextExt(path)) return undefined;
    try { const text = strictDecode(bytes); return text === null ? undefined : shapeOf(text); } catch { return undefined; }
  }
  requestReconcile(): void { if (!this.unloading) this.engine.enqueue({ kind: "remote" }); }
  // A WHOLE-VAULT pass now (not the delta/no-op poll): what changed is on THIS side (a setting), so nothing in the
  // server's change feed would trigger the work.
  requestFullReconcile(): void { if (this.unloading) return; this.lastFullScanAt = 0; this.engine.enqueue({ kind: "remote" }); }
  releaseFlipHeld(): void {
    for (const p of this.flipGuard.held(Date.now())) this.flipGuard.release(p);
    this.requestReconcile();
  }
  private noteFlipHeld(path: string): void {
    this.flipHeldBurst++;
    this.requestUiRefresh();
    if (this.flipHeldTimer !== undefined) return;
    this.flipHeldTimer = window.setTimeout(() => {
      this.flipHeldTimer = undefined;
      const n = this.flipHeldBurst; this.flipHeldBurst = 0;
      if (n > 0 && !this.unloading) this.log(`${n} file${n > 1 ? "s keep" : " keeps"} changing back and forth between versions (e.g. '${path}') — another sync tool or plugin on this device rewrites ${n > 1 ? "them" : "it"} after every sync (or ${n > 1 ? "they were" : "it was"} edited back and forth very quickly), so uploading ${n > 1 ? "them is" : "it is"} paused to stop a loop; edit the file, wait 10 minutes, or use Settings → Conflicts to upload the current version`);
    }, 2_000);
  }
  // SR-50: SHA-256 of the INSTALLED main.js, so a device can be audited against the release's SHA256SUMS.
  private buildDigestCache?: Promise<string | undefined>;
  buildDigest(): Promise<string | undefined> {
    this.buildDigestCache ??= (async () => {
      try {
        const dir = this.manifest.dir; if (!dir) return undefined;
        const bytes = new Uint8Array(await this.app.vault.adapter.readBinary(normalizePath(`${dir}/main.js`)));
        return await sha256hex(bytes);
      } catch { return undefined; }
    })();
    return this.buildDigestCache;
  }
  private heldPushes = 0;
  private heldPushTimer?: number;
  // Local paths matched to a server key by case-insensitive name this pass — logged ONCE per burst with one
  // example, never per file (a whole re-capitalised folder is hundreds of paths).
  private aliasedPaths = 0;
  private aliasedExample?: string;
  private aliasTimer?: number;
  // The filesystem's same-file rules. Windows, macOS and iOS resolve case-insensitively; Linux and Android do not
  // (issueCasePathDivergence). Only macOS and iOS also treat NFC and NFD spellings as one file — NTFS keeps both.
  pathFs(): PathFs {
    return { caseInsensitive: Platform.isWin || Platform.isMacOS || Platform.isIosApp, normInsensitive: Platform.isMacOS || Platform.isIosApp };
  }
  // A violated path-identity invariant (pathidentity.ts): ERROR in the debug log every time, with the site and every
  // spelling, and a Notice the first time this exact violation is seen this session. The detecting site has already
  // refused whatever write the ambiguity made unsafe; this is what makes the refusal visible.
  private notePathViolation(v: PathViolation): void {
    const msg = describePathViolation(v);
    this.fileLog?.error(msg);
    console.error(`SelfSync: ${msg}`);
    const key = `${v.kind}|${[...v.paths].sort().join("|")}`;
    if (this.pathViolationsShown.has(key)) return;
    this.pathViolationsShown.add(key);
    this.log(`Sync held for ${v.paths.map((p) => `'${p}'`).join(" and ")}: these are the same file on this device, but the server or this device's sync record holds them as separate files. Nothing is written or deleted for them until one spelling is removed (rename or delete one on a device that shows both). Details in the debug log.`, true);
  }
  private notePathAliased(localPath: string, canonicalPath: string): void {
    this.fileLog?.debug(`path alias: '${localPath}' is the same file as '${canonicalPath}' here - syncing it under the server's spelling`);
    this.aliasedPaths++;
    this.aliasedExample ??= `'${localPath}' is synced as '${canonicalPath}'`;
    if (this.aliasTimer !== undefined) return;
    this.aliasTimer = window.setTimeout(() => {
      this.aliasTimer = undefined;
      const n = this.aliasedPaths, ex = this.aliasedExample; this.aliasedPaths = 0; this.aliasedExample = undefined;
      if (n > 0 && !this.unloading) this.log(`${n} local path${n > 1 ? "s differ" : " differs"} from the server's only in capitalisation — treated as the same file${n > 1 ? "s" : ""}, keeping the server's spelling (e.g. ${ex})`);
    }, 2_000);
  }
  private notePushHeld(): void {
    this.heldPushes++;
    if (this.heldPushTimer !== undefined) return;
    this.heldPushTimer = window.setTimeout(() => {
      this.heldPushTimer = undefined;
      const n = this.heldPushes; this.heldPushes = 0;
      if (n > 0 && !this.unloading) this.log(`${n} file${n > 1 ? "s" : ""} the server refused earlier ${n > 1 ? "were" : "was"} not re-sent (unchanged since) — see the earlier "couldn't sync" lines for the server's reason; a file is retried once it changes, or after a plugin reload`);
    }, 2_000);
  }
  private requestUiRefresh(): void {
    if (this.unloading || this.uiRefreshTimer !== undefined) return;
    this.uiRefreshTimer = window.setTimeout(() => {
      this.uiRefreshTimer = undefined;
      if (this.unloading) return;
      this.settingsRefresh?.("conflicts", "conflict set changed"); this.statusListener?.();
    }, 50);
  }

  // ---- logging + status ----
  log(msg: string, notice = false) {
    const line = `${new Date().toLocaleTimeString()}  ${msg}`;
    this.logs.push(line);
    if (this.logs.length > 500) this.logs.shift();
    console.debug(`[selfsync] ${line}`);
    this.fileLog?.line(msg); // survives a force-kill, unlike the ring above and the console
    // Popups are reserved for rare, action-worthy events (conflicts, data-safety, save
    // failures) via notice=true. Sync/connection state is shown by the status icon + this
    // log — never by a toast, so a flaky connection can't spam notices.
    if (notice) new Notice(`SelfSync: ${msg}`);
  }
  getLogText() { return this.logs.join("\n"); }
  clearLogs() { this.logs = []; this.log("log cleared"); }
  showLog() { new LogModal(this.app, this).open(); }
  openSetup() {
    // R11-#8: token-only mode with an expired token retries {connect} forever; without this guard,
    // each ~30s attempt opened ANOTHER wizard, stacking modals the user couldn't escape. Open at most one.
    if (this.setupOpen) return;
    this.e2eeExpected = undefined; // a link's expectation never outlives a Setup (D0106)
    this.setupOpen = true;
    this.e2eeJoinPromptShown = false; // Reconfigure ends the join-prompt episode (spec section 4.8)
    const modal = new SetupWizardModal(this.app, this);
    const done = modal.onClose.bind(modal);
    modal.onClose = () => { this.setupOpen = false; done(); };
    modal.open();
  }

  // The plugin's ACTUAL install-folder name (last segment of manifest.dir), which is
  // what shouldSync must exclude. Keying on manifest.dir rather than manifest.id keeps
  // the credential-bearing self folder excluded even if the folder ≠ the id (C3).
  selfFolderId(): string {
    const dir = this.manifest.dir;
    if (dir) {
      const seg = dir.replace(/[/\\]+$/, "").split(/[/\\]/).pop();
      if (seg) return seg;
    }
    return this.manifest.id;
  }

  // --- note conflicts: when concurrent edits can't merge cleanly, this device's version is kept as
  // a conflict-copy file beside the note. Conflict state is DERIVED PURELY FROM THE VAULT — a conflict
  // IS an owned conflict-copy file (strict naming scheme, D-conflict-model) — so there is no cached
  // array to drift: the list, count, and modal are a pure projection and can never go stale, show
  // dual-truth, or reference a file that no longer exists. Deleting/resolving a copy simply drops it.
  listNoteConflicts(): { copy: string; original: string }[] {
    const paths = this.app.vault.getFiles().map((f) => f.path);
    const present = new Set(paths);
    // A genuine conflict copy always sits beside its original (we adopt the other version INTO the
    // original when spawning the copy). If the original is ABSENT, this isn't a live conflict — it's
    // an orphan copy (already resolved) or a user file that merely LOOKS like a copy; don't flag it,
    // and never offer a real note (whose "copy" doesn't exist) as a deletable version (critique F5).
    return deriveNoteConflicts(paths).filter((c) => present.has(c.original));
  }
  // Clear every conflict whose two sides are the SAME CONTENT (line endings, and the frontmatter
  // timestamp keys the user chose to ignore). Returns how many went.
  //
  // WHY THIS EXISTS AT PLUGIN LEVEL, not just in the modal: a note conflict is DERIVED from a file on
  // disk — it IS the conflict-copy file — which makes the state honest and impossible to stale, but
  // also means a conflict that has since CONVERGED does not clear itself. Nothing re-examined existing
  // copies anywhere: not on load, not during reconcile. The only sweep ran when the modal was OPENED,
  // so a false conflict sat in the count indefinitely until the user happened to look at it, and then
  // vanished — which reads exactly like the count was a stale flag even though it never was
  // (issueCosmeticConflictsNotSweptOnLoad). Now a plugin load sweeps too, so a refresh really does
  // auto-resolve everything it safely can.
  //
  // Deleting the copy is safe BY CONSTRUCTION here: it only happens when content identity says the two
  // sides are the same, so nothing the user wrote is lost. Binary and invalid-UTF-8 files are excluded
  // before any comparison (a lossy decode can make two DIFFERENT binaries look equal — critique F1).
  async dismissCosmeticConflicts(shouldContinue: () => boolean = () => true): Promise<number> {
    // Free filter first: the extension check needs no bytes, so a binary attachment costs zero IO.
    const candidates = this.listNoteConflicts().filter((c) => isTextExt(c.copy) && isTextExt(c.original));
    if (candidates.length === 0) return 0;
    let dismissed = 0;
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= candidates.length || !shouldContinue()) return;
        const { copy, original } = candidates[i];
        // Per-entry isolation: a STALE entry (copy or note already removed) is skipped, never allowed
        // to abort the sweep — it is effectively resolved, and the derived list drops it.
        try {
          const [mineB, theirsB] = await Promise.all([this.readBytesOrNull(copy), this.readBytesOrNull(original)]);
          if (!mineB || !theirsB) continue;
          const mineT = strictDecode(mineB), theirsT = strictDecode(theirsB);
          if (mineT === null || theirsT === null) continue; // binary / invalid UTF-8 → never compared as text
          const pats = this.ignorePatternsForPath(original);
          if (normalizedContent(mineT, pats) !== normalizedContent(theirsT, pats)) continue;
          // Content identity DROPS ignored timestamp lines, so two sides can be "identical" while one
          // still HAS a `created:`/`updated:` line the other lacks. Auto-resolving keeps the note and
          // deletes the copy — which would silently destroy that line. Never sweep in that case: an
          // automatic action must lose nothing at all, and a real conflict of this owner's showed
          // exactly this shape (created:/updated: on the Windows copy only). The user still gets the
          // choice in the modal, where the diff now shows those lines explicitly.
          if (ignoredTimestampKeysPresent(mineT, pats) !== ignoredTimestampKeysPresent(theirsT, pats)) continue;
          if (await this.resolveNoteConflict(copy, original, "theirs", theirsT)) dismissed++;
        } catch { /* stale/missing entry — skip */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, worker));
    return dismissed;
  }
  openNoteConflicts() { new NoteConflictModal(this.app, this).open(); }
  openRedeem() { new RedeemShareLinkModal(this.app, this).open(); }
  // One entry for "resolve conflicts" (command + any surfaced affordance): route to whichever kind is
  // pending — note conflicts first, else config; if neither, say so rather than opening an empty modal.
  openConflicts() {
    if (this.listNoteConflicts().length) return void new NoteConflictModal(this.app, this).open();
    if (this.getConfigConflicts().length) return void new ConfigConflictModal(this.app, this).open();
    new Notice("SelfSync: no conflicts to resolve — everything is in sync.");
  }
  // Text of a file for the conflict preview ("" if gone or unreadable).
  async readTextOrEmpty(path: string): Promise<string> {
    try { return new TextDecoder().decode(await this.io.read(path)); } catch { return ""; }
  }
  // Raw bytes of a file (null if gone/unreadable) — used by the conflict modal to compare content
  // WITHOUT a lossy UTF-8 round-trip, so a binary attachment is never mis-compared (critique F1).
  async readBytesOrNull(path: string): Promise<Uint8Array | null> {
    try { return await this.io.read(path); } catch { return null; }
  }
  // Resolve one note conflict. "mine" promotes this device's copy to canonical; "theirs" keeps the
  // on-disk (other) version; both then delete the copy. Each change is enqueued so it propagates.
  // "manual" opens both files for hand-merging and leaves them (the copy stays until the user deletes it).
  // Returns false (without touching anything) if `original` changed since the modal previewed it —
  // so "keep mine" can't silently overwrite a newer version that a poll pulled in while the modal sat
  // open (critique R9-M2). previewedOther is the "other version" text the modal showed.
  // Is the `original` still what the modal showed? Judged on CONTENT IDENTITY (EOL/BOM-normalized,
  // ignored timestamp keys masked) — the same basis the sync engine uses — NOT on raw bytes.
  // Raw comparison produced two false refusals (issueStalePreviewFalsePositive): the modal's own diff
  // normalizes EOL, so a CRLF rewrite could block an apply over a difference the user was never shown;
  // and a `modified:`/`updated:` bump by another plugin (or an engine re-write on the 4s poll while the
  // modal sat open) read as a real edit. A read FAILURE is its own verdict rather than a change —
  // readTextOrEmpty returns "" on error, so a transient Windows lock looked exactly like a rewrite.
  private async previewStillCurrent(original: string, previewedOther: string): Promise<"match" | "changed" | "unreadable"> {
    const bytes = await this.readBytesOrNull(original);
    if (!bytes) return "unreadable";
    const pats = this.ignorePatternsForPath(original);
    return normalizedContent(new TextDecoder().decode(bytes), pats) === normalizedContent(previewedOther, pats)
      ? "match"
      : "changed";
  }
  // Say which of the two actually happened — "it changed" when the file moved on, and an honest
  // "couldn't read it" otherwise, so a locked file never gets reported as someone else's edit.
  private noticePreviewStale(verdict: "changed" | "unreadable", original: string): void {
    new Notice(
      verdict === "unreadable"
        ? `SelfSync: couldn't read ${original} just now (it may be locked) — try again`
        : "SelfSync: that file changed since you opened this — review it again",
    );
  }
  // `onStep` reports the REAL steps as TYPED events for the modal's resolution FSM (resolvefsm.ts): checking ->
  // reading -> writing -> removingCopy (mine), removingCopy (theirs), keepingBoth (both). The upload itself runs
  // in the engine afterwards; the modal's FSM watches busyState() for it to settle.
  //   "both" (owner, 2026-09-08: "most of the time i just want to preserve data"): the conflict copy becomes an
  //   ordinary note beside the original - "<name> (this device's version <date>).md" - so BOTH versions survive
  //   as two synced files and nothing has to be merged in an editor. The original is untouched.
  async resolveNoteConflict(copy: string, original: string, choice: "mine" | "theirs" | "manual" | "both", previewedOther?: string,
                            onStep?: (step: ResolveStep) => void): Promise<boolean> {
    if (choice === "manual") {
      await this.app.workspace.openLinkText(original, "", false);
      await this.app.workspace.openLinkText(copy, "", "split");
      return true;
    }
    if (choice === "both") {
      onStep?.("keepingBoth");
      if (!(await this.io.exists?.(copy) ?? true)) return true; // already resolved elsewhere
      let kept = keptBothName(original, new Date());
      for (let n = 1; (await this.io.exists?.(kept) ?? false) && n < 100; n++) kept = keptBothName(original, new Date(), n);
      const bytes = await this.io.read(copy);
      await this.io.write(kept, bytes);
      this.engine.enqueue({ kind: "path", path: kept, size: bytes.byteLength });
      onStep?.("removingCopy");
      await this.io.remove(copy);
      this.engine.enqueue({ kind: "path", path: copy, size: 0 });
      this.requestUiRefresh();
      return true;
    }
    if (choice === "mine") {
      onStep?.("checking");
      const pre1 = previewedOther === undefined ? "match" : await this.previewStillCurrent(original, previewedOther);
      if (pre1 !== "match") {
        this.noticePreviewStale(pre1, original);
        return false; // don't clobber the newer version; the modal re-renders with the new content
      }
      // Idempotent: if the copy is already gone (resolved elsewhere / on another device), there's
      // nothing to promote — treat as resolved rather than throwing (the derived list drops it).
      if (!(await this.io.exists?.(copy) ?? true)) return true;
      onStep?.("reading");
      const bytes = await this.io.read(copy);
      // Re-check the stale-preview guard IMMEDIATELY before the write: the guard above and this read
      // both yield to the event loop, and the modal runs OUTSIDE the engine queue, so a reconcile
      // could have pulled a newer `original` in the gap — don't clobber it (critique F3; narrows the
      // window to this no-await span).
      const pre2 = previewedOther === undefined ? "match" : await this.previewStillCurrent(original, previewedOther);
      if (pre2 !== "match") {
        this.noticePreviewStale(pre2, original);
        return false;
      }
      onStep?.("writing");
      await this.io.write(original, bytes);
      this.engine.enqueue({ kind: "path", path: original, size: bytes.byteLength });
    }
    onStep?.("removingCopy");
    await this.io.remove(copy); // io.remove is a no-op if the file is already gone (idempotent)
    this.engine.enqueue({ kind: "path", path: copy, size: 0 });
    // No cache to clear — the conflict was DERIVED from the copy file; deleting it clears the conflict.
    this.requestUiRefresh(); // coalesced: a batch sweep must not repaint the settings tab per file
    return true;
  }

  // --- config adjudication (D00xx): divergent/removed `.obsidian/` files are never auto-
  // resolved; they queue here for the user to decide which side wins. See ConfigConflictModal.
  getConfigConflicts(): string[] { return this.settings.configConflicts; }
  openConfigConflicts() { new ConfigConflictModal(this.app, this).open(); }
  // Which sides currently hold a conflicting config path — so the adjudication UI can say
  // "removed here / present on the server" rather than a bare choice.
  async configConflictSides(path: string): Promise<{ local: boolean; remote: boolean }> {
    let local = false;
    try { await this.io.read(path); local = true; } catch { local = false; }
    let remote = false;
    try { remote = (await this.api?.fileMeta(path)) != null; } catch { remote = false; }
    return { local, remote };
  }
  // Per-surface FIRST-CONTACT direction, set when the user turns a config surface on (see
  // setConfigSurface). Session-transient (in-memory): consumed by recordConfigConflict to auto-resolve
  // the surface's initial divergence in the chosen direction instead of prompting. A later concurrent
  // edit (which has a shared base) still prompts, so a lingering entry only ever governs a genuinely
  // NEW no-base file in that surface — where reusing the surface's chosen direction is the right intent.
  private pendingConfigDir = new Map<ConfigSurface, ConfigDirection>();
  markPendingConfigDir(surface: ConfigSurface, dir: ConfigDirection): void {
    // Read-only shares can only ever DOWNLOAD (we never push) — force it regardless of what was asked.
    this.pendingConfigDir.set(surface, this.settings.vaultReadOnly ? "download" : dir);
  }
  // Toggle a config surface on/off from the settings UI. Turning ON records the first-contact direction
  // (download/upload) so the initial divergence auto-resolves that way rather than prompting per file.
  async setConfigSurface(surface: ConfigSurface, on: boolean, dir?: ConfigDirection): Promise<void> {
    (this.settings.configSync as unknown as Record<string, boolean>)[surface] = on;
    if (on && dir) this.markPendingConfigDir(surface, dir);
    else this.pendingConfigDir.delete(surface);
    await this.applyConfigSyncChange();
  }

  // The Community surface's chosen first-contact direction (transient) — the DEFAULT for a newly-synced
  // plugin's own direction.
  communityConfigDir(): ConfigDirection | undefined { return this.pendingConfigDir.get("community"); }
  // Add/remove a community plugin from the sync allowlist. On add, record its first-contact direction
  // (defaulting to the Community surface's, else download; a read-only vault can only download).
  async setPluginSync(id: string, on: boolean, dir?: ConfigDirection): Promise<void> {
    const cs = this.settings.configSync;
    const set = new Set(cs.pluginAllow);
    if (on) set.add(id); else set.delete(id);
    cs.pluginAllow = [...set];
    if (on) (cs.pluginDir ??= {})[id] = this.settings.vaultReadOnly ? "download" : (dir ?? this.communityConfigDir() ?? "download");
    await this.applyConfigSyncChange();
  }
  // Deliberately force ONE synced plugin's files to a side NOW — the honest replacement for the old
  // "first-contact direction" dropdown, which was inert once the plugin had a shared base (it only ever
  // governed a no-base first contact). PUSH makes the server (and other devices) match THIS device;
  // PULL replaces this device's copy with the server's. Each is an authoritative overwrite of exactly
  // this plugin's folder (.obsidian/plugins/<id>/**), acting on the UNION of local+server files so a
  // file only one side has is added/removed accordingly. Reuses the tested per-path resolveConfigConflict.
  async pushPlugin(id: string): Promise<number> { return this.forcePlugin(id, "local"); }
  async pullPlugin(id: string): Promise<number> { return this.forcePlugin(id, "remote"); }
  // E2EE (D0105): a manual push, pull, preview or remove never runs while the link is BLOCKED (a keyring
  // block, a revoked share, a version mismatch). The codec of a blocked connect is plaintext by construction,
  // and the server would refuse a plaintext write to an encrypted vault, but the gesture must not start at all.
  private linkBlocked(): boolean { const l = this.engine?.linkState(); return !!l && l.kind === LinkKind.Blocked; }
  private async forcePlugin(id: string, choice: "local" | "remote"): Promise<number> {
    if (!this.api || this.linkBlocked()) { new Notice("SelfSync: connect first, then push or pull a plugin"); return 0; }
    // Defense in depth: never push to a read-only share (the UI only offers Push on a read-write vault).
    if (choice === "local" && this.settings.vaultReadOnly) { new Notice("SelfSync: this is a read-only vault — you can only pull"); return 0; }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) { new Notice(`SelfSync: '${id}' is not a valid plugin id`); return 0; }
    // HARD guard: never push/pull SelfSync's OWN folder — its data.json holds this device's server +
    // credentials, which must never sync. forcePlugin BYPASSES shouldSync, so it uses the SAME shared
    // self-exclusion (case-insensitive + LEGACY_SELF_IDS), not a weaker exact-case check (critique #1).
    if (isSelfPluginId(id, this.selfFolderId())) { new Notice("SelfSync: can't push or pull SelfSync itself"); return 0; }
    const d = this.deps();
    const local = [...(await d.io.list()).keys()];
    const server = (await d.api.changes(0)).upserts.map((f) => f.path);
    const paths = pluginFilePaths(local, server, id);
    const nm = this.getPluginDisplayName(id) || id;
    // Not atomic (each resolve re-bases its own path), so a mid-loop failure leaves a PARTIAL overwrite —
    // report it instead of swallowing the rejection (critique #2); the rest reconciles on the next sync.
    let done = 0;
    let failed: unknown = null;
    try { for (const p of paths) { await resolveConfigConflict(d, p, choice); done++; } }
    catch (e) { failed = e; }
    void this.persist(); // the base changed
    this.settingsRefresh?.("conflicts", "config conflict resolved");
    if (failed) {
      new Notice(`SelfSync: ${choice === "local" ? "push" : "pull"} of ${nm} stopped after ${done}/${paths.length} file(s): ${(failed as { message?: string })?.message ?? failed}. The rest will reconcile on the next sync — you can retry.`, 10000);
      return done;
    }
    new Notice(`SelfSync: ${choice === "local" ? "pushed" : "pulled"} ${nm} — ${paths.length} file${paths.length === 1 ? "" : "s"} ${choice === "local" ? "to the server" : "from the server"}.`, 7000);
    if (choice === "remote") new Notice("SelfSync: fully close and reopen Obsidian to load the updated plugin.", 8000);
    return done;
  }
  // Preview for the Push/Pull confirm (nPushPullPreview): classify what an authoritative Push/Pull will do
  // to each file of this plugin's folder + expose a LAZY per-file content diff — so the overwrite is an
  // INFORMED choice, not a blind one. Pure classification/diff live in pushpreview.ts; this only gathers the
  // local + server hashes they need. Read-only (hashes + on-demand fetches, never mutates); null if offline.
  // Uses the SAME union (pluginFilePaths) + hash basis (server FileMeta.hash vs local sha256, both whole-file
  // sha256 for un-normalized config) as forcePlugin, so the preview can't disagree with what Push/Pull does.
  async pluginPushPullPreview(id: string, direction: PushDirection): Promise<PluginPushPreview | null> {
    if (!this.api || this.linkBlocked()) { new Notice("SelfSync: connect first to preview a push or pull"); return null; }
    if (isSelfPluginId(id, this.selfFolderId())) return null; // never inspect SelfSync's own credential folder
    const d = this.deps();
    // SCOPED local walk (perf, owner-reported ~2s on mobile): only this plugin's folder, not the whole vault
    // + entire .obsidian tree. pluginFilePaths filters to the prefix anyway, so notes/other config are noise.
    const adapter = this.app.vault.adapter as unknown as WalkAdapter;
    const { entries: local } = await walkConfigTree(`.obsidian/plugins/${id}`, adapter, (p) => !isJunkFile(p), CONFIG_ENUM_CONCURRENCY, () => {});
    const serverMetas = new Map((await d.api.changes(0)).upserts.map((f) => [f.path, f] as const));
    const paths = pluginFilePaths([...local.keys()], [...serverMetas.keys()], id);
    // Memory bounds (crit finding 1): the real pull STREAMS big files to disk, so the preview must not slurp
    // them whole. Read a local file to hash ONLY when it's small AND same-size as the server's (the only case
    // where a hash tells us more than the size already does); a differing size already means "differs", and a
    // large file is left content-uncompared (→ conservatively an overwrite). Diffs are size-gated below too.
    const HASH_CAP = 1 << 20;       // 1 MiB — above this, don't read a file just to hash it
    const files: { path: string; local: SideState; server: SideState }[] = [];
    for (const p of paths) {
      const meta = serverMetas.get(p);
      // E2EE (D0104): the preview compares IDENTITIES through the codec (the cid on an encrypted vault).
      const server: SideState = meta ? { present: true, hash: remoteIdentity(this.codec, meta) } : { present: false };
      const lEntry = local.get(p);
      let localSide: SideState;
      if (!lEntry) {
        localSide = { present: false };
      } else if (meta && meta.size === lEntry.size && lEntry.size <= HASH_CAP) {
        // Ambiguous (same size, small): a hash resolves unchanged-vs-overwrite. An unreadable file matches
        // what the REAL action sees — push's readOrNull treats it as absent (→ delete), pull's applyPull
        // overwrites the existing file — so presence is direction-aware here.
        try { localSide = { present: true, hash: await this.codec.fileIdentity(p, await d.io.read(p)) }; }
        catch { localSide = direction === "push" ? { present: false } : { present: true }; }
      } else {
        // Different size (→ definitely differs) or large (→ don't read): present, content uncompared.
        localSide = { present: true };
      }
      files.push({ path: p, local: localSide, server });
    }
    // Enrich each change with the SERVER copy's provenance (nChangeAttribution) — WHO last wrote it + WHEN —
    // so a Push shows whose settings you're overwriting and a Pull shows whose you're adopting. Only where a
    // server copy exists (m present); a local-only file carries none.
    const changes: FileChangeView[] = classifyPushPull(files, direction).map((c) => {
      const m = serverMetas.get(c.path);
      return { ...c, author: m?.author, deviceName: m?.deviceName, mtime: m?.mtime };
    });
    const dev = this.deviceLabel();
    const DIFF_CAP = 512 << 10; // 512 KiB — above this, "Show diff" won't fetch/decode the file
    // A changed TEXT file's diff, loaded ON DEMAND (only when its row is expanded): old = the TARGET being
    // overwritten, new = the SOURCE winning. Size-gated before any fetch; non-utf8 → "binary".
    const loadDiff = async (path: string): Promise<DiffLine[] | "binary" | "too-large"> => {
      const meta = serverMetas.get(path);
      if (Math.max(local.get(path)?.size ?? 0, meta?.size ?? 0) > DIFF_CAP) return "too-large";
      const dec = (b: Uint8Array): string | null => { try { return new TextDecoder("utf-8", { fatal: true }).decode(b); } catch { return null; } };
      const localText = local.has(path) ? dec(await d.io.read(path)) : "";
      const serverText = meta ? dec(await fetchFileBytes(d.api, d.cache, meta.chunks, this.codec)) : "";
      if (localText === null || serverText === null) return "binary";
      const [oldT, newT] = direction === "push" ? [serverText, localText] : [localText, serverText];
      return lineDiff(oldT, newT) ?? "too-large";
    };
    return {
      direction,
      name: this.getPluginDisplayName(id) || id,
      fromLabel: direction === "push" ? `this device (${dev})` : "the server",
      toLabel: direction === "push" ? "the server + your other devices" : `this device (${dev})`,
      changes,
      loadDiff,
    };
  }

  // Instant, NETWORK-FREE grey-out signal (nPushPullPreview, owner-directed): is this plugin's folder already
  // CONVERGED (local == the last-synced base)? When true, both Push and Pull are no-ops (the server already
  // holds our content and we already hold the server's), so the settings UI greys the buttons — WITHOUT the
  // ~2s whole-vault-list + full-server-fetch the real preview needs. Compares the base's persisted (size,mtime)
  // stamps to a SCOPED local walk of just this folder; no hashing, no server call. Eventually-consistent: it
  // reflects the last sync (a not-yet-polled remote change auto-applies on the next poll anyway), and the
  // fresh accurate preview still runs on click. Conservative on ANY doubt (recorded conflict, unlistable
  // folder, missing stamp) → false, so a genuinely-actionable button is never wrongly greyed.
  async pluginSyncClean(id: string): Promise<boolean> {
    const done = this.fileLog?.begin("pluginSyncClean", id, "info");
    try { return await this.pluginSyncCleanBody(id); } finally { done?.(); }
  }
  private async pluginSyncCleanBody(id: string): Promise<boolean> {
    if (isSelfPluginId(id, this.selfFolderId())) return true; // SelfSync's own folder never pushes/pulls → always "grey"
    const prefix = `.obsidian/plugins/${id}/`;
    if (this.settings.configConflicts.some((p) => p.startsWith(prefix))) return false; // a recorded divergence → actionable
    const base = this.base.paths().filter((p) => p.startsWith(prefix))
      .map((p) => { const e = this.base.get(p); return { path: p, size: e?.size, mtime: e?.mtime }; });
    const adapter = this.app.vault.adapter as unknown as WalkAdapter;
    let local: Map<string, { mtime: number; size: number }>;
    try {
      const { entries } = await walkConfigTree(`.obsidian/plugins/${id}`, adapter, (p) => !isJunkFile(p), CONFIG_ENUM_CONCURRENCY, (_dir, e) => { throw e; });
      local = entries;
    } catch { return false; } // can't inspect the folder → keep the buttons live (safe)
    return stampsConverged(base, local);
  }

  // Community-plugin ids the SERVER holds (from the last full reconcile) — lets the settings UI offer
  // plugins this device hasn't installed yet, so a fresh vault can adopt an existing vault's plugin set.
  private serverPluginIds = new Set<string>();
  private serverPluginAuthors = new Map<string, string | undefined>(); // id -> main.js committer (who wrote the code)
  getServerPluginIds(): string[] { return [...this.serverPluginIds]; }
  private setServerPlugins(plugins: { id: string; author?: string }[]): void {
    const self = this.selfFolderId();
    const next = new Set<string>();
    const authors = new Map<string, string | undefined>();
    for (const { id, author } of plugins) { if (id && id !== self) { next.add(id); authors.set(id, author); } }
    this.serverPluginAuthors = authors; // always refresh (author can change even when the id set doesn't)
    if (next.size === this.serverPluginIds.size && [...next].every((id) => this.serverPluginIds.has(id))) return; // id set unchanged
    this.serverPluginIds = next;
    this.settingsRefresh?.("config", "server plugin set changed"); // a newly-discovered server plugin should appear in the list
  }
  // Best-effort DISPLAY NAME for a synced-but-not-yet-loaded plugin (issuePluginSyncFolderIdNotName):
  // Obsidian's app.plugins.manifests only has INSTALLED (loaded-at-startup) plugins, so an ADOPTED plugin
  // whose files synced to disk but hasn't been loaded yet showed its folder id. Its manifest.json IS on
  // disk (synced), so read the real "name" from there — cached; returns undefined until the async read
  // resolves (then re-renders the settings). A not-on-disk id (not adopted) keeps the folder id, which is
  // honest there. `null` = looked up, no name (don't re-read).
  private pluginNameCache = new Map<string, string | null>();
  getPluginDisplayName(id: string): string | undefined {
    const cached = this.pluginNameCache.get(id);
    if (cached !== undefined) return cached ?? undefined;
    this.pluginNameCache.set(id, null); // mark looked-up so we don't stack reads on every render
    void (async () => {
      try {
        const name = (JSON.parse(await this.app.vault.adapter.read(`.obsidian/plugins/${id}/manifest.json`)) as { name?: unknown }).name;
        if (typeof name === "string" && name) { this.fileLog?.trace(`plugin name resolved: ${id} → ${name}`); this.pluginNameCache.set(id, name); this.settingsRefresh?.("config", "plugin display name resolved"); }
      } catch { /* not on disk (not adopted / not yet downloaded) → keep the folder id */ }
    })();
    return undefined;
  }
  // Adopt EVERY community plugin the server holds (the fresh-vault bootstrap) — download-only for the
  // ones not installed here (they pull + install). Community surface must be on for these to sync.
  async installAllServerPlugins(): Promise<void> {
    for (const id of this.serverPluginIds) await this.setPluginSync(id, true, "download");
  }

  // --- plugin-sync AUTOPILOT (nPluginSyncAutopilot) --------------------------------------------------
  // Peer-added server plugins NOT auto-adopted — they await your explicit approval. id -> the account that
  // added them. Rebuilt each autopilot pass; surfaced persistently in settings + a one-time toast each.
  private pendingPeerPlugins = new Map<string, string>();
  private peerPluginToasted = new Set<string>();
  private autopilotBusy = false;
  getPendingPeerPlugins(): { id: string; author: string }[] { return [...this.pendingPeerPlugins].map(([id, author]) => ({ id, author })); }

  // Set-and-forget: auto-sync YOUR OWN new plugins everywhere; a plugin added by ANOTHER PERSON never
  // auto-adopts (it waits for approval). No-op unless the setting is on + the community surface is on.
  // Idempotent (only adds plugins not already synced) + re-entrancy-guarded; applyConfigSyncChange just
  // persists + enqueues a reconcile, so the next pass finds nothing new and stops. Runs on each full
  // reconcile (onRemotePlugins) + when the settings tab renders.
  async runPluginAutopilot(): Promise<void> {
    if (!this.settings.autoSyncNewPlugins || !this.api || this.autopilotBusy) return;
    const cs = this.settings.configSync;
    if (!cs.community) return; // the community surface must be on for any plugin to sync
    this.autopilotBusy = true;
    try {
      const self = this.selfFolderId();
      const allow = new Set(cs.pluginAllow);
      const before = allow.size;
      const seen = new Set(this.settings.autopilotSeen ?? []); // ids already observed → NOT re-added (respects un-ticks)
      const pm = (this.app as unknown as { plugins?: { manifests?: Record<string, unknown> } }).plugins;
      const installedIds = Object.keys(pm?.manifests ?? {}).filter((id) => !isSelfPluginId(id, self));
      const serverIds = [...this.serverPluginIds].filter((id) => !isSelfPluginId(id, self));
      // (a) LOCAL: a plugin installed HERE, not synced, and NEW (never observed) → auto-add (it's yours).
      for (const id of installedIds) {
        if (!allow.has(id) && !seen.has(id)) { allow.add(id); (cs.pluginDir ??= {})[id] = this.settings.vaultReadOnly ? "download" : "upload"; }
      }
      // (b) SERVER: classify every not-yet-adopted plugin. YOURS (manifest author == you, or unknown on your
      // own PRIVATE vault) → auto-adopt IF new. ANOTHER PERSON's → never auto-adopt; it's added to the
      // persistent approval list (rebuilt EVERY pass, seen or not, so an unapproved peer plugin never
      // disappears) + a one-time toast. Author is server-authenticated, so a device rename can't fake it.
      // Re-derive vault privacy FRESH (like the hot-load gate) before the unknown-author→own decision, so a
      // vault that became shared out-of-band can't misclassify a peer's plugin as yours. Only when it matters:
      // an un-adopted server plugin whose code has NO recorded author (the only case vaultIsPrivate decides).
      if (serverIds.some((id) => !allow.has(id) && !this.serverPluginAuthors.get(id))) await this.refreshVaultPrivacy();
      const pending = new Map<string, string>();
      for (const id of serverIds) {
        if (allow.has(id)) continue;
        const author = this.serverPluginAuthors.get(id); // the main.js committer (who wrote the code), from the manifest — no fetch
        const mine = this.isOwnAccount(author) || (!author && this.vaultIsPrivate); // case-insensitive: server author is lowercase, settings.username may be as-typed (issueUsernameNotCanonicalized). Usernames are unique per server, so a case-insensitive match still means author IS you (no widening of the RCE-adopt gate).
        if (mine) {
          if (!seen.has(id)) { allow.add(id); (cs.pluginDir ??= {})[id] = "download"; }
          seen.add(id); // observed as mine → won't re-adopt after an un-tick
        } else {
          pending.set(id, author ?? "someone else");
          // NOT marked seen (F4): if its code later becomes yours, it should auto-adopt then. Toast once.
          if (!this.peerPluginToasted.has(id)) {
            this.peerPluginToasted.add(id);
            new Notice(`SelfSync: ${author ?? "someone else"} added the plugin '${this.getPluginDisplayName(id) || id}' — approve it in Settings to use it here.`, 10000);
          }
        }
      }
      this.pendingPeerPlugins = pending;
      // Mark every LOCAL plugin observed this pass as seen so an un-tick sticks (peer-pending ids are left
      // un-seen above so a later ownership flip can still auto-adopt).
      for (const id of installedIds) seen.add(id);
      this.settings.autopilotSeen = [...seen];
      if (allow.size !== before) {
        cs.pluginAllow = [...allow];
        await this.applyConfigSyncChange(); // persist + enqueue a reconcile to sync the newly-allowed plugins
      } else {
        await this.saveSettings(); // persist the observed set even when nothing was added
      }
      this.settingsRefresh?.("config", "plugin purged from server");
    } finally { this.autopilotBusy = false; }
  }
  // Explicit PURGE (issuePluginSyncStaleServerState): a DELIBERATE, user-initiated removal of ONE plugin's
  // files from the server, so a plugin you stopped using no longer lingers in the sync. This is NOT the
  // passive-disable path (the grow-only enabled-list is deliberately untouched, so this can never cascade
  // into 'all my plugins vanished'); it's a bounded, one-plugin delete-remote the user asks for. Also drops
  // the id from THIS device's allowlist (so it stops re-pushing) + the server-plugins view. Returns the
  // count deleted. Note: if ANOTHER device still actively syncs the plugin, it can re-push it (honest — that
  // device wants it); a fleet-wide tombstone was deliberately NOT chosen (would change the catastrophe-proof
  // merge). Local installed copy is untouched.
  async removePluginFromServer(id: string): Promise<number> {
    if (!this.api || this.linkBlocked()) { new Notice("SelfSync: connect first, then remove a plugin from the server"); return 0; }
    // S3 (2026-08-02): `id` is a single plugin-folder SEGMENT and (via pluginIdOf) is server/peer-influenced.
    // Validate it before it builds a delete prefix, so a crafted id (`..`, a slash, empty) can never widen the
    // deletion beyond one plugin folder. A real Obsidian plugin id starts alphanumeric and has no separators.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) { new Notice(`SelfSync: '${id}' is not a valid plugin id`); return 0; }
    const api = this.api;
    const manifest = await api.changes(0);
    const prefix = `.obsidian/plugins/${id}/`;
    const paths = manifest.upserts.map((f) => f.path).filter((p) => p.startsWith(prefix));
    for (const p of paths) { await api.deleteFile(p); this.base.delete(p); } // explicit gesture → not subject to the passive bulk-delete guard
    const cs = this.settings.configSync;
    cs.pluginAllow = cs.pluginAllow.filter((x) => x !== id); // stop THIS device re-pushing it
    if (cs.pluginDir) delete cs.pluginDir[id];
    this.serverPluginIds.delete(id); // drop from the synced-plugins view immediately
    void this.persist(); // the base changed (entries dropped)
    await this.saveSettings();
    this.settingsRefresh?.("all", "config sync change applied");
    return paths.length;
  }

  private recordConfigConflict(path: string, reason: string): void {
    // First-contact divergence for a surface the user just enabled with an explicit direction →
    // auto-resolve that way (adopt synced / keep this device's) instead of queuing a human prompt.
    // A community-plugin path uses its OWN per-plugin direction when set, else the surface's.
    const surface = configSurfaceOf(path);
    let dir = surface ? this.pendingConfigDir.get(surface) : undefined;
    const pid = pluginIdOf(path);
    if (pid) { const pd = this.settings.configSync.pluginDir?.[pid]; if (pd) dir = pd; }
    if (dir && this.settings.vaultReadOnly) dir = "download"; // read-only can only ever download
    // Explicit, enumerated adjudication (D3): auto-resolve this way, or queue for the human — never both.
    const adj = adjudicateConfigConflict(reason, surface, dir);
    if (adj.kind === "auto") {
      void resolveConfigConflict(this.deps(), path, adj.choice); // reuses the tested adjudication apply
      this.log(`config first-contact for '${path}': ${adj.choice === "remote" ? "adopted the synced copy" : "kept this device's"} (chosen when enabling ${surface} sync)`);
      return;
    }
    if (this.settings.configConflicts.includes(path)) return; // already queued for the human
    this.settings.configConflicts.push(path);
    void this.saveSettings();
    this.log(`config differs across devices: '${path}' (${reason}) — kept as-is on each device; resolve in Settings → Conflicts`, true);
    this.settingsRefresh?.("config", "plugin sync toggled"); this.statusListener?.();
  }
  // C2 guard fired for a path (server manifest empty while we hold it in history — refused to
  // delete). Log each path, but COALESCE the toast: a bulk empty-manifest read (e.g. a transient
  // during a vault switch) trips this for many files at once, and 13 alarming toasts read like a
  // failure when nothing is wrong. One calm summary per burst instead; detail stays in the log.
  // The DEFAULT deps.onGuard — used by the single-path EVENT route (reconcilePath), whose retained
  // empty-manifest C2 guard can hold one file. LOG-only: the reviewable D0041 flow (with the toast) is driven
  // by the full/delta passes via setPendingBulk, so this must NOT claim a review that doesn't exist (R11-F3).
  private noteGuard(path: string): void {
    this.log(`held '${path}' — the server manifest looked empty, so it wasn't deleted (a full scan will re-evaluate it)`);
  }

  // Files present on the server that this device is set NOT to sync (a config surface is off, or a
  // community plugin isn't in the allowlist). These are NOT pending work — they'll never transfer until
  // the user opts in — so we report them ONCE (answering "how do I sync a plugin to this vault?"), not the
  // full list. Fired only from the FULL pass (the delta sees a churning subset), and de-duped on the stable
  // PLUGIN SET (not the volatile file list), so a poll / reconnect can't re-log it (owner: "just one, please").
  private declinedSig = "";
  private foreignOnServerSig = "";
  private noteDeclined(paths: string[]): void {
    // SR-47: another sync tool's artefacts that reached the server BEFORE this device started skipping them are
    // not 'config files' — say what they are, once per distinct set, and how to clear them (the server keeps them).
    const foreignOnServer = paths.filter((p) => isForeignArtefact(p)); paths = paths.filter((p) => !isForeignArtefact(p));
    const fsig = foreignOnServer.slice().sort().join("|");
    if (fsig !== this.foreignOnServerSig) {
      this.foreignOnServerSig = fsig;
      if (foreignOnServer.length) this.log(`${foreignOnServer.length} file${foreignOnServer.length === 1 ? "" : "s"} from another sync tool ${foreignOnServer.length === 1 ? "is" : "are"} on the server from before this device started leaving such files alone (e.g. '${foreignOnServer[0]}') — ignored here and left on the server. To remove them: turn off “Leave other sync tools' files alone”, delete them, then turn it back on.`, false);
    }
    if (!paths.length) return;
    const plugins = new Set<string>(); let files = 0;
    for (const p of paths) { const id = pluginIdOf(p); if (id) plugins.add(id); else files++; }
    const sig = [...plugins].sort().join("|") + (files ? "#cfg" : ""); // stable across passes → one notice per distinct declined set
    if (sig === this.declinedSig) return;
    this.declinedSig = sig;
    const parts: string[] = [];
    if (plugins.size) parts.push(`${plugins.size} community plugin${plugins.size === 1 ? "" : "s"}`);
    if (files) parts.push(`${files} config file${files === 1 ? "" : "s"}`);
    const one = plugins.size + files === 1;
    this.log(`${parts.join(" and ")} on the server ${one ? "isn't" : "aren't"} synced to this device — enable ${one ? "it" : "them"} in Settings → SelfSync → Obsidian configuration (under “Synced community plugins”). Not counted as pending.`, false);
  }

  // A config path reconciled cleanly — drop any stale pending entry so the count reflects reality
  // (this is what makes the "Config differences" badge self-clear as things resolve).
  private clearConfigConflict(path: string): void {
    if (!this.settings.configConflicts.includes(path)) return;
    this.settings.configConflicts = this.settings.configConflicts.filter((p) => p !== path);
    void this.saveSettings();
    this.settingsRefresh?.("conflicts", "bulk deletions kept"); this.statusListener?.();
  }
  // Apply the user's adjudication for a whole GROUP of paths (a plugin = all its files) in one go,
  // then drop them from the queue and refresh the settings badge so it can't show a stale count.
  async resolveConfigGroup(paths: string[], choice: "local" | "remote"): Promise<void> {
    const d = this.deps();
    for (const p of paths) await resolveConfigConflict(d, p, choice);
    const done = new Set(paths);
    this.settings.configConflicts = this.settings.configConflicts.filter((p) => !done.has(p));
    await this.saveSettings();
    this.settingsRefresh?.("conflicts", "bulk pushes kept"); this.statusListener?.();
  }

  // Size + mtime of a vault file, or null if it isn't there — the conflict modal decides from this whether a
  // conflict can be diffed at all (binary / oversize) WITHOUT reading the file.
  fileStat(path: string): { size: number; mtime: number } | null {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? { size: f.stat.size, mtime: f.stat.mtime } : null;
  }
  // Local file size (0 if unknown/absent) — lets reconcilePath apply the size gate on
  // the event path, not just the batch path.
  private localSizeOf(path: string): number {
    const f = this.app.vault.getAbstractFileByPath(path);
    return f instanceof TFile ? f.stat.size : 0;
  }

  setAuthToken(token: string) { this.settings.authToken = token; void this.saveSettings(); }

  // Use the stored token OPTIMISTICALLY — no proactive validation probe, no arbitrary
  // "recently-validated" TTL. The old design probed listVaults on a wall-clock cache window
  // (a timing crutch): a fabricated freshness guess that still 401s the moment the token
  // actually expires. Instead we just use the token and react to a real 401 (withAuth /
  // doConnect re-login once), so token validity is driven by the server's answer, not a guess.
  private async acquireToken(): Promise<string> {
    if (this.settings.authToken) return this.settings.authToken;
    return this.freshLogin();
  }

  // Exchange the stored password for a new token (and drop the plaintext password if the user
  // opted into token-only storage). No password at rest ⇒ the session can't self-renew, so
  // open setup for the user to re-authenticate rather than fail silently.
  // SINGLE-FLIGHT (Round-6 CONC): both the engine's reactive-401 path (doConnect) and the non-engine
  // withAuth path (setup/switch modals) can call this concurrently. `freshLogin` READS the password
  // (in loginRemote) and then destructively CLEARS it — two entrants would race that read-modify-
  // write, so the second reads an emptied password and spuriously prompts "session expired" while a
  // login is actually succeeding, minting an orphan token. Coalesce concurrent calls into one login.
  private loginInFlight?: Promise<string>;
  private freshLogin(): Promise<string> {
    if (this.loginInFlight) return this.loginInFlight;
    const run = (async () => {
      if (!this.settings.password) {
        this.openSetup(); // guarded against stacking by setupOpen
        throw new ConnError("session expired — please re-enter your password in setup", { synthetic: SyntheticKind.SessionExpired, wasLogin: false, endpoint: Endpoint.Other });
      }
      const token = await this.loginRemote();
      if (!this.settings.storePassword) this.settings.password = "";
      this.setAuthToken(token); // persists the token (and the cleared password)
      this.log("login OK");
      return token;
    })();
    this.loginInFlight = run;
    return run.finally(() => { this.loginInFlight = undefined; });
  }

  // A server auth rejection (401) — the reactive signal that replaces the proactive probe. Reads the TYPED
  // ConnError's status (the message string carries the server body "unauthorized", NOT "HTTP 401", so the
  // old /HTTP 401/ regex never matched a real 401 — the bug that made a rejected sign-in loop). A legacy
  // fallback regex stays for any non-ConnError path.
  private isAuthError(e: unknown): boolean {
    if (e instanceof ConnError) return e.info.status === 401;
    return /HTTP 401/.test(e instanceof Error ? e.message : String(e));
  }
  // Can we silently re-login? Only if a password is actually stored on this device (token-only ⇒ no).
  private hasStoredPassword(): boolean { return this.settings.storePassword && !!this.settings.password; }

  // Run an authenticated call with the current token; on a 401 (token expired/revoked), clear it,
  // re-login ONCE, and retry. This is the reactive replacement for the validation-TTL cache: the
  // token is trusted until the server says otherwise, and a stale token self-heals on first use.
  private async withAuth<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const token = await this.acquireToken();
    try { return await fn(token); }
    catch (e) {
      if (!this.isAuthError(e)) throw e;
      this.log("token rejected — re-logging in");
      this.settings.authToken = undefined;
      const fresh = await this.freshLogin();
      return fn(fresh);
    }
  }

  // A reconcile EFFECT hits the API directly (unlike doConnect, which re-logs-in once on a 401 BEFORE it
  // reconciles). So a routine token expiry DURING a connected session — on the poll/delta path — used to go
  // straight to the classifier and strand the user in a false "sign-in rejected — check your password"
  // block for up to the 600s self-heal reprobe (permanently on a WS-less client): the inverse of the
  // auth-storm the FSM fixed. Re-run the effect ONCE after a single silent re-login when we CAN (a password
  // is stored); a second 401 — or no stored password to renew with — propagates to classify → the correct
  // blocked / re-auth state. Rebuilds `this.api` on the fresh token so the retry uses it. (fix ② 2026-08-01)
  private async withSyncRelogin<T>(fn: () => Promise<T>): Promise<T> {
    try { return await fn(); }
    catch (e) {
      if (!this.isAuthError(e) || !this.hasStoredPassword()) throw e;
      this.log("sync token rejected mid-session — re-logging in once");
      this.settings.authToken = undefined;
      const t = await this.freshLogin();
      this.api = this.buildApi(t);
      return await fn();
    }
  }

  // Unbind this vault (keep local files); return to the unconfigured state.
  async disconnect() {
    this.settings.vaultId = "";
    this.lastIssue = undefined; // F2: clear the transient reason too (the engine resets LinkState) — a
    await this.saveSettings();  // user-initiated disconnect is not an error state to keep reporting
    this.engine.enqueue({ kind: "disconnect" }); // → teardown (stops timers + closes ws), state off
    this.log("disconnected (local files kept)"); // the settings UI reflects it — no toast needed
  }

  // Sign out: forget credentials + token, drop to Not-set-up.
  async signOut() {
    this.settings.authToken = undefined;
    this.settings.password = "";
    this.e2eeExpected = undefined;
    await this.disconnect();
  }

  // A shareable setup link for another device (server + username only, never password).
  addDeviceLink(): string {
    const pin = this.e2eePin(); // D0106: the flag and the vault id ride the link, never VK or the password
    return encodeSetupLink({ server: this.settings.serverUrl, user: this.settings.username, vault: this.settings.vaultId, ...(pin ? { e2ee: true, vid: pin.e2eeVaultId } : {}) });
  }

  // --- switch vault without re-login: reuse the existing session (token / stored
  // password), so the "Switch vault" flow never re-asks for server or account. ---
  async currentVaults(): Promise<string[]> {
    return this.withAuth((t) => HttpTransport.listVaults(this.settings.serverUrl, t));
  }
  async createRemoteVault(name: string): Promise<void> {
    await this.withAuth((t) => HttpTransport.createVault(this.settings.serverUrl, t, name));
  }
  // Switching which remote vault this local vault syncs to is a one-time transition, not
  // a persistent setting: the caller (the switch modal) picks the resolution and it is
  // applied ONCE on the next reconnect, then forgotten. `merge` is the safe default union.
  async switchToVault(name: string, mode: SwitchMode = "merge", owner = "", readOnly = false): Promise<void> {
    // mountBaseFreshness (R8-F4): dropping the stale base of a mount whose source becomes the primary is handled
    // CENTRALLY in rebuildMountScopes (reached by EVERY repoint via reconnect — switchToVault, the setup wizard,
    // a redeem, a pendingSwitch replay). Nothing mount-specific to do here.
    this.settings.vaultId = name;
    this.settings.vaultOwner = owner || undefined; // empty = own vault
    this.settings.vaultReadOnly = readOnly;
    this.bindExpectedVid(owner, name); // D0106: a link's vid applies to the vault the link named, never another
    this.settings.pendingSwitch = mode; // persist the resolution WITH the vaultId (atomic) so a restart mid-switch replays it (R12-CA1)
    await this.saveSettings();
    await this.reconnect();
  }
  /** A repoint: an unkeyed link vid binds to this target; a vid keyed to another vault is dropped. */
  bindExpectedVid(owner: string, name: string): void {
    const e = this.e2eeExpected; if (!e) return;
    const key = this.e2eePinKeyFor(owner, name);
    this.e2eeExpected = !e.key ? { vid: e.vid, key } : e.key === key ? e : undefined;
  }
  // FORK: copy the CURRENT vault's local content into a NEW vault you own, and switch this device to it
  // (the original is untouched). Especially useful on a read-only shared vault — it yields your own
  // editable copy. Reuses the tested primitives: create the empty vault, then switch to it in UPLOAD
  // mode (push everything local into it). Owner is cleared + read-only false → the fork is yours to edit.
  async forkVault(name: string): Promise<void> {
    await this.createRemoteVault(name);
    await this.switchToVault(name, "upload", "", false);
  }
  // Vaults shared WITH this account (owned by others) — offered in the switch modal.
  async listSharedVaults(): Promise<SharedVaultRef[]> {
    return this.withAuth((t) => HttpTransport.listShared(this.settings.serverUrl, t));
  }

  // Self-service password change (R14 sec#2). On success the server revokes every session and
  // returns a FRESH token; persist it (+ the new stored password, if we keep one) so this device
  // stays logged in while every OTHER session (incl. a leaked one) is invalidated at once.
  async changePassword(current: string, newPassword: string): Promise<void> {
    const fresh = await HttpTransport.changePassword(this.settings.serverUrl, await this.acquireToken(), current, newPassword);
    this.settings.authToken = fresh;
    if (this.settings.storePassword) this.settings.password = newPassword;
    await this.saveSettings();
  }
  // Owner-scoped share management (R14 sec#4): the caller's own vaults + who each is shared with,
  // and grant/revoke — all reachable on the public port now (was admin-router-only).
  async myVaultShares(): Promise<VaultShares[]> {
    return this.withAuth((t) => HttpTransport.myVaults(this.settings.serverUrl, t));
  }
  // D0037: shareVault (grantee-username) retired — access is granted by redeeming a share link.
  // unshareVault (revoke) stays: a redeemed link mints the same grant, revoked the same way.
  async unshareVault(vault: string, grantee: string): Promise<void> {
    await this.withAuth((t) => HttpTransport.shareDelete(this.settings.serverUrl, t, vault, grantee));
    await this.refreshVaultPrivacy();
  }
  // D0023 capability share-links. Create returns the full selfsync-share:// link to hand out (Copy).
  async createShareLink(vault: string, perm: SharePerm, label = "", ttlSecs?: number): Promise<string> {
    const linkToken = await this.withAuth((t) => HttpTransport.createShareLink(this.settings.serverUrl, t, vault, perm, label, ttlSecs));
    await this.refreshVaultPrivacy();
    const pin = this.e2eePinFor("", vault); // D0106: an encrypted vault's link carries e2ee=1 and its vault id
    return encodeShareLink({ server: this.settings.serverUrl, token: linkToken, ...(pin ? { e2ee: true, vid: pin.e2eeVaultId } : {}) });
  }
  listShareLinks(): Promise<ShareLinkInfo[]> {
    return this.withAuth((t) => HttpTransport.listShareLinks(this.settings.serverUrl, t));
  }
  async revokeShareLink(id: string): Promise<void> {
    await this.withAuth((t) => HttpTransport.revokeShareLink(this.settings.serverUrl, t, id));
    await this.refreshVaultPrivacy();
  }
  // SECURITY GATE for hot-loading synced plugins: a plugin's code arriving via sync is only safe to
  // auto-execute (loadManifests + enablePlugin, no restart) when NO ONE ELSE can write to this vault — i.e.
  // it is OUR OWN vault (not shared TO us) AND has no readWrite grant or link to anyone. Otherwise a peer /
  // shared-vault owner could push malicious main.js that runs on this device (the RCE the restart barrier
  // prevents). Fail-safe: any doubt / error ⇒ NOT private ⇒ keep the restart gate. Refreshed on connect +
  // whenever a share changes.
  private vaultIsPrivate = false;
  async refreshVaultPrivacy(): Promise<void> {
    if (this.settings.vaultOwner) { this.vaultIsPrivate = false; return; } // a vault shared TO us — never hot-load
    try {
      const mine = (await this.myVaultShares()).find((v) => v.vault === this.settings.vaultId);
      const hasRwGrant = !!mine?.grants.some((g) => g.perm === "readWrite");
      const hasRwLink = (await this.listShareLinks()).some((l) => l.vault === this.settings.vaultId && l.perm === "readWrite");
      this.vaultIsPrivate = !hasRwGrant && !hasRwLink;
    } catch { this.vaultIsPrivate = false; } // fail SAFE: on any doubt, keep the restart gate
  }
  // Redeem a pasted share-link: it must be for the server this device is configured against (the token
  // is server-specific; cross-server redemption needs an account there first). Binds a grant to this
  // account and returns {owner,vault,perm} so the caller can offer to switch to the shared vault.
  async redeemShareLink(link: string): Promise<SharedVaultRef> {
    const { server, token } = parseShareLink(link);
    const err = redeemTargetError(server, this.settings.serverUrl); // guards not-set-up + wrong-server
    if (err) throw new Error(err);
    return this.withAuth((t) => HttpTransport.redeemShareLink(this.settings.serverUrl, t, token));
  }

  // Single entry point for "I have a share link". If this device is already signed in to the link's
  // server, redeem now and tell the user to Switch to it (they keep their current vault). Otherwise the
  // link IS the onboarding: open the setup wizard in redeem mode (server prefilled from the link) so it
  // walks the user through sign-in and then redeems + adopts the shared vault automatically.
  async startRedeem(link: string): Promise<void> {
    let server: string;
    let linkVid: string | undefined;
    try {
      const parsed = parseShareLink(link);
      server = parsed.server;
      // D0106 / spec section 4.9: an e2ee=1 link on a build without the entries blocks here, before any sign-in.
      if (parsed.e2ee && !e2eeBuildEnabled()) { new Notice(`SelfSync: ${UNSUPPORTED_BUILD_TEXT}`, 9000); return; }
      linkVid = parsed.e2ee ? parsed.vid : undefined;
    } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`); return; }
    if (redeemTargetError(server, this.settings.serverUrl)) {
      new SetupWizardModal(this.app, this, { shareLink: link }).open();
      return;
    }
    try {
      const ref = await this.redeemShareLink(link);
      // D0106: the vid is keyed to the vault the redeem named; it binds to nothing else and dies with the next Setup/Sign out.
      this.setExpectedVaultId(linkVid, this.isOwnAccount(ref.owner) ? "" : ref.owner, ref.vault);
      // SELF-REDEEM: a link for a vault THIS account owns mints no grant (it's already yours), so it won't
      // appear in the "Shared with you" list. Say so plainly instead of "choose it below" (it's under your OWN
      // vaults) — and never treat it as a shared vault.
      if (this.isOwnAccount(ref.owner)) {
        new Notice(`SelfSync: "${ref.vault}" is your own vault — no share needed. Open Switch vault and pick it from your own vaults.`, 9000);
        new SwitchVaultModal(this.app, this).open();
        return;
      }
      // Redeem only ADDS the grant — the user still has to switch this device to it. Don't leave that
      // second step to a toast they might miss; open the Switch modal (the redeemed vault is in its
      // "Shared with you" list) so the flow reads to completion, matching the wizard's auto-adopt path.
      new Notice(`SelfSync: added ${ref.owner}/${ref.vault} (${ref.perm === "readWrite" ? "read-write" : "read-only"}) — choose it below to sync this device to it.`, 8000);
      new SwitchVaultModal(this.app, this).open();
    } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`, 9000); }
  }
  // Grantee leaves/declines a shared vault — drops THIS account's own access. If we're currently
  // syncing it, stop (the grant is gone; further sync would 403) and leave local files in place.
  async leaveSharedVault(owner: string, vault: string): Promise<void> {
    await this.withAuth((t) => HttpTransport.leaveShare(this.settings.serverUrl, t, owner, vault));
    if (this.settings.vaultOwner === owner && this.settings.vaultId === vault) await this.disconnect();
  }

  private shareRevokedNotified = false;
  // Re-derive our access to a vault shared BY someone else from the server's authoritative grant list,
  // making the cached vaultOwner/vaultReadOnly a pure projection of the server rather than a copy frozen
  // at redeem time (see resolveShareGrant). Runs on every connect BEFORE the first reconcile, so a
  // read↔write change takes effect immediately and a revoked grant stops us before a push would 403.
  // Own vaults short-circuit with no extra call. Throws on revocation → offline with a clear, actionable
  // card message; recovers automatically if the owner re-grants (the next connect re-checks).
  // True when `owner` names THIS signed-in account — CASE-INSENSITIVE: the server canonicalizes usernames to
  // lowercase (auth.rs to_ascii_lowercase) but the client persists what the user typed, so a capitalized
  // username ("Alice") must still match its own vault ("alice"). Empty owner ⇒ false (an OWN vault carries "").
  isOwnAccount(owner: string | undefined): boolean {
    const a = (owner ?? "").trim().toLowerCase(); // identity-exempt: an account name, not a path
    return a !== "" && a === (this.settings.username ?? "").trim().toLowerCase(); // identity-exempt: an account name, not a path
  }
  private async refreshShareGrant(token: string): Promise<void> {
    if (!this.settings.vaultOwner) return;
    // SELF-HEAL (self-redeem bug): a vaultOwner equal to THIS account's own username means the vault is your
    // OWN — it was mis-marked as shared-to-you (e.g. by self-redeeming a share link for a vault you own). The
    // server mints no grant for that, and /api/shared lists only OTHERS' vaults, so the check below would
    // falsely report "revoked" and block ALL sync. Correct it to an owned, read-WRITE vault (a read-only
    // self-redeem also left vaultReadOnly stale-true, which would then block pushes to your own vault).
    if (this.isOwnAccount(this.settings.vaultOwner)) {
      this.settings.vaultOwner = undefined;
      this.settings.vaultReadOnly = false; // your own vault is always read-write (matches switchToVault/forkVault)
      await this.saveSettings();
      this.log(`corrected a self-owned vault mis-marked as shared (${this.settings.username}/${this.settings.vaultId}) — syncing it as your own`);
      return;
    }
    const grants = await HttpTransport.listShared(this.settings.serverUrl, token);
    const g = resolveShareGrant(grants, this.settings.vaultOwner, this.settings.vaultId);
    if (g.status === "revoked") {
      this.lastIssue = `The owner removed your access to ${this.settings.vaultOwner}/${this.settings.vaultId}. Your local copy is untouched — Switch to another vault, or Leave this one, in Settings.`;
      this.log(this.lastIssue, !this.shareRevokedNotified); // toast once per revocation episode, not every backoff retry
      this.shareRevokedNotified = true;
      throw new ShareRevokedError("share access revoked");
    }
    this.shareRevokedNotified = false;
    if (g.status === "active" && g.readOnly !== Boolean(this.settings.vaultReadOnly)) {
      this.settings.vaultReadOnly = g.readOnly;
      await this.saveSettings();
      this.log(`share permission updated: ${this.settings.vaultOwner}/${this.settings.vaultId} is now ${g.readOnly ? "read-only" : "read-write"}`);
    }
  }
  // issueMountReadOnlyRailDirectionKeyed: the CURRENT write-grant for each SHARED mount source, keyed
  // `owner/vaultId`. A mount's read-only rail keyed only on the user-editable `direction` let a shared source we
  // hold a READ grant on (hand-edited to `sync`, or a grant downgraded after the toggle) run the read-WRITE
  // path and 403 every push (a stuck-failing scope + lost read-only UX). Refreshed on connect from /api/shared.
  private sourceGrants = new Map<string, SharePerm>();
  private async refreshSourceGrants(token: string): Promise<void> {
    if (!this.mounts().some((m) => m.source.owner !== "")) { this.sourceGrants.clear(); return; } // no shared mounts → nothing to know
    try {
      const grants = await HttpTransport.listShared(this.settings.serverUrl, token);
      this.sourceGrants = new Map(grants.map((g) => [`${g.owner}/${g.vault}`, g.perm]));
    } catch { /* keep the last-known grants; a mount write still fails CLOSED via mountSourceReadOnly's default */ }
  }
  // Is writing this mount's source FORBIDDEN by the grant? An OWN source (owner "") is always writable. A shared
  // source is writable ONLY on a known readWrite grant — an unknown/read grant → read-only (fail closed: don't
  // push into a source we can't prove we may write). Consulted per reconcile pass, so a downgrade takes effect promptly.
  private mountSourceReadOnly(m: Mount): boolean {
    if (!m.source.owner) return false;
    return this.sourceGrants.get(`${m.source.owner}/${m.source.vaultId}`) !== "readWrite";
  }
  // Does this local vault hold any syncable content (notes + any enabled synced config)?
  // io.list() is already selective-sync-filtered, so this excludes SelfSync's own files.
  async hasLocalData(): Promise<boolean> {
    try { return (await this.io.list()).size > 0; } catch { return false; }
  }

  // --- selective config sync: guarded, best-effort live reload -----------------
  // The IO records each synced .obsidian/ file here; we flush once per reconcile so a
  // plugin is reloaded at most once even if several of its files changed.
  private pendingReload = new Set<string>();
  onConfigWritten(path: string) { this.pendingReload.add(path); this.markConfigSelfWrite(path); } // mark: ignore the raw echo
  // issueDeletionProvenanceUnnotified: config/plugin paths REMOVED this pass by an incoming peer deletion, with
  // the tombstone's provenance, so flushConfigDeletions can fire a source-of-change notice (the delete analogue
  // of pendingReload + configProvenance). Its own map (not configProvenance) so flushConfigReload's clear can't race it.
  private pendingConfigDelete = new Map<string, ChangeProvenance>();
  recordIncomingConfigDelete(path: string, provenance: ChangeProvenance) { this.pendingConfigDelete.set(path, provenance); }

  // Provenance (author/device) of each pending config change, recorded by reconcile as the remote change
  // is applied (deps.onRemoteConfig) and consumed by flushConfigReload to decide — purely by SOURCE — whether
  // a reload notice fires. Keyed by the same paths as pendingReload; cleared alongside it.
  private configProvenance = new Map<string, ChangeProvenance>();
  recordIncomingConfig(path: string, meta: FileMeta) {
    this.configProvenance.set(path, { author: meta.author, deviceId: meta.deviceId, deviceName: meta.deviceName });
  }
  // This device's identity for the source-of-change decision (account + stable UUID).
  private selfIdentity(): SelfIdentity { return { user: this.settings.username, deviceId: this.deviceId() }; }
  // The provenance of the first change among `paths` whose SOURCE should notify (per the notify mode), or
  // null if every change was your own (→ stay silent / log). Drives the actionable "<who> changed …" notice.
  // A path with no recorded provenance is treated as unknown-author → notify (conservative).
  private notifiableConfigSource(paths: string[]): ChangeProvenance | null {
    const self = this.selfIdentity();
    const mode = this.settings.configChangeNotify;
    for (const p of paths) {
      const prov = this.configProvenance.get(p) ?? {};
      if (shouldNotifyConfigChange(prov, self, mode)) return prov;
    }
    return null;
  }

  async flushConfigReload(): Promise<void> {
    if (this.pendingReload.size === 0) return;
    const paths = [...this.pendingReload];
    this.pendingReload.clear();

    // SECURITY (Round-6 SEC): config that arrives via SYNC can carry UNTRUSTED, executable content.
    // A share peer — OR the owner of a vault shared with you — can commit community-plugin CODE
    // (.obsidian/plugins/<id>/main.js) or theme/snippet CSS (exfil/phishing via Obsidian's un-CSP'd
    // renderer). The base rule stays: surface a reload notice; the user applies changes explicitly.
    // NARROW EXCEPTION (owner-accepted, scoped): on a PROVABLY-PRIVATE vault — OUR OWN vault with NO
    // readWrite grant/link to anyone (refreshVaultPrivacy, fail-safe) — sync-delivered plugin code is OUR
    // OWN, so a newly-arrived plugin is hot-loaded live (applyPluginCodeChange) to remove the restart
    // friction. Any shared / shareable vault (a peer could push code) keeps the restart trust-barrier, as
    // does an update to an already-running plugin; CSS is handled separately below (Obsidian DOES hot-reload
    // an enabled snippet/theme, so it gets a trust warning on a shared vault, not the restart barrier). Non-code, non-CSS
    // config (e.g. a plugin's data.json) is already on disk and read on next load.
    // Partition the batch by surface so each notice's SOURCE is looked up over ONLY its own paths — a mixed
    // flush (your plugin edit + a peer's CSS) must never attribute one surface's change to the other's author
    // (crit finding 2). pluginPaths drive the code notice; cssPaths the CSS notice; corePaths the core notice.
    const cssPaths = paths.filter((p) => /(^|\/)appearance\.json$/.test(p) || p.includes("/themes/") || p.includes("/snippets/"));
    const pluginPaths = paths.filter((p) => { const id = pluginIdOf(p); return !!id && id !== this.selfFolderId(); });
    const corePaths = paths.filter((p) => /(app|core-plugins|community-plugins|hotkeys)\.json$/.test(p));
    const pluginIds = new Set<string>(pluginPaths.map((p) => pluginIdOf(p)).filter((id): id is string => !!id));

    // SOURCE-DRIVEN notices (D-provenance): a reload notice fires ONLY when the change came from a source
    // that should notify (another person, or — in userDevice mode — another of your devices), NEVER based on
    // whether the vault is shared. A change you made yourself is silent (logged). The wording names WHO.
    if (pluginIds.size > 0) {
      await this.applyPluginCodeChange(pluginIds, pluginPaths);
    } else if (cssPaths.length) {
      // Synced theme/snippet CSS is executable-adjacent — Obsidian hot-reloads an ENABLED snippet/theme LIVE,
      // and CSS in the un-CSP'd renderer can hide/spoof content or exfil via `background:url(...)`. So when a
      // DIFFERENT source changed it, warn to review; your own CSS change is silent.
      const src = this.notifiableConfigSource(cssPaths);
      if (src) new Notice(`SelfSync: ${changeSourceLabel(src, this.selfIdentity())} changed your synced theme/snippet CSS — Obsidian may apply it LIVE. Review it (Settings → Appearance) and remove anything from a source you don't trust.`, 15000);
      else this.log(`applied your synced theme/snippet CSS (${cssPaths.length} file(s))`);
    } else if (corePaths.length) {
      const src = this.notifiableConfigSource(corePaths);
      if (src) new Notice(`SelfSync: ${changeSourceLabel(src, this.selfIdentity())} changed synced core settings — fully close and reopen Obsidian to apply them.`);
      else this.log(`applied synced core settings (${corePaths.length} file(s))`);
    } else {
      this.log(`applied synced config (${paths.length} file(s))`);
    }
    // Consume ALL provenance recorded this pass — not just the flushed paths — so a race-aborted pull's
    // recorded-but-unwritten entry can't leak or later misattribute a same-path write (crit finding 5).
    this.configProvenance.clear();
  }

  // issueDeletionProvenanceUnnotified: after a pass, fire ONE source-of-change notice if a PEER removed synced
  // config/plugin files (the delete analogue of flushConfigReload). Silent for your OWN deletions. A removal
  // may need a restart to fully reflect (a deleted plugin folder / snippet), so the notice says so.
  flushConfigDeletions(): void {
    if (this.pendingConfigDelete.size === 0) return;
    const entries = [...this.pendingConfigDelete]; this.pendingConfigDelete.clear();
    const self = this.selfIdentity(); const mode = this.settings.configChangeNotify;
    const notifying = entries.filter(([, prov]) => shouldNotifyConfigChange(prov, self, mode)); // drop your OWN removals
    if (!notifying.length) { this.log(`applied ${entries.length} synced config deletion(s)`); return; } // all your own → silent
    // Count per SOURCE — a single pass can mix sources (two peers, or a peer + your own device). ONE notice
    // covering ALL notifying sources: attributing the whole batch to one name would mis-count, but dropping the
    // others entirely under-reports (data-safety critique LOW-1). Restart hint if ANY removal was a plugin/snippet/theme.
    const bySource = new Map<string, number>();
    for (const [, prov] of notifying) { const l = changeSourceLabel(prov, self); bySource.set(l, (bySource.get(l) ?? 0) + 1); }
    const total = notifying.length;
    const needsRestart = notifying.some(([p]) => p.includes("/plugins/") || p.includes("/snippets/") || p.includes("/themes/"));
    const restart = needsRestart ? " — restart Obsidian if a plugin or snippet doesn't fully clear" : "";
    const msg = bySource.size === 1
      ? `${[...bySource.keys()][0]} removed ${total} synced config file${total === 1 ? "" : "s"}`
      : `${total} synced config files removed by ${[...bySource].map(([l, n]) => `${l} (${n})`).join(", ")}`;
    new Notice(`SelfSync: ${msg}${restart}.`);
  }

  // A synced change to community-plugin CODE. TWO ORTHOGONAL concerns:
  //  1. SECURITY (auto-execution): on a PROVABLY-PRIVATE vault (own + unshared — refreshVaultPrivacy) a
  //     NEWLY-ARRIVED plugin is our OWN code, hot-loaded LIVE (loadManifests + enablePlugin, no restart).
  //     Any shared/shareable vault, an UPDATE to a RUNNING plugin, a hot-load failure, or a missing API keeps
  //     the R14 restart trust-barrier. This gate is UNCHANGED — it governs whether we auto-run code, not
  //     whether we notify.
  //  2. NOTIFICATION (source-driven, D-provenance): the notice fires ONLY when the change's SOURCE should
  //     notify (another person, or another of your devices in userDevice mode) — never based on vault privacy.
  //     Your own change is silent (logged). `paths` carries the changed files so we can attribute the source.
  private async applyPluginCodeChange(ids: Set<string>, paths: string[]): Promise<void> {
    const pm = (this.app as unknown as { plugins?: { plugins?: Record<string, unknown>; loadManifests?: () => Promise<void>; enablePlugin?: (id: string) => Promise<unknown> } }).plugins;
    const isLoaded = (id: string) => !!pm?.plugins?.[id];
    const hotLoaded: string[] = [];
    const needRestart: string[] = [...ids].filter(isLoaded); // an update to a RUNNING plugin → reload needed to re-execute
    const newlyArrived = [...ids].filter((id) => !isLoaded(id));
    // SECURITY (fix ① 2026-08-01): re-derive the private-vault gate FRESH here, at the moment of decision.
    // `vaultIsPrivate` is a CACHED field (refreshed on connect + this device's own share mutations), and the
    // hot-load path must NOT ride a stale value — a stale `true` is an RCE bypass of the R14 restart barrier:
    // it can be left over from a previous (private) vault after a switch to a shared one, or predate an
    // out-of-band readWrite grant on this vault (the delta/poll path that reaches here never refreshed it).
    // Re-checking now — only when a plugin actually ARRIVED (rare) — makes the gate current on EVERY entry
    // path; a shared or now-shareable vault re-derives `false` (fail-safe) and keeps the restart barrier.
    if (newlyArrived.length && pm?.loadManifests && pm?.enablePlugin) await this.refreshVaultPrivacy();
    // Panel ID8 (2026-09-11): the vault being private NOW is not the same as WHO WROTE the code — a peer's main.js
    // pushed under a since-revoked read-write grant passes a privacy check taken after the revocation. Hot-load only
    // code whose recorded main.js committer is THIS account (the autopilot's own rule); an unknown author is
    // accepted only in a provably private vault. Everything else keeps the restart barrier.
    const hotLoadable = this.vaultIsPrivate
      ? newlyArrived.filter((id) => { const author = this.serverPluginAuthors.get(id); return this.isOwnAccount(author) || (!author && this.vaultIsPrivate); })
      : [];
    needRestart.push(...newlyArrived.filter((id) => !hotLoadable.includes(id))); // gated (shared/untrusted vault, foreign author) or no API → the restart trust-barrier stays
    if (hotLoadable.length && pm?.loadManifests && pm?.enablePlugin) {
      try {
        await pm.loadManifests(); // register the newly-arrived manifest(s) so enablePlugin can find them
        for (const id of hotLoadable) {
          try { await pm.enablePlugin(id); hotLoaded.push(id); }
          catch (e) { this.log(`hot-load of '${id}' failed (${e instanceof Error ? e.message : e}) — restart to activate`); needRestart.push(id); }
        }
      } catch { needRestart.push(...hotLoadable); }
    } else if (hotLoadable.length) {
      needRestart.push(...hotLoadable); // no host API for live enable → restart
    }
    const src = this.notifiableConfigSource(paths); // null ⇒ your own change ⇒ stay silent (log only)
    const who = src ? changeSourceLabel(src, this.selfIdentity()) : "";
    if (hotLoaded.length) {
      this.settingsRefresh?.("config", "plugins hot-loaded");
      if (src) new Notice(`SelfSync: ${who} added ${hotLoaded.length} synced plugin(s) — now active here, no restart needed.`);
      else this.log(`activated ${hotLoaded.length} synced plugin(s) — no restart needed`);
    }
    if (needRestart.length) {
      const names = [...new Set(needRestart)].sort().join(", ");
      // Actionable + source-named when it wasn't you; a plain log line when it was your own change.
      if (src) new Notice(`SelfSync: ${who} changed community-plugin CODE — ${names}. It is executable code, NOT active until you fully close and reopen Obsidian; do so only if you trust the source.`, 15000);
      else this.log(`synced plugin code updated (${names}) — fully close and reopen Obsidian to load it`);
    }
  }

  // The status light is a pure function of the FSM phase (see syncstate.ts). It drives
  // the one platform indicator, any opt-in editor indicators, and (if the settings tab is
  // open) its live status card — all from a single source of truth, never diverging.
  // "12 pending" while a reconcile pass has files left to transfer, else "" — appended to "Syncing…".
  syncProgressText(): string {
    return this.syncPending > 0 ? `${this.syncPending} pending` : "";
  }
  // User-facing status = a PURE projection of the FSM Phase (+ the pending count / realtime / read-only
  // facts). It reads NO persisted setting and NO loose flag: a vault switch and a mobile resume are
  // TRANSIENTS that show as the normal connecting/syncing/idle projection — so the card can NEVER latch a
  // stale label (the "Switching vault… applying your choice" that stuck on a persisted pendingSwitch even
  // while fully synced — field bug 2026-08-02). The dot COLOUR comes from syncstate.light(phase); this maps
  // the SAME phase to the card's label+detail, so the two never diverge.
  statusDisplay(phase: Phase): { label: string; detail: string } {
    switch (phase) {
      // A shown "syncing" always has real transfer work (effectivePhase collapses a 0-pending check to
      // idle), so the detail is the pending count — never "checking for changes" (a transition, not a state).
      // A claim-raised syncing (no bulk transfer) names WHICH edits hold the light and for how long, so a
      // latch can be attributed from the tooltip or the settings card instead of inferred (st006/us009).
      case "syncing":    return { label: "Syncing…", detail: this.syncPending > 0 ? `${this.syncPending} pending` : this.unsyncedEditDetail() };
      case "idle":       return this.settings.vaultReadOnly
        // Read-only vault: Obsidian still lets you EDIT, but those edits never upload — so a plain green
        // "Fully synced" is a mode error (it implies your changes are safe on the server). Say so.
        ? { label: "Synced (read-only)", detail: "your edits stay on this device" }
        : { label: this.realtimeConnected ? "Fully synced" : "Synced (polling)", detail: "" };
      case "connecting": return { label: "Connecting…", detail: this.connectStage || "" }; // the live sub-phase (signing in / checking the server / fetching changes / scanning / reconciling)
      // A down link, decomposed by the connection FSM. `retrying` = transient backoff; `lockedOut` / `blocked`
      // carry their SPECIFIC reason (429 wait, or sign-in rejected / version mismatch / vault gone …) from
      // the LinkState — no more one-size "offline".
      case "retrying":   return { label: "Reconnecting…", detail: "" };
      case "lockedOut":  return { label: linkPhase(this.engine.linkState()).detail, detail: "" };
      case "blocked":    return { label: linkPhase(this.engine.linkState()).detail, detail: "" };
      case "off":        return { label: "Not connected", detail: "" };
    }
  }
  // BUSY STATE (owner, 2026-09-07: "this state should be tracked and indicated somewhere... grey out some options
  // until actually ready, along with an indication as to why"). A PURE PROJECTION of the engine phase + the live
  // connect stage - never a stored flag. Deliberately the RAW engine phase: a `syncing` check pass with nothing
  // to transfer collapses to idle for the LIGHT (a transition, not a state) but is very much a state for a
  // modal about to read files - its reads queue behind the pass's own. Surfaces show it via busygate.ts.
  busyState(): { busy: boolean; label: string; reason: string } {
    const p = this.engine.phase();
    // `label` is what a gated button WEARS while busy (show, don't tell); `reason` rides its tooltip.
    if (p === "connecting") return { busy: true, label: "Analyzing files…", reason: `SelfSync is connecting${this.connectStage ? ` — ${this.connectStage}` : ""}` };
    if (p === "syncing") return this.pendingWork() > 0
      ? { busy: true, label: "Syncing…", reason: this.syncPending > 0 ? `SelfSync is syncing — ${this.syncPending} pending` : "SelfSync is syncing your latest edit" }
      : { busy: true, label: "Analyzing files…", reason: "SelfSync is checking your files for changes" };
    return { busy: false, label: "", reason: "" };
  }
  private busyListeners = new Set<() => void>();
  /** Subscribe to busy-state changes (fires on every status repaint + connect stage); returns the unsubscribe. */
  onBusyChange(fn: () => void): () => void { this.busyListeners.add(fn); return () => { this.busyListeners.delete(fn); }; }
  private notifyBusy(): void { for (const fn of this.busyListeners) { try { fn(); } catch { /* a listener never breaks the status path */ } } }
  // The status light's SHOWABLE phase: a `syncing` reconcile with nothing queued to transfer (syncPending
  // <= 0) is a CHECK, not a state — so it collapses to `idle` and never paints "Syncing…". Only a genuine
  // transfer (syncPending > 0) is a real syncing phase; the debounce below then also suppresses a sub-second
  // one. Together these kill the "Fully synced" ⇄ "Syncing… checking for changes" flitter (issueStatusLightFlicker).
  private effectiveLightPhase(): Phase {
    // Local single-path work counts as pending: it IS a transfer in flight, so `syncing` is the honest
    // phase. The "N pending" DETAIL still comes from syncPending alone — a one-file save says "Syncing…",
    // not "1 pending".
    const primary = this.displayPhase();
    // R4-F1: fold composed-vault mount health into the ONE status light. Only ESCALATE a RESTING primary
    // (idle/off) so a silently offline/failed mount isn't hidden behind green "Fully synced"; a real primary
    // problem (syncing/connecting/retrying/blocked) already shows + dominates, and the mount note still rides
    // the tooltip via paintLight. A mount problem maps to the same attention visual the primary uses.
    // R4-F1 + critique F4: escalate over a resting primary AND over `syncing`. A down mount is an ATTENTION
    // state and syncing is not, so letting a one-file save outrank it made the red alert-triangle flash to
    // the yellow spinner and back on every autosave — motion-as-state, the habituation trap recorded HIGH in
    // issueStatusIndicatorMisleads. A real primary PROBLEM (connecting/retrying/blocked) still dominates.
    if (primary === "idle" || primary === "off" || primary === "syncing") {
      const ms = this.mountStatusSummary();
      if (ms?.health === "error") return "blocked";
      if (ms) return "retrying"; // offline / diverged → attention
    }
    return primary;
  }
  // The folded phase the LIGHT shows (primary + mount health) — exposed so the settings Status hero paints the
  // SAME phase as the ribbon, instead of a primary-only phase that hides a down mount (R10-F1).
  lightPhase(): Phase { return this.effectiveLightPhase(); }
  // Coalesced settings re-render for MOUNT state changes (R10-F2): a mount pass fires onEvent several times;
  // debounce so the per-mount rows refresh live without a re-render per event (scroll is preserved by display).
  private mountUiTimer?: number;
  private bumpMountUi(): void {
    if (this.mountUiTimer !== undefined || !this.settingsRefresh) return;
    this.mountUiTimer = window.setTimeout(() => { this.mountUiTimer = undefined; this.settingsRefresh?.("mounts", "mount state changed"); }, 400);
  }
  // `failed` = the pass threw (a dropped socket, an expired token). Decrement, but do NOT repaint: the
  // error is already on its way to failWith / withSyncRelogin, and repainting here painted a green "Fully
  // synced" in the gap — across a real await on the silent-relogin path (critique F6).
  // A keystroke in the editor. `file` is the note being edited; an out-of-scope path is ignored.
  // A LOCALLY-ORIGINATED change to this path: a vault modify/create/delete/rename, a config-file write, or
  // a keystroke. Records the unsynced-edit fact for any path that will actually sync. Called from every
  // local producer, not just the editor: the owner's rule is that a surface is honest or silent, never
  // inaccurate (st001/us001), so a green "Fully synced" must not span the pre-flight of a config write or
  // a rename either. Remote-driven passes are NOT marked — nothing local is outstanding for them.
  private noteLocalChange(path: string, onDisk = true): void {
    if (!this.inPrimaryScope(path)) { this.fileLog?.trace(`local change ignored (out of scope): ${path}`); return; }
    if (isExcluded(path, this.settings.excludedFolders ?? [])) { this.fileLog?.trace(`local change ignored (excluded folder): ${path}`); return; }
    this.fileLog?.trace(`local change ${onDisk ? "on disk" : "in editor"}: ${path}`);
    const id = identityKey(path, this.pathFs()); // same key whichever spelling the settle later uses (issue005)
    const prev = this.unsyncedEdits.get(id);
    // A disk event UPGRADES a buffer-only claim: the edit is now a file, so it stops being expirable.
    // A fresh timestamp is a fresh claim: the stale warn (see unsyncedEditCount) may fire again for it.
    this.unsyncedEdits.set(id, { at: Date.now(), onDisk: onDisk || !!prev?.onDisk, path });
    if (!onDisk) this.armUnsyncedPrompt(); // buffer-only claims need a nudge to be re-read and aged out
    else this.armStaleClaimPrompt();       // disk claims need one too, or an idle window never logs a stale holder
    // Repaint only when this claim can CHANGE what is shown - i.e. it is the first one. This runs on every
    // keystroke (editor-change), and once the indicator is already showing the claim, re-deriving and
    // re-painting the same state per character is pure cost on the host's main thread. The timestamp above
    // still advances, so the quiet window tracks the LAST keystroke.
    if (!prev) this.renderLight();
  }
  // A buffer-only claim expires on READ, and nothing reads while the app sits idle — so prompt one repaint
  // when the window is up. The timer is only a PROMPT: read-time expiry still governs, so a suspended
  // timer (mobile) delays the repaint without ever leaving a false state standing once anything happens.
  private armUnsyncedPrompt(): void {
    if (this.unsyncedPrompt !== undefined || this.unloading) return;
    this.unsyncedPrompt = window.setTimeout(() => { this.unsyncedPrompt = undefined; this.renderLight(); }, UNSYNCED_EDIT_MAX_MS + 250);
  }
  // The disk-claim twin: a repaint re-reads the claims (unsyncedEditCount), which is where a claim past
  // CLAIM_STALE_WARN_MS gets its one warn line. Re-arms while any disk claim is still open, so a claim that
  // outlives one window is still named when it crosses the bound. Same prompt-not-authority rule as above.
  private armStaleClaimPrompt(): void {
    if (this.staleClaimPrompt !== undefined || this.unloading) return;
    this.staleClaimPrompt = window.setTimeout(() => {
      this.staleClaimPrompt = undefined;
      this.trySettleStandingClaims();
      this.renderLight();
      for (const e of this.unsyncedEdits.values()) if (e.onDisk) { this.armStaleClaimPrompt(); break; }
    }, CLAIM_STALE_WARN_MS + 250);
  }
  // issue008: a path event raised while the link was down is dropped by the engine, so its claim stands with no
  // pass coming for it. Once the engine is connected and idle, enqueue ONE path event per standing claim. The
  // pass compares the path with the server and settles the claim, so it is idempotent on an unchanged file.
  private trySettleStandingClaims(): void {
    if (this.engine.getState() !== "idle") return; // a try now would be dropped, or is already covered by the pass
    const now = Date.now();
    for (const e of this.unsyncedEdits.values()) {
      if (!e.onDisk || !e.path || e.triedAt !== undefined || now - e.at < CLAIM_STALE_WARN_MS) continue;
      e.triedAt = now;
      this.fileLog?.debug(`settle try for ${e.path}: unsynced for ${Math.round((now - e.at) / 1000)}s`);
      this.engine.enqueue({ kind: "path", path: e.path, size: this.localSizeOf(e.path) });
    }
  }
  // The detail behind a claim-raised "Syncing…": how many edits the server has not seen, the oldest first
  // with its age, at most three named. Empty when nothing is claimed (silent, not inaccurate).
  private unsyncedEditDetail(): string {
    const n = this.unsyncedEditCount();
    if (n === 0) return "";
    const now = Date.now();
    const oldest = [...this.unsyncedEdits.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 3)
      .map(([key, e]) => `${e.path ?? key} (${Math.max(0, Math.round((now - e.at) / 1000))}s)`);
    return `${n} unsynced edit${n === 1 ? "" : "s"}: ${oldest.join(", ")}${n > 3 ? ", …" : ""}`;
  }
  private noteEditorEdit(file?: { path: string } | null): void {
    // inPrimaryScope mirrors the reconcile deps' `accepts`, which deliberately does NOT test excludedFolders
    // (the scan applies that separately, and narrowing `accepts` would change base/deletion semantics). The
    // listener needs the stricter question — "will this path ever sync?" — so it tests exclusion too.
    if (!file?.path) return;
    this.noteLocalChange(file.path, false); // a keystroke is a BUFFER claim until Obsidian writes the file
  }
  // The reconcile pass for this path finished (transfer, no-op, or refusal alike): the server has now seen
  // this path's current content, so the edit is no longer unsynced. Fact-driven, not a guess at timing.
  private notePathSettled(path: string): void {
    if (this.unsyncedEdits.delete(identityKey(path, this.pathFs()))) this.renderLight();
  }
  // Every claim recorded BEFORE this cutoff has now been compared with the server by a whole-vault pass.
  // Claims made DURING the pass are kept: the scan may have listed the file before that edit landed.
  private settleUnsyncedBefore(cutoff: number): void {
    let cleared = false;
    for (const [path, e] of this.unsyncedEdits) if (e.at <= cutoff) { this.unsyncedEdits.delete(path); cleared = true; }
    if (cleared) this.renderLight();
  }
  private notePathWork(busy: boolean, failed = false): void {
    this.fileLog?.debug(`path work ${busy ? "start" : failed ? "FAILED" : "done"} (inFlight=${this.localWork})`);
    this.localWork = Math.max(0, this.localWork + (busy ? 1 : -1));
    if (!failed) this.renderLight();
  }
  // The render ENTRY POINT (all callers route here): feed the effective phase into the debounced display
  // FSM. `_p` is accepted for the legacy callers that pass engine.phase() but is ignored — the FSM +
  // effectiveLightPhase are the single source of what's shown.
  private renderLight(_p?: Phase) { this.dispatchLight({ kind: "phase", phase: this.effectiveLightPhase() }); }
  // Drive the display FSM (statuslight.ts) and apply its debounce-timer effects, then paint whatever it
  // says is currently shown. Entering `syncing` arms the timer (keeps the steady state visible); the timer
  // emits `settle`, which commits to `syncing` only if it's still pending — so a transient never paints.
  private dispatchLight(e: LightEvent): void {
    // WALL-CLOCK first: the hold is released by elapsed TIME, with the timer as a mere prompt. Obsidian
    // mobile pauses window.setTimeout while backgrounded (the same mechanism documented for the backoff
    // timer in onResume), and under the inverted FSM a paused timer is fail-UNSAFE: `held` gates every
    // resting repaint, so the light latched on "Syncing…" over a fully-synced vault until the suspended
    // timer eventually fired (critique F1, HIGH). Checking the clock on the next dispatch cannot latch.
    if (e.kind === "phase" && this.lightDisplay.held && Date.now() - this.heldSince >= SYNCING_MIN_SHOW_MS) {
      this.applyLightAction(nextLightDisplay(this.lightDisplay, { kind: "settle" }));
    }
    this.applyLightAction(nextLightDisplay(this.lightDisplay, e));
  }
  private applyLightAction(act: ReturnType<typeof nextLightDisplay>): void {
    this.lightDisplay = act.state;
    if (act.disarm && this.lightTimer !== undefined) { window.clearTimeout(this.lightTimer); this.lightTimer = undefined; }
    if (act.arm) {
      this.heldSince = Date.now();
      this.lightTimer = window.setTimeout(() => { this.lightTimer = undefined; this.dispatchLight({ kind: "settle" }); }, SYNCING_MIN_SHOW_MS);
    }
    this.paintLight(this.lightDisplay.shown);
    // The busy gate is keyed on the RAW engine phase, which is not in paintLight's dedupe key, so a
    // deduped repaint used to swallow the notification and leave a gated button stale (critique F4).
    this.notifyBusy();
  }
  private paintLight(phase: Phase) {
    const spec = light(phase, "", this.realtimeConnected); // COLOUR source
    const disp = this.statusDisplay(phase);
    const base = disp.detail ? `${disp.label} ${disp.detail}` : disp.label;
    // R4-F1: surface a composed-vault mount PROBLEM in the tooltip (always), so a failed/offline mount is
    // discoverable even when the light's short label reflects the primary.
    const ms = this.mountStatusSummary();
    const tip = ms ? `${base} · ${ms.health === "error" ? "a mount failed" : ms.health === "offline" ? "a mount is offline" : "a mount needs review"} (${ms.reason})` : base;
    // Vary the GLYPH with state too, so it isn't conveyed by color alone (colorblind users). idle is a
    // RESTING state → a STEADY glyph (a lock for read-only, else a check), NEVER the spinner — a healthy
    // polling device must not sit at a permanent spinner (that state-vs-motion collision trains alarm
    // habituation). The spinner (refresh-cw) is reserved for the ACTIVE states (connecting / syncing).
    const glyph = phase === "idle" ? (this.settings.vaultReadOnly ? "lock" : "check")
      : (phase === "retrying" || phase === "blocked" || phase === "lockedOut") ? "alert-triangle" // a down link (any reason)
      : phase === "off" ? "circle-slash"
      : "refresh-cw"; // connecting / syncing = active
    // Repaint-dedupe: if the computed light is identical to what's already on screen, don't touch the DOM.
    // Kills any residual flash from repeated identical renders (e.g. idle re-rendered on every poll settle).
    const key = `${phase}|${spec.color}|${spec.label}|${tip}|${glyph}`;
    if (key === this.lastLightKey) return;
    this.fileLog?.trace(`paint ${phase} (${spec.label}: ${tip})`);
    this.lastLightKey = key;
    if (this.statusEl) {
      this.statusEl.empty();
      // The status bar shows the SAME state glyph the ribbon/editor surfaces use, tinted with the state
      // colour — not a bare 12px dot. A small tinted dot read as grey at status-bar size (green was not
      // recognisable as green, field report 2026-09-15), and colour was the ONLY channel here while the
      // ribbon already varied its glyph. A sized lucide icon is legible AND redundantly encodes the state.
      const icon = this.statusEl.createSpan({ cls: "selfsync-statusbar-icon" });
      icon.style.color = spec.color; // SVG uses currentColor -> tints the glyph
      setIcon(icon, glyph);
      this.statusEl.createSpan({ text: spec.label });
      this.statusEl.setAttribute("aria-label", `SelfSync — ${tip}`);
    }
    if (this.ribbonEl) {
      this.ribbonEl.style.color = spec.color; // SVG uses currentColor -> tints the icon
      setIcon(this.ribbonEl, glyph);
      this.ribbonEl.setAttribute("aria-label", `SelfSync — ${tip}`);
    }
    for (const el of this.editorActionEls) {
      if (!el.isConnected) { this.editorActionEls.delete(el); continue; } // view closed — prune
      el.style.color = spec.color;
      setIcon(el, glyph);
      el.setAttribute("aria-label", `SelfSync — ${tip}`);
    }
    this.statusListener?.(); // refresh the settings status card if it's on screen
    this.notifyBusy();       // and any open modal gated on the busy state
  }

  // Opt-in in-editor indicator: a state-tinted action button on the active markdown view.
  // Off by default; added lazily per view and pruned automatically when views close.
  applyEditorStatus() {
    // Opt-in on both platforms (off by default — screen space is at a premium on mobile).
    // When on, an icon shows in the open note's header; on mobile that's the way to get a
    // visible indicator, since the ribbon icon sits in the left sidebar drawer.
    if (!this.settings.editorStatus) return;
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || this.editorViews.has(view)) { this.renderLight(this.engine.phase()); return; }
    this.editorViews.add(view);
    this.editorActionEls.add(view.addAction("refresh-cw", "SelfSync sync status", () => this.showLog()));
    // The new element starts on the literal `refresh-cw` spinner, untinted. paintLight's repaint-dedupe
    // would skip it when the phase has not changed, leaving a permanent fake "syncing" spinner on a synced
    // vault (critique F5) — so invalidate the key to force one real paint.
    this.lastLightKey = "";
    this.renderLight(this.engine.phase());
  }
  setEditorStatus(on: boolean) {
    this.settings.editorStatus = on;
    void this.saveSettings();
    if (on) { this.applyEditorStatus(); return; }
    for (const el of this.editorActionEls) el.remove();
    this.editorActionEls.clear();
    this.editorViews = new WeakSet();
  }
  // The status card + every statusText consumer use the SAME collapsed projection as the ribbon light, so a
  // resting 0-pending reconcile never "hangs on syncing" on the card while the light shows idle (regression).
  // The ONE pending scalar every surface projects from: bulk-pass files still to transfer PLUS single-path
  // local work. When the light counted localWork and statusText did not, the settings hero painted a YELLOW
  // dot beside the words "Fully synced" (critique F1) — the card-vs-light dual truth this comment block
  // exists to forbid. One accessor, so a future consumer cannot re-introduce the split.
  private pendingWork(): number { return this.syncPending + this.localWork; }
  // Live count of unsynced edits, pruning any that went stale (see unsyncedEdits).
  private unsyncedEditCount(): number {
    if (this.unsyncedEdits.size === 0) return 0;
    const cutoff = Date.now() - UNSYNCED_EDIT_MAX_MS;
    // Only a BUFFER-only claim ages out (typed, then undone or never written — there may be no file to
    // sync). A claim the filesystem confirmed stands until a pass settles it or a full scan visits it:
    // dropping it on a clock would put the light back to green over a change that really is unsynced.
    for (const [path, e] of this.unsyncedEdits) if (!e.onDisk && e.at < cutoff) this.unsyncedEdits.delete(path);
    // A disk claim that outlives the second bound is named ONCE in the log (warn, so an info-level log carries
    // it). The second bound runs from the settle try when there was one. The claim is not cleared: the server
    // still has not seen it. The line is what the next latch report cites.
    const now = Date.now();
    for (const [key, e] of this.unsyncedEdits) {
      const survived = e.triedAt !== undefined ? now - e.triedAt > CLAIM_STALE_WARN_MS : now - e.at > 2 * CLAIM_STALE_WARN_MS;
      if (e.onDisk && !e.warned && survived) {
        e.warned = true;
        this.fileLog?.warn(`unsynced edit on ${e.path ?? key} has waited ${Math.round((Date.now() - e.at) / 1000)}s with no pass settling it - the status light is yellow for this path (a latch if nothing is in flight)`);
      }
    }
    return this.unsyncedEdits.size;
  }
  // The ONE display projection: the engine's phase collapsed by real pending work, then raised to `syncing`
  // when an in-scope edit is known not to be on the server yet. Only a RESTING primary is raised - a down
  // link or a connect in progress is the more important truth and stays.
  private displayPhase(): Phase {
    const p = effectivePhase(this.engine.phase(), this.pendingWork());
    return p === "idle" && this.unsyncedEditCount() > 0 ? "syncing" : p;
  }
  // What the SURFACES show. The light paints lightDisplay.shown (the held/deferred display state); the
  // settings card used to recompute displayPhase() live, so during a minimum-show hold the card said
  // "Fully synced" while the status bar and editor glyph said "Syncing…" (owner report 2026-09-16). One
  // displayed state, every surface — the card, the status bar, the ribbon and the editor icon cannot
  // disagree, because there is only one value to render.
  statusText() { return this.lightDisplay.shown; }

  // Applying a config-sync change (master/category/per-plugin toggle) must take effect NOW — otherwise
  // the switch looks inert for up to a poll tick (CONFIG_SCAN_INTERVAL_MS is a 30 s floor; the idle poll is 60 s), which is exactly the "I flipped
  // it and nothing happened" complaint. Persist, then (if connected) force a CONFIG scan on the next
  // reconcile and kick one immediately, so a newly-enabled category/plugin syncs right away (and a
  // newly-disabled one stops being pushed). If not connected, it applies on the next connect.
  async applyConfigSyncChange(): Promise<void> {
    await this.saveSettings();
    if (!this.api) return;
    this.lastConfigScanAt = 0; // force the config-only re-hash on the coming reconcile (doReconcileAll)
    this.engine.enqueue({ kind: "remote" });
  }

  // ---- reconcile deps ----
  // The name used when the Device name field is left blank. Prefer a friendly label over
  // navigator.platform (which is "Linux aarch64" on Android → the useless "Linuxaarch64").
  // Shown as muted placeholder text in settings so the user sees what will be used.
  private uaChModel: string | null = null; // device model from UA Client Hints (Android), resolved async at startup

  // Resolve the Android device model via UA Client Hints — the canonical way that survives UA
  // reduction (returns "Pixel 9" even when the UA string is frozen to "K"). Chromium/WebView only;
  // unsupported on iOS/WebKit (feature-detected). Cached; refreshes the settings placeholder on land.
  private async resolveUaChModel(): Promise<void> {
    try {
      const uaData = (navigator as unknown as { userAgentData?: { getHighEntropyValues?: (h: string[]) => Promise<{ model?: string }> } }).userAgentData;
      if (!uaData?.getHighEntropyValues) return;
      const hi = await uaData.getHighEntropyValues(["model"]);
      const m = usableModel(hi?.model);
      if (m) { this.uaChModel = m; this.statusListener?.(); } // refresh so the muted device-name placeholder updates
    } catch { /* not supported / rejected — the UA-string + platform fallbacks cover it */ }
  }

  autoDeviceName(): string {
    if (this.uaChModel) return this.uaChModel; // UA Client Hints model — best on Android, survives UA reduction
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    const android = androidModelFromUA(ua); // e.g. "Pixel 9" from the UA string (WebView isn't UA-reduced); null on desktop or a frozen "K"
    if (android) return android;
    if (Platform.isIosApp) return Platform.isPhone ? "iPhone" : "iPad";
    if (Platform.isAndroidApp) return "Android";
    if (Platform.isMacOS) return "Mac";
    if (Platform.isWin) return "Windows";
    if (Platform.isLinux) return "Linux";
    const plat = (navigator as unknown as { platform?: string }).platform ?? "";
    return platformDisplayName(plat) || "device"; // strip arch tokens — never surface "Linux aarch64"
  }
  private deviceLabel(): string {
    return this.settings.deviceName || this.autoDeviceName();
  }
  // A STABLE per-device UUID — the unforgeable identity for change provenance ("did ANOTHER device write
  // this?"). Persisted per-device (settings never sync) and INDEPENDENT of deviceLabel: renaming a device
  // can't change its id, so a rename can never impersonate another device to dodge a peer-change notification
  // (the property the owner asked for). Minted at load (ensureDeviceId, awaited-persisted) so it's durable
  // before any commit stamps it; this getter is a safe fallback that also persists a first-use mint.
  deviceId(): string {
    if (!this.settings.deviceId) {
      this.settings.deviceId = randomUuid();
      void this.saveSettings();
    }
    return this.settings.deviceId;
  }
  // Mint + DURABLY persist the device UUID if absent — called on load BEFORE the first commit, so a crash
  // right after minting can't leave a device that re-mints a NEW id each session (which, in userDevice mode,
  // would make its own edits look like a different device forever — crit finding 4). Awaited, unlike the
  // lazy getter's fire-and-forget.
  private async ensureDeviceId(): Promise<void> {
    if (!this.settings.deviceId) { this.settings.deviceId = randomUuid(); await this.saveSettings(); }
  }
  // Per-device per-file sync cap in bytes, from settings.maxSyncMB (default 200). Clamped to a sane
  // floor so a bad/zero value can't silently skip everything.
  private maxSyncBytes(): number {
    const mb = this.settings.maxSyncMB;
    const wanted = Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_SETTINGS.maxSyncMB;
    // Panel H3 (2026-09-11): the single default (200 MB) applies to mobile too, where a file is buffered WHOLE in the
    // WebView (×FILE_CONCURRENCY) and chunked in a synchronous loop — a real OOM path. A hard ceiling the setting
    // cannot exceed on mobile; larger files are skipped + noticed there and still sync on desktop.
    return (Platform.isMobile ? Math.min(wanted, MOBILE_MAX_SYNC_MB) : wanted) * 1024 * 1024;
  }
  // The timestamp-ignore key patterns when the feature is on, else [] → no frontmatter masking (EOL/BOM
  // normalization in content identity stays on regardless). SelfSync never WRITES these keys.
  ignorePatterns(): string[] {
    return this.settings.ignoreTimestampChanges ? this.settings.ignoredTimestampKeys : [];
  }
  // The ignore patterns that apply to ONE path, using the SAME gating reconcile's ignorePatternsFor
  // uses (feature on, `.md`, not `.obsidian/` config — a `created:` in a config stays significant —
  // and not an excluded folder). Exists so the conflict UI can judge "did this file change?" by the
  // same content identity the sync engine does; comparing raw bytes there made a cosmetic rewrite
  // look like a real edit (issueStalePreviewFalsePositive).
  ignorePatternsForPath(path: string): readonly string[] {
    const pats = this.ignorePatterns();
    if (pats.length === 0) return [];
    if (!path.endsWith(".md") || path.startsWith(".obsidian/") || isExcluded(path, this.settings.excludedFolders ?? [])) return [];
    return pats;
  }
  // All vault folder paths, for the excluded-folders autocomplete.
  getAllFolders(): string[] {
    const v = this.app.vault as unknown as { getAllFolders?: () => { path: string }[] };
    if (typeof v.getAllFolders === "function") return v.getAllFolders().map((f) => f.path).filter((p) => !!p);
    return this.app.vault.getAllLoadedFiles().filter((f): f is TFolder => f instanceof TFolder).map((f) => f.path).filter((p) => !!p);
  }
  async setExcludedFolders(list: string[]): Promise<void> {
    this.settings.excludedFolders = [...new Set(list)].sort();
    await this.saveSettings();
    this.settingsRefresh?.("advanced", "excluded folders changed");
  }

  // Is this path in the PRIMARY vault's sync scope? The reconcile deps' `accepts` and the editor-edit
  // listener must agree exactly — an out-of-scope edit (an excluded folder, a mount subtree, another sync
  // tool's artefact, a config surface you did not opt into) is not pending sync and must not paint one.
  private scopeMemo?: { path: string; sig: string; in: boolean };
  private inPrimaryScope(p: string): boolean {
    // Typing asks the same question about the same path per keystroke. Memoize on the path plus the inputs
    // that can change the answer, so a save burst costs one evaluation rather than one per character.
    const sig = `${this.settings.configSync.enabled}|${this.settings.skipForeignArtefacts}|${(this.settings.excludedFolders ?? []).join(",")}|${this.settings.mounts?.length ?? 0}`;
    if (this.scopeMemo && this.scopeMemo.path === p && this.scopeMemo.sig === sig) return this.scopeMemo.in;
    const verdict = this.inPrimaryScopeUncached(p);
    this.scopeMemo = { path: p, sig, in: verdict };
    return verdict;
  }
  private inPrimaryScopeUncached(p: string): boolean {
    return !primaryExcludes(this.activeMounts(), p)
      && shouldSync(p, this.settings.configSync, this.selfFolderId())
      && !(this.settings.skipForeignArtefacts && isForeignArtefact(p)); // SR-47: another sync tool's artefacts are out of scope
  }
  private deps(): ReconcileDeps {
    return {
      api: this.api!, io: this.io, base: this.base, cache: this.cache, state: this.state,
      codec: this.codec, // E2EE (D0104): the one seam; PLAIN_CODEC on a plaintext vault
      device: this.deviceLabel(),
      ignorePatterns: this.ignorePatterns(),
      excludedFolders: this.settings.excludedFolders,
      // Live (size, mtime) for a single path — the scan-skip hint the cosmetic override stamps so a
      // timestamp/EOL-only note isn't re-hashed every pass. Notes only (getAbstractFileByPath).
      // INVARIANT (issueScanSkipHintNotPersisted): mtime here MUST come from the SAME source as list()'s
      // mtime (TFile.stat.mtime, main.ts list()) — now that the stamp is PERSISTED, a divergent source
      // (e.g. adapter.stat vs TFile.stat, different rounding) could make a reloaded stamp falsely match and
      // skip a changed file. Keep both on TFile.stat.mtime.
      statOf: (p) => { const f = this.app.vault.getAbstractFileByPath(p); return f instanceof TFile ? { size: f.stat.size, mtime: f.stat.mtime } : undefined; },
      readOnly: this.settings.vaultReadOnly,
      maxSyncBytes: this.maxSyncBytes(), // per-device cap (settings.maxSyncMB); mobile buffers in RAM, so raise with care
      // Same selective-sync gate the io uses: a filtered `.obsidian/` path is skipped in
      // reconcile too, so a device that opted out never records a base for it (no phantom delete).
      // Plus the D0039 mount BOUNDARY: a mount-point path is excluded from the primary scope (synced by its
      // own mount scope) — the load-bearing invariant that a mounted file never double-syncs to the primary.
      // Uses activeMounts() (the validated in-effect set) so exclusion and scope-building agree (N1).
      accepts: (p) => this.inPrimaryScope(p),
      // FlipGuard stays keyed by the RAW spelling, deliberately: its keys are shown to the user and released by
      // name (heldFlipPaths), and reconcile only ever hands it the canonical (base/server) spelling of a file.
      pushFlipHold: (p, h, bytes) => this.flipGuard.record(p, h, Date.now(), this.flipShape(p, bytes)).hold, // SR-47: never amplify a two-writer loop (exact OR timestamp-shape returns)
      onFlipHeld: (p) => this.noteFlipHeld(p),
      localSizeOf: (p) => this.localSizeOf(p), // O(1) size for the incremental (RS-3) size gate
      onReadOnly: (p) => this.log(`read-only shared vault: local change to '${p}' won't sync`),
      // A single-path transfer started / finished (reconcilePath brackets it, throw or not).
      // try/catch for the same reason notifyBusy has one: a fault in the settings card's render must not
      // convert the user's save into a dropped push plus an offline flap (critique F3).
      onPathWork: (busy, failed) => { try { this.notePathWork(busy, failed); } catch { /* the light never breaks the sync path */ } },
      onPathSettled: (path) => { try { this.notePathSettled(path); } catch { /* ditto */ } },
      onDecision: (path, action, effect) => this.fileLog?.trace(`decide ${path}: ${action} → ${effect}`),
      onProgress: (pending) => {
        if (pending === this.syncPending) return; // only refresh the UI when the count actually changes
        this.syncPending = Math.max(0, pending);
        if (this.syncPending > 0) this.engine.beginReconcile(); // real transfers in flight → escalate a connecting/idle state to "Syncing…"
        this.renderLight(this.engine.phase());
        this.statusListener?.(); // refresh the settings status row if open
      },
      // The conflict copy file IS the record (derived from the vault) — just log + refresh the count.
      onConflict: (p, c) => { this.log(`conflict on ${p} → kept your copy as ${c}`, true); this.settingsRefresh?.("conflicts", "new conflict copy"); this.statusListener?.(); },
      onConfigConflict: (p, reason) => this.recordConfigConflict(p, reason),
      onConfigResolved: (p) => this.clearConfigConflict(p),
      onRemoteConfig: (p, meta) => this.recordIncomingConfig(p, meta), // record who/which-device for the source-driven reload notice
      onRemoteConfigDelete: (p, prov) => this.recordIncomingConfigDelete(p, prov), // record who deleted a synced config file (issueDeletionProvenanceUnnotified)

      onFileError: (p, e) => this.log(e instanceof CommitRejectedError
        ? `couldn't sync '${p}': the server refused it — ${e.message} — not retried until the file changes`
        : `couldn't sync '${p}': ${e instanceof Error ? e.message : String(e)} — skipped it, other files continue`),
      rejectedPushes: this.rejectedPushes,
      onPushHeld: () => this.notePushHeld(),
      // Same-file rules for this device (pathFs). ONE source for reconcile and for the plugin's own key-spaces.
      caseInsensitivePaths: this.pathFs().caseInsensitive,
      normalizationInsensitivePaths: this.pathFs().normInsensitive,
      ambiguousPaths: this.ambiguousPaths,
      onPathAliased: (p, k) => this.notePathAliased(p, k),
      onDeclined: (paths) => this.noteDeclined(paths),
      onRemotePlugins: (plugins) => { this.setServerPlugins(plugins); void this.runPluginAutopilot().catch((e) => this.log(`plugin autopilot: ${e instanceof Error ? e.message : e}`)); }, // auto-sync own new plugins, gate peers
      onBaseChanged: () => this.schedulePersist(),
      alive: () => !this.unloading, // panel H2: a pass stops between items once this instance is unloaded
      onGuard: (p) => this.noteGuard(p),
      bulkDeleteStrategy: this.settings.bulkDeleteStrategy, // D0041: user-configurable incoming bulk-delete confirmation
      bulkDeleteThreshold: this.settings.bulkDeleteThreshold,
      retryBudget: this.pullRetries, // R18: bound re-download of a permanently-corrupt server file
      onPullExhausted: (p) => {
        if (this.pullExhaustedNotified.has(p)) return; // once per path per session
        this.pullExhaustedNotified.add(p);
        this.log(`'${p}' can't be downloaded — the server's copy failed its integrity check ${MAX_PULL_RETRIES} times (corrupt / bit-rotted). It needs a server reindex; other files keep syncing.`, true);
      },
      onSkip: (p, bytes) => {
        const cap = this.maxSyncBytes();
        const detail = `skipped '${p}' — ${Math.round(bytes / 1048576)} MB, over this device's ${Math.round(cap / 1048576)} MB sync limit (raise it in settings${this.io.appendWrite ? "" : "; larger files also sync on desktop"})`;
        // The LOG always records it (that is what the log is for). The TOAST is the user's call: a size skip
        // is a standing condition, not an event - on mobile, where the cap is lowest, the same file trips it
        // on every pass and every plugin reload, so an unconditional notice is a recurring interruption
        // about something the user already knows (owner report 2026-09-18). Default: never.
        const policy = this.settings.sizeSkipNotice ?? "never";
        const first = !this.skipNotified.has(p);
        this.skipNotified.add(p);
        this.log(detail, policy === "always" || (policy === "once" && first));
      },
    };
  }

  // ---- connection lifecycle: public entry + engine effects ----
  // Public entry (commands / settings / switch-vault): just enqueue a connect. The engine
  // serializes it against any in-flight reconcile and dedups concurrent requests — no `connecting`
  // flag needed (that state now lives in the machine).
  async reconnect() { this.engine.enqueue({ kind: "connect" }); }

  // True when the last connect failed because the vault is GONE server-side (a 404 — deleted or
  // renamed). Drives the "Re-create this vault from this device" prompt in settings (D0021).
  private vaultGone = false;
  isVaultGone(): boolean { return this.blockReason() === FailureKind.VaultGone; }
  /** The block reason of the primary link, or null when not blocked (the card picks its E2EE action from it, D0105). */
  blockReason(): BlockReason | null { const l = this.engine?.linkState(); return l && l.kind === LinkKind.Blocked ? l.reason : null; }

  // Deliberate recovery from a deleted vault (D0021): re-create the same-named vault on the server,
  // then reconnect. The vault comes back EMPTY, so the normal reconcile keeps this device's local
  // files and pushes them back up (tombstone-authoritative), repopulating it from this device's
  // copy — the no-data-loss behavior, now an explicit user choice rather than implicit. Other
  // devices' server-side history is NOT restored (only this device's current content).
  // E2EE (spec section 4.8): the VaultGone recovery runs the full create flow with the Encrypt option. On a
  // pinned name the create is encrypted and a plaintext create is refused, so a lying server that answers 404
  // then 200 cannot walk the user into a plaintext push. The pin changes only on a successful encrypted create.
  async recreateVault(encrypt?: boolean): Promise<void> {
    try {
      if (encrypt === undefined) {
        // The full create dialog with the Encrypt choice (spec section 4.8), pinned or not. A pinned name
        // comes with Encrypt on and locked, so a lying server cannot walk the device into a plaintext push.
        encrypt = await new Promise<boolean | undefined>((resolve) => new RecreateVaultModal(this.app, this.settings.vaultId, this.e2eePin() !== undefined, resolve).open());
        if (encrypt === undefined) return; // cancelled
      }
      await this.createVaultFlow(this.settings.vaultId, encrypt, async () => {
        this.log(`re-created vault '${this.settings.vaultId}'${encrypt ? " (encrypted)" : ""} — repopulating from this device`, true);
        this.vaultGone = false;
        await this.reconnect();
      });
    } catch (e: any) {
      if (String(e?.message) !== "cancelled") this.log(`could not re-create the vault: ${e?.message ?? e}`, true);
    }
  }

  // EFFECT: (re)establish the connection — acquire token, health-check, initial reconcile (or a
  // pending switch), then spin up the WS + poll. THROWS on any failure; the engine catches it,
  // goes offline, and arms the backoff reconnect. No re-entrancy flags here: the engine guarantees
  // exactly one effect runs at a time, so the old CONC-3 interleave is impossible by construction.
  // Connect sub-phase surfacing (L-5). "Connecting…" spans several network round-trips — sign-in → server
  // check → remote-manifest fetch → local scan → reconcile — that used to log NOTHING between them, so a
  // slow phase (e.g. a 30s-timeout-bound status() or a big manifest fetch) read as hung with zero insight.
  // setConnectStage names the current sub-phase: shown as the "Connecting…" DETAIL (card/tooltip) AND logged
  // with cumulative elapsed, so a stall is both visible and timed. Gated on `connecting` so a poll/remote
  // reconcile (which also fires onStage) never logs or paints a stage.
  private connecting = false;
  private connectStartedAt = 0;
  private connectStage = "";
  private setConnectStage(stage: string): void {
    if (!this.connecting) return;
    this.connectStage = stage;
    this.log(`connect: ${stage} (+${((Date.now() - this.connectStartedAt) / 1000).toFixed(1)}s)`);
    this.renderLight(); // repaint the "Connecting…" detail (paintLight's dedupe key includes the tip)
    this.notifyBusy();  // the reason text changed even where the light's paint deduped
  }

  private async doConnect(): Promise<void> {
    const done = this.fileLog?.begin("connect");
    try { return await this.doConnectBody(); } catch (e: any) { done?.(`FAILED ${e?.message ?? e}`); throw e; } finally { done?.(); }
  }
  private async doConnectBody(): Promise<void> {
    this.lastIssue = undefined;
    this.connecting = true; this.connectStartedAt = Date.now(); this.connectStage = "";
    // crit-round (sync F4): a connect means the realtime socket is not (yet) live. Reset the flag up
    // front so the status light can't briefly show green "Fully synced" during connect→idle before the
    // new socket's open handler fires (the close handler's `this.ws !== ws` early-return can otherwise
    // leave it stale-true after a non-socket failure).
    this.transport = "offline"; // realtimeConnected is a computed getter (=== "live"); reset the FSM state directly
    // A connect is happening now — cancel any pending backoff timer so it can't later fire a
    // redundant {connect} after this one succeeds.
    if (this.reconnectTimer !== undefined) { window.clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    try {
      this.log(`connecting to ${this.settings.serverUrl} as '${this.settings.username}'`);
      this.setConnectStage("signing in");
      await this.establishSession();      // token + a healthy, version-COMPATIBLE server + a fresh share grant (throws otherwise)
      await this.resolveAndApplySwitch(); // apply a pending vault switch (or the D0047 safe-merge), else a full reconcile — drives the fetching/scanning/reconciling stages via onStage
      this.setConnectStage("finishing up");
      await this.finishConnect();         // live config + WS + poll + reset backoff + stamp the base key / privacy gate
    } catch (e: any) {
      // The connection FSM now owns the failure TAXONOMY + its user-facing label: the engine classifies
      // this error (engine.classify → LinkState), and getLastIssue/statusDisplay read the LinkState for a
      // blocked/lockedOut reason (sign-in rejected / version mismatch / vault gone / locked out …). Here we
      // set only the TRANSIENT fallback text (shown while `retrying`, when the link isn't blocked); the
      // vaultGone/session-expired/version cases are carried on the typed error, not a parallel bool/regex.
      // F3: a SYNTHETIC failure (serverDegraded's 'run reindex', a version mismatch) already set a specific,
      // actionable lastIssue before throwing its typed ConnError — don't overwrite it with the generic
      // transient text (serverDegraded -> Retrying{Slow} reads lastIssue, so the clobber hid the reindex
      // instruction behind 'Reconnecting…'). Only stamp the generic fallback for a real network/HTTP error.
      // A revoked share has likewise already set its own reason (ShareRevokedError).
      if (!(e instanceof ConnError && e.info.synthetic !== undefined) && !(e instanceof ShareRevokedError)) {
        this.lastIssue = `Can't reach the server (${e?.message ?? e}). Retrying…`;
      }
      throw e; // → engine.failWith: classify + advance LinkState + schedule the class-appropriate recovery
    } finally {
      this.connecting = false; this.connectStage = ""; // leave "connecting" → the stage detail is no longer shown (phase moves to idle/reconciling)
    }
  }

  // Phase 1 of the connect: establish an authenticated, healthy, version-COMPATIBLE session, or THROW.
  private async establishSession(): Promise<void> {
    // Clear the ref BEFORE the awaits below: the close we just triggered fires asynchronously, and the close
    // handler only suppresses a superseded socket via the `this.ws !== ws` check. Leaving this.ws pointing at
    // the closing socket during the await would let its close enqueue a spurious {rews} that re-dials on top
    // of this connect. (Round-6 CONC)
    this.ws?.close(); this.ws = undefined;
    // E2EE (D0105): no connect attempt starts with the PREVIOUS session's codec. A block in resolveCodec below
    // (keyring changed, keyring missing) must never leave an encrypted codec behind for a manual push to use
    // under the wrong key; the pinned codec is re-derived from the pin on every successful resolve.
    this.codec = PLAIN_CODEC;
    let activeToken = await this.acquireToken();
    this.api = this.buildApi(activeToken);
    this.sessionToken = activeToken; // stash so a mount transport (same server+token, source vault) can be built without re-login
    this.setConnectStage("checking the server"); // status() is the first authed round-trip (30s timeout) — a common stall point
    // Never reconcile against a degraded server: a corrupt index 503s all sync ops, and acting on the
    // resulting empty manifest could delete local files. Surface the operator action. status() is the first
    // authed call; if the stored token was rejected (401), re-login ONCE and rebuild the transport (reactive
    // auth — no proactive validation probe). A still-failing auth then throws → the engine backs off + retries.
    // E2EE (D0105, spec section 4.8): GET keyring is the FIRST vault-scoped request, before status(), pinned or
    // not, inside the same try whose catch does the one-shot 401 re-login. 200 and 404 are consumed by the
    // transport, so neither reaches the classifier; a 503 takes the degraded path below with the server's body
    // verbatim (both refusals of spec 4.4 answer here); every other answer throws exactly as status() does.
    // A 503 from GET keyring or /status means the server can't OPEN the vault — a schema-downgrade (an operator
    // rolled the server image BACK), a poisoned lock, or an E2EE refusal (spec section 4.4). Its plain-text body
    // is already a clear, actionable operator message, so surface THAT as a synthetic degraded state (like the
    // corrupt-index case below) — doConnect preserves a synthetic lastIssue verbatim, so the operator sees the
    // real reason instead of the generic "Can't reach the server (…). Retrying…" wrapper (the server DID
    // respond). Retrying{Slow} self-heals on redeploy. The same translation covers the pair after a re-login.
    const probe = async () => {
      try {
        const keyring = await this.fetchKeyring();
        // issue019 (found by e2ee.pwspec.ts, 2026-11-11): the header says "this build understands encrypted
        // vaults", not "this device is pinned". An UNPINNED device learned here that the vault is encrypted;
        // without the header its very next request, GET status, met the server's downgrade guard (403, "update
        // the plugin"), the probe failed as a retry, and resolveCodec (the join prompt) was never reached. So
        // a second device could not join at all. resolveCodec still decides the codec and the header after.
        // D0125: name the key the SERVER holds here, not this device's pin: after a rotation the stale id would be
        // refused before resolveCodec could say that the key changed.
        if (keyring.found && e2eeBuildEnabled()) this.api!.setEncrypted?.(true, keyringId(keyring.text));
        try {
          const health = await this.api!.status();
          return { keyring, health };
        } catch (e) {
          // A build WITHOUT encryption support sends no header, so the same guard answers its status probe with
          // 403: that is the unsupported-build block of spec section 4.9, not a retry and not a revoked grant.
          if (keyring.found && !e2eeBuildEnabled() && e instanceof ConnError && e.info.status === 403) {
            this.lastIssue = `This vault is end-to-end encrypted and ${UNSUPPORTED_BUILD_REASON} — update the plugin.`;
            this.log(this.lastIssue, true);
            throw new ConnError(UNSUPPORTED_BUILD_REASON, { synthetic: SyntheticKind.E2eeUnsupportedBuild, wasLogin: false, endpoint: Endpoint.VaultStatus });
          }
          throw e;
        }
      }
      catch (e) {
        if (e instanceof ConnError && e.info.status === 503) {
          this.lastIssue = e.message; // the server's plain-text body (errText)
          throw new ConnError(e.message, { synthetic: SyntheticKind.ServerDegraded, wasLogin: false, endpoint: e.info.endpoint }); // keep the Keyring or VaultStatus tag
        }
        throw e;
      }
    };
    let probed: Awaited<ReturnType<typeof probe>>;
    try { probed = await probe(); }
    catch (e) {
      if (!this.isAuthError(e)) throw e;
      this.log("token rejected — re-logging in");
      this.settings.authToken = undefined;
      activeToken = await this.freshLogin();
      this.api = this.buildApi(activeToken);
      this.sessionToken = activeToken;
      probed = await probe();
    }
    const { keyring, health } = probed;
    // Wire-contract compatibility (D0042): refuse to sync unless the server's wire signature is compatible
    // with the one THIS build was compiled against — replacing the old single-integer version handshake. A
    // self-hoster auto-updates the plugin (BRAT) independently of the server, so a clear, SPECIFIC reason
    // beats an undiagnosable malformed-response retry loop, and the vault is untouched. Fails CLOSED when the
    // server advertises no signature (older server / a proxy that strips it) — never sync an unconfirmable contract.
    const compat = await this.checkWireCompat(health.schemaHash);
    if (!compat.ok) {
      this.lastIssue = compat.message;
      // R12-PB6: toast ONCE per mismatch episode, not on every ~30s backoff retry (the card keeps showing it).
      this.log(this.lastIssue, !this.versionNoticeShown);
      this.versionNoticeShown = true;
      throw new ConnError(compat.detail, { synthetic: SyntheticKind.VersionMismatch, wasLogin: false, endpoint: Endpoint.Other });
    }
    this.versionNoticeShown = false; // compatible → reset so a later mismatch toasts again
    if (health.status !== "ready") {
      // An E2EE rebuild abort names its reason in the detail (spec section 4.5); show it when present.
      this.lastIssue = health.detail && /keyring|encrypt/i.test(health.detail)
        ? `This vault's data on the server needs an operator: ${health.detail}`
        : `This vault's data on the server is damaged and can't sync safely. Someone with server access needs to repair it (run “reindex” on the server). Not syncing until then.`;
      this.log(this.lastIssue);
      throw new ConnError("server vault not ready (reindex needed)", { synthetic: SyntheticKind.ServerDegraded, wasLogin: false, endpoint: Endpoint.Other });
    }
    // Every E2EE decision runs AFTER the ready check and the wire check (spec section 4.8): a status body of
    // error takes the degraded path and wins over every keyring arm, and no join prompt or KDF runs against an
    // unverified contract (D0042).
    await this.resolveCodec(keyring);
    // If this is a vault shared TO us, re-derive our permission from the server's grant so the cached
    // vaultOwner/vaultReadOnly can't be stale (owner flipped read↔write, or revoked us).
    this.setConnectStage("checking your access");
    await this.refreshShareGrant(activeToken);
    await this.refreshSourceGrants(activeToken); // mounts: know each shared source's write-grant so the read-only rail follows the GRANT, not just direction
  }

  // GET keyring through the injected client. A fake without the method reads as a plaintext vault (404).
  private fetchKeyring(): Promise<{ found: true; text: string } | { found: false }> {
    return this.api!.keyring ? this.api!.keyring() : Promise.resolve({ found: false });
  }

  // The E2EE decision table of spec section 4.8, from a consumed GET keyring answer and this device's pin.
  // The codec is NEVER changed by a server answer alone: the pin wins over the server, so a lying server, a
  // restored pre-encryption backup, a same-name plaintext recreate or an operator-deleted keyring all block.
  private async resolveCodec(keyring: { found: true; text: string } | { found: false }): Promise<void> {
    const pin = this.e2eePin();
    this.e2eeServerKeyring = keyring.found ? keyring.text : undefined;
    if (!keyring.found) {
      this.e2eeJoinPromptShown = false; // a 404 resets the join latch
      if (!pin && this.expectedVidHere()) {
        // A link named an encrypted vault (D0106) and the server holds none: never enrol in plaintext.
        this.lastIssue = "The link named an encrypted vault, but the server holds no key record for it. Not syncing. Ask the owner for a current link, or check the server version.";
        this.log(this.lastIssue, true);
        throw new ConnError("link expected an encrypted vault", { synthetic: SyntheticKind.E2eeLinkMismatch, wasLogin: false, endpoint: Endpoint.Keyring });
      }
      if (pin) {
        // A pinned device met a plaintext vault under its name (404 then a ready status): never a plaintext push.
        this.lastIssue = "This device pinned an encrypted vault, but the server now holds a plaintext vault under its name — not syncing (delete it on the server and re-create it encrypted, or ask the owner).";
        if (!e2eeBuildEnabled()) this.throwUnsupportedBuild("The encrypted re-create"); // spec section 4.9: the missing-keyring dialog needs the KDF
        this.log(this.lastIssue, true);
        throw new ConnError("encrypted vault pinned, server holds plaintext", { synthetic: SyntheticKind.E2eeKeyringMissing, wasLogin: false, endpoint: Endpoint.Keyring });
      }
      this.codec = PLAIN_CODEC; this.api!.setEncrypted?.(false);
      return;
    }
    if (!pin) {
      if (!e2eeBuildEnabled()) {
        this.lastIssue = `This vault is end-to-end encrypted and ${UNSUPPORTED_BUILD_REASON} — update the plugin.`;
        this.log(this.lastIssue, true);
        throw new ConnError(UNSUPPORTED_BUILD_REASON, { synthetic: SyntheticKind.E2eeUnsupportedBuild, wasLogin: false, endpoint: Endpoint.Keyring });
      }
      const expected = this.expectedVidHere();
      if (expected) {
        let vid: string | undefined;
        try { vid = parseKeyring(keyring.text).vault_id; } catch { vid = undefined; }
        if (vid !== expected) {
          this.lastIssue = "The link named a different encrypted vault than the server holds. Not joining. Ask the owner for a current link.";
          this.log(this.lastIssue, true);
          throw new ConnError("link vid differs from the server's keyring", { synthetic: SyntheticKind.E2eeLinkMismatch, wasLogin: false, endpoint: Endpoint.Keyring });
        }
      }
      this.lastIssue = "This vault is end-to-end encrypted. Enter its encryption password to join it (Join on the status card).";
      if (!this.e2eeJoinPromptShown) { this.e2eeJoinPromptShown = true; this.openJoinPrompt(keyring.text); }
      throw new ConnError("encrypted vault, device not enrolled", { synthetic: SyntheticKind.E2eeJoinRequired, wasLogin: false, endpoint: Endpoint.Keyring });
    }
    // Pinned: the server's record must carry THIS pin's vault_id. An enrolled device never unwraps on reconnect
    // (a same-id keyring with a foreign wrap cannot harm it); a parse failure or another id is "keyring changed".
    let changed: string | undefined;
    try {
      const kr = parseKeyring(keyring.text);
      if (kr.vault_id !== pin.e2eeVaultId) changed = "the vault now uses a different key";
    } catch (e: any) { changed = `the server's key record does not parse (${e?.message ?? e})`; }
    if (changed) {
      this.lastIssue = `This vault's encryption key was changed: ${changed}. Re-enrol with the new encryption password, or ask the owner for it.`;
      if (!e2eeBuildEnabled()) this.throwUnsupportedBuild("Re-enrol"); // spec section 4.9: the changed-keyring card's action needs the KDF
      this.log(this.lastIssue, true);
      throw new ConnError("keyring changed", { synthetic: SyntheticKind.E2eeKeyringChanged, wasLogin: false, endpoint: Endpoint.Keyring });
    }
    if (!this.codec.encrypted || this.codec.tag !== (await this.pinnedCodec()).tag) this.codec = await this.pinnedCodec();
    this.api!.setEncrypted?.(true, pin.e2eeVaultId);
    this.e2eeJoinPromptShown = false;
  }
  /** The define-off block of a surface whose recovery needs the KDF (spec section 4.9): the reason names the surface (a sentence start, capitalised by the caller). */
  private throwUnsupportedBuild(surface: string): never {
    this.lastIssue = `${this.lastIssue} ${surface} needs encryption support, and ${UNSUPPORTED_BUILD_REASON} — update the plugin.`;
    this.log(this.lastIssue, true);
    throw new ConnError(UNSUPPORTED_BUILD_REASON, { synthetic: SyntheticKind.E2eeUnsupportedBuild, wasLogin: false, endpoint: Endpoint.Keyring });
  }
  private pinnedCodecCache?: { key: string; codec: E2eeCodec };
  private async pinnedCodec(): Promise<E2eeCodec> {
    const pin = this.e2eePin()!;
    const key = `${this.e2eePinKey()}|${pin.e2eeVaultId}|${pin.vk}`; // vk in the key: a re-pin under the same id never reuses a stale codec
    if (this.pinnedCodecCache?.key !== key) {
      this.pinnedCodecCache = { key, codec: E2eeCodec.fromKeys(await deriveSubkeys(fromHex(pin.vk), fromB64(pin.e2eeVaultId))) };
    }
    return this.pinnedCodecCache.codec;
  }

  // D0042 wire-contract compatibility decision (imperative shell over the pure hashCheck/diff cores). Cheap
  // path: a schemaHash already verified this session → compatible (a string compare). Otherwise fetch the
  // server's /schema and diff it directionally against EMBEDDED_SIGNATURE — a BREAKING delta refuses with the
  // specific reason(s); additive-only proceeds (and caches the hash). Fails CLOSED on an absent/unfetchable
  // signature. `serverHash` comes from status().schemaHash (or a mount source's).
  private async checkWireCompat(serverHash: string | undefined): Promise<{ ok: true } | { ok: false; message: string; detail: string }> {
    const hc = hashCheck(serverHash, this.verifiedWireHash);
    if (hc.kind === "compatible") return { ok: true };
    if (hc.kind === "failClosed") return { ok: false, message: FAIL_CLOSED_MESSAGE, detail: "server advertises no wire signature" };
    // needsDiff — fetch the server's signature+hash and classify the differences.
    let sr: SchemaResponse;
    try { sr = await this.api!.schema(); }
    catch { return { ok: false, message: UNVERIFIED_MESSAGE, detail: "wire signature unavailable or malformed" }; }
    // F1: the fetched /schema must actually be the one /status advertised. A stale/cached /schema (it's
    // unauthenticated + cacheable) served against a fresher /status hash would otherwise diff a signature
    // the server isn't really running → a false-compatible. Refuse on skew; never cache an unverified hash.
    if (sr.hash !== serverHash) return { ok: false, message: UNVERIFIED_MESSAGE, detail: `wire signature hash skew (/schema ${sr.hash} vs /status ${serverHash})` };
    const verdict = signatureVerdict(EMBEDDED_SIGNATURE, sr.signature);
    if (verdict.ok) { this.verifiedWireHash = serverHash; return { ok: true }; }
    return { ok: false, message: incompatibleMessage(verdict.reasons, verdict.older), detail: `incompatible wire contract (${verdict.older} likely older): ${verdict.reasons.join("; ")}` };
  }

  // Phase 2: apply the vault-switch RESOLUTION for this connect (force a safe merge-switch on a FOREIGN base
  // per D0047, drop an already-applied switch to avoid re-clobber), then run the switch or a full reconcile.
  // The initial reconcile does NOT optimistically show "Syncing…" (removed markReconciling) — it stays
  // "Connecting…" and escalates only on real transfer work, so a failing switch never fakes "Synced".
  private async resolveAndApplySwitch(): Promise<void> {
    // CONC#5: clear pendingSwitch ONLY AFTER switchTo fully succeeds — clearing up-front let a mid-switch
    // failure downgrade an authoritative overwrite into a plain merge that could conflict-copy or resurrect.
    // D0047 GUARD (vault-change-skips-transition): the persisted base belongs to a specific owner/vaultId. If
    // it doesn't match the vault we're about to sync — ANY path changed the vault without switchTo — the base
    // is FOREIGN and a plain reconcile could silently overwrite local files (decide()'s B===L→pull, no
    // conflict-copy). Force a safe merge-switch (clears the stale base + unions; nothing lost), unless a switch
    // is already pending.
    if (!this.settings.pendingSwitch && this.settings.baseVaultKey && this.base.paths().length) {
      const stored = this.settings.baseVaultKey;
      // fix ③ (pure `vaultKeyMismatch`): the key is SERVER-qualified (`host|owner/vault`) so a repoint at a
      // DIFFERENT server with the SAME vault name is detected; an OLD server-blind stored key (no `|`) is
      // grandfathered to the CURRENT server so an upgrade doesn't force a spurious merge; a genuine change trips.
      if (vaultKeyMismatch(stored, this.vaultIdentityKey(), this.historyFloorKey())) {
        this.log(`base belonged to '${stored}' but now syncing '${this.vaultIdentityKey()}' — clearing the stale base (safe merge)`, true);
        // V2 (2026-08-02): don't merge SILENTLY — a union across two vaults is a real (if non-destructive)
        // change the user should see; the merge is still the safe default (nothing lost).
        new Notice("SelfSync: this vault changed since the last sync on this device — merging safely so nothing is lost.", 9000);
        this.settings.pendingSwitch = "merge";
      }
    }
    // ALREADY-APPLIED GUARD (critique 2026-08-02): a persisted pendingSwitch clears only after switchTo
    // RETURNS; if its reconcile is killed mid-flight on mobile it never clears, and every reconnect RE-RUNS it
    // — for an authoritative resolution that RE-CLOBBERS local edits. Once the base already belongs to the
    // TARGET vault the switch has taken effect; clear it and reconcile normally. (A not-yet-applied switch —
    // base still the OLD vault — still replays, preserving R12-CA1.)
    if (switchAlreadyApplied(this.settings.pendingSwitch, this.settings.baseVaultKey, this.vaultIdentityKey(), this.base.paths().length > 0)) {
      this.log(`vault switch '${this.settings.pendingSwitch}' already applied (base belongs to the target) — clearing, syncing normally`, true);
      this.settings.pendingSwitch = undefined; await this.saveSettings();
    }
    const switchMode = this.settings.pendingSwitch;
    // DIAGNOSTIC: a switch that RE-RUNS every connect (switchTo keeps getting interrupted before it returns AND
    // the base never reaches the target) logs here each time — making a genuinely-stuck switch visible.
    if (switchMode) this.log(`applying vault switch resolution '${switchMode}' (persisted pendingSwitch)`);
    if (switchMode) { await switchTo(this.deps(), switchMode); this.settings.pendingSwitch = undefined; await this.saveSettings(); this.log(`vault switch '${switchMode}' complete — pendingSwitch cleared`); }
    else await this.reconcileFull(); // D0019: full reconcile WITH reset detection + notify (DI-H1)
  }

  // Phase 3: the connection is established + the initial reconcile is done — apply live config, open the WS +
  // poll loop, reset the backoff, and stamp the durable facts (the server-qualified base key for the D0047
  // guard, the last-synced time, and a re-evaluation of the hot-load privacy gate).
  private async finishConnect(): Promise<void> {
    await this.flushConfigReload();
    this.flushConfigDeletions(); // issueDeletionProvenanceUnnotified: notify on a peer's synced-config removal
    this.lastConfigScanAt = Date.now(); this.lastFullScanAt = Date.now(); // this reconcile was a full, config-aware pass — start both scan windows now
    this.settleUnsyncedBefore(Date.now()); // …and it visited every in-scope path, so nothing recorded before it is still outstanding
    this.spinUpWs();
    this.startPolling();
    this.backoff = 3000;
    this.e2eeJoinPromptShown = false; // Connected resets the join latch (spec section 4.8)
    this.e2eeExpected = undefined; // a connected link consumed (or never needed) the link's expected vid
    this.lastIssue = undefined; // a connected LinkState (engine) is the source of truth for "no issue"
    this.settings.baseVaultKey = this.vaultIdentityKey(); // stamp the (server-qualified) vault this base belongs to (D0047 guard, fix ③)
    this.settings.lastSyncedAt = Date.now(); this.schedulePersistLazy();
    void this.refreshVaultPrivacy(); // re-evaluate the hot-load security gate (own + unshared?) each connect
    this.log(`connected @ v${this.state.version}`); // status bar/ribbon show it — no toast
  }

  // EFFECT (teardown): stop timers + close the socket. Called on disconnect/unload by the engine.
  private doTeardown(): void {
    if (this.reconnectTimer !== undefined) { window.clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    if (this.pollTimer !== undefined) { window.clearInterval(this.pollTimer); this.pollTimer = undefined; }
    if (this.wsLivenessTimer !== undefined) { window.clearInterval(this.wsLivenessTimer); this.wsLivenessTimer = undefined; }
    this.ws?.close(); this.ws = undefined;
    this.transport = "offline"; // torn down → no realtime channel (realtimeConnected getter reads false)
    this.mountScopes = []; // composed vaults (D0039): drop live mount scopes so a reconnect rebuilds them (their persisted base/cursor survive in mountStateStore)
    this.closeMountSockets(); // mountLiveSubscription: drop every mount WS on teardown (they reopen on the next connect's rebuild)
  }

  // Open the change-notification WebSocket and route its lifecycle through the ONE engine queue:
  // a server poke → {remote}; a close → {rews} (re-dial) if it had opened, else {connect} (a
  // never-opened socket means a bad/expired token). Because both recovery paths are just events on
  // the serial queue, the old parallel redial-vs-reconnect timer race (CONC-R2#4/#6, CONC-R3#1 —
  // three separate patches) is impossible by construction — no wsRedialTimer, no cross-cancellation.
  private spinUpWs(): WebSocket | null {
    if (this.unloading || !this.api) return null;
    this.ws?.close();
    // mountLiveSubscription (F2): a primary WS (re)connect — which the liveness timer triggers when the primary
    // socket goes half-open — cycles the mount sockets too. A network condition that half-opened the primary WS
    // very likely half-opened the same-server mount sockets (which have no liveness timer of their own), so
    // dropping them here makes the next reconcile pass reopen fresh ones instead of clinging to a dead socket.
    this.closeMountSockets();
    const ws = this.api.connectWs(() => this.engine.enqueue({ kind: "remote" }));
    this.ws = ws ?? undefined;
    if (!ws) { this.log("ws not available — polling fallback active"); return null; }
    // Half-open liveness (crit-round residual): bump on ANY frame — the server's app heartbeat or a
    // real change poke — so a silent (half-open) socket is detectable. Additive to the transport's own
    // onmessage handler (which only reacts to type:"changed").
    this.lastWsActivity = Date.now();
    this.applyTransport("dial", ws); // socket created, not yet open → dialing (poll upshifts to active)
    ws.addEventListener("message", () => { this.lastWsActivity = Date.now(); });
    this.startWsLiveness(ws);
    ws.addEventListener("open", () => {
      if (this.unloading || !this.api || this.ws !== ws) return; // superseded/torn down (issueWsSupersededOpenError)
      this.log("ws channel open (instant sync)");
      this.lastWsActivity = Date.now();
      this.applyTransport("opened", ws); // → live: realtime health + downshift the poll to a slow backstop (Finding 3a)
    });
    // GUARD the error handler too (issueWsSupersededOpenError): a late `error` from a SUPERSEDED old socket
    // (racing the abort supersession triggers) would otherwise applyTransport("errored") and degrade the
    // CURRENT live socket → false "Synced (polling)" + the poll pinned to 4s until the next socket cycle. The
    // FSM's design (transportstate.ts) requires ALL socket events to honor the identity check — close + the
    // liveness tick already do; open/error must match.
    ws.addEventListener("error", () => {
      if (this.unloading || !this.api || this.ws !== ws) return; // superseded/torn down
      this.log("ws unavailable — polling fallback active");
      this.applyTransport("errored", ws);
    });
    ws.addEventListener("close", () => {
      if (this.unloading || !this.api || this.ws !== ws) return; // superseded/torn down
      // The FSM owns the recovery fork (R11-#7): a close of a socket that had opened → a DELAYED re-dial
      // (don't hammer a flapping server; the 4s poll keeps catching remote changes); one that never opened
      // → a full backed-off reconnect (likely a bad/expired token). See transportstate.ts.
      this.applyTransport("closed", ws);
    });
    return ws;
  }

  // Drive the WS-lifecycle FSM (transportstate.ts) and APPLY the effects it returns. This centralizes what
  // used to be scattered realtimeConnected/`opened`/poll-cadence writes across four socket listeners; the
  // transitions are pure + exhaustively unit-tested (transportstate.test.ts), so only effect application
  // lives here. `ws` is the socket the event came from — used only to guard the DELAYED re-dial against a
  // socket that was superseded in the meantime (identity check, not FSM state).
  private applyTransport(e: TransportEvent, ws?: WebSocket): void {
    const { state, effects } = transportTransition(this.transport, e);
    this.transport = state;
    this.renderLight(this.engine.phase()); // light reflects realtime health (realtimeConnected === state==="live")
    if (effects.poll) this.startPolling(effects.poll === "idle" ? POLL_IDLE_MS : POLL_ACTIVE_MS);
    if (effects.redial === "delayed" && ws) {
      window.setTimeout(() => { if (!this.unloading && this.api && this.ws === ws) this.engine.enqueue({ kind: "rews" }); }, 2000);
    }
    if (effects.redial === "now") this.engine.enqueue({ kind: "rews" });
    if (effects.reconnect) this.engine.enqueue({ kind: "connect" });
  }

  // Detect a HALF-OPEN socket (crit-round residual): the browser hides protocol ping/pong from JS, so a
  // socket whose TCP has silently died still reads as "open" and the light would stay green with the poll
  // downshifted. The server heartbeats every ~30s; if we see no frame within WS_STALE_MS, the `staleTick`
  // transition drops realtime health, upshifts the poll, and re-dials (idempotent on the queue).
  private startWsLiveness(ws: WebSocket): void {
    if (this.wsLivenessTimer !== undefined) window.clearInterval(this.wsLivenessTimer);
    this.wsLivenessTimer = window.setInterval(() => {
      if (this.unloading || this.ws !== ws || this.transport !== "live") return;
      if (isWsStale(this.lastWsActivity, Date.now(), WS_STALE_MS)) {
        this.log("ws silent past the liveness deadline — treating as half-open, re-dialing");
        this.lastWsActivity = Date.now();   // don't re-fire every tick until the re-dial settles
        this.applyTransport("staleTick", ws);
      }
    }, WS_LIVENESS_CHECK_MS);
  }

  // EFFECT: re-establish ONLY the WS socket (no token re-acquire, no reconcile). Rejects if it
  // can't open, so the engine escalates to a full {connect}.
  private async doRews(): Promise<void> {
    if (!this.spinUpWs()) throw new Error("ws could not be opened");
  }

  // Arm the recovery the connection FSM's CLASS dictates (D-connfsm): a transient uses the equal-jitter
  // backoff (base/2 + random·base/2, capped 30s — disperses a fleet after a server restart); a lockedOut
  // waits the server's Retry-After window; a serverDegraded/unknown uses a slow fixed cadence; a BLOCKED
  // class (auth/version/vault) arms only a SLOW self-heal re-probe (~10m) — so a transient server-side
  // cause recovers WITHOUT the user, but we NEVER tight-loop (the field bug) and NEVER dead-end. Each fires
  // one {connect}. Stops the poll while down (the connect restarts it) so the two don't retry in parallel.
  private scheduleRecovery(rec: Recovery): void {
    if (this.reconnectTimer !== undefined || this.unloading) return;
    if (this.pollTimer !== undefined) { window.clearInterval(this.pollTimer); this.pollTimer = undefined; }
    let delay: number;
    switch (rec.kind) {
      case RecoveryKind.Backoff: {
        const base = this.backoff;
        delay = Math.round(base / 2 + Math.random() * (base / 2));
        this.backoff = Math.min(base * 2, 30000);
        this.log(`retrying in ${Math.round(delay / 1000)}s`);
        break;
      }
      case RecoveryKind.After:
        delay = Math.max(1, rec.secs) * 1000;
        this.log(`locked out — retrying in ${Math.max(1, Math.round(rec.secs / 60))}m`);
        break;
      case RecoveryKind.Slow:
        delay = Math.max(1, rec.secs) * 1000;
        this.log(`server not ready — retrying in ${Math.round(rec.secs)}s`);
        break;
      case RecoveryKind.AwaitUser:
        delay = Math.max(60, rec.reprobeSecs) * 1000; // quiet self-heal probe; the status card shows the reason + a Reconnect action
        break;
    }
    this.reconnectTimer = window.setTimeout(() => { this.reconnectTimer = undefined; this.engine.enqueue({ kind: "connect" }); }, delay);
  }

  // The 4s safety-net poll is now just an event SOURCE: it enqueues {remote}; the engine serializes
  // it and doReconcileAll does the cheap incremental check, so an idle poll stays one tiny request.
  private startPolling(intervalMs: number = POLL_ACTIVE_MS): void {
    // Never (re)arm the poll during/after teardown. `unload` is handled synchronously and can run
    // while a connect() is suspended at an await (e.g. the refreshShareGrant round-trip); without this
    // guard the resuming connect would install a fresh interval that outlives teardown and pins the
    // plugin instance — one leaked timer per disable/re-enable cycle (critique F4, matches spinUpWs).
    if (this.unloading) return;
    if (this.pollTimer !== undefined) window.clearInterval(this.pollTimer);
    this.pollTimer = window.setInterval(() => this.engine.enqueue({ kind: "remote" }), intervalMs);
  }

  // EFFECT: reconcile against the server (a remote poke or a poll tick). Cheap incremental check
  // first — an idle poll does one tiny changes() request and returns; a full reconcile runs only
  // when the version advanced or a periodic config scan is due. THROWS on failure → the engine goes
  // offline and schedules the backoff reconnect. (No applying/remoteDirty here: a poke arriving
  // mid-reconcile is just another queued {remote} the engine runs next — CONC-R3#3/R4#1 for free.)
  // @audit r2 2026-07-18 — FIXED (correctness): lastConfigScanAt/lastFullScanAt were stamped to `now`
  // BEFORE the awaited reconcile, so a mid-scan throw left the window marked "done" and the retry never
  // re-armed it — correctness leaned on doConnect re-stamping on recovery. Moved the stamps to AFTER the
  // awaited scan succeeds, so a failure leaves the window still due. (The idle-poll early-return is only
  // reached when NOT forced, so it correctly stamps nothing.)
  // @audit-hash sha256:a29e1be4f50e47d3
  private doReconcileAll(): Promise<void> {
    return this.withSyncRelogin(() => this.reconcileAllOnce()); // fix ②: a mid-session token expiry self-heals once
  }
  private async reconcileAllOnce(): Promise<void> {
    if (!this.api) throw new Error("not connected");
    const donePass = this.fileLog?.begin("reconcileAll", "", "debug");
    try { return await this.reconcileAllBody(donePass); } catch (e: any) { donePass?.(`FAILED ${e?.message ?? e}`); throw e; }
  }
  private async reconcileAllBody(donePass?: (r?: string) => void): Promise<void> {
    if (!this.api) throw new Error("not connected"); // re-asserted: the narrowing lives in the caller
    // Local CONFIG edits fire no reliable event (mobile has no `raw` watcher) → a CONFIG-ONLY re-hash
    // runs at most every CONFIG_SCAN_INTERVAL_MS (cheap: only `.obsidian/` files). A missed local NOTE
    // edit is caught by a WHOLE-VAULT pass on the slower FULL_SCAN_INTERVAL_MS cadence. (R13)
    const now = Date.now();
    const forceConfigScan = this.settings.configSync.enabled && now - this.lastConfigScanAt >= CONFIG_SCAN_INTERVAL_MS;
    const forceFullScan = now - this.lastFullScanAt >= FULL_SCAN_INTERVAL_MS;
    const delta = await this.api.changes(this.state.version);
    // D0019 (critique-R8): detect a server DELETION-HISTORY RESET from the PERSISTED per-vault floor +
    // last-version (both survive a restart, unlike the ephemeral state.version). A reset routes to the
    // FULL reconcile so every local file is visited + kept-and-collected, and noteHistory notifies.
    const reset = this.historyResetDetected(delta.version, delta.history_floor);
    // Short-circuit an idle poll (nothing changed AND no reset) — but still RECORD the floor/version
    // first (noteHistory), so an idle vault tracks them and a LATER reset stays detectable (a pure
    // tombstone-prune bumps the floor without any delta). No reconcile ran, so nothing was kept.
    const noChange = delta.upserts.length === 0 && delta.deletes.length === 0 && delta.version === this.state.version;
    const mode = decideReconcileMode({ forceConfigScan, forceFullScan, reset, noChange }); // pure scan-mode decision
    if (mode === "noop") {
      this.noteHistory(delta.version, delta.history_floor, []);
      donePass?.("noop"); // an idle poll must close its own pair, or every tick would look like a hang
      void this.reconcileMounts(); // R6-Med1: mounts are POLL-driven — run them even when the PRIMARY is idle, so a source change pulls on the ~60s poll cadence (D0040) instead of waiting for a primary change / the 15-min full scan / a reconnect
      return;
    }
    const before = this.state.version;
    const kept: string[] = [];
    const held: string[] = []; // D0041: incoming deletions held for confirmation this pass
    const d = this.deps();
    d.onKeptAbsent = (p) => kept.push(p); // always collect; noteHistory decides whether to notify
    d.onGuard = (p) => held.push(p); // D0041: collect held deletions this pass (the toast fires from setPendingBulk on growth)
    // Show "Syncing…" only for genuine work, so "Fully synced" doesn't clip on every poll. A real
    // delta or a history reset IS work → escalate now (so a large transfer shows syncing throughout).
    // A FORCED config scan with an empty delta might be a no-op → escalate lazily: only when the scan
    // actually mutates a base (onBaseChanged), so a scan that finds nothing stays "Fully synced".
    if (!noChange || reset) {
      this.engine.beginReconcile();
    } else {
      const prevOnBaseChanged = d.onBaseChanged;
      d.onBaseChanged = () => { this.engine.beginReconcile(); prevOnBaseChanged?.(); };
    }
    // Whole-vault reconcile on a history RESET or the slow full-scan cadence — the only pass that
    // visits every local file (catches a LOCAL note edit whose event was dropped) + carries the
    // bulk-delete guard. Otherwise: the incremental delta (remote changes) + a cheap CONFIG-ONLY
    // re-hash on the frequent config tick (local config edits, which fire no reliable event). (R13)
    if (mode === "full") {
      await reconcileAll(d);
    } else {
      await reconcileDelta(d, delta);
      if (mode === "delta+config") await reconcileLocalConfig(d);
    }
    // Mark the scan windows done ONLY now that the awaited scan actually completed — a mid-scan throw
    // above leaves them due so the next poll re-arms (rather than trusting doConnect to re-stamp). (@audit r2)
    if (forceConfigScan) this.lastConfigScanAt = now;
    if (forceFullScan) this.lastFullScanAt = now;
    if (mode === "full") this.settleUnsyncedBefore(now); // a whole-vault pass visited every in-scope path
    await this.flushConfigReload();
    this.flushConfigDeletions(); // issueDeletionProvenanceUnnotified: notify on a peer's synced-config removal
    if (this.state.version !== before) this.log(`${passProvenanceLabel(delta, this.deviceId())} (v${before} → v${this.state.version})`);
    this.noteHistory(this.state.version, delta.history_floor, kept);
    this.setPendingBulk("primary", held, mode === "full"); // D0041: a full pass is authoritative (replace); a delta only adds (union)
    this.settings.lastSyncedAt = Date.now(); this.schedulePersistLazy(); // cosmetic: carried by the next write, never worth a 10 MB write per pass
    donePass?.(`${mode} v${this.state.version}`); // the pass completed — a missing `end` here means it hung
    void this.reconcileMounts(); // composed vaults (D0039): poll each mount after the primary pass — DETACHED (B1), re-entrancy-guarded, fail-isolated
  }

  // Full reconcile with D0019 reset detection wired in — used by the CONNECT path (the initial
  // reconcile). CRITICAL (critique-R8 DI-H1): the connect reconcile is what actually resurrects
  // absent-without-tombstone files after a server reset, so detection+notify MUST run here, not only
  // on later polls (by the time a poll runs, the files are already re-pushed and nothing is "kept").
  private async reconcileFull(): Promise<void> {
    const kept: string[] = [];
    const held: string[] = []; // D0041
    const d = this.deps();
    d.onKeptAbsent = (p) => kept.push(p);
    d.onGuard = (p) => held.push(p);
    d.onStage = (s) => this.setConnectStage(s); // drive the connect sub-phase (no-op off the connect path — setConnectStage gates on `connecting`)
    const resp = await reconcileAll(d);
    this.noteHistory(resp.version, resp.history_floor, kept);
    this.setPendingBulk("primary", held, true); // reconcileFull is always a full pass → authoritative
    void this.reconcileMounts(); // composed vaults (D0039): initial full pass per mount — DETACHED (B1) so a hung mount never stalls the primary engine queue; fail-isolated internally
  }
  // D0041: record a scope's held incoming deletions + refresh the review surface. R11-F1: a FULL pass saw the
  // whole scope, so its held set is AUTHORITATIVE → replace (drops now-resolved paths). A DELTA pass only
  // re-examined changed paths + advances the cursor PAST the held tombstones, so it can only ADD (union) —
  // never clear a pending review it didn't re-examine (else an unrelated poll would silently wipe it). The
  // review therefore PERSISTS until the user acts (Accept/Keep) or a full scan confirms it's resolved.
  private setPendingBulk(scope: string, held: string[], authoritative: boolean): void {
    const cur = this.pendingBulkDeletes.get(scope) ?? [];
    const next = authoritative ? held : [...new Set([...cur, ...held])];
    if (next.length) this.pendingBulkDeletes.set(scope, next); else this.pendingBulkDeletes.delete(scope);
    if (next.length !== cur.length) { this.settingsRefresh?.("mounts", "mount list changed"); this.statusListener?.(); this.renderLight(); }
    if (next.length > cur.length) this.toastBulkHeld(); // toast ONLY when the set grew — no re-nag on a re-hold of the same paths
  }
  private toastBulkHeld(): void {
    const n = [...this.pendingBulkDeletes.values()].reduce((s, a) => s + a.length, 0);
    if (n > 0) this.log(`${n} incoming deletion${n === 1 ? "" : "s"} awaiting your confirmation (Settings → SelfSync → Conflicts)`, true);
  }
  // The ReconcileDeps for a scope key ("primary" or a mountKey) — used to apply/keep held deletions on the
  // right base + io.
  private depsForScope(scope: string): ReconcileDeps | undefined {
    if (scope === "primary") return this.deps();
    return this.mountScopes.find((x) => x.runtime.key === scope)?.runtime.deps();
  }
  // --- D0041 review surface (read by the settings Conflicts section) ---
  // One group per scope with held incoming deletions: { scope key, human label, count }.
  pendingBulkDeletions(): { scope: string; label: string; count: number }[] {
    const out: { scope: string; label: string; count: number }[] = [];
    for (const [scope, paths] of this.pendingBulkDeletes) {
      if (!paths.length) continue;
      const label = scope === "primary" ? "this vault" : (this.mounts().find((m) => mountKey(m) === scope)?.mountPoint ?? "a mount");
      out.push({ scope, label, count: paths.length });
    }
    return out;
  }
  bulkDeletionPaths(scope: string): string[] { return [...(this.pendingBulkDeletes.get(scope) ?? [])]; }
  // R11-F6: after mutating a MOUNT scope's base in place, snapshot it back into mountStateStore BEFORE
  // persist(), so a crash right after Accept/Keep can't leave the persisted mount base disagreeing with disk.
  private refreshMountPersist(scope: string): void {
    if (scope === "primary") return;
    const s = this.mountScopes.find((x) => x.runtime.key === scope);
    if (s) this.mountStateStore[scope] = s.runtime.toPersist();
  }
  // Clear ONLY the paths a resolver just applied from a held-review set — NOT the whole scope. A reconcile that
  // ran while the resolver's task was queued may have ADDED new held paths (setPendingBulk authoritative); a
  // blanket delete(scope) would silently wipe those from the review (they'd only re-surface on the next full
  // scan), a trust defect for a data-safety gate (concurrency critique MEDIUM). Subtract the snapshot instead.
  private clearHeldPaths(map: Map<string, string[]>, scope: string, applied: readonly string[]): void {
    const app = new Set(applied);
    const rest = (map.get(scope) ?? []).filter((p) => !app.has(p));
    if (rest.length) map.set(scope, rest); else map.delete(scope);
  }
  // Accept = perform the held deletions (remove local + drop base → gone everywhere, matching the tombstone).
  async acceptBulkDeletions(scope: string): Promise<void> {
    const paths = this.pendingBulkDeletes.get(scope);
    if (!paths?.length) return;
    // Serialise a MOUNT resolver against the poll pass + re-resolve deps inside the lock (issueMountHeldResolverSerialization).
    const ok = await this.runScopeExclusive(scope, (d) => applyHeldDeletions(d, paths));
    if (!ok) { new Notice("SelfSync: reconnecting — try that again in a moment."); return; } // R11-F7: scope not live (e.g. mid-reconnect)
    this.clearHeldPaths(this.pendingBulkDeletes, scope, paths); // subtract only what we applied (concurrency critique)
    this.refreshMountPersist(scope);
    await this.persist(); this.settingsRefresh?.("mounts", "mount configuration changed"); this.statusListener?.(); this.renderLight();
    this.log(`applied ${paths.length} held deletion${paths.length === 1 ? "" : "s"} for ${scope === "primary" ? "this vault" : "a mount"}`);
  }
  // Keep = drop the base ancestor so the scope re-pushes (writable) / keeps-local (read-only). R11-F2: a
  // plain poll wouldn't re-visit these (their tombstones are behind the cursor), so FORCE a full pass — reset
  // the primary full-scan clock, or flag the mount scope — else the "re-syncing them" promise wouldn't happen
  // until the next 15-min full scan.
  async keepBulkDeletions(scope: string): Promise<void> {
    const paths = this.pendingBulkDeletes.get(scope);
    if (!paths?.length) return;
    const ok = await this.runScopeExclusive(scope, async (d) => { keepHeldDeletions(d, paths); }); // serialise + fresh deps (issueMountHeldResolverSerialization)
    if (!ok) { new Notice("SelfSync: reconnecting — try that again in a moment."); return; }
    this.clearHeldPaths(this.pendingBulkDeletes, scope, paths); // subtract only what we kept (concurrency critique)
    this.refreshMountPersist(scope);
    await this.persist(); this.settingsRefresh?.("mounts", "mount configuration changed"); this.statusListener?.(); this.renderLight();
    if (scope === "primary") { this.lastFullScanAt = 0; this.engine.enqueue({ kind: "remote" }); } // force a full pass → re-push the base-less files
    else { const s = this.mountScopes.find((x) => x.runtime.key === scope); if (s) s.forceFull = true; void this.reconcileMounts(); }
    this.log(`kept ${paths.length} file${paths.length === 1 ? "" : "s"} the ${scope === "primary" ? "server" : "source"} deleted — re-syncing them`);
  }

  // --- F2 (issueMountSharedSourceResurrection) bulk-PUSH-to-shared review surface ---
  // Record a mount scope's held bulk-push batch + refresh the review surface. Same authoritative/union rule as
  // setPendingBulk: a FULL pass saw the whole scope → replace (drops now-resolved paths); a delta only adds.
  private setPendingBulkPush(scope: string, held: string[], authoritative: boolean): void {
    const cur = this.pendingBulkPushes.get(scope) ?? [];
    const next = authoritative ? held : [...new Set([...cur, ...held])];
    if (next.length) this.pendingBulkPushes.set(scope, next); else this.pendingBulkPushes.delete(scope);
    if (next.length !== cur.length) { this.settingsRefresh?.("mounts", "mount list changed"); this.statusListener?.(); this.renderLight(); }
    if (next.length > cur.length) { const n = [...this.pendingBulkPushes.values()].reduce((s, a) => s + a.length, 0); this.log(`${n} local file${n === 1 ? "" : "s"} awaiting your OK to add to a shared vault (Settings → SelfSync → Conflicts)`, true); }
  }
  // One group per mount scope with held bulk-pushes: { scope key, human label, count }.
  pendingBulkPushReview(): { scope: string; label: string; count: number }[] {
    const out: { scope: string; label: string; count: number }[] = [];
    for (const [scope, paths] of this.pendingBulkPushes) {
      if (!paths.length) continue;
      const label = this.mounts().find((m) => mountKey(m) === scope)?.mountPoint ?? "a mount";
      out.push({ scope, label, count: paths.length });
    }
    return out;
  }
  bulkPushPaths(scope: string): string[] { return [...(this.pendingBulkPushes.get(scope) ?? [])]; }
  // PUSH = the user confirms these local-only files are theirs to add → upload them to the shared source.
  async acceptBulkPushes(scope: string): Promise<void> {
    const paths = this.pendingBulkPushes.get(scope);
    if (!paths?.length) return;
    const ok = await this.runScopeExclusive(scope, (d) => applyHeldPushes(d, paths)); // mount-only; serialise + fresh deps (issueMountHeldResolverSerialization)
    if (!ok) { new Notice("SelfSync: reconnecting — try that again in a moment."); return; }
    this.clearHeldPaths(this.pendingBulkPushes, scope, paths); // subtract only what we pushed (concurrency critique)
    this.refreshMountPersist(scope);
    await this.persist(); this.settingsRefresh?.("mounts", "mount configuration changed"); this.statusListener?.(); this.renderLight();
    this.log(`pushed ${paths.length} local file${paths.length === 1 ? "" : "s"} to the shared source for a mount`);
  }
  // KEEP-LOCAL = a peer deleted them → don't resurrect. Stamp a base so each becomes an established kept-local
  // file (the next pass reads delete-local → keptAbsentReadOnly on a noResurrect source: kept, never pushed).
  async keepBulkPushes(scope: string): Promise<void> {
    const paths = this.pendingBulkPushes.get(scope);
    if (!paths?.length) return;
    const ok = await this.runScopeExclusive(scope, (d) => keepHeldPushes(d, paths)); // serialise + fresh deps (issueMountHeldResolverSerialization)
    if (!ok) { new Notice("SelfSync: reconnecting — try that again in a moment."); return; }
    this.clearHeldPaths(this.pendingBulkPushes, scope, paths); // subtract only what we kept (concurrency critique)
    this.refreshMountPersist(scope);
    await this.persist(); this.settingsRefresh?.("mounts", "mount configuration changed"); this.statusListener?.(); this.renderLight();
    this.log(`kept ${paths.length} local file${paths.length === 1 ? "" : "s"} local-only (not added to the shared source)`);
  }

  // ---- composed vaults (D0039): the per-mount sync subsystem (dormant when settings.mounts is empty) ----
  mounts(): Mount[] { return this.settings.mounts ?? []; } // public: the settings UI reads the raw configured set
  // The mounts actually IN EFFECT — the raw set only if it's valid (no overlapping/nested/duplicate mount
  // points), else empty. The SAME set MUST drive both the primary-scope exclusion (passes/accepts) AND
  // scope-building, so a bad set can't leave a folder excluded-from-primary yet handled-by-no-mount (N1). A
  // hand-edited invalid set → activeMounts() empty → the primary keeps syncing those folders (safe), nothing
  // mounted, until the set is fixed.
  // mountBaseFreshness (R8-F4): drop the persisted base of every mount whose SOURCE is the given vault (the
  // one the primary is on / switching to). Such a mount is self-referentially dormant (activeMounts excludes
  // it), and the primary sync owns + rewrites that same local folder while it's dormant — so its base silently
  // goes stale. Dropping it makes reactivation re-first-contact (non-destructive: matching content is adopted,
  // real divergence still makes a real conflict copy) instead of restoring a stale base that fabricates copies.
  // `owner` is "" for an own vault (matching how own-source mounts store source.owner).
  private invalidateSelfReferentialMountBases(owner: string, vaultId: string): void {
    let dropped = 0;
    for (const m of this.mounts()) {
      if (m.source.owner === owner && m.source.vaultId === vaultId) {
        const key = mountKey(m);
        if (this.mountStateStore[key]) { delete this.mountStateStore[key]; dropped++; }
      }
    }
    if (dropped > 0) this.log(`composed vaults: dropped ${dropped} stale mount base(s) whose source is now the primary vault — they will re-sync fresh from the source when reactivated`);
  }
  private _activeMountsMemo?: { sig: string; result: Mount[] };
  activeMounts(): Mount[] {
    // The valid, non-overlapping SUBSET (R5-MED-3: one bad hand-edited mount drops only itself, not all — a
    // full-set deactivation would re-absorb the good mounts' folders into the primary and upload their
    // source-derived content there). Also EXCLUDE a mount of the CURRENT primary vault (R5-LOW-3: after a
    // switchToVault onto a mount's source, that mount is self-referential → auto-dormant).
    const po = this.settings.vaultOwner ?? "", pv = this.settings.vaultId ?? "";
    // F7 (mountNudgeHardening): this runs on EVERY primary file event (nudge + primary-scope exclusion), and
    // validMounts does O(n²) overlap checks. Memoize on a cheap signature of the only inputs (the raw mount
    // set + the primary identity) so a burst of saves recomputes at most once. The memo is self-invalidating —
    // any add/remove/edit/switch changes the signature — so there is no scattered invalidation to keep in sync.
    const sig = JSON.stringify([po, pv, this.mounts()]);
    if (this._activeMountsMemo?.sig === sig) return this._activeMountsMemo.result;
    // FREEZE the cached array (5-pass review): every caller reads it (find/filter/map/some) — none mutate — but
    // the memo hands the SAME instance to all of them, so a future caller that sorted/spliced it would silently
    // corrupt the cache for the primary-scope exclusion, scope building, and subscriptions. Frozen → such a
    // mutation throws in strict mode instead of corrupting; read-only iteration is unaffected.
    const result = Object.freeze(validMounts(this.mounts()).filter((m) => !(m.source.owner === po && m.source.vaultId === pv))) as Mount[];
    this._activeMountsMemo = { sig, result };
    return result;
  }
  // A transport bound to a mount's SOURCE vault (same server + session token; a different owner/vault). The
  // source is on the SAME server (cross-server mounts are out of scope, D0039), so the session token authorizes
  // it. Returns null if there's no session yet (never mid-connect).
  private buildMountApi(mount: Mount): ApiClient | null {
    if (!this.sessionToken) return null;
    return new HttpTransport(this.settings.serverUrl, this.sessionToken, mount.source.vaultId, mount.source.owner, this.deviceId(), this.deviceLabel());
  }
  // (Re)build the live mount scopes from settings.mounts, PRESERVING an existing scope's FSM state + runtime
  // (so a poll-cycle rebuild doesn't reset a live mount) and dropping scopes whose mount was removed. A new
  // mount restores its own persisted base + cursor from mountStateStore. A mount whose source transport can't
  // be built yet is skipped this pass.
  private rebuildMountScopes(): void {
    // Runtime overlap/dedupe guard (A2/C3): settings.mounts can be hand-edited past the UI's validation, so
    // activeMounts() = the valid, non-overlapping, non-self SUBSET (R5-MED-3: a single bad entry drops only
    // itself, not the good mounts — dropping all would re-absorb their folders into the primary). The primary
    // exclusion (passes/accepts) uses the SAME activeMounts() set, so the two scopes stay provably disjoint (N1).
    // mountBaseFreshness (R8-F4): CENTRAL drop of a self-referentially-dormant mount's stale base. Every path
    // that repoints the primary reaches here via reconnect (switchToVault, the setup wizard's direct-sets, a
    // redeem, a pendingSwitch replay). The drop is race-safe NOT because teardown cleared scopes (doTeardown does
    // NOT run on an in-session reconnect — 5-pass review corrected this): reconcileMounts is re-entrancy-
    // serialized, so any in-flight pass fully COMPLETES its write-back before this rebuild runs, and the now-
    // self-referential mount is excluded from `want` below so it is never re-driven to resurrect the base; the
    // out-of-guard writers (onEvent, refreshMountPersist) are additionally gated on `mountScopes.includes(scope)`.
    this.invalidateSelfReferentialMountBases(this.settings.vaultOwner ?? "", this.settings.vaultId ?? "");
    const want = this.activeMounts();
    if (want.length < this.mounts().length) this.log(`composed vaults: ${this.mounts().length - want.length} mount(s) ignored (invalid, overlapping, .obsidian-anchored, or the current primary vault) — the rest are active`);
    this.mountIo ??= this.buildMountIo();
    // R1-F2: mount source transports capture the session token by value. If the token rotated (a reactive-401
    // relogin), every preserved scope would 401 forever. Drop all existing scopes so they rebuild with the
    // fresh token; their own base+cursor survive in mountStateStore, so a rebuild resumes, not restarts.
    if (this.mountScopesToken !== this.sessionToken) { this.mountScopes = []; this.closeMountSockets(); this.mountScopesToken = this.sessionToken; } // token rotated → drop scopes AND their WS (captured a stale token); both reopen below with the fresh one
    const byKey = new Map(this.mountScopes.map((s) => [s.runtime.key, s]));
    const seen = new Set<string>();
    const next: MountScope[] = [];
    for (const mount of want) {
      const key = mountKey(mount);
      if (seen.has(key)) continue; // dedupe identical entries (C3)
      seen.add(key);
      const existing = byKey.get(key);
      if (existing) { next.push(existing); continue; } // keep live state + cursor across a rebuild
      const sourceApi = this.buildMountApi(mount);
      if (!sourceApi) continue; // no session yet — try again next connect
      const runtime = new MountRuntime(mount, {
        io: this.mountIo, sourceApi, cache: this.cache, device: this.deviceLabel(),
        restore: this.mountStateStore[key],
        // R6-Med2: on mobile the mount has no streamed writer, so a large file buffers whole (×concurrency) →
        // OOM. Cap the MOUNT's size gate below the (desktop-default) user setting on mobile; a bigger file is
        // skipped + noticed (onSkip), never buffered. Desktop keeps the user's setting.
        maxSyncBytes: Platform.isMobile ? Math.min(this.maxSyncBytes(), MOUNT_MOBILE_MAX_BYTES) : this.maxSyncBytes(),
        ignorePatterns: this.ignorePatterns(), // R5-LOW-2: apply the user's timestamp-ignore rules inside mounts too
        bulkDeleteStrategy: this.settings.bulkDeleteStrategy, // D0041: the global incoming bulk-delete confirmation applies to mounts too
        bulkDeleteThreshold: this.settings.bulkDeleteThreshold,
        skipForeignArtefacts: () => this.settings.skipForeignArtefacts, // SR-47 — a LIVE predicate (a frozen boolean let io and accepts disagree across a toggle)
        sourceReadOnly: () => this.mountSourceReadOnly(mount), // issueMountReadOnlyRailDirectionKeyed: the read-only rail follows the grant, not just direction (evaluated per pass)
        // R4-F4 + R7-F1: hold the mount OFFLINE unless the SOURCE is both READY and on a COMPATIBLE protocol
        // version — the same guard the primary connect applies. sessionToken is set even after a version-
        // mismatched primary connect, so without this a mount could poll a protocol-incompatible source (shape
        // validation catches structural wire changes but not a semantic one — a hash/chunk-encoding change).
        sourceReady: async () => { const h = await sourceApi.status(); return h.status === "ready" && (await this.checkWireCompat(h.schemaHash)).ok; }, // D0042: same-server source shares the primary's verified signature (cheap)
        callbacks: {
          pushFlipHold: (p, h, bytes) => this.flipGuard.record(`${mount.mountPoint}/${p}`, h, Date.now(), this.flipShape(p, bytes)).hold, // SR-47: the loop breaker covers mounts (S-39 is a Syncthing-shared mount)
          onFlipHeld: (p) => this.noteFlipHeld(`${mount.mountPoint}/${p}`),
          onFileError: (p, e: any) => {
            this.log(`mount ${mount.mountPoint}: '${p}' failed (${e?.message ?? e})`);
            // Panel finding CV4 (2026-09-11): the source's write grant was read once per connect, so a mid-session
            // downgrade left a Sync mount 'In sync' while every push 403'd per file. A refused write re-reads the
            // grants now; mountSourceReadOnly() then flips the rail on the very next pass (the edit is kept + shown).
            if (e instanceof CommitRejectedError && (e.status === 401 || e.status === 403) && this.sessionToken) { void this.refreshSourceGrants(this.sessionToken).then(() => { if (this.mountSourceReadOnly(mount)) this.log(`mount ${mount.mountPoint}: the source no longer grants you write access — treating it as read-only from now on`, true); }); }
          },
          onConflict: (p) => this.log(`mount ${mount.mountPoint}: conflict copy created for '${p}' — your version is kept alongside the source's`),
          // R4-F3: a permanently-corrupt source copy (fails its integrity check every pull) and a too-large
          // file were silently missing from the composed folder — surface both, as the primary does.
          onPullExhausted: (p) => this.log(`mount ${mount.mountPoint}: can't download '${p}' from the source (repeated failures — likely a corrupt server copy); it's missing from this folder`, true),
          onSkip: (p, bytes) => this.log(`mount ${mount.mountPoint}: skipped '${p}' (${Math.round(bytes / 1048576)} MB — over this device's size limit); it's missing from this folder`),
          // R2-F2: surface a refused bulk delete (e.g. the source subtree looks empty) so a stalled mount is
          // visible, not silent — we never auto-delete on an empty/suspicious manifest.
          onGuard: (p) => this.log(`mount ${mount.mountPoint}: refused a suspicious bulk delete near '${p}' — not deleting local copies; remove + re-add the mount if the source folder was intentionally emptied`, true),
          // R2-F3: surface a file kept/restored because it was absent from the source with no deletion record
          // (a sync mount could otherwise re-upload a peer's deletion silently). Full D0019 reset-detection for
          // mounts is now implemented (mountResetDetection): a source history_floor advance OR version rewind
          // routes to a full reconcile, and THIS callback surfaces the absent-without-tombstone files it keeps.
          onKeptAbsent: (p) => this.log(`mount ${mount.mountPoint}: kept '${p}' — absent from the source with no deletion record (not treating it as deleted)`, true),
          // issueMountRoLocalEditBehavior: read-only local edits are COLLECTED per pass by the runtime and
          // applied authoritatively via the onRoEdits hook below (so a reverted edit drops off) — no direct callback here.
        },
      });
      next.push({ runtime, state: "detached", fails: 0 });
    }
    this.mountScopes = next;
  }
  // Per-mount live WebSocket subscriptions to each source vault (mountLiveSubscription). Keyed by mountKey.
  private mountSockets = new Map<string, WebSocket>();
  private mountPokeTimer?: number;
  private lastMountSocketRecycleAt = 0;                        // issueMountHalfOpenSocketLiveness: last periodic recycle (0 = not yet seeded)
  private readonly MOUNT_SOCKET_RECYCLE_MS = 15 * 60 * 1000;   // recycle mount sockets ~every 15 min so a zombie half-open recovers (poll-backstopped meanwhile)
  // A source-change WS poke → a COALESCED mount reconcile (5-pass review). Firing reconcileMounts on EVERY
  // notification meant a PACED incoming deletion arrived as a stream of single-tombstone passes, each below the
  // bulk-delete threshold, so the user's ">N deletions, review?" confirmation (D0041) never fired — the 60s poll
  // used to batch them. A short trailing window collapses a burst of notifications into ONE pass that sees the
  // whole tombstone batch, so the confirmation still trips, while keeping sync near-instant (was 60s). (A truly
  // slow drip still fragments — the inherent D0041 paced-drain limit the primary vault's WS shares.)
  private readonly MOUNT_POKE_COALESCE_MS = 3000;
  private pokeMounts(): void {
    if (this.unloading || this.mountPokeTimer !== undefined) return; // already scheduled → coalesce into it
    this.mountPokeTimer = window.setTimeout(() => {
      this.mountPokeTimer = undefined;
      if (!this.unloading) void this.reconcileMounts();
    }, this.MOUNT_POKE_COALESCE_MS);
  }
  // Is the PRIMARY link up (so mounts should be live)? NOT off (user-disconnected / unconfigured), disconnected
  // (link down — the source is likely unreachable too), or unloading. A mount's live WS must track this, not
  // just `unloading` — else a user disconnect/pause followed by a mount-setting change would silently reopen a
  // source subscription while the primary is intentionally offline (critique F1).
  private primaryLinkUp(): boolean {
    const s = this.engine.getState();
    return s === "connecting" || s === "reconciling" || s === "idle";
  }
  // mountLiveSubscription (D0039's deferred "own subscription", realized per D0040): keep a live source WS per
  // HEALTHY active mount so a source change syncs PROMPTLY instead of only on the ~60s poll. Idempotent —
  // reuses live sockets, opens missing ones, closes sockets for mounts that leave the healthy+active set. Runs
  // AFTER the scope pass (so scope state is settled) on every reconcile cycle; a dropped socket reopens within
  // one poll interval and the poll itself remains the backstop. The server WS already authorizes a shared-source
  // Read subscription (re-checked per notification), so this is client-only.
  private syncMountSubscriptions(active: Mount[]): void {
    // Only a HEALTHY scope (live/diverged) holds a subscription — a failed/offline/localGone/detached scope is
    // driven by the poll's backoff retry, never an unbounded per-cycle WS reconnect to a dead source (critique F3).
    const healthy = new Set(this.mountScopes.filter((s) => s.state === "live" || s.state === "diverged").map((s) => s.runtime.key));
    const wantKeys = new Set(active.map(mountKey).filter((k) => healthy.has(k)));
    // Close sockets for mounts that left the healthy+active set (removed, dormant, failed, or link-down below).
    for (const [key, ws] of this.mountSockets) {
      if (!wantKeys.has(key)) { try { ws.close(); } catch { /* already closed */ } this.mountSockets.delete(key); }
    }
    if (this.unloading || !this.sessionToken || !this.primaryLinkUp()) return; // link down/paused → don't (re)open; the poll still runs
    // issueMountHalfOpenSocketLiveness: a mount WS can HALF-OPEN independently of the primary (its own source
    // subscription's TCP dies while the primary's stays healthy). The server's keepalive is a protocol Ping,
    // invisible to JS onmessage, and JS can't send its own pings — so the client can't detect a zombie socket
    // directly. As a SAFETY FLOOR, periodically recycle the mount sockets (close → reopened by the loop below)
    // so any zombie recovers within one interval; the poll is the backstop meanwhile. Time-based, piggybacked on
    // the poll-driven syncMountSubscriptions — NOT a per-mount timer (D0040). Seeded on first use (no churn at t0).
    const now = Date.now();
    if (this.lastMountSocketRecycleAt === 0) this.lastMountSocketRecycleAt = now;
    else if (now - this.lastMountSocketRecycleAt >= this.MOUNT_SOCKET_RECYCLE_MS) {
      this.lastMountSocketRecycleAt = now;
      for (const [key, ws] of this.mountSockets) { try { ws.close(); } catch { /* already closed */ } this.mountSockets.delete(key); }
    }
    for (const mount of active) {
      const key = mountKey(mount);
      if (!wantKeys.has(key) || this.mountSockets.has(key)) continue; // no healthy scope yet, or already subscribed
      let api: ApiClient | null = null;
      try { api = this.buildMountApi(mount); } catch { continue; } // buildMountApi throws (not just null) on an insecure remote (critique F4)
      if (!api) continue;
      // A source poke → poll the mounts NOW (reconcileMounts is re-entrancy-guarded + fail-isolated; it deltas
      // the changed mount and noops the rest — an own-push echo converges to a noop).
      const ws = api.connectWs(() => this.pokeMounts());
      if (!ws) continue;
      this.mountSockets.set(key, ws);
      // On close/error, drop from the map so the next cycle reopens it. The identity check ignores a superseded
      // socket's late event (matches the primary WS). NOTE (F2): a HALF-OPEN socket that never fires close is
      // recovered by the primary WS's liveness→reconnect cycling the mount sockets (spinUpWs → closeMountSockets).
      const drop = () => { if (this.mountSockets.get(key) === ws) this.mountSockets.delete(key); };
      ws.addEventListener("close", drop);
      ws.addEventListener("error", drop);
    }
  }
  // Close + forget every mount WS (teardown, or a token rotation that invalidates their captured token).
  private closeMountSockets(): void {
    for (const ws of this.mountSockets.values()) { try { ws.close(); } catch { /* already closed */ } }
    this.mountSockets.clear();
    if (this.mountPokeTimer !== undefined) { window.clearTimeout(this.mountPokeTimer); this.mountPokeTimer = undefined; } // drop a pending coalesced poke
  }
  // Drive every mount one cycle after the primary pass, fully FAIL-ISOLATED: any error in the whole subsystem
  // is caught here so a mount problem can NEVER break the primary sync. Persists each mount's own base+cursor
  // as it changes and refreshes the status projection. No-op (near-zero cost) when no mounts are configured.
  private async reconcileMounts(): Promise<void> {
    // Re-entrancy guard (B1): never overlap mount passes / pile up on a hung mount. Residual (N3, accepted): a
    // pathological source api that never settles leaves this true → the mount subsystem goes dormant. Not
    // reachable via the real HttpTransport (REQUEST_TIMEOUT_MS bounds every request, so pollMount always
    // settles); strictly better than the pre-fix behaviour, which hung the PRIMARY.
    // R1-F1/F5: a request that arrives while a pass is running isn't dropped — it's DEFERRED and re-run on
    // release, so an add/reconnect during an in-flight pass is never silently lost.
    if (this.mountReconciling) { this.mountReconcilePending = true; return; }
    this.mountReconciling = true;
    try {
      // Serialise the pass against any held-review resolver mutating the same base (issueMountHeldResolverSerialization).
      await this.runMountExclusive(async () => {
      if (this.mounts().length === 0) { if (this.mountScopes.length || this.mountSockets.size) { this.mountScopes = []; this.closeMountSockets(); this.renderLight(); } return; } // last mount removed → drop scopes AND their WS (rebuildMountScopes doesn't run on the empty path)
      // R1-F1: rebuild EVERY pass (not just initial/empty) — rebuildMountScopes preserves live scopes by key and
      // adds/drops to match the configured set, so a mount added or removed in steady state is picked up here.
      this.rebuildMountScopes();
      if (this.mountScopes.length === 0) return; // couldn't build (no session) — nothing to do
      // R4-F2: a FAILED mount auto-recovers — after a backoff since it failed, reset it to detached so this
      // pass re-mounts it (a source that was reindexing/offline comes back without a manual reconnect).
      for (const s of this.mountScopes) if (s.state === "failed" && s.failedAt && Date.now() - s.failedAt >= MOUNT_FAILED_RETRY_MS) { s.state = mountTransition(s.state, "reset"); s.fails = 0; s.failedAt = undefined; }
      await reconcileMountScopes(this.mountScopes, {
        onEvent: (scope) => {
          if (!this.mountScopes.includes(scope)) return; // removed mid-pass (C1): don't resurrect the state we just deleted
          if (scope.state === "failed") { if (!scope.failedAt) scope.failedAt = Date.now(); } else scope.failedAt = undefined; // stamp/clear the backoff clock (R4-F2)
          const tag = scope.runtime.persistTag();
          if (tag !== scope.savedTag) { // save each mount's own base+cursor, but only when they moved: this fires on every poll
            scope.savedTag = tag;
            this.mountStateStore[scope.runtime.key] = scope.runtime.toPersist();
            this.schedulePersist();
          }
          this.renderLight(); // fold the mount health into the indicator (+ the live Status hero via statusListener)
          this.bumpMountUi(); // refresh the per-mount rows live too (R10-F2, debounced)
        },
        onError: (scope, e: any) => this.log(`mount ${scope.runtime.mount.mountPoint} sync error (${e?.message ?? e}) — ${scope.state}`),
        onHeld: (scope, paths, authoritative) => { if (this.mountScopes.includes(scope)) this.setPendingBulk(scope.runtime.key, paths, authoritative); }, // D0041: record the mount's held incoming deletions for review
        onHeldPush: (scope, paths, authoritative) => { if (this.mountScopes.includes(scope)) this.setPendingBulkPush(scope.runtime.key, paths, authoritative); }, // F2: record the mount's held bulk-push-to-shared for review

        onRoEdits: (scope, paths, authoritative) => { if (this.mountScopes.includes(scope)) this.setRoMountEdits(scope.runtime.key, scope.runtime.mount.mountPoint, paths, authoritative); }, // issueMountRoLocalEditBehavior

      // R1-F3/F4: skip a scope that was removed (no longer in mountScopes) or that we're unloading BEFORE driving
      // it, so a just-removed mount's disk isn't mutated and no write happens during teardown.
      }, (scope) => !this.unloading && this.mountScopes.includes(scope));
      // mountLiveSubscription: (re)sync the per-mount source WS set AFTER the pass, so scope state is settled
      // (only healthy scopes get a socket) and the link-state gate is current. A source poke then drives a
      // prompt reconcile instead of waiting for the ~60s poll (which stays the backstop).
      this.syncMountSubscriptions(this.activeMounts());
      });
    } catch (e: any) {
      this.log(`mount subsystem error (${e?.message ?? e}) — primary sync unaffected`); // never rethrow: isolate from the primary
    } finally {
      this.mountReconciling = false;
      if (this.mountReconcilePending && !this.unloading) { this.mountReconcilePending = false; void this.reconcileMounts(); } // run the deferred request (R1-F1/F5)
    }
  }
  // The worst mount HEALTH + a human reason, or null when no mount is unhealthy (so the primary light shows
  // unchanged). The settings status card + the light fold read this.
  mountStatusSummary(): { health: Health; reason: string } | null {
    if (this.mountScopes.length === 0) return null;
    const agg = aggregateStatus("idle", this.mountScopes.map((s) => ({ label: s.runtime.mount.mountPoint, state: s.state })));
    // Only a PROBLEM (failed/offline/diverged) is worth surfacing on the light + card — a busy/ok/idle mount
    // isn't an alert (R4-F1).
    return (agg.health === "error" || agg.health === "offline" || agg.health === "diverged") ? agg : null;
  }
  // The live FSM state per configured mount, keyed by mountKey (a configured-but-not-yet-built mount reads
  // "detached"). The settings section renders this as each mount's status.
  mountStates(): Record<string, MountState> {
    const out: Record<string, MountState> = {};
    for (const m of this.mounts()) out[mountKey(m)] = "detached";
    for (const s of this.mountScopes) out[s.runtime.key] = s.state;
    return out;
  }
  // Add a mount (settings UI): persist it, then build + start it now if connected (else it builds on the next
  // connect). activeMounts() re-validates the whole set, so an add that would overlap simply doesn't take.
  async addMount(m: Mount): Promise<void> {
    // D0110: a source vault that holds a keyring is refused in v1 (e2eeEncryptedMountSource is the follow-up).
    if (await this.sourceVaultEncrypted(m.source.owner, m.source.vaultId)) {
      const msg = `'${m.source.owner ? m.source.owner + "/" : ""}${m.source.vaultId}' is end-to-end encrypted. Mounting an encrypted source vault is not supported yet.`;
      new Notice(`SelfSync: ${msg}`, 9000);
      throw new Error(msg);
    }
    this.settings.mounts = [...this.mounts(), m];
    this.forgetPrimaryBaseUnder(m, "mounted");
    await this.saveSettings();
    // Create the dedicated local folder NOW so the mount is visible + usable even before anything syncs — a
    // mount over an empty source folder otherwise never materializes on disk (the silent-empty-mount trap the
    // owner hit), and a Sync mount needs the folder to exist so files can be added there to push to the source.
    await this.ensureMountFolder(m.mountPoint);
    void this.reconcileMounts();
    this.log(`composed vaults: added mount ${m.mountPoint} ← ${m.source.owner ? m.source.owner + "/" : ""}${m.source.vaultId}${m.source.sourcePath ? "/" + m.source.sourcePath : ""} (${m.direction})`);
  }
  // Panel finding CV1 (2026-09-11): while a folder is mounted the PRIMARY scope skips its paths entirely (accepts=false),
  // so any primary base entries under it FREEZE at their pre-mount values. On remove, the primary then compared
  // the mount's content (or the mount's deletions) against that frozen base: a differing file read as a plain
  // local edit → pushed over the primary's own copy with no conflict copy; a file the mount had removed read as a
  // local deletion → delete-remote'd from the primary vault, fleet-wide. Dropping those entries at both boundary
  // crossings makes the primary re-first-contact the subtree: no base ⇒ a divergence is a conflict copy (nothing
  // lost), an absence is nothing (no phantom delete). Base-only; nothing on disk or on the server is touched.
  private forgetPrimaryBaseUnder(m: Mount, why: "mounted" | "unmounted"): void {
    let n = 0;
    for (const p of this.base.paths()) if (claimsLocal(m, p)) { this.base.delete(p); n++; }
    if (n > 0) this.log(`composed vaults: ${m.mountPoint} ${why} — the primary vault will re-check ${n} file${n === 1 ? "" : "s"} under it from scratch (differences become conflict copies, never silent overwrites)`);
  }
  // Best-effort create the mount-point folder (each ancestor level), so a new/empty mount is a real, visible
  // folder in the vault instead of nothing on disk. Never throws — a failure just logs and the lazy on-write
  // mkdir still applies once content arrives.
  private async ensureMountFolder(mountPoint: string): Promise<void> {
    let path = "";
    for (const seg of normMountFolder(mountPoint).split("/").filter(Boolean)) { // F6: sanitize at the sink (drop ../ etc.)
      path = path ? `${path}/${seg}` : seg;
      try {
        const ex = await this.app.vault.adapter.exists(path);
        if (ex) {
          // F5: exists() is true for a FILE too — mkdir would be skipped and the "make it visible" guarantee
          // would silently fail. Surface the collision so the user can rename the file instead.
          const st = await this.app.vault.adapter.stat(path);
          if (st?.type === "file") { this.log(`composed vaults: can't create the local folder '${mountPoint}' — '${path}' already exists as a FILE; rename it, then re-add the mount`, true); return; }
          continue; // already a folder
        }
        await this.app.vault.adapter.mkdir(path);
      } catch (e: any) { this.log(`composed vaults: couldn't create local folder '${mountPoint}' (${e?.message ?? e})`); return; }
    }
  }
  // The source vault's folders that actually hold notes (for the add-mount subfolder picker), derived from its
  // file listing so an EMPTY folder never appears. Best-effort — [] if there's no session or the fetch fails.
  async sourceFolders(source: { owner: string; vaultId: string }): Promise<string[]> {
    if (!this.sessionToken) return [];
    const api = new HttpTransport(this.settings.serverUrl, this.sessionToken, source.vaultId, source.owner, this.deviceId(), this.deviceLabel());
    const r = await api.changes(0);
    return foldersWithContent(r.upserts.map((meta) => meta.path));
  }

  // Change a mount's DIRECTION in place (issueMountRoToRwChange). mountKey excludes direction, so its persisted
  // base/cursor survive — drop only the live scope so it rebuilds with the new direction. A RO source can never
  // become Sync (guarded by the settings control + MountedApi's hard-refuse).
  async updateMountDirection(m: Mount, dir: MountDirection): Promise<void> {
    const key = mountKey(m);
    this.settings.mounts = this.mounts().map((x) => (mountKey(x) === key ? { ...x, direction: dir } : x));
    this.mountScopes = this.mountScopes.filter((s) => s.runtime.key !== key); // rebuild with the new direction, base preserved
    this.clearRoMountEdits(key); // F3: a now-writable (or re-pulled) mount must not keep showing stale read-only edits
    await this.saveSettings();
    void this.reconcileMounts();
    this.log(`composed vaults: ${m.mountPoint} is now ${dir === "sync" ? "Sync (two-way)" : "Pull (read-only)"}`, true);
  }

  // issueMountRoLocalEditBehavior: apply this pass's read-only local edits AUTHORITATIVELY. A full pass REPLACES
  // the tracked set (a reverted/resolved edit drops off — never a phantom "won't sync" entry, F2); a delta pass
  // UNIONS. Each newly-appeared edit is noticed once (NUL-keyed, F9); notices for dropped paths are pruned.
  private setRoMountEdits(key: string, mountPoint: string, paths: string[], authoritative: boolean): void {
    const before = this.roMountEdits.get(key) ?? new Set<string>();
    const next = authoritative ? new Set<string>() : new Set(before);
    for (const p of paths) next.add(p);
    if (next.size) this.roMountEdits.set(key, next); else this.roMountEdits.delete(key);
    for (const p of before) if (!next.has(p)) this.roEditNoticed.delete(`${key}\0${p}`);  // prune notices for resolved edits
    for (const p of next) if (!before.has(p)) {                                            // notice each newly-appeared edit once
      const nk = `${key}\0${p}`;
      if (!this.roEditNoticed.has(nk)) { this.roEditNoticed.add(nk); this.log(`mount ${mountPoint}: your edit to read-only '${p}' will not sync back — open Settings to keep your edits in a folder`, true); }
    }
    this.bumpMountUi();
  }
  // Clear all read-only-edit tracking for a mount (removed / reinstated / direction-changed) — F3/F4.
  private clearRoMountEdits(key: string): void {
    for (const p of this.roMountEdits.get(key) ?? []) this.roEditNoticed.delete(`${key}\0${p}`);
    this.roMountEdits.delete(key);
  }
  // The mount-relative paths edited on a read-only mount (the settings surface reads this).
  roMountEditsFor(key: string): string[] { return [...(this.roMountEdits.get(key) ?? [])].sort(); }

  // Copy the user's read-only-mount edits into a keeper folder (their OWN notes, outside any mount), then
  // restore the source versions so the mount is truthful again. Explicit user action — the edit is retained,
  // never discarded, and the mount stops lying about the source. Returns how many were kept.
  async keepRoMountEdits(m: Mount, keeperFolder: string): Promise<number> {
    const key = mountKey(m);
    const rels = this.roMountEditsFor(key);
    if (!rels.length) return 0;
    const folder = normMountFolder(keeperFolder) || "Read-only edits";
    // F6: the keeper folder must be a plain vault folder — never .obsidian and never inside a mount point
    // (which would re-report the kept notes as fresh read-only edits, a self-perpetuating loop).
    if (folder.split("/")[0].toLowerCase() === ".obsidian" || primaryExcludes(this.activeMounts(), folder)) { // identity-exempt: deliberately conservative - refuses any spelling of the config dir on every filesystem
      new Notice("SelfSync: choose a plain folder (not .obsidian or inside a mount) to keep your edits."); return 0;
    }
    await this.ensureMountFolder(folder);
    const restored: string[] = [];
    // Serialise the base-mutating section against the poll-driven pass (issueMountHeldResolverSerialization) — this
    // is the same class of UI-callback base writer as the held-review resolvers. Re-look up the scope INSIDE the
    // lock (a rebuild while we waited may have recreated it, Finding-4 critique).
    await this.runMountExclusive(async () => {
      const scope = this.mountScopes.find((s) => s.runtime.key === key);
      for (const rel of rels) {
        const localPath = localFromMountRel(m, rel);
        try {
          const content = await this.io.read(localPath);                 // the edited version
          await this.io.write(await this.uniqueKeeperPath(folder, rel), content); // subpath preserved (F10) // retain as the user's own note
          scope?.runtime.base.delete(rel);                               // drop base so the re-pull re-adopts the source (and the delete-guard doesn't count it)
          const st = this.mountStateStore[key]; if (st) delete st.base[rel];
          restored.push(rel);
        } catch (e: any) { this.log(`couldn't keep your edit to '${rel}' (${e?.message ?? e})`); }
      }
      if (scope) scope.forceFull = true; // a FULL pass re-adopts the source (a delta poll won't re-pull a locally-absent file)
      this.clearRoMountEdits(key);
      await this.persist();                                              // F8: durably drop base BEFORE removing local (crash then leaves files re-pullable)
      for (const rel of restored) { try { await this.io.remove(localFromMountRel(m, rel)); } catch { /* re-pull recreates it */ } }
    });
    void this.reconcileMounts();                                       // re-pull the restored source versions
    this.log(`kept ${restored.length} read-only edit${restored.length === 1 ? "" : "s"} in “${folder}” and restored the source in ${m.mountPoint}`, true);
    return restored.length;
  }
  // A non-colliding keeper path that PRESERVES the source subpath (F10): <folder>/<rel>, or <...> (2) on a
  // collision with a pre-existing note. io.write mkdirs the parents.
  private async uniqueKeeperPath(folder: string, rel: string): Promise<string> {
    const full = `${folder}/${rel}`;
    const slash = full.lastIndexOf("/"), dot = full.lastIndexOf(".");
    const hasExt = dot > slash + 1;
    const stem = hasExt ? full.slice(0, dot) : full, ext = hasExt ? full.slice(dot) : "";
    for (let i = 0; i < 1000; i++) {
      const p = i === 0 ? full : `${stem} (${i + 1})${ext}`;
      if (!(await this.app.vault.adapter.exists(p))) return p;
    }
    return `${stem} (${Date.now()})${ext}`;
  }
  // Remove a mount (settings UI). NON-DESTRUCTIVE (D0039 default): the local files under the mount point are
  // KEPT as normal notes — activeMounts() no longer excludes that folder, so the PRIMARY scope now owns them
  // and syncs them to the primary vault. Its own base/cursor are dropped; nothing on disk is deleted.
  async removeMount(m: Mount): Promise<void> {
    const key = mountKey(m);
    // R1-F3: mark the scope unmounting FIRST — an in-flight detached pass re-checks state per scope and will
    // skip it (no disk mutation for a mount being removed) even though it still holds the pre-filter array.
    const live = this.mountScopes.find((s) => s.runtime.key === key);
    if (live) live.state = mountTransition(live.state, "unmount");
    this.settings.mounts = this.mounts().filter((x) => mountKey(x) !== key);
    this.mountScopes = this.mountScopes.filter((s) => s.runtime.key !== key);
    // mountLiveSubscription (5-pass review): close this mount's live WS NOW. Unlike the sibling mutators,
    // removeMount doesn't call reconcileMounts, so syncMountSubscriptions won't reap the socket — it would
    // linger open (a live poke source for a gone mount) until an unrelated pass. Close it here.
    const sock = this.mountSockets.get(key);
    if (sock) { try { sock.close(); } catch { /* already closed */ } this.mountSockets.delete(key); }
    delete this.mountStateStore[key];
    this.forgetPrimaryBaseUnder(m, "unmounted");
    this.pendingBulkDeletes.delete(key); // D0041: drop any held-deletion review for a removed mount
    this.pendingBulkPushes.delete(key); // F2: drop any held-push review for a removed mount
    this.clearRoMountEdits(key); // F4: drop read-only-edit tracking for a removed mount
    await this.saveSettings();
    this.log(`composed vaults: removed mount ${m.mountPoint} — its files are kept as normal notes in this vault`);
  }
  // Reinstate a mount whose local folder was DELETED (localGone, issueMountFolderDeletedWipesSource): an
  // explicit user action (never automatic — the deletion was intentional, so is the reinstate). Drop its
  // base/cursor + live scope so it rebuilds fresh and full-re-pulls from the source, and re-create the folder.
  async reinstateMount(m: Mount): Promise<void> {
    const key = mountKey(m);
    delete this.mountStateStore[key];                                        // fresh first-contact → full re-pull from the source
    this.mountScopes = this.mountScopes.filter((s) => s.runtime.key !== key); // drop the localGone scope so it rebuilds
    this.pendingBulkDeletes.delete(key);                                     // F5: drop any stale held-deletion review keyed to this mount
    this.pendingBulkPushes.delete(key);                                      // F2: drop any stale held-push review keyed to this mount
    this.clearRoMountEdits(key);                                            // F4: drop read-only-edit tracking on reinstate
    await this.ensureMountFolder(m.mountPoint);                              // re-create the dedicated folder now (visible immediately)
    await this.saveSettings();
    void this.reconcileMounts();
    this.log(`composed vaults: reinstating mount ${m.mountPoint} — re-pulling from the source`, true);
  }

  // Per-vault key for the persisted history floor + last-version (D0019). Owner-qualified so a shared
  // vault and an own vault of the same name never share state.
  private historyFloorKey(): string {
    return `${this.settings.vaultOwner ?? ""}/${this.settings.vaultId ?? ""}`;
  }
  // Normalized server host — part of the vault IDENTITY so the SAME owner/vault NAME on a DIFFERENT server is
  // a DIFFERENT vault (two servers trivially both host owner=""/vault="notes"; a server-blind key let one
  // overwrite the other's local files on a repoint — fix ③). Host only (scheme/port aside) stays stable
  // across an http/https or trailing-slash edit. (fix ③ 2026-08-01)
  private serverHost(): string {
    try { return new URL(this.settings.serverUrl).host.toLowerCase(); } // identity-exempt: a host name, not a path
    catch { return (this.settings.serverUrl ?? "").toLowerCase(); } // identity-exempt: a server address, not a path
  }
  // The D0047 guard's vault-identity key: server-qualified `host|owner/vault`. The `|` delimiter can occur
  // in neither a host (URL.host = alnum/dot/colon/hyphen) nor a vault name (lowercase/digits/dots/dash/
  // underscore), so an OLD (pre-fix-③, server-blind `owner/vault`) stored key — which lacks it — is
  // recognizable and grandfathered by the guard rather than forcing a spurious merge on upgrade.
  private vaultIdentityKey(): string {
    // E2EE (D0104, spec section 4.8): an encrypted vault's key gains `|tag` (the tag derives from k_id, so it
    // changes exactly when base identities would). A plaintext vault contributes no segment, so its key is
    // byte-identical to the pre-E2EE key and vaultKeyMismatch never trips on an existing vault.
    const tag = this.codec.encrypted ? `|${this.codec.tag}` : "";
    return `${this.serverHost()}|${this.settings.vaultOwner ?? ""}/${this.settings.vaultId ?? ""}${tag}`;
  }

  // Is this (version, floor) a deletion-history RESET vs what this device last synced? True if the
  // floor advanced past the stored floor (corrupt reindex / tombstone prune) OR the version rewound
  // below the stored last-version (a restore to an older snapshot). Both stores are persisted, so this
  // holds across a restart. Read-only (does not update the stores — noteHistory does that).
  private historyResetDetected(version: number, floor: number | undefined): boolean {
    const key = this.historyFloorKey();
    const sf = (this.settings.historyFloors ?? {})[key];
    const sv = (this.settings.lastVersions ?? {})[key];
    return (sf !== undefined && floor !== undefined && floor > sf)
        || (sv !== undefined && version < sv);
  }

  // Record the per-vault floor + last-version (persist only on change), and if a reset was detected
  // AND files were kept-and-pushed because absent-without-tombstone, surface ONE batched notice. Runs
  // after EVERY reconcile (connect + poll) and on the idle short-circuit (with empty `kept`).
  private noteHistory(version: number, floor: number | undefined, kept: string[]): void {
    const reset = kept.length > 0 && this.historyResetDetected(version, floor);
    const key = this.historyFloorKey();
    const floors = (this.settings.historyFloors ??= {});
    const versions = (this.settings.lastVersions ??= {});
    let changed = false;
    if (floor !== undefined && floors[key] !== floor) { floors[key] = floor; changed = true; }
    if (versions[key] !== version) { versions[key] = version; changed = true; }
    if (changed) void this.saveSettings();
    if (reset) {
      this.log(`server deletion history was reset — kept ${kept.length} local file(s) absent from the server: ${kept.slice(0, 50).join(", ")}${kept.length > 50 ? ` …(+${kept.length - 50} more)` : ""}`);
      new Notice(`SelfSync: the server's deletion history was reset. ${kept.length} file(s) on this device weren't on the server and were kept + re-uploaded. If any were deleted on another device, delete them here (full list in the sync log).`, 15000);
    }
  }

  // A "raw" adapter event for a hidden `.obsidian/` file (desktop). Filter to config paths we
  // sync, drop the echo of our own writes, then coalesce the burst and reconcile the changed
  // paths — so a plugin/theme/settings add/edit/remove syncs immediately, not on the next poll.
  // App returned to the foreground (mobile). Force a config re-scan on the next reconcile and kick one
  // now, so a config change that happened while suspended (here or on another device) syncs promptly
  // instead of waiting for the periodic tick. Cheap: the scan skips unchanged files by (size, mtime).
  private onResume() {
    if (this.unloading) return;
    // MOBILE (field 2026-08-02): a background suspend PAUSES the backoff reconnect timer (window.setTimeout),
    // and a `remote` event is DROPPED while disconnected (the engine ignores work until connected). So a
    // connection that failed/backed-off while suspended would NOT promptly re-attempt on resume — it looked
    // stuck with "nothing indicating it's rechecking". If we're disconnected, cancel the stale (paused)
    // backoff timer and re-attempt NOW (network/DNS is back on the foreground), and LOG it so the recheck is
    // visible. If connected, just re-assess (reconcile). ("off" = user-disconnected → leave it alone.)
    // A hold armed just before the app was backgrounded has a FROZEN timer (same cause as the backoff
    // timer below). Release it on resume so the light cannot come back showing "Syncing…" for a transfer
    // that finished while suspended; a settle with nothing deferred is a no-op (critique F1).
    if (this.lightDisplay.held) {
      if (this.lightTimer !== undefined) { window.clearTimeout(this.lightTimer); this.lightTimer = undefined; }
      this.dispatchLight({ kind: "settle" });
    }
    if (resumeAction(this.engine.getState()) === "connect") {
      if (this.reconnectTimer !== undefined) { window.clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
      this.log("app resumed — re-checking the connection");
      this.engine.enqueue({ kind: "connect" });
    } else {
      this.engine.enqueue({ kind: "remote" }); // connected → reconcile now rather than at the next poll tick
    }
    if (this.settings.configSync.enabled) this.lastConfigScanAt = 0; // also force a config re-scan
  }

  private lastConfigEventScanAt = 0;
  private configScanTimer?: number;
  // Trigger a config scan from a UI-event proxy (css-change / layout-change), COALESCED + RATE-LIMITED:
  // the first event fires promptly (wait ≈ 0); a burst (a plugin toggle emits several events) collapses
  // to one (a pending timer swallows the rest); steady navigation can't scan more than ~once per
  // CONFIG_EVENT_MIN_GAP_MS. The scan itself is cheap (skips unchanged files by size+mtime), so the
  // trigger needn't know WHAT changed — it just makes the scan due and kicks a reconcile.
  private scheduleConfigScan() {
    if (this.unloading || !this.settings.configSync.enabled || this.configScanTimer !== undefined) return;
    const wait = Math.max(0, CONFIG_EVENT_MIN_GAP_MS - (Date.now() - this.lastConfigEventScanAt));
    this.configScanTimer = window.setTimeout(() => {
      this.configScanTimer = undefined;
      if (this.unloading) return;
      this.lastConfigEventScanAt = Date.now();
      this.lastConfigScanAt = 0;               // config scan now due
      this.engine.enqueue({ kind: "remote" }); // run a reconcile now
    }, wait);
  }

  private onRawConfigEvent(path: string) {
    if (!this.api || this.unloading) return;
    if (!path.startsWith(".obsidian/")) return;                    // notes are handled by TFile events
    if (!this.settings.configSync.enabled) return;
    if (!shouldSync(path, this.settings.configSync, this.selfFolderId())) return; // out of scope / self folder
    // Drop the echo of OUR OWN write — but one-shot: consume the marker as soon as it's seen so
    // a genuine external edit to the same path RIGHT AFTER ours isn't masked for the whole window
    // (reconciling a stray echo is a safe no-op; silently dropping a real change is not). (CO-6)
    const wrote = this.recentSelfWrites.get(path);
    if (wrote !== undefined) {
      this.recentSelfWrites.delete(path);
      if (Date.now() - wrote < SELF_WRITE_WINDOW_MS) return; // within the window: this is our echo
    }
    // A raw event names a path; it does not say the path is a FILE. On Windows the watcher reports a
    // synced plugin or theme FOLDER whenever NTFS persists its last-access time (hourly, on any listing —
    // the config scan lists every synced folder every 30 s), with no write anywhere: measured in
    // e2e-obsidian/configclaim.pwspec.ts ARM B, eight folder events for five read-only listings. A folder is
    // never a synced item, so a claim for it is noise: a connected per-path pass settles it in about a second
    // as "in-sync" (reconcilePath's finally block) and the light blinks yellow for a change nobody made, while
    // a claim raised when no per-path pass runs (the engine not connected: syncengine drops path events) stands
    // until the next full or config pass. The owner saw ten such folders named again and again (st008 /
    // issue007; panel 2026-11-04 corrected the earlier "no pass can settle it"). Ask the adapter what the path
    // is, and buffer only a file (or an absent path, which is a deletion). The stat is async, so the decision
    // lands on the buffer when it resolves; the debounce absorbs the delay.
    void this.rawPathIsFolder(path).then((isFolder) => {
      if (isFolder || this.unloading) { if (isFolder) this.fileLog?.trace(`raw event ignored (folder, not a file): ${path}`); return; }
      this.rawBuffer.add(path);
      if (this.rawDebounce !== undefined) window.clearTimeout(this.rawDebounce);
      this.rawDebounce = window.setTimeout(() => void this.flushRawConfig(), RAW_DEBOUNCE_MS);
    });
  }
  // True only when the adapter POSITIVELY reports a folder. Absent (deleted) or unknown reads as "not a
  // folder" so a deletion still flows, and a stat fault degrades to the old behaviour rather than dropping
  // a real change. Each degrade names itself in the trace (panel 2026-11-04, PEDANT-3 F3): a silent fallback
  // on an adapter without stat, or one whose stat throws, would make a recurrence of issue007 unattributable.
  private async rawPathIsFolder(path: string): Promise<boolean> {
    const adapter = this.app.vault.adapter as unknown as { stat?: (p: string) => Promise<{ type?: string } | null> };
    if (typeof adapter.stat !== "function") { this.fileLog?.trace(`raw event: the adapter has no stat; ${path} is treated as a file`); return false; }
    try {
      const st = await adapter.stat(path);
      return st?.type === "folder";
    } catch (e) {
      this.fileLog?.trace(`raw event: stat failed for ${path} (${(e as Error)?.message ?? e}); treated as a file`);
      return false;
    }
  }

  // EFFECT: reconcile one path, then apply any live config reload it triggered. flushConfigReload
  // early-returns unless a `.obsidian/` file was actually written (pendingReload), so for a plain
  // note this is just the reconcile. THROWS on failure → engine offline + reconnect.
  private doReconcilePath(path: string, size: number): Promise<void> {
    return this.withSyncRelogin(() => this.reconcilePathOnce(path, size)); // fix ②: a mid-session token expiry self-heals once
  }
  private async reconcilePathOnce(path: string, size: number): Promise<void> {
    await reconcilePath(this.deps(), path, size);
    await this.flushConfigReload();
    this.flushConfigDeletions(); // issueDeletionProvenanceUnnotified: notify on a peer's synced-config removal
  }

  // Coalesced burst of raw config events → enqueue each changed path onto the ONE serial queue.
  // The engine drains + coalesces them (and drops them if not connected — the next connect's full
  // reconcile catches config too), and doReconcilePath applies the live reload.
  private flushRawConfig(): void {
    this.rawDebounce = undefined;
    const paths = [...this.rawBuffer]; this.rawBuffer.clear();
    if (this.unloading) return;
    for (const p of paths) { this.noteLocalChange(p); this.engine.enqueue({ kind: "path", path: p, size: this.localSizeOf(p) }); }
  }

  // Record that WE just wrote/removed a config path, so its "raw" echo is ignored. Prune the
  // stale entries opportunistically so the map can't grow without bound.
  markConfigSelfWrite(path: string) {
    const now = Date.now();
    this.recentSelfWrites.set(path, now);
    if (this.recentSelfWrites.size > 64) {
      for (const [p, t] of this.recentSelfWrites) if (now - t > SELF_WRITE_WINDOW_MS) this.recentSelfWrites.delete(p);
    }
  }

  // Local vault events are just PRODUCERS now: enqueue a {path} and let the engine serialize,
  // coalesce, run, and recover. (The engine drops path events until connected — the next connect's
  // full reconcile catches anything edited while offline via base comparison.)
  private onLocalEvent(f: TAbstractFile) {
    if (f instanceof TFile) { this.noteLocalChange(f.path); this.engine.enqueue({ kind: "path", path: f.path, size: f.stat.size }); this.nudgeMountForLocalPath(f.path); }
  }
  private onLocalDelete(path: string) {
    this.noteLocalChange(path);
    this.engine.enqueue({ kind: "path", path, size: 0 });
    this.nudgeMountForLocalPath(path);
  }
  private onLocalRename(file: TAbstractFile, oldPath: string) {
    if (file instanceof TFolder) { this.followMountPointRename(oldPath, file.path); return; }
    if (!(file instanceof TFile)) return;
    this.noteMoveIntoPullMount(oldPath, file.path);
    this.noteLocalChange(oldPath); this.noteLocalChange(file.path);
    this.engine.enqueue({ kind: "path", path: oldPath, size: 0 });     // old path removed
    this.engine.enqueue({ kind: "path", path: file.path, size: file.stat.size }); // new path created
    this.nudgeMountForLocalPath(oldPath); this.nudgeMountForLocalPath(file.path);
  }
  // Panel finding CV2 (2026-09-11): renaming/moving the mount-point FOLDER (or an ancestor of it) used to leave the
  // mount pointing at a folder that no longer exists — the mount held `localGone` (safe on the source side) while
  // the PRIMARY scope, which no longer excluded the new path, uploaded the peer's whole mounted subtree into the
  // user's own vault on every device (H-14 by one drag). The mount point now FOLLOWS the folder: the composition
  // stays intact and the primary never sees the subtree. If the new location is not a valid mount point (inside
  // .obsidian, overlapping another mount) the mount is left as it was and the user is told what happened.
  private followMountPointRename(oldFolder: string, newFolder: string): void {
    const oldN = normMountFolder(oldFolder), newN = normMountFolder(newFolder);
    if (!oldN || !newN || oldN === newN) return;
    const affected = this.mounts().filter((m) => { const mp = normMountFolder(m.mountPoint); return mp === oldN || mp.startsWith(oldN + "/"); });
    if (!affected.length) return;
    const moved = new Map(affected.map((m) => [mountKey(m), newN + normMountFolder(m.mountPoint).slice(oldN.length)] as const));
    const next = this.mounts().map((m) => moved.has(mountKey(m)) ? { ...m, mountPoint: moved.get(mountKey(m))! } : m);
    const problems = validateMounts(next);
    if (problems.length) {
      this.log(`composed vaults: the folder ${oldFolder} was renamed to ${newFolder}, but a mount can't follow it (${problems[0]}) — the mount still points at ${oldFolder}; rename the folder back, or remove and re-add the mount`, true);
      return;
    }
    this.settings.mounts = next;
    void this.saveSettings();
    this.mountScopes = []; this.closeMountSockets(); // rebuilt on the next pass from the moved definitions (their persisted base/cursor survive in mountStateStore)
    for (const m of affected) this.log(`composed vaults: mount ${m.mountPoint} now lives at ${moved.get(mountKey(m))} (the folder was renamed — the mount followed it)`, true);
    void this.reconcileMounts();
  }
  // Panel finding CV3 (2026-09-11): dragging a note INTO a pull (read-only) mount removes it from the primary vault on
  // every device (a move IS a delete at the old path) and strands the only copy in a folder no scope can upload.
  // The old toast described it as an "edit that won't sync back". Say what actually happened.
  private noteMoveIntoPullMount(oldPath: string, newPath: string): void {
    const into = this.activeMounts().find((m) => m.direction === "pull" && claimsLocal(m, newPath));
    if (!into || this.activeMounts().some((m) => claimsLocal(m, oldPath))) return;
    this.log(`'${oldPath}' was moved into ${into.mountPoint}, a read-only mounted folder: it has left your primary vault (other devices will remove it) and it will NOT be uploaded to the mount's source. Move it back out to keep syncing it, or use “Keep my edits” on the mount to copy it into your vault.`, true);
  }
  // issueMountRwPushBack: a local change under a mount point must trigger a FULL (local-scanning) reconcile of
  // THAT mount, so a SYNC mount PUSHES the edit to its source. The steady-state mount poll is source-driven
  // (it only reacts to the source's changes()), so without this a local-only edit — the source is unchanged —
  // is a no-op and never propagates. The primary engine excludes mount folders, so it can't handle this. The
  // re-entrancy guard in reconcileMounts coalesces a burst of edits; forceFull is idempotent.
  private nudgeMountForLocalPath(path: string): void {
    // F2: skip the echo of the mount's OWN pull-write (every io write marks recentSelfWrites within a 4s
    // window). Only a genuine USER edit should force a local-scanning pass — otherwise every pulled file would
    // upgrade the next poll to a full re-hash, de-optimizing the incremental delta path on an active source.
    // The claim-filter + echo-skip decision is pure (mounts.nudgeTarget) and unit-tested.
    const claimed = nudgeTarget(this.activeMounts(), path, (p) => {
      const wrote = this.recentSelfWrites.get(p);
      return wrote !== undefined && Date.now() - wrote < SELF_WRITE_WINDOW_MS;
    });
    if (!claimed) return;
    const scope = this.mountScopes.find((s) => s.runtime.key === mountKey(claimed));
    if (scope) scope.forceFull = true; // a live scope: scan local this pass and push the local change
    void this.reconcileMounts();       // a not-yet-built scope starts as a full pass anyway
  }

  // The persisted-data (data.json) schema version — bumped whenever the SHAPE of settings/base
  // changes, with a matching step in migratePersisted, so an old data.json is upgraded FORWARD
  // rather than silently mis-read (issueDataMigration). 1 = the current shape.
  private readonly dataSchemaVersion = 1;

  // Forward-migrate a loaded data.json to the current schema. A no-op today — v0/undefined → v1 is a
  // pure superset that DEFAULT_SETTINGS backfill already handles — but this is the SEAM: a future
  // shape change (e.g. a base-map key/hash format change) adds an `if (v < N) { …transform… }` step
  // here so upgraders migrate their data instead of the loader misreading or dropping it.
  private migratePersisted(data: any): any {
    if (!data || typeof data !== "object") return {};
    const v = typeof data.schemaVersion === "number" ? data.schemaVersion : 0;
    if (v < 1) { /* future: transform pre-v1 shapes here; v0→v1 is additive (handled by backfill) */ }
    return data;
  }

  async loadSettings() {
    // R12-CA3: a corrupt/truncated data.json (crash mid-save, hand-edit, or a newer-schema file a
    // rolled-back build can't parse) must NOT brick the plugin. Fall back to defaults + a clear
    // notice; the synced files on disk are untouched (worst case: an empty base → the next reconcile
    // re-syncs conservatively, never clobbering). Also harden each field against a non-array/non-object.
    let data: any = {};
    try { data = this.migratePersisted((await this.loadData()) ?? {}) ?? {}; }
    catch (e: any) { this.log(`WARNING: couldn't read saved settings/base (${e?.message ?? e}) — starting from defaults; your synced files are untouched`, true); }
    const s = (data && typeof data === "object" ? data.settings : undefined) ?? {};
    // Parse-don't-validate at the persistence boundary: parseSettings hardens every field + freshens each
    // nested collection (see settings.ts). loadSettings owns only the read + the separate BaseStore.
    this.settings = parseSettings(s);
    // noteConflicts array retired (D-conflict-model): note conflicts are now derived from the vault.
    this.base = new BaseStore(data.base && typeof data.base === "object" ? data.base : {});
    // Composed vaults (D0039): each mount's OWN persisted base + cursor, keyed by mountKey (the per-mount
    // analogue of the single `base`). VALIDATED at the boundary (B2) — a malformed entry is dropped so hostile
    // input (non-numeric cursor, garbage base) can never reach the reconcile engine; that mount starts fresh.
    this.mountStateStore = parseMountState(data.mountState);
    // R8-F1: GARBAGE-COLLECT orphaned per-mount state. Only removeMount prunes a key in-session, so a mount
    // whose identity changed OUTSIDE the UI (a hand-edited sourcePath/mountPoint → new mountKey, a future
    // edit-in-place flow, or an old-format key after a mountKey-shape change) would strand a full base snapshot
    // (hash + note text) in data.json forever → monotonic bloat, worst on mobile. Keep only keys that match a
    // CURRENTLY-CONFIGURED mount (this.mounts(), not activeMounts — a temporarily invalid/overlapping entry
    // keeps its base until fixed). A dropped key just re-first-contacts (non-destructive: preserveLocalFirstContact).
    const liveKeys = new Set(this.mounts().map(mountKey));
    for (const k of Object.keys(this.mountStateStore)) if (!liveKeys.has(k)) delete this.mountStateStore[k];
    // mountBaseFreshness (R8-F4): the CROSS-SESSION half — if we're loading ALREADY ON a mount's source (the
    // primary was switched onto it in a prior session and reopened here), that mount's persisted base is stale
    // for the same reason (the primary owned that folder while the mount was dormant). Drop it so a later
    // switch-away re-first-contacts rather than restoring a stale base. (The in-session half is switchToVault.)
    this.invalidateSelfReferentialMountBases(this.settings.vaultOwner ?? "", this.settings.vaultId ?? "");
  }
  async saveSettings() { await this.persist(); }
  // For a COSMETIC field that changes on every pass (lastSyncedAt): mark it dirty and let a long
  // debounce carry it, instead of paying a whole-data.json write per reconcile. data.json holds the base,
  // so one write is MEGABYTES on a real vault (measured: ~10.5 MB for 2,000 notes x 5 KB) - on Windows
  // with AV, or a cloud-synced vault, writing that every poll is what makes the host stutter and hang
  // (owner report 2026-09-16). Nothing is lost: any base or settings change persists it along the way,
  // and unload flushes.
  private schedulePersistLazy(): void {
    this.persistDirty = true;
    if (this.unloading || this.lazyPersistTimer !== undefined) return;
    this.lazyPersistTimer = window.setTimeout(() => { this.lazyPersistTimer = undefined; void this.writeIfDirty(); }, LAZY_PERSIST_MS);
  }
  // A PER-KEYSTROKE settings edit must not write data.json. persist() serializes the whole base map
  // (every entry, up to 1 MiB of text each - panel H4), so a text field wired to the immediate
  // saveSettings() re-stringified the entire base on the host main thread once per character, and typing
  // in a settings field froze Obsidian (field report 2026-09-15). The caller still applies the value to
  // this.settings at once - only the WRITE is coalesced onto the existing trailing-edge persist, and both
  // closing the settings tab (flushSettings) and unload flush it, so no edit can be lost.
  saveSettingsSoon(): void { this.schedulePersist(); }
  // Write NOW, cancelling a pending coalesced write: the settings tab calls this on close.
  async flushSettings(): Promise<void> {
    if (this.persistTimer !== undefined) { window.clearTimeout(this.persistTimer); this.persistTimer = undefined; }
    if (this.lazyPersistTimer !== undefined) { window.clearTimeout(this.lazyPersistTimer); this.lazyPersistTimer = undefined; }
    await this.writeIfDirty(); // a no-op when nothing is dirty, so closing the settings tab is free
  }
  // Panel H4 (2026-09-11): the base is persisted whole (every entry, up to 1 MiB of text each) and used to be written
  // on EVERY setBase — during a pass that is a continuous stringify+write loop of the entire data.json on the host's
  // main thread (and that many MB to flash per write on mobile). Coalesce into one write ~1.5 s after the last
  // change; unload and explicit saves flush immediately. Only the trailing-edge timing changed, not what is saved.
  private persistTimer?: number;
  private stallTimer?: number;        // main-thread stall heartbeat (cleared in onunload with the rest)
  private lazyPersistTimer?: number; // long-debounce carrier for cosmetic fields (see schedulePersistLazy)
  private persistDirty = false;      // has anything asked to be saved since the last write?
  private schedulePersist(): void {
    this.persistDirty = true;
    if (this.unloading) return; // the unload path flushes once itself
    if (this.persistTimer !== undefined) return;
    this.persistTimer = window.setTimeout(() => { this.persistTimer = undefined; void this.writeIfDirty(); }, PERSIST_DEBOUNCE_MS);
  }
  // CONC-1: SINGLE-FLIGHT persistence. reconcileAll fires `void persist()` once per setBase, so
  // dozens of saveData writes to the same data.json used to be in flight at once; on a store that
  // does tmp-write+rename (not internally serialized) they can land out of order, so an earlier
  // snapshot overwrites a later one and a base entry is LOST on disk — corrupting the next merge's
  // ancestor. Serialize instead: one writer at a time, and coalesce concurrent calls into a single
  // trailing write that re-snapshots the latest state, so the last write always reflects the newest base.
  private persistRun?: Promise<void>; // the write in progress, if any
  private persistPending = false;
  // Save NOW: the caller changed something. It marks the state itself, because callers that had to remember to did not:
  // every direct call was silently skipped, and a mount's records reached the disk only by luck (issue039).
  private persist(): Promise<void> { this.persistDirty = true; return this.writeIfDirty(); }
  // For timers and shutdown only. Resolves once everything dirty at the time of the call is on disk, including when a
  // write is already running: "drop the base BEFORE removing the file" (keepRoMountEdits) depends on that.
  private writeIfDirty(): Promise<void> {
    if (this.persistRun) { if (this.persistDirty) this.persistPending = true; return this.persistRun; }
    if (!this.persistDirty) return Promise.resolve(); // nothing changed → do not rewrite megabytes of base for nothing
    this.persistRun = this.writeAll().finally(() => { this.persistRun = undefined; });
    return this.persistRun;
  }
  private async writeAll(): Promise<void> {
    do {
      this.persistPending = false;
      this.persistDirty = false;
      // Snapshot INSIDE the loop so a coalesced trailing write captures the latest base/settings.
      const snapshot = { schemaVersion: this.dataSchemaVersion, settings: this.settings, base: this.base.toJSON(), mountState: this.mountStateStore };
      // The breadcrumb carries the SIZE: a hang inside this write leaves a `beg persist bytes=N` with no
      // `end`, which both names the culprit and says how much was being written.
      const done = this.fileLog?.begin("persist", `entries=${this.base.paths().length} bytes=${JSON.stringify(snapshot).length}`);
      try { await this.saveData(snapshot); done?.(); }
      catch (e: any) { done?.(`FAILED ${e?.message ?? e}`); this.log(`WARNING: could not save settings/base: ${e?.message ?? e}`, true); }
    } while (this.persistPending);
  }
}

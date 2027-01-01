import { App, PluginSettingTab, Setting, SettingGroup, Notice, Platform, AbstractInputSuggest, ExtraButtonComponent, ButtonComponent, setIcon } from "obsidian";
import { gateButtons, type BusyGate } from "./busygate";
import type SelfSyncPlugin from "./main";
import { copyText } from "./clipboard";
import { addExcluded, removeExcluded, matchFolders } from "./excludedFolders";

// Folder-path autocomplete for the excluded-folders input: a thin adapter over the pure matchFolders,
// fed the live vault folder list. All ranking logic stays pure + unit-tested (excludedFolders.test).
class FolderSuggest extends AbstractInputSuggest<string> {
  constructor(app: App, inputEl: HTMLInputElement, private folders: () => string[]) { super(app, inputEl); }
  getSuggestions(query: string): string[] { return matchFolders(query, this.folders()); }
  renderSuggestion(value: string, el: HTMLElement): void { el.setText(value); }
  selectSuggestion(value: string): void { this.setValue(value); this.close(); }
}
import { ConfigSyncSelection, DEFAULT_CONFIG_SYNC, groupConfigConflicts, ConfigSurface } from "./configsync";
import type { LogLevel } from "./filelog";

// One trailing settings re-render per burst of refresh callbacks (a plugin update fires many).
const SETTINGS_REFRESH_COALESCE_MS = 150;

// Which part of the tab an event actually affects. A scope keeps an event-driven refresh PROPORTIONAL to
// what changed; "all" is reserved for a structural change (sign-out, vault switch, config sync on/off).
export type RefreshScope = "status" | "connection" | "config" | "conflicts" | "mounts" | "advanced" | "all";
import { DEFAULT_IGNORED_TIMESTAMP_KEYS, validateTimestampKey } from "./frontmatter";
import { ConfigDirectionModal } from "./configdir";
import { confirmModal, promptModal } from "./confirm";
import { pushPreviewModal } from "./pushpreviewmodal";
import { Mount, parseMounts } from "./mounts";
import { mountKey } from "./mountengine";
import { MountEditModal, mountRowLabel, mountStateLabel } from "./mountsettings";
import { RecipeImportModal } from "./recipeui";
import { encodeCompositionRecipe } from "./composition-recipe";
import { light } from "./syncstate";
import { DeviceLinkModal } from "./devicelink";
import { SwitchVaultModal } from "./vaultswitch";
import { ChangePasswordModal, ShareManageModal } from "./accountui";
import { FailureKind } from "./connstate";
import { DELETE_VAULT_WARNING } from "./e2ee/flows";

// Case-insensitive set equality for the ignored-date-field list (so "Restore defaults" only shows when the
// list has genuinely drifted from the defaults, regardless of order/case).
function sameKeySet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const norm = (xs: readonly string[]) => new Set(xs.map((x) => x.toLowerCase()));
  const bs = norm(b);
  return [...norm(a)].every((x) => bs.has(x));
}

export interface SelfSyncSettings {
  serverUrl: string;
  username: string;
  password: string;
  deviceName: string; // shown in conflict-copy filenames; blank = auto
  vaultId: string;    // which server-side vault this Obsidian vault syncs to
  configSync: ConfigSyncSelection; // which .obsidian/ config surfaces to sync (see configsync.ts)
  // When to notify that a SYNCED config/plugin change arrived, by its SOURCE (never by vault shared/private
  // status): "user" (default) notifies only when ANOTHER PERSON (a different account) made the change —
  // your own devices stay silent; "userDevice" also notifies when it was YOU but from a DIFFERENT device.
  // The decision keys on the server-authenticated author + the stable device UUID (see configChangeSource).
  configChangeNotify: "user" | "userDevice";
  // Set-and-forget plugin sync (nPluginSyncAutopilot). When true: a plugin you install HERE, and a plugin
  // from another of YOUR OWN devices (same authenticated account), is auto-added to the synced allowlist —
  // no tab visit. A plugin added by ANOTHER PERSON never auto-adopts; it waits for your explicit approval
  // (a toast + the "Awaiting your approval" list). Default false — auto-propagating plugin CODE is
  // security-sensitive, so it's opt-in.
  autoSyncNewPlugins: boolean;
  authToken?: string;    // cached bearer token to skip re-login (B7 makes server tokens durable/revocable)
  lastSyncedAt?: number; // epoch ms of the last successful reconcile; shown in the status card
  editorStatus: boolean; // opt-in: also show a sync-status indicator in the editor view
  // Threshold for the on-disk log (filelog.ts). "info" by default: the only record that survives a host
  // force-kill. "trace" is the live-hunt setting; "off" writes nothing.
  logLevel?: LogLevel;
  // How to announce a file skipped for being over this device's size cap: never (default - the log still
  // records it), once per file per session, or every time it is skipped.
  sizeSkipNotice?: "never" | "once" | "always";
  vaultOwner?: string;   // set when the current vault is shared BY someone else (their username); empty/undefined = own vault
  vaultReadOnly?: boolean; // the current (shared) vault is read-only for us — pull only, never push
  storePassword: boolean; // keep the password on this device for silent re-login; off = token-only (re-enter when the session expires)
  maxSyncMB: number; // per-file size cap for THIS device (MB). Files larger than this are skipped here; raise with care on mobile (files buffer in RAM). The server enforces its own ceiling (MAX_FILE_MB).
  bulkDeleteStrategy: "off" | "count" | "percent"; // confirm a large INCOMING deletion batch before applying it locally? (D0041). Your own (outgoing) deletes are never gated.
  bulkDeleteThreshold: number; // the threshold value — a file COUNT (count) or a PERCENT of the synced set (percent).
  skipForeignArtefacts: boolean; // leave OTHER sync tools' bookkeeping (Syncthing/Dropbox/Nextcloud conflict copies, markers, version folders, lock files) to that tool — never synced, never read as deletions (SR-47)
  configConflicts: string[]; // `.obsidian/` paths whose sync diverged (removal or both-edited) and await user adjudication (see reconcile + ConfigConflictModal)
  // NOTE conflicts are NOT stored here — they are DERIVED from the vault's conflict-copy files
  // (deriveNoteConflicts, D-conflict-model), so the list/count/modal can never drift from reality.
  // A vault-switch resolution awaiting the next reconnect. PERSISTED (R12-CA1) so a restart between
  // writing the new vaultId and applying the switch replays the chosen mode (download/upload/merge)
  // — otherwise the reconnect would do a plain MERGE against the OLD vault's stale base, silently
  // downgrading an authoritative overwrite and mis-merging same-named files.
  pendingSwitch?: "download" | "upload" | "merge";
  // D0019: the deletion-history floor this device last synced at, per vault (key = `owner/vaultId`).
  // When the server's floor advances past the stored one (a rebuild-from-disk reindex reset the
  // deletion history), the client stays conservative (keep + push) and shows ONE batched notice
  // instead of silently resurrecting. Persisted (state.version is ephemeral) so it works across
  // sessions — the common case is the server being reindexed while this device was offline.
  historyFloors?: Record<string, number>;
  // D0019 / critique-R8: the last server version this device synced at, per vault (key = `owner/vaultId`).
  // Persisted (state.version is ephemeral, reset each session) so a version REWIND that happened while
  // this device was offline (a restore to an older snapshot) is still detected as a history reset —
  // the in-memory rewind check alone is dead across a restart. Same fresh-per-instance handling as
  // historyFloors (omitted from DEFAULT_SETTINGS, lazily `??= {}`).
  lastVersions?: Record<string, number>;
  // D0047 guard for the vault-change-skips-transition class: the `owner/vaultId` the persisted base belongs
  // to. On connect, if it doesn't match the vault we're about to sync (any path changed the vault without
  // going through switchTo), the base is FOREIGN and reconciling against it could silently overwrite — so we
  // force a safe merge-switch (clears the base). Stamped after each successful connect. Per-device (settings
  // never sync); omitted from DEFAULT_SETTINGS.
  baseVaultKey?: string;
  // E2EE custody (D0105, spec section 4.8): per vault (key = `owner/vaultId`, like historyFloors), the pinned
  // {e2eeVaultId, vk} this device enrolled with. `vk` presence IS the encrypted flag. The encryption password is
  // never stored, and no digest of the keyring is pinned (a future re-wrap must not force a re-enrol). The codec
  // is never changed by a server answer: a different vault_id or a 404 under a pinned name blocks the link.
  // Per-device (settings never sync); omitted from DEFAULT_SETTINGS. vk is 64 hex chars, e2eeVaultId base64.
  e2ee?: Record<string, { e2eeVaultId: string; vk: string }>;
  // This device's STABLE provenance UUID (change attribution). Minted once (crypto.randomUUID) and stamped
  // on every commit so peers can tell WHO wrote a change; identity is this UUID, not the mutable deviceName,
  // so a rename can't impersonate another device. Per-device (settings never sync); omitted from
  // DEFAULT_SETTINGS and lazily created by plugin.deviceId() on first use.
  deviceId?: string;
  // Plugin ids the auto-sync autopilot has already OBSERVED (per-device; omitted from DEFAULT_SETTINGS,
  // lazily []). The autopilot auto-adds a plugin only the FIRST time it sees it (not in this set), so once
  // you've un-ticked an auto-added plugin it stays un-synced — the policy never fights a manual choice.
  autopilotSeen?: string[];
  // Composed-vault MOUNTS (D0039, nComposedVaults) — a source-vault subfolder composed into a local subfolder,
  // data-only + directional. Per-device (composition is a local choice, like the primary target; never synced).
  // Omitted from DEFAULT_SETTINGS (lazily []); parsed + validated in parseSettings (invalid entries dropped).
  mounts?: Mount[];
  // Timestamp-ignore (the redesigned feature — SelfSync NEVER writes note timestamps). When on, a diff that
  // is only a TIMESTAMP-VALUED frontmatter key is excluded from sync change-detection, so it never causes a
  // conflict. Identity-only; it never edits a note. ON by default (safe: never writes; value-shape gated).
  ignoreTimestampChanges: boolean;
  // Frontmatter key patterns whose timestamp-valued lines are ignored. A trailing `*` is a prefix wildcard
  // (e.g. `updated-*` for per-device keys). Defaults to DEFAULT_IGNORED_TIMESTAMP_KEYS.
  ignoredTimestampKeys: string[];
  excludedFolders: string[]; // folders where timestamp-only diffs are NOT ignored (they sync raw; EOL/BOM still normalized)
}
export const DEFAULT_SETTINGS: SelfSyncSettings = {
  // First-run defaults are BLANK — a fresh install is "not configured" (see the `configured`
  // check below), which routes to the setup wizard where the user enters their own server URL
  // and account. Never ship a baked-in server address or (worse) a guessable credential.
  serverUrl: "",
  username: "",
  password: "",
  deviceName: "",
  vaultId: "default",
  configSync: { ...DEFAULT_CONFIG_SYNC },
  configChangeNotify: "user", // notify only on ANOTHER PERSON's synced config change (your own devices stay silent)
  autoSyncNewPlugins: false,  // opt-in: auto-sync your own new plugins everywhere; a peer's still needs approval
  authToken: undefined,
  lastSyncedAt: undefined,
  editorStatus: false,
  logLevel: "info",
  sizeSkipNotice: "never",
  vaultOwner: undefined,
  vaultReadOnly: false,
  // SEC-CMMC (IA.3.5.10): default to TOKEN-ONLY — do NOT persist the plaintext password on the device.
  // The revocable bearer token is stored instead; the user re-enters the password only when the session
  // expires. A user can opt back into stored-password for silent re-login, accepting the at-rest exposure.
  storePassword: false,
  maxSyncMB: 200, // default per-file sync cap (MB); was hard-coded 50 (mobile) / 200 (desktop)
  bulkDeleteStrategy: "count", // D0041: by default, confirm before applying an incoming deletion of more than…
  bulkDeleteThreshold: 10,     // …10 files (absolute; a % nags on small vaults)
  skipForeignArtefacts: true,  // SR-47: another sync tool's artefacts are its own, not content to propagate
  configConflicts: [],
  // Timestamp-ignore (identity-only, default ON — it never writes notes; see the field docs above).
  ignoreTimestampChanges: true,
  ignoredTimestampKeys: [...DEFAULT_IGNORED_TIMESTAMP_KEYS],
  excludedFolders: [],
  // historyFloors intentionally omitted here: a module-level object literal in DEFAULT_SETTINGS
  // would be ALIASED across instances by Object.assign (a shared-mutable-default bug). It's created
  // fresh per instance by `this.settings.historyFloors ??= {}` on first use in doReconcileAll (D0019).
};

// Parse an untrusted persisted settings object (the `settings` sub-object of data.json) into a fully-
// hardened SelfSyncSettings — parse-don't-validate at the persistence boundary (issuePatternUntagged
// ShouldAdopt). Every field is defaulted from DEFAULT_SETTINGS, and each nested collection is rebuilt as a
// FRESH instance with its own type guard, so a corrupt / partial / hand-edited / hostile data.json can
// never leave a field aliasing a module constant (a shared-mutable bug) or holding the wrong type. The
// loader (loadSettings) then owns only the read + the separate BaseStore; the settings SHAPE is defined
// and defended here, right next to DEFAULT_SETTINGS, so the two can't drift.
export function parseSettings(raw: unknown): SelfSyncSettings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Partial<SelfSyncSettings> & { configSync?: Partial<ConfigSyncSelection> };
  const out = Object.assign({}, DEFAULT_SETTINGS, s);
  // Fresh, fully-defaulted configSync (never share the module constant; backfill categories added since
  // this vault last saved), each nested collection its own fresh instance so in-place mutation can't reach
  // DEFAULT_CONFIG_SYNC.
  out.configSync = { ...DEFAULT_CONFIG_SYNC, ...(s.configSync ?? {}) };
  out.configSync.pluginAllow = [...(s.configSync?.pluginAllow ?? [])];
  out.configSync.pluginDir = { ...(s.configSync?.pluginDir ?? {}) };
  // Fresh array (the adjudication queue is mutated in place); a non-array persisted value → empty.
  out.configConflicts = Array.isArray(s.configConflicts) ? [...s.configConflicts] : [];
  // Fresh array (mutated in place by add/remove); a non-array persisted value → empty.
  out.excludedFolders = Array.isArray(s.excludedFolders) ? [...s.excludedFolders] : [];
  // Provenance fields: a stable per-device UUID (kept only if it's a non-empty string; else re-minted
  // lazily) and the notify mode (only the two known values; anything else → the safe "user" default).
  out.deviceId = typeof s.deviceId === "string" && s.deviceId ? s.deviceId : undefined;
  out.configChangeNotify = s.configChangeNotify === "userDevice" ? "userDevice" : "user";
  // E2EE pins (D0105): keep only well-formed entries (a 64-hex vk and a non-empty id); anything else is dropped,
  // never half-trusted. A fresh object per instance, like the other per-vault maps.
  {
    const pins: Record<string, { e2eeVaultId: string; vk: string }> = {};
    const raw = s.e2ee;
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const e = v as { e2eeVaultId?: unknown; vk?: unknown } | undefined;
        // a 16-byte id in canonical base64 (24 chars ending in ==, see e2ee/bytes fromB64) and a 64-hex vk
        if (e && typeof e.e2eeVaultId === "string" && /^[A-Za-z0-9+/]{22}==$/.test(e.e2eeVaultId) && typeof e.vk === "string" && /^[0-9a-f]{64}$/.test(e.vk)) {
          pins[k] = { e2eeVaultId: e.e2eeVaultId, vk: e.vk };
        }
      }
    }
    out.e2ee = Object.keys(pins).length ? pins : undefined;
  }
  // Canonicalize the username to lowercase (issueUsernameNotCanonicalized): the SERVER lowercases usernames
  // (auth.rs to_ascii_lowercase), but the client persisted them as-typed — so every `x === settings.username`
  // comparison against a server-authenticated value (the plugin-autopilot "is this plugin mine?" gate, the
  // config-change "who changed this?" author check, the self-owned-vault check) silently broke for a
  // capitalized username. Normalizing HERE (the persistence boundary) makes the whole client agree with the
  // server; login/register/redeem still work (the server lowercases its side identically). This also MIGRATES
  // an existing as-typed username on the next load.
  if (typeof out.username === "string") out.username = out.username.trim().toLowerCase();
  // D0041 bulk-delete confirmation: strategy is one of the three known values (default "count"); the threshold
  // is a whole number > 0 (default 10) — a bad/absent value falls back so the control can never be un-usable.
  out.bulkDeleteStrategy = s.bulkDeleteStrategy === "off" || s.bulkDeleteStrategy === "percent" ? s.bulkDeleteStrategy : "count";
  { const n = Math.floor(Number(s.bulkDeleteThreshold)); out.bulkDeleteThreshold = Number.isFinite(n) && n > 0 ? n : 10; }
  out.skipForeignArtefacts = s.skipForeignArtefacts !== false; // default ON; only an explicit false turns it off
  out.autoSyncNewPlugins = s.autoSyncNewPlugins === true; // opt-in; any non-true persisted value → off
  out.autopilotSeen = Array.isArray(s.autopilotSeen) ? [...new Set(s.autopilotSeen.filter((x): x is string => typeof x === "string"))] : undefined;
  { const m = parseMounts(s.mounts); out.mounts = m.length ? m : undefined; } // composed-vault mounts (D0039), normalized + malformed-dropped
  // Migrate the retired 1.7-1.8 "embed timestamps" (which WROTE notes) to the identity-only "ignore
  // timestamp changes". Default ON for everyone — it never edits files and is value-shape gated, so even a
  // vault that never touched the old feature gets conflict suppression + the always-on EOL/BOM fix. Honor an
  // explicit new-field value if present; otherwise default on regardless of the old boolean.
  const legacy = s as Partial<{ ignoreTimestampChanges: boolean; ignoredTimestampKeys: string[]; timestampCreatedKey: string; timestampUpdatedKey: string }>;
  out.ignoreTimestampChanges = typeof legacy.ignoreTimestampChanges === "boolean" ? legacy.ignoreTimestampChanges : true;
  out.ignoredTimestampKeys = Array.isArray(legacy.ignoredTimestampKeys) && legacy.ignoredTimestampKeys.length
    ? [...legacy.ignoredTimestampKeys]
    : [...new Set([
        ...(legacy.timestampCreatedKey ? [legacy.timestampCreatedKey] : []),
        ...(legacy.timestampUpdatedKey ? [legacy.timestampUpdatedKey] : []),
        ...DEFAULT_IGNORED_TIMESTAMP_KEYS,
      ])];
  // Drop retired fields so a migrated data.json doesn't carry dead keys forward.
  const bag = out as unknown as Record<string, unknown>;
  for (const k of ["embeddedTimestamps", "timestampCreatedKey", "timestampUpdatedKey", "driveFsTimes", "timestampBackfill"]) delete bag[k];
  return out;
}

export class SelfSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: SelfSyncPlugin) { super(app, plugin); }
  // issueMountSharedDirectionToggle: the set of SHARED sources ("owner/vaultId") the user holds a read-WRITE
  // grant on — so the in-row Pull<->Sync direction toggle can be offered for them too (not only own vaults).
  // Loaded lazily, once per tab lifetime, when a shared mount first appears (the grant set changes rarely). A
  // shared read-only source stays non-toggleable (correct — the grant forbids writing).
  private sharedWritable = new Set<string>();
  private sharedWritableRequested = false;
  private async loadSharedWritable(): Promise<void> {
    const done = this.plugin.fileLog?.begin("loadSharedWritable", "", "info"); // a NETWORK call from a render
    try {
      const shared = await this.plugin.listSharedVaults();
      const set = new Set(shared.filter((v) => v.perm === "readWrite").map((v) => `${v.owner}/${v.vault}`));
      const changed = set.size !== this.sharedWritable.size || [...set].some((k) => !this.sharedWritable.has(k));
      this.sharedWritable = set;
      if (changed) this.display(); // re-render so a shared-RW mount's toggle appears once the grants load
    } catch (e: any) { this.plugin.fileLog?.warn(`loadSharedWritable failed: ${e?.message ?? e}`); /* leave shared sources non-writable — the safe default */ }
    finally { done?.(); }
  }
  // ---- section-scoped rendering (event-driven) ----------------------------------------------------
  // Each section lives in its own child element with its renderer kept beside it, so an event that only
  // affects one section costs ONE small render instead of a whole-tab rebuild. Keyed, so a burst of events
  // for the same scope collapses to a single render of that scope.
  private sections = new Map<RefreshScope, { el: HTMLElement; render: (el: HTMLElement) => void }>();
  private pendingScopes = new Map<RefreshScope, Set<string>>(); // scope -> the reasons queued for it

  private mountSection(key: RefreshScope, parent: HTMLElement, render: (el: HTMLElement) => void): void {
    const el = parent.createDiv({ cls: `selfsync-section selfsync-section-${key}` });
    this.sections.set(key, { el, render });
    this.renderSection(key, "tab render");
  }

  private renderSection(key: RefreshScope, reason: string): void {
    const sec = this.sections.get(key);
    // Gate on the tab being OPEN (hide() clears the registry), not on el.isConnected: a settings container
    // is not necessarily attached to the document, so isConnected would silently skip every render.
    if (!sec) return;
    // The reason is in the span, so a repeating render names its producer in an info-level log (issue009).
    const done = this.plugin.fileLog?.begin(`section.${key}`, `(${reason})`, "info");
    try { sec.el.empty(); sec.render(sec.el); } finally { done?.(); }
  }

  /**
   * A change happened; re-render the affected SCOPE only. Coalesced on a trailing timer so a burst (a
   * plugin update writes many config files, each firing a callback) costs one render per scope, not one
   * per event. `all` means a structural change and falls back to the whole tab.
   */
  private requestRefresh(scope: RefreshScope, reason: string): void {
    this.plugin.fileLog?.debug(`settings refresh requested: ${scope} (${reason})`);
    const reasons = this.pendingScopes.get(scope);
    if (reasons) reasons.add(reason); else this.pendingScopes.set(scope, new Set([reason]));
    if (this.refreshTimer !== undefined) return;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = undefined;
      const scopes = new Map(this.pendingScopes);
      this.pendingScopes.clear();
      const all = scopes.get("all");
      if (all) { this.plugin.fileLog?.info(`settings rebuild (all): ${[...all].join("; ")}`); this.display(); return; }
      for (const [key, why] of scopes) this.renderSection(key, [...why].join("; "));
    }, SETTINGS_REFRESH_COALESCE_MS);
  }
  private statusGroup?: SettingGroup;
  private conflictGate?: BusyGate; // the Conflicts "Resolve" buttons read "Analyzing files…" while a pass runs (busygate.ts)
  private pluginsExpanded?: boolean; // persists the synced-plugins list expand state across re-renders
  // Per-plugin "already in sync" cache (id → converged?) for the Push/Pull grey-out: applied instantly on a
  // re-render (no flicker) and refreshed async each render; an entry is dropped after a push/pull. Cleared on
  // hide() so a re-open re-checks fresh state.
  private pluginCleanCache = new Map<string, boolean>();
  // Convergence walks in flight, keyed by plugin id, so a re-render ATTACHES to a running walk instead of
  // starting a duplicate; and a single chain so they run one at a time rather than ten at once.
  private cleanInFlight = new Map<string, Promise<boolean>>();
  private cleanQueue: Promise<void> = Promise.resolve();
  private refreshTimer?: number; // trailing-edge coalescing for settingsRefresh
  private timestampExpanded?: boolean; // persists the (default-collapsed) Timestamp-changes section state
  private advancedExpanded?: boolean; // persists the (default-collapsed) Advanced section state
  private mountsExpanded?: boolean;   // persists the (default-collapsed) Composed vaults section state

  // Section order answers "is my sync working?" FIRST (the live Status hero), then "what/how do I
  // sync" (Connection facts + What syncs), then the rarely-touched controls (collapsed). Each section
  // is a native SettingGroup so the heading renders OUTSIDE a single cohesive card (how Obsidian +
  // card themes group settings). The Status hero is a member group so FSM ticks refresh JUST its row
  // in place (fillStatus) — no whole-tab rebuild that would drop focus/scroll in the sections below.
  display(): void {
    const done = this.plugin.fileLog?.begin("settings.display", "", "info");
    try { this.displayBody(); } finally { done?.(); }
    // PAST the render. The 1.30.31 capture ends with settings.display completing in 54ms and then silence,
    // so the freeze is no longer in our render - it is in what runs after it. These three markers say WHICH
    // stage stopped turning: the microtask queue, the timer queue, or the frame (layout/paint). A microtask
    // line with no frame line means the JS thread is fine and the host is stuck painting; no lines at all
    // means the thread itself died. Once per pane open, so they cost nothing.
    const log = this.plugin.fileLog;
    void Promise.resolve().then(() => log?.info("post-render: microtask ran"));
    window.setTimeout(() => log?.info("post-render: timer ran"), 0);
    window.requestAnimationFrame(() => log?.info("post-render: frame painted"));
  }
  private displayBody(): void {
    const { containerEl } = this;
    // PRESERVE SCROLL across the rebuild (owner-reported: toggling a control jumped the page to the top). Many
    // handlers call display() — a full containerEl.empty()+rebuild — which otherwise discards the scroll
    // position. Capture the scrolling ancestor's scrollTop BEFORE emptying (its metrics are still valid) and
    // restore it after; the sections rebuild at the same heights, so the user stays put. Centralised here so
    // EVERY re-render is covered, not by per-handler vigilance.
    const scroller = this.scrollEl();
    const savedTop = scroller?.scrollTop ?? 0;
    containerEl.empty();
    const s = this.plugin.settings;
    const configured = Boolean(s.vaultId && s.serverUrl && s.username);

    // ① STATUS — the live sync state, first (the reason you opened settings).
    this.statusGroup = new SettingGroup(containerEl).setHeading("Status");
    this.fillStatus();
    this.plugin.statusListener = () => this.fillStatus();
    // Coalesced: a plugin update (BRAT) writes many config files, each firing a refresh callback, and each
    // rebuilt the entire tab. One trailing render per burst instead (the captured hang showed two full
    // renders 62ms apart, each fanning out a walk per synced plugin).
    // EVENT-DRIVEN, SCOPED. This used to be `() => this.display()`: any of seventeen callbacks rebuilt the
    // WHOLE tab, and the 1.30.32 capture caught the consequence — settings.display running every ~300ms at
    // 85ms a time, indefinitely, which is what made an otherwise trivial modal take seconds to appear. A
    // refresh now names its SCOPE, and only that section's container is re-rendered; `all` remains for a
    // genuine structural change (sign-out, vault switch, config-sync turned on/off).
    this.plugin.settingsRefresh = (scope, reason) => this.requestRefresh(scope, reason);
    if (configured) {
      // Each section owns its own container element, so it can be re-rendered alone. The bracket in the
      // breadcrumb log names the section, so a slow or hung render localises to one of them.
      this.mountSection("connection", containerEl, (el) => this.renderConnection(el, s));   // ② server / account / vault facts + manage actions
      this.mountSection("config", containerEl, (el) => this.renderWhatSyncs(el, s));        // ③ the opt-in .obsidian config-sync scope
      this.mountSection("conflicts", containerEl, (el) => this.renderConflicts(el));        // ④ only when a manual choice is pending
      this.mountSection("mounts", containerEl, (el) => this.renderComposedVaults(el, s));   // ⑤ compose folders from other vaults (collapsed by default)
      this.mountSection("advanced", containerEl, (el) => this.renderAdvanced(el, s));       // ⑥ collapsed by default
      this.renderIgnoreTimestamps(containerEl, s); // ⑦ collapsed by default — identity-only timestamp masking
    } // else unconfigured: only the Status hero + Set up / Redeem buttons

    if (scroller && savedTop) scroller.scrollTop = savedTop; // stay where the user was, don't jump to the top
  }

  // The nearest SCROLLING ancestor of the settings content — the element whose scrollTop we preserve across a
  // rebuild. Called while the OLD content is still mounted, so scroll metrics are valid; walks up from
  // containerEl and falls back to it. (The scroller is an ancestor that survives containerEl.empty().)
  private scrollEl(): HTMLElement | null {
    for (let el: HTMLElement | null = this.containerEl; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight + 1) {
        const oy = getComputedStyle(el).overflowY;
        if (oy === "auto" || oy === "scroll") return el;
      }
    }
    return this.containerEl;
  }

  hide(): void { if (this.refreshTimer !== undefined) { window.clearTimeout(this.refreshTimer); this.refreshTimer = undefined; } void this.plugin.flushSettings(); this.conflictGate?.dispose(); this.conflictGate = undefined; this.plugin.statusListener = undefined; this.plugin.settingsRefresh = undefined; this.pluginCleanCache.clear(); this.cleanInFlight.clear(); this.sections.clear(); this.pendingScopes.clear(); } // stop live-refreshing once closed; re-check convergence on re-open

  // Just the relative time ("2m ago" / "just now" / a clock time), or "—".
  private lastSyncedAgo(s: SelfSyncSettings): string {
    if (!s.lastSyncedAt) return "—";
    const mins = Math.round((Date.now() - s.lastSyncedAt) / 60000);
    if (mins <= 0) return "just now";
    if (mins < 60) return `${mins}m ago`;
    return new Date(s.lastSyncedAt).toLocaleTimeString();
  }

  // One connection fact: label on the LEFT (row name), value on the RIGHT (control area), with an
  // optional management action button after the value — the old "Manage" section folded in here.
  private factRow(g: SettingGroup, label: string, value: string, extra?: (st: Setting) => void): void {
    // The value goes in the DESCRIPTION (full-width, wraps) — not an inline control-area span. A long
    // value (e.g. the server URL) otherwise competes with the action buttons for width and pushes them
    // off the card on a narrow screen (owner-reported overflow). The control row then holds only buttons.
    g.addSetting((st) => {
      st.setName(label).setDesc(value);
      extra?.(st);
    });
  }

  // A button with a leading lucide glyph + label. Native icons (theme-coloured, identical on every
  // device — unlike emoji, which render inconsistently and can't take the warning tint). `warn` marks
  // a destructive/exit action (red). The label stays, so the button reads clearly on mobile.
  private iconBtn(b: ButtonComponent, icon: string, text: string, warn = false): ButtonComponent {
    b.setButtonText(text);
    b.buttonEl.addClass("selfsync-icon-btn");
    const ic = b.buttonEl.createSpan({ cls: "selfsync-btn-icon" });
    setIcon(ic, icon);
    b.buttonEl.insertBefore(ic, b.buttonEl.firstChild);
    if (warn) b.setWarning();
    return b;
  }

  // Fill the STATUS hero (into the group's listEl, so an FSM tick refreshes just this row). It answers
  // "is my sync working?" at a glance: a coloured dot + the live state label, last-synced as the
  // sub-line, and a fix action ONLY when the link is down. A pure projection of the sync FSM — the
  // status IS the diagnosis (no separate "Diagnose" probe that could falsely say "all good", an L-5 gap).
  private fillStatus(): void {
    const done = this.plugin.fileLog?.begin("settings.fillStatus", "", "debug");
    try { this.fillStatusBody(); } finally { done?.(); }
  }
  private fillStatusBody(): void {
    const g = this.statusGroup;
    if (!g) return;
    g.listEl.empty();
    const s = this.plugin.settings;
    const configured = Boolean(s.vaultId && s.serverUrl && s.username);

    if (!configured) {
      g.addSetting((st) => st.setName("Not set up").setDesc("Sync your notes to your own server, or accept a vault someone shared with you.")
        .addButton((b) => this.iconBtn(b, "settings", "Set up SelfSync").setCta().onClick(() => this.plugin.openSetup()))
        // A brand-new recipient's entry point — accepting a shared vault shouldn't require first
        // knowing to open "Set up" and paste a link into a field labelled for setup links.
        .addButton((b) => this.iconBtn(b, "ticket", "Redeem a share link").onClick(() => this.plugin.openRedeem())));
      return;
    }

    const phase = this.plugin.statusText(); // PRIMARY FSM Phase (drives the label + the Reconnect affordance)
    const disp = this.plugin.statusDisplay(phase); // label + detail (pure projection: Fully synced / Syncing… N pending / …)
    const issue = this.plugin.getLastIssue();
    // R10-F1: paint the dot from the FOLDED phase (primary + composed-vault mount health) — the SAME phase the
    // ribbon light uses — so a down/failed mount escalates the hero dot instead of showing green here (this is
    // the place the user opens to check "is my sync working?"). The label stays primary-honest; the mount
    // problem is named in the sub-line.
    const mount = this.plugin.mountStatusSummary();
    const mountNote = mount ? (mount.health === "error" ? `a mount failed (${mount.reason})` : mount.health === "offline" ? `a mount is offline (${mount.reason})` : `a mount needs review (${mount.reason})`) : "";
    g.addSetting((st) => {
      st.settingEl.addClass("selfsync-status-hero");
      // realtime-aware dot colour, same source as the ribbon (no green-dot-over-polling divergence, no green-over-a-down-mount).
      st.nameEl.createSpan({ cls: "selfsync-dot", text: "●" }).setAttribute("style", `color:${light(this.plugin.lightPhase(), "", this.plugin.realtimeConnected).color}`);
      st.nameEl.createSpan({ cls: "selfsync-status-label", text: disp.label + (disp.detail ? ` ${disp.detail}` : "") });
      st.setDesc(`Last synced ${this.lastSyncedAgo(s)}` + (phase !== "idle" && issue ? ` · ${issue}` : "") + (mountNote ? ` · ${mountNote}` : ""));
      // A down link (any reason) — offer the fix inline.
      if (phase === "retrying" || phase === "blocked" || phase === "lockedOut") {
        st.addButton((b) => this.iconBtn(b, "refresh-cw", "Reconnect").onClick(() => this.plugin.reconnect()));
        // E2EE (D0105): the action matches the block reason. A grantee is told to ask the owner on the two
        // owner-only recoveries; an owner gets the action itself. Define-off shows the reason, no action.
        const reason = this.plugin.blockReason();
        const grantee = Boolean(s.vaultOwner);
        if (reason === FailureKind.E2eeJoinRequired) {
          st.addButton((b) => this.iconBtn(b, "key-round", "Join").setCta().onClick(() => this.plugin.openJoinFromCard()));
        } else if (reason === FailureKind.E2eeLinkMismatch) {
          st.setDesc(st.descEl.textContent + " · ask the owner for a current link"); // D0106: fail closed, no action
        } else if (reason === FailureKind.E2eeKeyringChanged) {
          st.addButton((b) => this.iconBtn(b, "key-round", "Re-enrol").setCta().onClick(() => this.plugin.reenrol()));
          if (grantee) st.setDesc(st.descEl.textContent + " · or ask the owner");
        } else if (reason === FailureKind.E2eeKeyringMissing) {
          // The owner's two exits: the full create dialog with Encrypt on (its 409 arm offers the delete behind the
          // warnings), or the delete action itself. A grantee cannot do either.
          if (grantee) st.setDesc(st.descEl.textContent + " · ask the owner");
          else {
            st.addButton((b) => this.iconBtn(b, "lock", "Re-create encrypted").setCta().onClick(() => void this.plugin.recreateVault(true)));
            st.addButton((b) => this.iconBtn(b, "trash-2", "Delete on server", true).onClick(() => void this.deleteVaultOnServerFlow()));
          }
        }
        // D0021: the vault was deleted server-side — offer a deliberate re-create-from-this-device.
        if (this.plugin.isVaultGone()) {
          st.addButton((b) => this.iconBtn(b, "upload-cloud", "Re-create vault from this device").setCta().onClick(() => void this.plugin.recreateVault()));
        }
      }
    });
  }

  // ② Connection — the identity/connection facts (server / account / vault) + a manage-actions row.
  // Static (server/account/vault change on reconfigure/switch/sign-out, which re-render the whole tab),
  // so it lives OUTSIDE the live Status hero. The manage row is deliberately not named "Connection"
  // (the group already is — an earlier group-and-row name collision).
  private renderConnection(c: HTMLElement, s: SelfSyncSettings): void {
    const g = new SettingGroup(c).setHeading("Connection");
    // Server + the connection-management actions live together (owner): "Setup" re-opens setup to change
    // the server connection (clearer than the old "Reconfigure"); "Disconnect" stops syncing but keeps
    // your login ("Sign out" on the Account row does both).
    this.factRow(g, "Server", s.serverUrl, (st) => st
      .addButton((b) => this.iconBtn(b, "settings", "Setup").onClick(() => this.plugin.openSetup()))
      .addButton((b) => this.iconBtn(b, "unplug", "Disconnect").onClick(async () => { await this.plugin.disconnect(); this.display(); })));
    this.factRow(g, "Account", s.username, (st) => st
      .addButton((b) => this.iconBtn(b, "key", "Change password").onClick(() => new ChangePasswordModal(this.app, this.plugin).open()))
      // Sign-out clears the token (token-only mode keeps no password), so getting back in needs the
      // password re-entered — confirm it (and it sits next to "Change password", easy to fat-finger).
      // Warn-tinted (red) as the "leave your account" exit action.
      .addButton((b) => this.iconBtn(b, "log-out", "Sign out", true).onClick(async () => {
        if (!(await confirmModal(this.app, { title: "Sign out?", body: `Sign out of ${s.serverUrl}? You'll need your password to sign back in. Your local files are kept.`, confirmText: "Sign out", warn: true }))) return;
        await this.plugin.signOut(); this.display();
      })));
    const encrypted = this.plugin.e2eePin() !== undefined;
    this.factRow(g, "Vault", (s.vaultOwner ? `${s.vaultOwner}/${s.vaultId}${s.vaultReadOnly ? " · read-only" : ""}` : s.vaultId) + (encrypted ? " · end-to-end encrypted" : ""),
      (st) => {
        // "Share" here = share this vault with OTHER people (owned vaults only). Distinct from syncing
        // one of YOUR OWN devices below — kept as two clearly-different labels, not two "Share"s.
        if (!s.vaultOwner) st.addButton((b) => this.iconBtn(b, "share-2", "Share").onClick(() => new ShareManageModal(this.app, this.plugin).open()));
        // "Switch" also redeems a share link to gain access to another vault.
        st.addButton((b) => this.iconBtn(b, "arrow-left-right", "Switch").onClick(() => new SwitchVaultModal(this.app, this.plugin).open()));
      });
    // Set up another of YOUR devices — a one-time link. Named "Sync a device" (not "Add a device":
    // add to WHAT?); its own row, not a second "Share", so it's clearly about a device you own rather
    // than sharing the vault with someone else.
    g.addSetting((st) => st.setName("Sync a device")
      .setDesc("Get another of your devices syncing with a one-time setup link.")
      .addButton((b) => this.iconBtn(b, "link", "Create link").onClick(() => this.showDeviceLink())));
    // D0109: the owner-scoped delete, offered in every link state (a blocked device must still be able to
    // run the migration route). Behind the residue + re-share warnings. Owned vaults only.
    if (!s.vaultOwner) {
      g.addSetting((st) => st.setName("Delete this vault on the server")
        .setDesc("Removes the server copy, every share grant and every share link. Your local files are kept.")
        .addButton((b) => this.iconBtn(b, "trash-2", "Delete on server", true).onClick(() => void this.deleteVaultOnServerFlow())));
    }
  }

  private async deleteVaultOnServerFlow(): Promise<void> {
    const s = this.plugin.settings;
    if (!(await confirmModal(this.app, { title: `Delete '${s.vaultId}' on the server?`, body: DELETE_VAULT_WARNING, confirmText: "Delete on server", warn: true }))) return;
    try {
      await this.plugin.deleteVaultOnServer();
      new Notice(`SelfSync: deleted '${s.vaultId}' on the server. Re-create it from Switch vault, encrypted if you want.`, 9000);
      this.display();
    } catch (e: any) { new Notice(`SelfSync: ${e?.message ?? e}`, 9000); }
  }

  private showDeviceLink(): void {
    new DeviceLinkModal(this.app, this.plugin.addDeviceLink()).open();
  }

  // What syncs — the opt-in .obsidian config surface (notes/attachments always sync, so no no-op
  // "always synced" row). Community-plugin code is a further opt-in, its own card below.
  private renderWhatSyncs(c: HTMLElement, s: SelfSyncSettings): void {
    const cs = s.configSync;
    const ro = !!s.vaultReadOnly;
    const g = new SettingGroup(c).setHeading("What syncs");
    g.addSetting((st) => st.setName("Sync settings, themes, or plugins")
      .setDesc("Sync your Obsidian configuration across devices.")
      .addToggle((tg) => tg.setValue(cs.enabled).onChange((v) => {
        if (!v) { cs.enabled = false; void this.plugin.applyConfigSyncChange().then(() => this.display()); return; }
        cs.enabled = true;
        if (ro) {
          // Read-only shared vault: settings sync is opt-in PER SURFACE (download-only) — start every
          // surface OFF so adopting the owner's config is a deliberate choice, never automatic.
          cs.core = cs.hotkeys = cs.appearance = cs.snippets = cs.community = false;
          void this.plugin.applyConfigSyncChange().then(() => this.display());
          return;
        }
        // Read-write: ask ONE first-contact direction for the surfaces that are on by default, then
        // reveal the per-surface toggles (each asks its own direction when toggled later).
        const active = (["core", "hotkeys", "appearance", "snippets", "community"] as ConfigSurface[]).filter((k) => cs[k]);
        if (!active.length) { void this.plugin.applyConfigSyncChange().then(() => this.display()); return; }
        new ConfigDirectionModal(this.app, "your settings", false,
          (dir) => { for (const k of active) this.plugin.markPendingConfigDir(k, dir); void this.plugin.applyConfigSyncChange().then(() => this.display()); },
          () => { cs.enabled = false; this.display(); }, // cancelled → don't enable; revert the toggle
        ).open();
      })));
    if (!cs.enabled) return;

    // A short trust signal — SelfSync never syncs its own credentials.
    g.addSetting((st) => st.setDesc(ro
      ? "🔒 Read-only vault: settings are adopted from the owner (download only) — SelfSync's own login is never synced."
      : "🔒 SelfSync's own login is never synced."));

    const cat = (name: string, desc: string, key: ConfigSurface) =>
      g.addSetting((st) => st.setName(name).setDesc(desc).addToggle((tg) => tg.setValue(cs[key]).onChange((v) => {
        if (!v) { void this.plugin.setConfigSurface(key, false).then(() => this.display()); return; }
        // Turning a surface ON asks its first-contact direction (download/upload; download-only on a
        // read-only vault). Cancel leaves it off — display() reverts the visual toggle.
        new ConfigDirectionModal(this.app, name, ro,
          (dir) => { void this.plugin.setConfigSurface(key, true, dir).then(() => this.display()); },
          () => this.display(),
        ).open();
      })));
    cat("Core settings", "app.json, core-plugins.json", "core");
    cat("Hotkeys", "hotkeys.json", "hotkeys");
    cat("Appearance & themes", "appearance.json, themes/", "appearance");
    cat("CSS snippets", "snippets/", "snippets");
    cat("Community plugins", "Each community plugin's code and settings.", "community");

    // Source-driven change notifications: a synced settings/plugin change is worth knowing about only when
    // SOMEONE ELSE made it. Your own edits never notify. Choose whether "someone else" means another person
    // (default) or also another of your own devices. (Notes are never part of this — only .obsidian config.)
    g.addSetting((st) => st.setName("Tell me when settings change")
      .setDesc("Only changes you didn't make here notify you — never your own edits. Choose whose count.")
      .addDropdown((dd) => dd
        .addOption("user", "Another person changes them")
        .addOption("userDevice", "Another of my devices changes them, too")
        .setValue(s.configChangeNotify)
        .onChange(async (v) => { s.configChangeNotify = v === "userDevice" ? "userDevice" : "user"; await this.plugin.saveSettings(); })));

    if (cs.community) this.renderPluginChecklist(c, cs);
  }

  // Conflicts — NOT a setting. Concurrent edits are handled automatically (clean three-way merge
  // where possible, else a conflict copy), so nothing to configure. This section appears ONLY when
  // there's a pending config divergence that needs a manual choice; otherwise it's absent entirely.
  private renderConflicts(c: HTMLElement): void {
    const configGroups = groupConfigConflicts(this.plugin.getConfigConflicts());
    const noteConflicts = this.plugin.listNoteConflicts();
    const pendingDeletes = this.plugin.pendingBulkDeletions(); // D0041: incoming bulk deletions held for confirmation
    const pendingPushes = this.plugin.pendingBulkPushReview(); // F2: local-only-new files held before mass-pushing to a shared source
    const flipping = this.plugin.heldFlipPaths(); // SR-47: paths whose content keeps returning to an earlier version — a two-writer loop, held
    if (!configGroups.length && !noteConflicts.length && !pendingDeletes.length && !pendingPushes.length && !flipping.length) return;
    const g = new SettingGroup(c).setHeading("Conflicts");
    this.conflictGate?.dispose();
    const resolveButtons: ButtonComponent[] = [];
    if (noteConflicts.length) {
      g.addSetting((st) => st.setName(`${noteConflicts.length} file${noteConflicts.length > 1 ? "s need" : " needs"} review`).setClass("mod-warning")
        .setDesc("Concurrent edits that couldn't merge automatically.")
        .addButton((b) => { resolveButtons.push(b); b.setButtonText("Resolve").setCta().onClick(() => this.plugin.openNoteConflicts()); }));
    }
    if (configGroups.length) {
      g.addSetting((st) => st.setName(`${configGroups.length} config difference${configGroups.length > 1 ? "s" : ""}`).setClass("mod-warning")
        .setDesc("Choose which version to keep.")
        .addButton((b) => { resolveButtons.push(b); b.setButtonText("Resolve").setCta().onClick(() => this.plugin.openConfigConflicts()); }));
    }
    this.conflictGate = gateButtons(this.plugin, () => resolveButtons);
    // D0041: a large INCOMING deletion batch held for your OK. Delete them (apply — gone everywhere) or Keep
    // them (re-sync them back). One row per scope (this vault / a mount).
    for (const pd of pendingDeletes) {
      g.addSetting((st) => st.setName(`${pd.count} incoming deletion${pd.count > 1 ? "s" : ""} in ${pd.label}`).setClass("mod-warning")
        .setDesc("Sync wants to delete these here. Delete them (remove everywhere) or keep them (re-sync them back).")
        .addButton((b) => b.setButtonText("Keep them").setCta().onClick(async () => { await this.plugin.keepBulkDeletions(pd.scope); this.display(); }))
        .addButton((b) => b.setButtonText("Delete them").setWarning().onClick(async () => {
          const ok = await confirmModal(this.app, { title: `Delete ${pd.count} file${pd.count > 1 ? "s" : ""}?`, body: `These were deleted on the other side and will be removed from ${pd.label} (to your local trash where available). This can't be undone from here.`, confirmText: "Delete them", warn: true });
          if (ok) { await this.plugin.acceptBulkDeletions(pd.scope); this.display(); }
        })));
    }
    // SR-47: a file whose content keeps FLIPPING between versions is being rewritten by something else on this
    // device (another sync tool, a plugin) each time we sync it. Pushing again would feed the loop, so the push
    // is held; a real edit (new content) releases it on its own, or the user pushes the current version anyway.
    if (flipping.length) {
      g.addSetting((st) => st.setName(`${flipping.length} file${flipping.length > 1 ? "s" : ""} keep${flipping.length > 1 ? "" : "s"} changing back and forth`).setClass("mod-warning")
        .setDesc(`Something else on this device rewrites ${flipping.length > 1 ? "these files" : "this file"} every time they sync (another sync tool or a plugin), so uploading is paused to stop the loop: ${flipping.slice(0, 3).join(", ")}${flipping.length > 3 ? ", …" : ""}. Editing the file resumes syncing.`)
        .addButton((b) => b.setButtonText("Upload current versions anyway").setTooltip("Uploads exactly the versions on disk now. If the file keeps flipping afterwards, uploading pauses again.").onClick(async () => { this.plugin.releaseFlipHeld(); this.display(); })));
    }
    // F2: a large batch of local-only files bound for a SHARED source, held for your OK. This guards against a
    // re-first-contact resurrecting a peer's mass deletion (and confirms a legitimate large first seed). Push
    // them (add to the shared vault) or Keep them local (don't add). One row per mount.
    for (const pp of pendingPushes) {
      g.addSetting((st) => st.setName(`${pp.count} local file${pp.count > 1 ? "s" : ""} to add to ${pp.label}`).setClass("mod-warning")
        .setDesc("These local files aren't on the shared source. Push them (add to the shared vault) or keep them local (e.g. if the source owner deleted them and you don't want them re-added).")
        .addButton((b) => b.setButtonText("Keep local").setCta().onClick(async () => { await this.plugin.keepBulkPushes(pp.scope); this.display(); }))
        .addButton((b) => b.setButtonText("Push them").setWarning().onClick(async () => {
          const ok = await confirmModal(this.app, { title: `Add ${pp.count} file${pp.count > 1 ? "s" : ""} to ${pp.label}?`, body: `These local files will be uploaded to the shared source vault, where everyone with access will see them. If the owner deleted them, this re-adds them.`, confirmText: "Push them", warn: true });
          if (ok) { await this.plugin.acceptBulkPushes(pp.scope); this.display(); }
        })));
    }
  }

  // Composed vaults (D0039) — bring folders from other vaults into this one, data-only. Collapsed by default
  // (advanced). Lists current mounts with their live state + a remove action, and an "Add a mount" button.
  // Only INVALID/overlapping/self-referential mounts are inactive; the rest keep syncing (R10-F3).
  private renderComposedVaults(c: HTMLElement, s: SelfSyncSettings): void {
    const mounts = s.mounts ?? [];
    // Keep the section discoverable but out of the way: default-collapsed, and auto-open only if mounts exist.
    const body = this.collapsible(c, "Composed vaults", this.mountsExpanded ?? mounts.length > 0, (v) => { this.mountsExpanded = v; });
    body.createEl("p", { text: "Bring a folder from another vault into this one so their notes live side by side. Only notes and attachments sync — never plugin or app settings.", attr: { style: "font-size:12px;opacity:.75;margin:4px 0 10px;" } });

    // Source of truth for what's ACTUALLY in effect (matches the engine): the valid, non-overlapping, non-self
    // subset. R10-F3: a single bad hand-edited entry does NOT stop the good ones — report only the inactive count.
    const active = new Set(this.plugin.activeMounts().map(mountKey));
    const inactive = mounts.length - active.size;
    if (inactive > 0) body.createEl("p", { text: `⚠ ${inactive} of ${mounts.length} mount${mounts.length > 1 ? "s" : ""} inactive (invalid, overlapping, inside .obsidian, or the source is your current primary vault) — the rest are still syncing.`, attr: { style: "font-size:12px;color:var(--text-error);margin:0 0 8px;" } });

    const states = this.plugin.mountStates();
    const po = s.vaultOwner ?? "", pv = s.vaultId ?? "";
    // issueMountSharedDirectionToggle: lazily load which shared sources are read-WRITE (once per tab). Until it
    // resolves, shared sources default to non-writable (no toggle) — the safe default; the fetch re-renders.
    if (!this.sharedWritableRequested && mounts.some((m) => m.source.owner !== "")) { this.sharedWritableRequested = true; void this.loadSharedWritable(); }
    // A mount's direction is TOGGLEABLE when writing is actually permitted: an OWN source (always writable), or a
    // SHARED source the grant makes read-write. A shared read-only source stays fixed at Pull (grant forbids push).
    const canToggleDirection = (m: Mount) => m.source.owner === "" || this.sharedWritable.has(`${m.source.owner}/${m.source.vaultId}`);
    for (const m of mounts) {
      const key = mountKey(m);
      const dir = m.direction === "pull" ? "Pull · read-only" : "Sync · two-way";
      const state = active.has(key) ? (states[key] ?? "detached") : undefined;
      let statusText: string;
      if (!active.has(key)) {
        // Inactive: name WHY inline (R10-F7) instead of leaving it looking like a silent "Not started".
        statusText = (m.source.owner === po && m.source.vaultId === pv)
          ? "inactive — its source is your current primary vault"
          : "inactive — invalid or overlaps another mount";
      } else {
        // R10-F6: a mount added while offline sits detached until a session exists — say so, don't imply it's just idle.
        statusText = (state === "detached" && !this.plugin.realtimeConnected) ? "waiting to connect" : mountStateLabel(state!);
      }
      const row = new Setting(body).setName(mountRowLabel(m)).setDesc(`${dir} — ${statusText}`);
      // localGone: the user deleted the local folder — offer an explicit Reinstate (re-pull from source); the
      // container deletion was NOT propagated to the source (issueMountFolderDeletedWipesSource).
      if (state === "localGone") row.addButton((b) => b.setButtonText("Reinstate").setTooltip("Re-create the folder and re-pull it from the source").onClick(() => void this.reinstateMountFlow(m)));
      // issueMountRoToRwChange + issueMountSharedDirectionToggle: change direction IN PLACE (base preserved).
      // Offered for an OWN-vault source (always writable) OR a SHARED source the grant makes read-write; a shared
      // read-ONLY source stays fixed at Pull (the grant forbids pushing), so no toggle there.
      else if (canToggleDirection(m)) row.addExtraButton((b) => b
        .setIcon(m.direction === "pull" ? "arrow-up-down" : "lock")
        .setTooltip(m.direction === "pull" ? "Switch to Sync (two-way)" : "Switch to Pull (read-only)")
        .onClick(() => void this.switchMountDirectionFlow(m)));
      row.addExtraButton((b) => b.setIcon("trash-2").setTooltip("Remove this mount").onClick(() => void this.removeMountFlow(m)));
      // issueMountRoLocalEditBehavior: read-only edits that can't sync back — surface them + offer to keep them.
      const roEdits = m.direction === "pull" ? this.plugin.roMountEditsFor(key) : []; // F3: only a read-only mount shows this
      if (roEdits.length) new Setting(body).setName(`⚠ ${roEdits.length} read-only edit${roEdits.length > 1 ? "s" : ""} in ${m.mountPoint} won't sync back`)
        .setDesc("This is a read-only mount, so your local edits can't reach the source. Keep them as your own notes in a separate folder, then the mount restores the source versions.")
        .addButton((b) => b.setButtonText("Keep my edits in a folder").setCta().onClick(() => void this.keepRoEditsFlow(m)));
    }
    if (!mounts.length) body.createEl("p", { text: "No mounts yet.", attr: { style: "font-size:12px;opacity:.6;margin:0 0 8px;" } });

    // Actions: add one mount by hand, IMPORT a composition recipe someone shared, or COPY this composition as a
    // recipe to share (nComposeRecipe). Copy is offered only when there's an active layout to share; the recipe
    // carries mount specs only — never credentials — and the reader reviews before anything is applied.
    const actions = new Setting(body)
      .addButton((b) => this.iconBtn(b, "plus", "Add a mount").setCta()
        .onClick(() => new MountEditModal(this.app, this.plugin, () => this.display()).open()))
      .addButton((b) => this.iconBtn(b, "download", "Import recipe")
        .onClick(() => new RecipeImportModal(this.app, this.plugin, () => this.display()).open()));
    const activeForRecipe = this.plugin.activeMounts();
    if (activeForRecipe.length) actions.addButton((b) => this.iconBtn(b, "copy", "Copy recipe")
      .setTooltip("Copy this composition as a recipe to share — folder layout, vault names and paths only, never your login or file contents")
      .onClick(async () => {
        // A recipe embeds vault NAMES and folder paths, and for sources shared to you by OTHERS it embeds THEIR
        // account name + vault + path — a privacy disclosure of non-participating third parties (critique S1). If
        // any such source is present, get explicit, itemized consent before copying; own-only recipes copy directly.
        const foreign = activeForRecipe.filter((m) => m.source.owner !== "");
        if (foreign.length) {
          const list = foreign.map((m) => `• ${m.source.owner}/${m.source.vaultId}${m.source.sourcePath ? "/" + m.source.sourcePath : ""}`).join("\n");
          const ok = await confirmModal(this.app, {
            title: "Share these shared-vault names in the recipe?",
            body: `This recipe includes folders from vaults other people shared with you. Their account names, vault names, and folder paths will be embedded in the copied text (no logins and no file contents):\n\n${list}\n\nOnly send it to people you're willing to reveal these names to.`,
            confirmText: "Copy recipe",
          });
          if (!ok) return;
        }
        try {
          const recipe = encodeCompositionRecipe(activeForRecipe, s.serverUrl ?? "", s.username);
          if (!(await copyText(recipe))) { new Notice("SelfSync: couldn't copy the composition recipe to the clipboard"); return; }
          const excluded = (s.mounts?.length ?? 0) - activeForRecipe.length;
          new Notice(`SelfSync: composition recipe copied — share it to add the same layout (folder/vault names and paths, never your login)${excluded > 0 ? `. ${excluded} inactive mount(s) not included` : ""}`);
        } catch (e) { new Notice(`SelfSync: ${e instanceof Error ? e.message : String(e)}`); }
      }));
  }

  // Remove-mount flow: a NON-DESTRUCTIVE unmount (D0039 default) — confirm, then the local files stay as
  // normal notes in this vault (they become part of the primary sync). No file is deleted.
  private async removeMountFlow(m: Mount): Promise<void> {
    const ok = await confirmModal(this.app, {
      title: "Remove this mount?",
      body: `“${mountRowLabel(m)}” will stop syncing with its source. Nothing is deleted — the files already in ${m.mountPoint} stay in this vault. But note: they will then UPLOAD to your primary vault and appear on your other devices, as normal notes.`,
      confirmText: "Remove mount",
    });
    if (!ok) return;
    await this.plugin.removeMount(m);
    this.display();
  }

  // Reinstate flow (localGone): the user deleted the local mount folder; the deletion was NOT propagated to
  // the source. Reinstating re-creates the folder + re-pulls from the source (source untouched).
  private async reinstateMountFlow(m: Mount): Promise<void> {
    const ok = await confirmModal(this.app, {
      title: "Reinstate this mount?",
      body: `The local folder “${m.mountPoint}” was deleted, so this mount is paused (its files were NOT deleted from the source). Reinstating re-creates the folder and re-downloads its contents from the source — nothing on the source changes. If you meant to detach instead, use Remove mount.`,
      confirmText: "Reinstate",
    });
    if (!ok) return;
    await this.plugin.reinstateMount(m);
    this.display();
  }

  // issueMountRoToRwChange: flip a mount Pull<->Sync in place (base preserved). Switching to Sync warns that
  // local edits will then be written back to the source.
  private async switchMountDirectionFlow(m: Mount): Promise<void> {
    const toSync = m.direction === "pull";
    if (toSync) {
      const ok = await confirmModal(this.app, {
        title: "Switch to Sync (two-way)?",
        body: `Changes you make in “${m.mountPoint}” will then be written back to the source vault and seen by anyone with access to it. The files already synced here are kept — only the direction changes.`,
        confirmText: "Switch to Sync",
      });
      if (!ok) return;
    }
    await this.plugin.updateMountDirection(m, toSync ? "sync" : "pull");
    this.display();
  }

  // issueMountRoLocalEditBehavior: copy the user's read-only-mount edits into a folder of their choice (their
  // own notes), then the mount restores the source versions. The edit is retained, never discarded.
  private async keepRoEditsFlow(m: Mount): Promise<void> {
    const folder = await promptModal(this.app, {
      title: "Keep your read-only edits",
      body: `Your edited files in “${m.mountPoint}” will be COPIED into this folder as your own notes, then the mount restores the source versions. Choose where to keep them:`,
      placeholder: "Read-only edits",
      initial: "Read-only edits",
      confirmText: "Keep them",
    });
    if (folder === null) return; // cancelled
    const n = await this.plugin.keepRoMountEdits(m, folder || "Read-only edits");
    new Notice(`SelfSync: kept ${n} edit${n === 1 ? "" : "s"} and restored the source.`);
    this.display();
  }

  // Advanced — collapsed by default (rarely touched, so it stays out of the common view; one tap opens it).
  private renderAdvanced(c: HTMLElement, s: SelfSyncSettings): void {
    const body = this.collapsible(c, "Advanced", this.advancedExpanded ?? false, (v) => { this.advancedExpanded = v; });
    new Setting(body).setName("Show sync status in the editor")
      .setDesc("Show a sync-status icon in the open note's header.")
      .addToggle((tg) => tg.setValue(s.editorStatus).onChange((v) => this.plugin.setEditorStatus(v)));
    new Setting(body).setName("Store password on this device")
      .setDesc("Stay signed in on this device. Off is more secure — you re-enter your password if the session expires.")
      .addToggle((tg) => tg.setValue(s.storePassword).onChange(async (v) => {
        s.storePassword = v;
        if (!v) s.password = ""; // token-only: forget the password immediately (the token stays)
        await this.plugin.saveSettings();
      }));
    new Setting(body).setName("Max file size to sync (MB)")
      .setDesc(Platform.isMobile
        ? "Files larger than this are skipped ON THIS DEVICE. Mobile buffers files in memory, so the cap is limited to 100 MB here regardless of this value — very large files still sync on desktop."
        : "Files larger than this are skipped on this device. The server enforces its own ceiling.")
      .addText((t) => {
        t.setPlaceholder("200").setValue(String(s.maxSyncMB)).onChange(async (v) => {
          const n = Math.floor(Number(v));
          if (Number.isFinite(n) && n > 0) { s.maxSyncMB = n; this.plugin.saveSettingsSoon(); } // coalesced: one write per character froze the host
        });
        // Validate on blur so an invalid/empty entry gives feedback + reverts, instead of silently
        // keeping the old value (the "I changed it and don't know what happened" trap).
        t.inputEl.addEventListener("blur", () => {
          const n = Math.floor(Number(t.inputEl.value));
          if (!Number.isFinite(n) || n <= 0) { new Notice("SelfSync: enter a whole number of MB greater than 0"); t.setValue(String(s.maxSyncMB)); }
        });
      });
    // D0041: confirm a large INCOMING deletion batch before applying it here. Your OWN deletions always
    // apply immediately + exactly — this only gates deletions arriving from sync (the server or a mount source).
    new Setting(body).setName("Confirm large incoming deletions")
      .setDesc("Hold a big batch of deletions coming from sync for your OK before removing them here. Your own deletions are never gated.")
      .addDropdown((dd) => dd
        .addOption("off", "Off — apply immediately")
        .addOption("count", "More than N files")
        .addOption("percent", "More than N% of synced files")
        .setValue(s.bulkDeleteStrategy)
        .onChange(async (v) => { s.bulkDeleteStrategy = v === "off" || v === "percent" ? v : "count"; await this.plugin.saveSettings(); this.display(); }));
    if (s.bulkDeleteStrategy !== "off") {
      new Setting(body).setName(s.bulkDeleteStrategy === "percent" ? "…more than this % of files" : "…more than this many files")
        .addText((t) => {
          t.inputEl.type = "number"; t.inputEl.min = "1"; t.inputEl.step = "1"; // numeric control — prevents bad input
          t.setValue(String(s.bulkDeleteThreshold)).onChange(async (v) => {
            const n = Math.floor(Number(v));
            if (Number.isFinite(n) && n > 0) { s.bulkDeleteThreshold = n; this.plugin.saveSettingsSoon(); } // coalesced (see maxSyncMB)
          });
          t.inputEl.addEventListener("blur", () => {
            const n = Math.floor(Number(t.inputEl.value));
            if (!Number.isFinite(n) || n <= 0) { new Notice("SelfSync: enter a whole number greater than 0"); t.setValue(String(s.bulkDeleteThreshold)); }
          });
        });
    }
    // SR-47 (other sync tools on the same directory): their conflict copies / markers / version folders are THEIR
    // bookkeeping, not content — skipped entirely, and the row NAMES what was detected so a skipped file is never
    // a mystery. Turning this off syncs them as ordinary files (the pre-1.30.17 behaviour) — via a FULL pass, since
    // the server's change feed has nothing to say about a local setting.
    const foreign = this.plugin.foreignToolsDescription();
    new Setting(body).setName("Leave other sync tools' files alone")
      .setDesc(foreign
        ? `${foreign}. Their conflict copies, version folders and markers are not synced and never treated as deletions.`
        : "If Syncthing, Dropbox, Nextcloud, Resilio or iCloud also manage this folder, their conflict copies, version folders and markers are not synced and never treated as deletions. Nothing detected right now.")
      .addToggle((tg) => tg.setValue(s.skipForeignArtefacts).onChange(async (v) => { s.skipForeignArtefacts = v; await this.plugin.saveSettings(); this.plugin.requestFullReconcile(); }));
    new Setting(body).setName("Device name").setDesc("Shown in conflict-copy filenames.")
      .addText((t) => t.setPlaceholder(this.plugin.autoDeviceName()).setValue(s.deviceName).onChange((v) => { s.deviceName = v.trim(); this.plugin.saveSettingsSoon(); })); // coalesced (see maxSyncMB)
    new Setting(body).setName("Diagnostics")
      .addButton((b) => b.setButtonText("Show sync log").onClick(() => this.plugin.showLog()))
      .addButton((b) => b.setButtonText("Copy debug info").onClick(() => this.copyDebugInfo(s)));
    // The sync log above lives in memory: it is gone if the host is force-killed, which is exactly the
    // situation a hang leaves you in. This writes the same events — plus begin/end pairs around the
    // operations that can block — to a file in the vault, so the trail survives the kill. The path is shown
    // because reading it is the point; the file sits in SelfSync's own plugin folder and is never synced.
    new Setting(body).setName("Tell me when a file is too large to sync")
      .setDesc("A file over this device's size cap is skipped and recorded in the sync log either way. This is only about whether it also interrupts you - the same file trips the cap on every pass, so 'always' repeats.")
      .addDropdown((dd) => dd
        .addOption("never", "Never (default) — log only")
        .addOption("once", "Once per file, per session")
        .addOption("always", "Every time it is skipped")
        .setValue(s.sizeSkipNotice ?? "never")
        .onChange(async (v) => { s.sizeSkipNotice = v as "never" | "once" | "always"; await this.plugin.saveSettings(); }));
    new Setting(body).setName("Debug log file")
      .setDesc(`What to record in ${this.plugin.fileLogPath()} — capped at 1 MB plus one previous file, and it survives a crash or force-quit, unlike the in-app log. Use Trace while reproducing a problem.`)
      .addDropdown((dd) => dd
        .addOption("off", "Off — write nothing")
        .addOption("error", "Errors only")
        .addOption("warn", "Warnings + errors")
        .addOption("info", "Normal (default)")
        .addOption("debug", "Debug — every phase + decision")
        .addOption("trace", "Trace — everything, for a live hunt")
        .setValue(s.logLevel ?? "info")
        .onChange(async (v) => {
          s.logLevel = v as LogLevel;
          this.plugin.fileLog?.setLevel(s.logLevel);
          await this.plugin.saveSettings();
          this.plugin.log(`debug log level set to ${v}`);
        }));
    // SR-50: the running build is auditable against its GitHub release — version + the SHA-256 of the installed
    // main.js. The release's SHA256SUMS asset carries the published digest, and verify-released.yml rebuilds the tag
    // daily and compares — a match here means this device runs the PUBLISHED asset, which those checks tie to the
    // tag's build (panel RL3: the digest alone is not proof of origin). Computed lazily; "unavailable" when the
    // adapter can't read the plugin file.
    const about = new Setting(body).setName("About").setDesc(`SelfSync ${this.plugin.manifest.version} · reading build digest…`);
    const digestDone = this.plugin.fileLog?.begin("buildDigest", "", "info");
    void this.plugin.buildDigest().then((d) => { digestDone?.(); about.setDesc(`SelfSync ${this.plugin.manifest.version} · main.js sha256 ${d ? d.slice(0, 16) + "…" : "unavailable"}`); });
    about.addButton((b) => b.setButtonText("Copy digest").onClick(async () => {
      const d = await this.plugin.buildDigest();
      if (!d) { new Notice("SelfSync: build digest unavailable on this device"); return; }
      const copied = await copyText(`${this.plugin.manifest.version} main.js sha256 ${d}`);
      new Notice(copied ? "SelfSync: build digest copied" : "SelfSync: couldn't copy the build digest to the clipboard");
    }));
  }

  // Collapsible section built from Obsidian's OWN components: the header is a REAL `SettingGroup` section
  // heading — the SAME component as "Synced community plugins"/"Advanced" — so it renders identically to
  // the other section headings on every theme. The chevron is added with `addExtraButton` — the DOCUMENTED
  // way to put a control in a SettingGroup heading — so it lands IN the heading rather than being placed by
  // guessing the group's internal DOM (an earlier `listEl.previousElementSibling` guess was wrong on mobile
  // Obsidian: the chevron ended up inside the list card, divorced from the label). The whole heading row is
  // a toggle target, derived from the button via the stable `.setting-item` class (no structure guessing).
  // We toggle the group's public `listEl` (the body) and render rows into it. Returns that body element.
  private collapsible(c: HTMLElement, title: string, open: boolean, onToggle: (open: boolean) => void): HTMLElement {
    const group = new SettingGroup(c).setHeading(title).addClass("selfsync-collapse-group");
    let isOpen = open;
    let btn: ExtraButtonComponent | undefined;
    const paint = () => {
      btn?.setIcon(isOpen ? "chevron-down" : "chevron-right");
      group.listEl.style.display = isOpen ? "" : "none";
    };
    const toggle = () => { isOpen = !isOpen; onToggle(isOpen); paint(); };
    group.addExtraButton((b) => { btn = b; b.setTooltip("Expand or collapse").onClick(() => toggle()); });
    // The heading row itself toggles too — found from the button we just added (its `.setting-item`
    // ancestor is the heading), so we never assume the group's internal structure.
    const heading = (btn?.extraSettingsEl?.closest?.(".setting-item") ?? null) as HTMLElement | null;
    if (heading) {
      heading.addClass("selfsync-collapse-header");
      heading.addEventListener("click", (e) => {
        // The chevron button already toggles on its own click; ignore its bubbled event (no double-toggle).
        if (btn && btn.extraSettingsEl.contains(e.target as Node)) return;
        toggle();
      });
    }
    paint();
    return group.listEl;
  }

  // Timestamp-ignore controls, in a DEFAULT-COLLAPSED section (rarely touched — owner). Identity-only:
  // nothing here ever edits a note. Each list is a validated add / little-X-remove row (no free-text blob,
  // no huge Remove button); the list is easily restorable, so no scary warning. Re-render on change.
  private renderIgnoreTimestamps(c: HTMLElement, s: SelfSyncSettings): void {
    const body = this.collapsible(c, "Timestamp changes", this.timestampExpanded ?? false, (v) => { this.timestampExpanded = v; });
    new Setting(body).setName("Ignore timestamp-only changes")
      .setDesc("Don't treat a note that differs only in a date field (created, updated, …) as a change or conflict. SelfSync never edits these fields.")
      .addToggle((tg) => tg.setValue(s.ignoreTimestampChanges).onChange(async (v) => {
        s.ignoreTimestampChanges = v; // identity-only: safe to toggle freely, never touches a note's content
        await this.plugin.saveSettings(); this.display();
      }));
    if (!s.ignoreTimestampChanges) return;
    // Ignored date fields — a validated ADD-a-row list (not a free-text blob), each row removable by a little
    // X (poka-yoke; the validator rejects malformed/duplicate keys). Mirrors the plugin-checklist rows.
    new Setting(body).setName("Ignored date fields")
      .setDesc("Frontmatter keys treated as dates. Trailing * is a wildcard — updated-* matches updated-laptop, updated-phone.");
    for (const key of s.ignoredTimestampKeys) {
      new Setting(body).setName(key)
        .addExtraButton((b) => b.setIcon("x").setTooltip("Remove").onClick(async () => {
          s.ignoredTimestampKeys = s.ignoredTimestampKeys.filter((k) => k !== key);
          await this.plugin.saveSettings(); this.display();
        }));
    }
    {
      let input: { getValue(): string } | undefined;
      const st = new Setting(body).setName("Add a date field");
      st.addText((t) => { input = t; t.setPlaceholder("e.g. updated or updated-*"); });
      st.addButton((b) => b.setButtonText("Add field").onClick(async () => {
        const res = validateTimestampKey(input?.getValue() ?? "", s.ignoredTimestampKeys);
        if ("error" in res) { new Notice(`SelfSync: ${res.error}`); return; } // prevent the bad entry, tell the user why
        s.ignoredTimestampKeys = [...s.ignoredTimestampKeys, res.key];
        await this.plugin.saveSettings(); this.display();
      }));
    }
    // Easily restorable, so no warning needed: offer "Restore defaults" only when the list has drifted.
    if (!sameKeySet(s.ignoredTimestampKeys, DEFAULT_IGNORED_TIMESTAMP_KEYS)) {
      new Setting(body).setName("Restore default date fields")
        .addButton((b) => b.setButtonText("Restore defaults").onClick(async () => {
          s.ignoredTimestampKeys = [...DEFAULT_IGNORED_TIMESTAMP_KEYS];
          await this.plugin.saveSettings(); this.display();
        }));
    }
    new Setting(body).setName("Excluded folders")
      .setDesc("Folders where date-only changes still count (sync raw).");
    for (const folder of s.excludedFolders) {
      new Setting(body).setName(folder)
        .addExtraButton((b) => b.setIcon("x").setTooltip("Remove").onClick(async () => {
          await this.plugin.setExcludedFolders(removeExcluded(s.excludedFolders, folder)); this.display();
        }));
    }
    {
      let input: { getValue(): string } | undefined;
      const st = new Setting(body).setName("Add a folder");
      st.addText((t) => { input = t; t.setPlaceholder("Folder to exclude"); new FolderSuggest(this.app, t.inputEl as HTMLInputElement, () => this.plugin.getAllFolders()); });
      st.addButton((b) => b.setButtonText("Add folder").onClick(async () => {
        const v = (input?.getValue() ?? "").trim();
        if (v) { await this.plugin.setExcludedFolders(addExcluded(s.excludedFolders, v)); this.display(); }
      }));
    }
  }

  private copyDebugInfo(s: SelfSyncSettings): void {
    let host = s.serverUrl;
    try { host = new URL(s.serverUrl).host; } catch { /* keep raw */ }
    const info = [
      `phase: ${this.plugin.statusText()}`,
      `server: ${host}`,
      `vault: ${s.vaultId}`,
      `configSync: ${s.configSync.enabled ? "on" : "off"}`,
      "--- recent log ---",
      this.plugin.getLogText(),
    ].join("\n");
    void copyText(info).then((copied) => new Notice(copied ? "SelfSync: debug info copied" : "SelfSync: copy failed — open the sync log instead"));
  }

  // Per-plugin ALLOWLIST (opt-in): check a plugin to share its code + settings across devices.
  // A newly-installed plugin is NOT shared until you add it here — so installing something on one
  // device never auto-pushes it (overwriting the others) before you decide to. The SelfSync-never-
  // syncs reassurance is shown once, above.
  private renderPluginChecklist(c: HTMLElement, cs: SelfSyncSettings["configSync"]): void {
    const selfId = this.plugin.selfFolderId();
    const manifests = ((this.app as any).plugins?.manifests ?? {}) as Record<string, { id: string; name: string }>;
    const installed = new Set(Object.keys(manifests).filter((id) => id !== selfId));
    const onServer = new Set(this.plugin.getServerPluginIds().filter((id) => id !== selfId));
    // UNION of installed + server-side plugins — so a fresh vault (nothing installed yet) can still SEE
    // and adopt the plugins an existing vault synced: ticking a not-installed one pulls its files, which
    // installs it. (Previously the list was installed-plugins-only, leaving a new vault with nothing to
    // pick.) Sorted by display name (manifest name if installed, else the id).
    const ro = !!this.plugin.settings.vaultReadOnly;
    const displayName = (id: string) => manifests[id]?.name || this.plugin.getPluginDisplayName(id) || id;
    const byName = (a: string, b: string) => displayName(a).localeCompare(displayName(b));
    const allIds = [...new Set([...installed, ...onServer])];
    // PARITY (issuePluginSyncStaleServerState): the main list is only what THIS device actually syncs —
    // installed here OR explicitly adopted (allowlisted). A plugin merely present on the server (from another
    // device) but not installed/adopted here is AVAILABLE-to-adopt, shown in a separate subordinate group —
    // never mixed into "Synced" (where it read as "this is syncing" when it wasn't).
    const syncedIds = allIds.filter((id) => installed.has(id) || cs.pluginAllow.includes(id)).sort(byName);
    const availableIds = allIds.filter((id) => onServer.has(id) && !installed.has(id) && !cs.pluginAllow.includes(id)).sort(byName);
    const shared = syncedIds.filter((id) => cs.pluginAllow.includes(id)).length;
    const g = new SettingGroup(c).setHeading("Synced community plugins");

    // Set-and-forget policy (nPluginSyncAutopilot): when on, your own new plugins auto-sync everywhere; a
    // plugin added by another person still waits for your approval below. Kick a pass on render (idempotent +
    // guarded) so opening the tab catches up without waiting for the next reconcile.
    g.addSetting((st) => st.setName("Auto-sync new plugins")
      .setDesc("New plugins you install here — and ones from your other devices — sync automatically. A plugin added by someone else still waits for your approval below.")
      .addToggle((tg) => tg.setValue(this.plugin.settings.autoSyncNewPlugins).onChange(async (v) => {
        this.plugin.settings.autoSyncNewPlugins = v; await this.plugin.saveSettings();
        if (v) void this.plugin.runPluginAutopilot();
        this.display();
      })));
    if (this.plugin.settings.autoSyncNewPlugins) void this.plugin.runPluginAutopilot();

    // Standing RESTART reminder: a plugin adopted from the sync but not yet installed locally is on
    // disk (or downloading), but Obsidian only loads plugins at STARTUP — it stays dormant until a full
    // restart. The transient sync toast is easy to miss on mobile, so surface it as a persistent banner
    // here, where the user just tapped "Install." (Closes the "looks done but nothing happened" gap.)
    const needsRestart = syncedIds.filter((id) => cs.pluginAllow.includes(id) && !installed.has(id));
    if (needsRestart.length) {
      g.addSetting((st) => st.setName(`${needsRestart.length} plugin${needsRestart.length > 1 ? "s" : ""} not active yet`).setClass("mod-warning")
        .setDesc("Downloaded from the sync — fully close and reopen Obsidian (on mobile, swipe the app away) to enable them."));
    }

    // Fresh vault, before the first full reconcile has reported the server's plugins: don't render an
    // empty group that reads as "nothing to sync" — say we're still looking.
    if (allIds.length === 0) {
      g.addSetting((st) => st.setName("Checking the server for plugins…")
        .setDesc("Plugins synced from your other devices will appear here after the next sync — then tick them to install."));
      return;
    }

    // Summary + the fresh-vault bootstrap ("Install all from the sync" adopts every server plugin, download-
    // only for the ones not installed here). "Sync none" removed (owner) — the auto-sync policy + per-plugin
    // ticks replace it.
    g.addSetting((st) => {
      st.setName("All plugins").setDesc(`${shared} of ${syncedIds.length} synced${availableIds.length ? ` · ${availableIds.length} available from the sync (not adopted here)` : ""}.`);
      if (availableIds.length) st.addButton((b) => b.setButtonText("Install all from the sync").setCta().onClick(async () => { await this.plugin.installAllServerPlugins(); this.display(); }));
    });


    // The plugins THIS device actually syncs.
    this.renderPluginRows(g.listEl, syncedIds, cs, manifests, installed, onServer, ro, `${syncedIds.length} synced`);

    // A SEPARATE, subordinate group for the AVAILABLE-to-adopt set: plugins on the server not installed/
    // adopted here. When the autopilot is on, the ones ANOTHER PERSON added are gated here for your approval
    // (own plugins were auto-adopted), so this doubles as the persistent "awaiting your approval" surface the
    // toast points to — labeled with WHO added each.
    if (availableIds.length) {
      const pendingAuthors = new Map(this.plugin.getPendingPeerPlugins().map((p) => [p.id, p.author]));
      const anyPending = availableIds.some((id) => pendingAuthors.has(id));
      const ag = new SettingGroup(c).setHeading(anyPending ? "Awaiting your approval" : "Available from the sync (not adopted)");
      ag.addSetting((st) => st.setDesc(anyPending
        ? "Someone else added these on the shared vault. They never auto-install — tick one to approve + adopt it here."
        : "On the server from your other devices, but not installed or synced here. Tick one to adopt it on this device."));
      this.renderPluginRows(c, availableIds, cs, manifests, installed, onServer, ro, `${availableIds.length} available`, pendingAuthors);
    }
  }

  // Render a collapsible list of plugin rows (toggle + first-contact direction). Shared by the "Synced"
  // and "Available from the sync" groups so the row logic lives in one place.
  private renderPluginRows(c: HTMLElement, ids: string[], cs: SelfSyncSettings["configSync"], manifests: Record<string, { id: string; name: string }>, installed: Set<string>, onServer: Set<string>, ro: boolean, summaryLabel: string, pendingAuthors?: Map<string, string>): void {
    if (!ids.length) return;
    const expanded = this.pluginsExpanded ?? ids.length <= 8;
    // Re-render on expand so the rows that were skipped while collapsed get their convergence state.
    const body = this.collapsible(c, summaryLabel, expanded, (v) => { this.pluginsExpanded = v; if (v) this.display(); });
    // issueGreyedNoteWrongSection: explain the greyed Push/Pull RIGHT here with the rows that carry the buttons,
    // not up in the summary group a section away. Only when this list has installed synced plugins (the ones
    // with Push/Pull) on a writable vault.
    if (!ro && ids.some((id) => installed.has(id))) new Setting(body).setDesc("Greyed Push/Pull = already in sync.");
    for (const id of ids) {
      const on = cs.pluginAllow.includes(id);
      const here = installed.has(id);
      const st = new Setting(body).setName(manifests[id]?.name || this.plugin.getPluginDisplayName(id) || id);
      const addedBy = pendingAuthors?.get(id);
      if (addedBy) st.setDesc(`added by ${addedBy} — approve to install + sync it here`); // a peer's plugin awaiting approval
      else if (!here && onServer.has(id)) st.setDesc("from the sync — installs here on next sync");
      else if (here && !onServer.has(id)) st.setDesc("here only — uploads to the server on next sync");
      st.addToggle((tg) => tg.setValue(on).onChange(async (v) => { await this.plugin.setPluginSync(id, v); this.display(); }));
      // First-contact direction appears only when synced AND a divergence is possible — installed here on a
      // read-write vault. A not-installed plugin can only download (pull+install); a read-only vault too.
      if (on && !here) st.setDesc("downloads from the sync (not installed here yet)");
      else if (on && ro) st.setDesc("download only (read-only vault)");
      else if (on) {
        // Already-synced + installed on a read-write vault: the old "first-contact direction" dropdown was
        // INERT here (it only governed a no-base first contact), so it's replaced by the actions that
        // actually DO something now — Push this device's copy to the server, or Pull the server's copy here.
        // Each is a confirmed authoritative overwrite of THIS plugin's files (issuePluginDirectionInert),
        // fronted by a per-file PREVIEW (nPushPullPreview). The buttons GREY OUT when the folder is already in
        // sync (both would be no-ops) — computed instantly + network-free from the last-synced base, with the
        // fresh accurate preview run only on click. `act` runs the shared preview→confirm→apply flow.
        let pushB: ExtraButtonComponent, pullB: ExtraButtonComponent;
        const act = async (dir: "push" | "pull") => {
          // HARD guard (owner-directed 2026-08-05, reversing the §1 hint): when converged there's no real
          // action, so block the click too — the convergence state refreshes within ~a second, so a genuinely-
          // concurrent remote edit is a brief wait, and in exchange a live button ALWAYS means a real overwrite
          // (never misleading). The rare out-of-band size+mtime-preserved divergence is an accepted residual
          // (already an auto-sync blindspot). setDisabled alone doesn't block a click on the extra-button el, so
          // this guard is what enforces the no-op.
          if (this.pluginCleanCache.get(id)) return;
          const preview = await this.plugin.pluginPushPullPreview(id, dir);
          if (!preview) return; // offline — the plugin already surfaced a notice
          if (!(await pushPreviewModal(this.app, preview))) return; // (shows "nothing to change" for a true no-op)
          this.pluginCleanCache.delete(id); // the overwrite changed convergence — re-check on the next render
          await (dir === "push" ? this.plugin.pushPlugin(id) : this.plugin.pullPlugin(id));
          this.display();
        };
        st.addExtraButton((b) => { pushB = b; b.setIcon("upload").setTooltip("Push this device's copy to the server").onClick(() => void act("push")); });
        st.addExtraButton((b) => { pullB = b; b.setIcon("download").setTooltip("Pull the server's copy to this device").onClick(() => void act("pull")); });
        const applyClean = (clean: boolean) => {
          // DISABLE when there's no real action (owner-directed). setDisabled only GREYS an extra-button (it's
          // a div/anchor, not a native <button>) — it does NOT block the click — so also set pointer-events:none
          // to make it genuinely UNCLICKABLE (no click, no hover, not-allowed cursor), not just a guarded no-op.
          // The act() guard stays as defense-in-depth.
          pushB.setDisabled(clean); pullB.setDisabled(clean);
          pushB.extraSettingsEl.style.pointerEvents = clean ? "none" : "";
          pullB.extraSettingsEl.style.pointerEvents = clean ? "none" : "";
          pushB.setTooltip(clean ? "Already in sync — nothing to push" : "Push this device's copy to the server");
          pullB.setTooltip(clean ? "Already in sync — nothing to pull" : "Pull the server's copy to this device");
        };
        const cachedClean = this.pluginCleanCache.get(id);
        if (!expanded) {
          // Collapsed: nobody can see these buttons. Leave them live (a guarded no-op if pressed) rather
          // than paying a recursive filesystem walk per plugin for a hidden row.
        } else if (cachedClean !== undefined) {
          applyClean(cachedClean); // instant, and NO re-walk — see below
        } else if (this.cleanInFlight.has(id)) {
          // A walk for this plugin is ALREADY running from an earlier render: attach to it instead of
          // starting a second one. This is the fix for the captured hang - without it, every re-render
          // issued another recursive walk per plugin and they piled up until the adapter starved.
          void this.cleanInFlight.get(id)!.then(applyClean).catch(() => undefined);
        } else {
          // Walk the plugin folder ONLY when the answer isn't cached. pluginSyncClean runs
          // walkConfigTree — a recursive adapter.list/stat over .obsidian/plugins/<id> — and this
          // fired for EVERY synced plugin on EVERY render, unconditionally, even when the cached
          // answer was already applied a line earlier. Any re-render therefore cost one filesystem
          // walk per synced plugin, which on Windows (AV) or a cloud-synced vault is seconds — and
          // resolveNoteConflict triggers a re-render, so a single conflict click paid for all of it
          // (issueSettingsRepaintWalksEveryPluginFolder). The cache is already invalidated where it
          // matters: deleted per-plugin after a push/pull changes convergence, and cleared wholesale
          // on hide(), so re-opening the tab re-checks. Staleness within one tab session errs safe —
          // a button left live is a guarded no-op, never a wrong action.
          // SERIALISED through one chain, not ten in parallel: these are recursive filesystem walks over
          // .obsidian/plugins/**, and the host has ONE main thread to service them.
          const run = this.cleanQueue
            .then(() => this.plugin.pluginSyncClean(id))
            .then((clean) => { this.pluginCleanCache.set(id, clean); return clean; })
            .finally(() => { this.cleanInFlight.delete(id); });
          this.cleanInFlight.set(id, run);
          this.cleanQueue = run.then(() => undefined, () => undefined); // the queue never rejects
          void run.then(applyClean).catch(() => undefined);
        }
      }
      // NB: no per-plugin "Remove from server" button (issuePluginRemoveButtonClutter) — it took a whole
      // button per row for a RARE need. Removing a plugin's files from the server is an owner/admin task,
      // done from the admin interface; the client keeps `removePluginFromServer` (tested) for that path, just
      // not as per-row UI clutter.
    }
  }
}

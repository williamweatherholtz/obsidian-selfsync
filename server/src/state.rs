use crate::config::Config;
use crate::registration::{Mode, RegistrationStore};
use crate::shares::ShareStore;
use crate::tokens::TokenStore;
use crate::users::{safe_name, SafeName, UserStore};
use crate::vault::Vault;
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::AtomicUsize;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

// Hard ceiling on concurrently-open change-notification WebSockets across all vaults, so a
// client (or a runaway reconnect loop) can't pin unbounded tasks/sockets. Generous for a
// self-hosted deployment's device count. (concurrency: WS connection cap)
pub const MAX_WS_CONNECTIONS: usize = 512;
// Per-user WS sub-cap (crit-round SC.3.13.1): a single account may hold at most this many live
// sockets, so it can't monopolize the global budget. Generous for legitimate multi-device use.
pub const MAX_WS_PER_USER: usize = 16;

// RS-1 (Round-7 scale): bound resident vault handles. The ns map was insert-only (removed only on
// account/vault delete), so every vault ever opened stayed fully in RAM (its whole Index) for the
// process's life. When the map reaches this soft cap, opening a new vault first evicts IDLE ones
// (not accessed in IDLE_EVICT) that have NO live WS subscribers — safe (an active/subscribed vault
// is never evicted; a re-open re-reads from disk) and non-thrashing (the idle window >> the 4s poll).
pub const MAX_CACHED_VAULTS: usize = 256;
const IDLE_EVICT: Duration = Duration::from_secs(600); // 10 min

// A lazily-opened per-(user,vault) namespace: the Vault plus its own change
// broadcast channel (so a client only wakes for its own vault). The Vault is behind
// an RwLock so reads/uploads run concurrently and only mutations are exclusive.
// `last_access` drives idle eviction (RS-1).
#[derive(Clone)]
pub struct VaultHandle {
    pub vault: Arc<RwLock<Vault>>,
    pub tx: broadcast::Sender<u64>,
    pub last_access: Arc<Mutex<Instant>>,
}

// RS-1 eviction predicate: a handle is "in use" (never evict) if it has a live WS subscriber OR was
// accessed within IDLE_EVICT. Keeps active/subscribed vaults; a poisoned lock keeps it (fail-safe).
fn handle_in_use(h: &VaultHandle, now: Instant) -> bool {
    h.tx.receiver_count() > 0
        || h.last_access.lock().map(|la| now.duration_since(*la) < IDLE_EVICT).unwrap_or(true)
}

// Per-(user,vault) open-serialization locks: a tiny per-key mutex the opener holds across Vault::open
// (see AppState.opens / vault()). Aliased so the field type stays legible (clippy::type_complexity).
type OpenLocks = Arc<Mutex<HashMap<(String, String), Arc<Mutex<()>>>>>;

// RAII reaper for the per-(user,vault) open-lock entry (issuePatternUntaggedShouldAdopt, raiiGuard). vault()
// used to hand-call release_open_lock at every return path (4+ sites — the classic "forgot one exit" hazard);
// Drop reaps on ALL exits instead. It removes the `opens` entry iff we're the LAST holder — the SAME
// strong_count check the manual reap used: `lock` is the sole local Arc, so count 2 (this reaper + the map
// entry) means no other opener is waiting on this key; a waiter holds a third Arc, so we keep the entry and
// let the last one reap. (`opens` here is a cheap Arc clone of the shared map handle, not the per-key Arc,
// so it doesn't perturb that count and the guard carries no lifetime parameter.)
struct OpenLockReaper {
    opens: OpenLocks,
    key: (String, String),
    lock: Arc<Mutex<()>>,
}
impl Drop for OpenLockReaper {
    fn drop(&mut self) {
        if let Ok(mut opens) = self.opens.lock() {
            if Arc::strong_count(&self.lock) <= 2 { opens.remove(&self.key); }
        }
    }
}

#[derive(Clone)]
pub struct AppState {
    pub cfg: Arc<Config>,
    pub users: Arc<Mutex<UserStore>>,
    pub shares: Arc<Mutex<ShareStore>>, // vault access-control list (.shares.json)
    pub registration: Arc<Mutex<RegistrationStore>>, // policy + invite tokens (.registration.json)
    pub share_links: Arc<Mutex<crate::sharelinks::ShareLinkStore>>, // capability share-links (.share-links.json, D0023)
    pub admins: Arc<Mutex<crate::admins::AdminStore>>, // promoted server-admins beyond the bootstrap (.admins.json, D0021)
    pub tokens: Arc<Mutex<TokenStore>>, // durable, expiring, revocable session tokens (.tokens.json)
    ns: Arc<Mutex<HashMap<(String, String), VaultHandle>>>, // (user,vault) -> handle
    // Per-(user,vault) OPEN serialization (Conc-R8 M1, issueDoubleOpenRace): only one thread may run
    // Vault::open/reindex for a given key at a time. NOT the global `ns` lock (that would serialize all
    // opens + block cache hits for other vaults); a tiny per-key mutex the opener holds across open.
    opens: OpenLocks,
    // (user,vault) keys that were just PURGED (crit R+1, issueVaultDeleteOpenRace): vault() refuses to
    // auto-recreate a tombstoned key so a concurrent open that raced past vault_exists() can't resurrect a
    // just-deleted vault via create_dir_all. An explicit create_vault clears the tombstone.
    deleted_vaults: Arc<Mutex<std::collections::HashSet<(String, String)>>>,
    pub ws_conns: Arc<AtomicUsize>, // live WebSocket count (bounded by MAX_WS_CONNECTIONS)
    // Per-user live WS count (crit-round SC.3.13.1): a sub-cap so one authenticated account can't
    // consume the whole global budget and deny change-notifications to every other user.
    pub ws_conns_per_user: Arc<Mutex<HashMap<String, usize>>>,
    // Bounds concurrent argon2 password hashing (login/register): argon2 is deliberately
    // memory-hard (~19 MiB each), so an unauthenticated flood could otherwise exhaust CPU+RAM.
    // A small permit pool caps in-flight hashes; excess auth requests queue briefly. (SEC-2)
    pub auth_slots: Arc<tokio::sync::Semaphore>,
    // Bounds concurrent LARGE-file commit reassemblies. A single commit is already capped at
    // req.size ≤ MAX_FILE_BYTES (512 MiB), but a client owning many vaults could fire many large
    // reassemblies at once (each holds up to 512 MiB transiently) and OOM a modest box. A small
    // permit pool caps aggregate reassembly RAM for large commits; small note commits don't take a
    // permit. (crit-round: authenticated memory-amplification DoS.)
    pub commit_slots: Arc<tokio::sync::Semaphore>,
    pub small_commit_slots: Arc<tokio::sync::Semaphore>, // @audit r2: bound aggregate small-commit reassembly RAM
    // SEC-AUTH (FR9): per-account login throttle / lockout — brute-force protection for the
    // internet-facing front door (the design docs promised rate-limiting; it was never built).
    pub login_throttle: Arc<Mutex<crate::throttle::LoginThrottle>>,
}

// Test-only failpoint: make the next sidecar write in create_vault fail, so the "directory removed, tombstone
// kept, a parked open gets NotFound" arm is pinned (spec section 4.4). Never compiled into the binary.
#[cfg(test)]
thread_local! {
    // Per thread, never process-wide: the suite runs in parallel, and a shared switch fails another test's create.
    pub(crate) static FAIL_SIDECAR_WRITE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static FAIL_ROTATE_SWAP: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

// Max concurrent password-hash operations across all login/register requests. (SEC-2)
pub const MAX_CONCURRENT_AUTH_HASHES: usize = 8;
// At most this many LARGE-file reassemblies (req.size > COMMIT_LARGE_BYTES) run at once. Worst-case
// aggregate transient RAM ≈ this × MAX_FILE_BYTES (512 MiB); 4 → ~2 GiB, safe on a modest box.
pub const MAX_CONCURRENT_LARGE_COMMITS: usize = 4;
// @audit r2 2026-07-18: SMALL commits (<= COMMIT_LARGE_BYTES) now also take a permit — bounded but
// generous. Worst-case transient RAM ≈ this × COMMIT_LARGE_BYTES (16 MiB); 32 → ~512 MiB (most are KiB),
// so a client firing many concurrent note commits can't reach the ~8 GiB the unthrottled path allowed.
pub const MAX_CONCURRENT_SMALL_COMMITS: usize = 32;
// Commits declaring more than this go through the permit pool; smaller ones (the common note-sized
// case) are unthrottled. 16 MiB matches the buffered-body ceiling.
pub const COMMIT_LARGE_BYTES: u64 = 16 * 1024 * 1024;

// Directory names inside a user's namespace that are the server's own (D0125), never listed as vaults: the
// re-encrypted copy a device is filling, the old vault between the two renames of a swap, and removal leftovers.
pub const ROTATE_PREFIX: &str = ".rotate-";
const PARKED_PREFIX: &str = ".parked.";
const TRASH_PREFIX: &str = ".trash.";
pub fn is_internal_dir(name: &str) -> bool {
    [ROTATE_PREFIX, PARKED_PREFIX, TRASH_PREFIX].iter().any(|p| name.starts_with(p))
}
// Rename first, so a removal that stops half way never leaves a partial vault under a name with a meaning.
fn discard_dir(dir: &Path) {
    let n = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let trash = dir.with_file_name(format!("{TRASH_PREFIX}{n}"));
    let target = if std::fs::rename(dir, &trash).is_ok() { trash.as_path() } else { dir };
    if let Err(e) = std::fs::remove_dir_all(target) { log::warn!("[rotate] {} not removed ({e}); the next start retries", target.display()); }
}

impl AppState {
    pub fn new(cfg: Config) -> std::io::Result<Self> {
        std::fs::create_dir_all(&cfg.data_root)?;
        // D0038 migration guard (critique #1): warn loudly if a deployment still sets REQUIRE_ADMIN_MFA=1
        // but MFA is now off — that flag silently no-ops, so admin MFA is NOT enforced. Surface it so an
        // operator upgrading from a mandatory-admin-MFA setup isn't unknowingly downgraded.
        if cfg.require_admin_mfa && !cfg.mfa_enabled {
            log::warn!("REQUIRE_ADMIN_MFA=1 but MFA is disabled (deprecated, D0038) — admin two-factor is NOT enforced. Set MFA_ENABLED=1 to restore MFA, or unset REQUIRE_ADMIN_MFA.");
        }
        Self::recover_rotations(&cfg.data_root);
        let mut users = UserStore::open(&cfg.data_root.join(".users.json"))?;
        // Back-compat bootstrap: seed the configured account + its default vault
        // on a fresh store so existing single-user setups keep working.
        if !cfg.user.is_empty() && safe_name(&cfg.user) {
            if users.is_empty() {
                users.register(&cfg.user, &cfg.password)?;
            } else {
                // S1 (R10): keep SYNC_PASSWORD authoritative for the bootstrap admin on EVERY boot so
                // the admin password can actually be ROTATED (change the env + restart). Previously it
                // seeded only a fresh store, so a rotation silently no-op'd and a compromised password
                // stayed valid. No-op if the account was deleted (never resurrected).
                users.set_password(&cfg.user, &cfg.password)?;
            }
        }
        let shares = ShareStore::open(&cfg.data_root.join(".shares.json"))?;
        // Seed the registration policy from the env config on FIRST run only; after that
        // it's runtime-managed via the admin API (persisted in .registration.json).
        let reg_path = cfg.data_root.join(".registration.json");
        let fresh_reg = !reg_path.exists();
        let mut registration = RegistrationStore::open(&reg_path)?;
        if fresh_reg {
            let mode = if cfg.registration == "open" { Mode::Open } else { Mode::Closed };
            registration.set_mode(mode)?;
        }
        let tokens = TokenStore::open(&cfg.data_root.join(".tokens.json"))?;
        let admins = crate::admins::AdminStore::open(&cfg.data_root.join(".admins.json"))?;
        let share_links = crate::sharelinks::ShareLinkStore::open(&cfg.data_root.join(".share-links.json"))?;
        let state = AppState {
            cfg: Arc::new(cfg),
            users: Arc::new(Mutex::new(users)),
            shares: Arc::new(Mutex::new(shares)),
            registration: Arc::new(Mutex::new(registration)),
            share_links: Arc::new(Mutex::new(share_links)),
            admins: Arc::new(Mutex::new(admins)),
            tokens: Arc::new(Mutex::new(tokens)),
            ns: Arc::new(Mutex::new(HashMap::new())),
            opens: Arc::new(Mutex::new(HashMap::new())),
            deleted_vaults: Arc::new(Mutex::new(std::collections::HashSet::new())),
            ws_conns: Arc::new(AtomicUsize::new(0)),
            ws_conns_per_user: Arc::new(Mutex::new(HashMap::new())),
            auth_slots: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_AUTH_HASHES)),
            commit_slots: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_LARGE_COMMITS)),
            small_commit_slots: Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_SMALL_COMMITS)),
            login_throttle: Arc::new(Mutex::new(crate::throttle::LoginThrottle::new())),
        };
        // Ensure the bootstrap account has a `default` vault to land in.
        if safe_name(&state.cfg.user) {
            let _ = state.vault(&state.cfg.user, "default");
        }
        Ok(state)
    }

    // The SINGLE builder of a per-vault filesystem path. Takes &SafeName (crit R+1,
    // issueBoolPredicatesNoRefinedType): a DATA_ROOT/<user>/<vault> path can ONLY be built from parsed,
    // validated names — passing an unchecked &str here is a compile error. The state.rs entry points below
    // parse once and hand the SafeName in, so the FS-path safety is type-enforced, not re-asserted ad hoc.
    fn ns_dir(&self, user: &SafeName, vault: &SafeName) -> std::path::PathBuf {
        self.cfg.data_root.join(user.as_str()).join(vault.as_str())
    }

    // Best-effort "last used" for a vault: the newest server-side modification time among its
    // .sync-index.db* files (the index is rewritten on every commit, so its mtime is when the server
    // last wrote the vault — real activity, covers deletions, not client-spoofable). Epoch seconds, or
    // None if there's no index yet (a vault with no data) or the name is invalid. A pure fs::metadata
    // read — no schema migration, and honest given the per-vault segmented storage (D0005). (D0037)
    pub fn vault_last_write(&self, user: &str, vault: &str) -> Option<u64> {
        let (usern, vaultn) = (SafeName::parse(user)?, SafeName::parse(vault)?);
        let dir = self.ns_dir(&usern, &vaultn);
        let rd = std::fs::read_dir(&dir).ok()?;
        let mut newest: Option<u64> = None;
        for entry in rd.flatten() {
            let name = entry.file_name();
            // The SQLite index + its WAL/SHM sidecars — all bumped by a commit.
            if !name.to_string_lossy().starts_with(".sync-index.db") { continue; }
            if let Ok(secs) = entry.metadata()
                .and_then(|m| m.modified())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).map_err(|e| std::io::Error::other(e.to_string())))
                .map(|d| d.as_secs())
            {
                newest = Some(newest.map_or(secs, |n| n.max(secs)));
            }
        }
        newest
    }

    // Open (and cache) the namespace for (user, vault). Parses the names into SafeName (the only way to
    // reach ns_dir); an invalid name is InvalidInput.
    pub fn vault(&self, user: &str, vault: &str) -> std::io::Result<VaultHandle> {
        let (usern, vaultn) = match (SafeName::parse(user), SafeName::parse(vault)) {
            (Some(u), Some(v)) => (u, v),
            _ => return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid user/vault name")),
        };
        let key = (user.to_string(), vault.to_string());
        {
            let map = self.ns.lock().map_err(|_| std::io::Error::other("namespace lock poisoned"))?;
            if let Some(h) = map.get(&key) {
                if let Ok(mut la) = h.last_access.lock() { *la = Instant::now(); } // touch for idle eviction
                return Ok(h.clone());
            }
        }
        // MISS. Serialize the OPEN per (user,vault): two concurrent first-accesses to the same cold,
        // corrupt vault would otherwise both run Vault::open→reindex on separate SQLite connections,
        // SQLite serializes the writers → one hits SQLITE_BUSY, its reindex errors, and that corrupt=true
        // handle can win the cache → every op 503s though the DB is fine (Conc-R8 M1, issueDoubleOpenRace).
        // A per-key mutex lets exactly one thread open; the others wait, then find the cached result.
        let open_lock = {
            let mut opens = self.opens.lock().map_err(|_| std::io::Error::other("opens lock poisoned"))?;
            Arc::clone(opens.entry(key.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
        };
        // RAII: the reaper removes this key's open-lock entry on EVERY exit below (raiiGuard) — no more
        // hand-called release_open_lock at each return. It owns the sole local Arc, so its Drop's
        // strong_count reap keeps the exact "last-holder" semantics the manual reap had.
        let _reaper = OpenLockReaper { opens: Arc::clone(&self.opens), key: key.clone(), lock: open_lock };
        let _open_guard = _reaper.lock.lock().map_err(|_| std::io::Error::other("open lock poisoned"))?;
        // Double-checked: another thread may have opened + cached it while we waited on the open lock.
        {
            let map = self.ns.lock().map_err(|_| std::io::Error::other("namespace lock poisoned"))?;
            if let Some(h) = map.get(&key) {
                if let Ok(mut la) = h.last_access.lock() { *la = Instant::now(); }
                let h = h.clone();
                drop(map);
                return Ok(h); // _reaper reaps the open-lock entry on drop
            }
        }
        // crit R+1 (issueVaultDeleteOpenRace): refuse to auto-recreate a JUST-PURGED vault. A request that
        // passed vault_exists()==true and then blocked here while purge_vault deleted the vault would
        // otherwise reach Vault::open → create_dir_all and resurrect it as an empty vault. purge_vault
        // tombstones the key under this same per-key open lock, so by the time we hold the lock the
        // tombstone is visible → return NotFound (the delete stands). A later create_vault clears it.
        if self.deleted_vaults.lock().map_err(|_| std::io::Error::other("deleted_vaults lock poisoned"))?.contains(&key) {
            return Err(std::io::Error::new(std::io::ErrorKind::NotFound, "vault was deleted"));
        }
        // Exactly one thread per key reaches here. A failed open (the `?`) still reaps its `opens` entry
        // via _reaper's Drop, so a failed open never leaks its per-key lock entry.
        let v = Vault::open(&self.ns_dir(&usern, &vaultn))?;
        let (tx, _rx) = broadcast::channel(256);
        let handle = VaultHandle { vault: Arc::new(RwLock::new(v)), tx, last_access: Arc::new(Mutex::new(Instant::now())) };
        let cached = {
            let mut map = self.ns.lock().map_err(|_| std::io::Error::other("namespace lock poisoned"))?;
            // RS-1: bound resident handles — before inserting a new one, evict IDLE vaults with no live
            // WS subscribers. Keeps active/subscribed vaults (an evicted one just re-opens from disk on
            // next access); an in-flight op holds its own Arc, so removal never breaks it.
            if map.len() >= MAX_CACHED_VAULTS {
                let now = Instant::now();
                map.retain(|_, h| handle_in_use(h, now));
            }
            // Another thread may have opened it meanwhile — keep the first.
            map.entry(key.clone()).or_insert(handle).clone()
        };
        Ok(cached) // _reaper reaps the open-lock entry on drop
    }

    #[cfg(test)]
    pub(crate) fn opens_len(&self) -> usize { self.opens.lock().map(|m| m.len()).unwrap_or(0) }

    // Does this (user, vault) already exist on disk? Sync routes require an EXISTING vault —
    // provisioning goes through POST /api/vaults (create_vault). Without this, any GET to a
    // sync route would lazily create+persist an arbitrary vault dir in the caller's namespace
    // (a self-namespaced junk-dir amplification). (protocol-6 auto-provision)
    // A vault whose key swap is between its two renames still exists (D0125): the open then waits on the swap's lock.
    pub fn vault_exists(&self, user: &str, vault: &str) -> bool {
        match (SafeName::parse(user), SafeName::parse(vault)) {
            (Some(u), Some(v)) => self.ns_dir(&u, &v).is_dir() || self.parked_dir(&u, &v).is_dir(),
            _ => false,
        }
    }

    // Vaults that exist on disk for a user (directories under DATA_ROOT/<user>).
    pub fn list_vaults(&self, user: &str) -> Vec<String> {
        self.list_dirs(user).into_iter().filter(|n| !is_internal_dir(n)).collect()
    }
    pub fn list_staging(&self, user: &str) -> Vec<String> {
        self.list_dirs(user).into_iter().filter(|n| n.starts_with(ROTATE_PREFIX)).collect()
    }
    fn list_dirs(&self, user: &str) -> Vec<String> {
        if !safe_name(user) { return vec![]; }
        let mut out = vec![];
        if let Ok(rd) = std::fs::read_dir(self.cfg.data_root.join(user)) {
            for e in rd.flatten() {
                if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    if let Some(n) = e.file_name().to_str() { out.push(n.to_string()); }
                }
            }
        }
        out.sort();
        out
    }

    // Remove ALL of a user's vault data on account delete — the cached in-RAM handles AND the
    // on-disk directory — so a recreated username can never inherit the prior owner's notes/chunks
    // (SEC-MED-2 data remanence). Best-effort on the dir (a locked file shouldn't wedge the delete).
    pub fn purge_user_data(&self, user: &str) -> std::io::Result<()> {
        let usern = match SafeName::parse(user) { Some(u) => u, None => return Ok(()) }; // defensive; admin route already validated
        if let Ok(mut map) = self.ns.lock() {
            map.retain(|(u, _), _| u != user); // drop cached handles so a reopen can't serve a stale index
        }
        if let Ok(mut opens) = self.opens.lock() {
            opens.retain(|(u, _), _| u != user); // and the per-key open locks — don't retain a deleted user's keys
        }
        let dir = self.cfg.data_root.join(usern.as_str());
        // Best-effort on the dir (crit R+1, issuePurgeDirNotBestEffort): matches the comment above and
        // purge_vault — a locked file must not wedge the account delete into a half-state; log + retry.
        if dir.exists() {
            if let Err(e) = std::fs::remove_dir_all(&dir) {
                log::warn!("[purge_user_data] {user}: data dir not removed ({e}); retry to reclaim disk");
            }
        }
        Ok(())
    }

    // Remove ONE vault's data (cached handle + on-disk dir) — the operator's per-vault delete
    // (Round-7 RC-4), the finer-grained complement to purge_user_data. Best-effort on the dir.
    pub fn purge_vault(&self, owner: &str, vault: &str) -> std::io::Result<()> {
        let (ownern, vaultn) = match (SafeName::parse(owner), SafeName::parse(vault)) {
            (Some(o), Some(v)) => (o, v),
            _ => return Ok(()),
        };
        let key = (owner.to_string(), vault.to_string());
        // Serialize against a concurrent OPEN (crit R+1, issueVaultDeleteOpenRace): hold the SAME per-key
        // open lock vault() takes across Vault::open, so our teardown (tombstone + drop handle + remove
        // dir) can't interleave with a create_dir_all that would resurrect the vault.
        let open_lock = {
            let mut opens = self.opens.lock().map_err(|_| std::io::Error::other("opens lock poisoned"))?;
            Arc::clone(opens.entry(key.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
        };
        let _open_guard = open_lock.lock().map_err(|_| std::io::Error::other("open lock poisoned"))?;
        // Drop this vault's share grants FIRST (R17). Otherwise a grant lingers invisibly (my_vaults
        // only lists existing vaults) and silently REACTIVATES if the owner later recreates a vault of
        // the same name — re-exposing new content to a prior grantee. Account-delete already purges
        // grants (purge_user); vault-delete must too. FAIL LOUD on a poisoned lock (R18): propagate the
        // error and DON'T touch anything else (no half-state) — the vault stays fully intact + retryable.
        self.shares.lock().map_err(|_| std::io::Error::other("shares lock poisoned"))?.purge_vault(owner, vault)?;
        // ...and its share-LINKS (crit R+1, issueShareLinkRemanence): only GRANTS were purged, so a leaked
        // no-expiry link SURVIVED the delete and re-granted access to a recreated same-name vault — the
        // identical R17 reactivation hazard, for the link layer. Fail loud like the grant purge.
        self.share_links.lock().map_err(|_| std::io::Error::other("share_links lock poisoned"))?.purge_vault(owner, vault)?;
        // Grants + links are gone; NOW commit the delete under the open lock: tombstone the key (so any
        // waiting/subsequent open refuses to auto-recreate — issueVaultDeleteOpenRace), drop the cached
        // handle, remove the dir. The tombstone is set BEFORE the dir removal so an opener that already
        // holds this lock can't be mid-create; a later create_vault clears it.
        self.deleted_vaults.lock().map_err(|_| std::io::Error::other("deleted_vaults lock poisoned"))?.insert(key.clone());
        if let Ok(mut map) = self.ns.lock() { map.remove(&key); }
        let parked = self.parked_dir(&ownern, &vaultn);
        if parked.exists() { discard_dir(&parked); } // never let a restart roll a deleted vault back into place
        let dir = self.ns_dir(&ownern, &vaultn);
        // Best-effort on the dir (crit R+1, issuePurgeDirNotBestEffort): grants+links are already revoked
        // (the security-relevant part) and the handle is evicted + tombstoned (a stale index can't be
        // served), so a Windows file lock (an in-flight request still holding the index DB) must NOT wedge
        // the delete into a half-state 500 — the leftover dir is retryable. Log, don't propagate.
        if dir.exists() {
            if let Err(e) = std::fs::remove_dir_all(&dir) {
                log::warn!("[purge_vault] {owner}/{vault}: data dir not removed ({e}); grants+links revoked, retry to reclaim disk");
            }
        }
        if let Ok(mut opens) = self.opens.lock() { opens.remove(&key); } // drop the tombstoned key's open-lock entry
        Ok(())
    }

    // Clear a vault's delete-tombstone so an explicit create_vault can re-materialize a same-name vault
    // that was previously purged (crit R+1, issueVaultDeleteOpenRace — the tombstone only refuses AUTO
    // recreation via a raced open; a deliberate create is legitimate).
    pub fn allow_vault_recreate(&self, owner: &str, vault: &str) {
        if let Ok(mut d) = self.deleted_vaults.lock() { d.remove(&(owner.to_string(), vault.to_string())); }
    }

    // Create a vault and, when given, its keyring sidecar ATOMICALLY under the per-key open lock (D0102,
    // spec section 4.4). The sequence, all in one hold: insert the tombstone for the name (so a parked open
    // wakes to NotFound, never to an empty plaintext vault), create_dir_all the user directory, create_dir
    // the vault directory where AlreadyExists is the 409 (the 409 arm restores the tombstone state it found,
    // so a retried create never tombstones a live vault and a half-purged name keeps its purge tombstone),
    // write the sidecar with create_new and fsync it, clear the tombstone, open the vault inline (never via
    // vault(): the mutex is not re-entrant) and publish the handle. A sidecar failure removes the directory
    // and leaves the tombstone set. No request reaches a cached handle before the sidecar exists.
    pub fn create_vault(&self, owner: &str, vault: &str, keyring: Option<&[u8]>) -> std::io::Result<VaultHandle> {
        let (ownern, vaultn) = match (SafeName::parse(owner), SafeName::parse(vault)) {
            (Some(o), Some(v)) => (o, v),
            _ => return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid user/vault name")),
        };
        let key = (owner.to_string(), vault.to_string());
        let open_lock = {
            let mut opens = self.opens.lock().map_err(|_| std::io::Error::other("opens lock poisoned"))?;
            Arc::clone(opens.entry(key.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
        };
        let _reaper = OpenLockReaper { opens: Arc::clone(&self.opens), key: key.clone(), lock: open_lock };
        let _open_guard = _reaper.lock.lock().map_err(|_| std::io::Error::other("open lock poisoned"))?;
        // Tombstone first, remembering what was there, so the 409 arm can put it back.
        let was_tombstoned = {
            let mut d = self.deleted_vaults.lock().map_err(|_| std::io::Error::other("deleted_vaults lock poisoned"))?;
            !d.insert(key.clone())
        };
        let restore_tombstone = |st: &AppState| {
            if !was_tombstoned {
                if let Ok(mut d) = st.deleted_vaults.lock() { d.remove(&key); }
            }
        };
        let dir = self.ns_dir(&ownern, &vaultn);
        if let Err(e) = std::fs::create_dir_all(self.cfg.data_root.join(ownern.as_str())) {
            restore_tombstone(self); // a user-directory failure on a live name must not leave it tombstoned
            return Err(e);
        }
        if let Err(e) = std::fs::create_dir(&dir) {
            restore_tombstone(self);
            return Err(if e.kind() == std::io::ErrorKind::AlreadyExists {
                std::io::Error::new(std::io::ErrorKind::AlreadyExists, "vault exists")
            } else { e });
        }
        if let Some(bytes) = keyring {
            let write = (|| -> std::io::Result<()> {
                use std::io::Write;
                #[cfg(test)]
                if FAIL_SIDECAR_WRITE.get() {
                    return Err(std::io::Error::other("test failpoint: sidecar write failed"));
                }
                let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(Vault::keyring_path(&dir))?;
                f.write_all(bytes)?;
                f.sync_all()?;
                if let Ok(d) = std::fs::File::open(&dir) { let _ = d.sync_all(); }
                Ok(())
            })();
            if let Err(e) = write {
                log::error!("[create_vault] {owner}/{vault}: keyring sidecar not written ({e}); removing the directory, tombstone kept");
                let _ = std::fs::remove_dir_all(&dir);
                return Err(e);
            }
        }
        // The vault exists on disk, sidecar first. Clear the tombstone, open and publish in the same hold.
        if let Ok(mut d) = self.deleted_vaults.lock() { d.remove(&key); }
        let v = Vault::open(&dir)?;
        let (tx, _rx) = broadcast::channel(256);
        let handle = VaultHandle { vault: Arc::new(RwLock::new(v)), tx, last_access: Arc::new(Mutex::new(Instant::now())) };
        let cached = {
            let mut map = self.ns.lock().map_err(|_| std::io::Error::other("namespace lock poisoned"))?;
            if map.len() >= MAX_CACHED_VAULTS {
                let now = Instant::now();
                map.retain(|_, h| handle_in_use(h, now));
            }
            map.insert(key.clone(), handle.clone());
            handle
        };
        Ok(cached)
    }

    fn parked_dir(&self, user: &SafeName, vault: &SafeName) -> std::path::PathBuf {
        self.cfg.data_root.join(user.as_str()).join(format!("{PARKED_PREFIX}{}", vault.as_str()))
    }

    // Finish or undo a key swap a crash interrupted, and drop abandoned staging copies (D0125). Runs before any
    // vault opens. Between the two renames the name is missing and the old vault is parked: put it back. After
    // both, the new vault holds the name: the parked one is garbage.
    fn recover_rotations(data_root: &Path) {
        for user in std::fs::read_dir(data_root).into_iter().flatten().flatten().filter(|e| e.path().is_dir()) {
            for e in std::fs::read_dir(user.path()).into_iter().flatten().flatten() {
                let Ok(name) = e.file_name().into_string() else { continue; };
                if let Some(vault) = name.strip_prefix(PARKED_PREFIX) {
                    let home = user.path().join(vault);
                    if home.exists() { discard_dir(&e.path()); continue; }
                    match std::fs::rename(e.path(), &home) {
                        Ok(()) => log::warn!("[rotate] {}: an interrupted key change was undone; the old key still applies", home.display()),
                        Err(err) => log::error!("[rotate] {}: an interrupted key change could not be undone ({err}); rename {name} to {vault} by hand", home.display()),
                    }
                } else if name.starts_with(ROTATE_PREFIX) || name.starts_with(TRASH_PREFIX) {
                    discard_dir(&e.path());
                }
            }
        }
    }

    // Key rotation (D0125): swap `vault` for its re-encrypted copy `staging`, atomically to every observer. Both
    // open locks are held (in key order; nothing else takes two) so no open interleaves, and both write locks, so a
    // commit either lands before the version check or meets a retired handle. AlreadyExists is the 409: the vault
    // moved on, or another rotation won. Any failure drops the cached handles, so the next access reopens from disk.
    pub fn rotate_vault(&self, owner: &str, vault: &str, staging: &str, from_key: &str, expected_version: u64) -> std::io::Result<()> {
        let conflict = |m: &str| std::io::Error::new(std::io::ErrorKind::AlreadyExists, m.to_string());
        let (ownern, vaultn, stagingn) = match (SafeName::parse(owner), SafeName::parse(vault), SafeName::parse(staging)) {
            (Some(o), Some(v), Some(s)) if v != s => (o, v, s),
            _ => return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid vault name")),
        };
        self.vault(owner, vault)?;
        self.vault(owner, staging)?;
        let mut keys = [(owner.to_string(), vault.to_string()), (owner.to_string(), staging.to_string())];
        keys.sort();
        let reapers = {
            let mut opens = self.opens.lock().map_err(|_| std::io::Error::other("opens lock poisoned"))?;
            keys.clone().map(|key| OpenLockReaper {
                opens: Arc::clone(&self.opens), key: key.clone(),
                lock: Arc::clone(opens.entry(key).or_insert_with(|| Arc::new(Mutex::new(())))),
            })
        };
        let first = reapers[0].lock.lock().map_err(|_| std::io::Error::other("open lock poisoned"))?;
        let second = reapers[1].lock.lock().map_err(|_| std::io::Error::other("open lock poisoned"))?;
        // The handles requests use now. Evicted or deleted in between: the device simply asks again.
        let (old_h, new_h) = {
            let map = self.ns.lock().map_err(|_| std::io::Error::other("namespace lock poisoned"))?;
            let get = |v: &str| map.get(&(owner.to_string(), v.to_string())).cloned();
            match (get(vault), get(staging)) { (Some(a), Some(b)) => (a, b), _ => return Err(conflict("the vault was reopened; try again")) }
        };
        let poisoned = |_| std::io::Error::other("vault lock poisoned");
        let mut old = old_h.vault.write().map_err(poisoned)?;
        let mut new = new_h.vault.write().map_err(|_| std::io::Error::other("vault lock poisoned"))?;
        if !old.encrypted() || !new.encrypted() || new.key_id().is_none() || new.key_id() == old.key_id() {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "a key change needs an encrypted vault and a copy under a new key"));
        }
        if old.is_corrupt() || new.is_corrupt() { return Err(std::io::Error::other("a vault is not ready")); }
        if old.key_id() != Some(from_key) { return Err(conflict("the vault's key was already changed")); }
        if old.version() != expected_version { return Err(conflict("the vault changed since the copy")); }
        // Never replace a vault with a copy that lacks a file, whatever the device believed it uploaded.
        if old.manifest()? != new.manifest()? {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "the re-encrypted copy does not hold the same files"));
        }
        let (home, copy, parked) = (self.ns_dir(&ownern, &vaultn), self.ns_dir(&ownern, &stagingn), self.parked_dir(&ownern, &vaultn));
        new.prepare_as_rotated(expected_version)?;
        if parked.exists() { discard_dir(&parked); }
        let swapped = (|| {
            old.retire()?;
            new.retire()?;
            std::fs::rename(&home, &parked)?;
            #[cfg(test)]
            if FAIL_ROTATE_SWAP.get() {
                std::fs::rename(&parked, &home)?;
                return Err(std::io::Error::other("test failpoint: swap failed"));
            }
            if let Err(e) = std::fs::rename(&copy, &home) {
                std::fs::rename(&parked, &home)?;
                return Err(e);
            }
            if let Ok(d) = std::fs::File::open(self.cfg.data_root.join(ownern.as_str())) { let _ = d.sync_all(); }
            Ok(())
        })();
        if let Ok(mut map) = self.ns.lock() { for k in &keys { map.remove(k); } }
        swapped?;
        drop((old, new, second, first)); // the swap is done: nothing waits on the removal below
        discard_dir(&parked);
        // A pending link names the old key's id, so a device could no longer join through it. Best effort: the swap stands.
        if let Ok(mut l) = self.share_links.lock() {
            if let Err(e) = l.purge_vault(owner, vault) { log::warn!("[rotate] {owner}/{vault}: pending share links not revoked ({e})"); }
        }
        let _ = old_h.tx.send(expected_version + 1); // wake connected devices: their next request meets the key check
        Ok(())
    }

    pub fn for_test(data_root: &Path) -> Self { Self::for_test_cfg(data_root, false, false) }
    // MFA is deprecated + OFF by default (D0038); the MFA tests opt it back ON via these helpers so the
    // retained feature stays exercised. for_test_mfa: MFA on. for_test_admin_mfa: MFA on + admin-required.
    pub fn for_test_mfa(data_root: &Path) -> Self { Self::for_test_cfg(data_root, false, true) }
    pub fn for_test_admin_mfa(data_root: &Path) -> Self { Self::for_test_cfg(data_root, true, true) }
    fn for_test_cfg(data_root: &Path, require_admin_mfa: bool, mfa_enabled: bool) -> Self {
        let cfg = Config {
            data_root: data_root.to_path_buf(),
            bind_addr: "127.0.0.1:0".into(),
            admin_bind: None, // tests use the merged in-process app; no separate admin bind
            vault: "vault".into(),
            user: "admin".into(),
            password: "admin".into(),
            registration: "open".into(),
            invite_code: String::new(),
            login_banner: String::new(),
            require_admin_mfa,
            mfa_enabled,
            max_file_bytes: 512 * 1024 * 1024,
        };
        let st = AppState::new(cfg).unwrap();
        // Tests exercise the sync routes against a `vault` namespace; provision it here (the
        // bootstrap only makes `default`) so vault_exists() gating in scoped() lets them through.
        let _ = st.vault("admin", "vault");
        st
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // CRITIQUE R+1 (issueVaultDeleteOpenRace): a purged vault must NOT be silently auto-recreated by an
    // open that raced past vault_exists() — vault() refuses a tombstoned key (create_dir_all would else
    // resurrect it empty). A deliberate create_vault (allow_vault_recreate) clears the tombstone.
    #[test]
    fn purged_vault_is_not_auto_recreated_by_a_raced_open() {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::for_test(dir.path());
        st.vault("alice", "notes").unwrap();
        assert!(st.vault_exists("alice", "notes"));
        st.purge_vault("alice", "notes").unwrap();
        // A stale open (the CONC-1 race: passed vault_exists true, then the vault was deleted) must not
        // resurrect it — the tombstone makes vault() return NotFound instead of create_dir_all'ing.
        match st.vault("alice", "notes") {
            Ok(_) => panic!("a purged vault must NOT be auto-recreated by a raced open"),
            Err(e) => assert_eq!(e.kind(), std::io::ErrorKind::NotFound),
        }
        assert!(!st.vault_exists("alice", "notes"), "the delete stands (no empty resurrection)");
        // A deliberate recreate clears the tombstone and materializes a fresh vault.
        st.allow_vault_recreate("alice", "notes");
        st.vault("alice", "notes").unwrap();
        assert!(st.vault_exists("alice", "notes"));
    }

    // E2EE (spec section 4.4): a sidecar write failure inside create_vault removes the directory under the lock
    // and leaves the tombstone set, so a parked open on that NEVER-PURGED name wakes to NotFound, never to an
    // empty plaintext vault. A later deliberate create clears it.
    #[test]
    fn create_vault_sidecar_failure_removes_the_directory_and_keeps_the_tombstone() {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::for_test(dir.path());
        FAIL_SIDECAR_WRITE.set(true);
        let r = st.create_vault("admin", "fresh", Some(b"{}"));
        FAIL_SIDECAR_WRITE.set(false);
        assert!(r.is_err(), "the create fails");
        assert!(!dir.path().join("admin").join("fresh").exists(), "the directory is removed under the lock");
        assert!(!st.vault_exists("admin", "fresh"));
        match st.vault("admin", "fresh") {
            Ok(_) => panic!("a raced open must not materialize the name"),
            Err(e) => assert_eq!(e.kind(), std::io::ErrorKind::NotFound, "the tombstone stands"),
        }
        assert!(!dir.path().join("admin").join("fresh").exists(), "and the open did not recreate it");
        // a retried create succeeds and clears the tombstone
        let h = st.create_vault("admin", "fresh", Some(b"{}")).unwrap();
        assert!(h.vault.read().unwrap().encrypted());
        assert!(st.vault("admin", "fresh").is_ok());
    }

    // Key rotation (D0125). Two encrypted vaults holding one file each, same path and size, different keys.
    fn rotation_fixture(st: &AppState) -> (String, String) {
        let kr = |id: &str| format!("{{\"vault_id\":\"{id}\"}}");
        let staging = format!("{ROTATE_PREFIX}notes");
        for (name, id, seed) in [("notes", "old", 1u8), (staging.as_str(), "new", 2u8)] {
            let h = st.create_vault("admin", name, Some(kr(id).as_bytes())).unwrap();
            put_frame(&h, "a.md", seed);
        }
        ("notes".into(), staging)
    }
    fn put_frame(h: &VaultHandle, path: &str, seed: u8) {
        let mut f = vec![seed; 68 + 4];
        f[..4].copy_from_slice(b"SSE1");
        f[16..20].copy_from_slice(&52u32.to_le_bytes());
        let hash = crate::hash::sha256_hex(&f);
        let mut v = h.vault.write().unwrap();
        v.put_chunk(&hash, &f).unwrap();
        v.commit(crate::protocol::CommitRequest { path: path.into(), hash: hash.clone(), size: 4, chunks: vec![hash], cid: Some("ab".repeat(32)), ..Default::default() }, "admin").unwrap();
    }
    fn key_of(st: &AppState, v: &str) -> Option<String> { st.vault("admin", v).unwrap().vault.read().unwrap().key_id().map(str::to_string) }
    fn ver(st: &AppState, v: &str) -> u64 { st.vault("admin", v).unwrap().vault.read().unwrap().version() }

    #[test]
    fn rotate_vault_swaps_the_copy_in_and_a_request_queued_on_the_old_handle_cannot_write() {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::for_test(dir.path());
        let (v, s) = rotation_fixture(&st);
        let before = ver(&st, &v);
        let stale = st.vault("admin", &v).unwrap();
        st.rotate_vault("admin", &v, &s, "old", before).unwrap();
        assert_eq!(key_of(&st, &v).as_deref(), Some("new"));
        assert!(ver(&st, &v) > before, "a client cursor never sees the version go back");
        assert!(!st.vault_exists("admin", &s), "the copy's name is gone");
        {
            let mut g = stale.vault.write().unwrap();
            assert!(g.is_corrupt(), "every sync route answers 503 on the retired handle");
            assert!(g.put_chunk(&"0".repeat(64), b"x").is_err());
            assert!(g.reindex(true).is_err(), "and a reindex cannot revive it over the new vault's files");
        }
        let h = st.vault("admin", &v).unwrap();
        let g = h.vault.read().unwrap();
        assert!(g.accepts_key(Some("new")) && !g.accepts_key(Some("old")) && !g.accepts_key(None));
        let names: Vec<_> = std::fs::read_dir(dir.path().join("admin")).unwrap().flatten().map(|e| e.file_name().into_string().unwrap()).collect();
        assert!(!names.iter().any(|n| is_internal_dir(n)), "nothing encrypted under the old key is left: {names:?}");
    }

    #[test]
    fn rotate_vault_refuses_a_moved_vault_a_second_rotation_and_an_incomplete_copy() {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::for_test(dir.path());
        let (v, s) = rotation_fixture(&st);
        let kind = |r: std::io::Result<()>| r.unwrap_err().kind();
        assert_eq!(kind(st.rotate_vault("admin", &v, &s, "other", ver(&st, &v))), std::io::ErrorKind::AlreadyExists);
        let at = ver(&st, &v);
        put_frame(&st.vault("admin", &v).unwrap(), "b.md", 3);
        assert_eq!(kind(st.rotate_vault("admin", &v, &s, "old", at)), std::io::ErrorKind::AlreadyExists, "an edit landed after the copy");
        assert_eq!(kind(st.rotate_vault("admin", &v, &s, "old", ver(&st, &v))), std::io::ErrorKind::InvalidInput, "the copy lacks b.md");
        assert_eq!(key_of(&st, &v).as_deref(), Some("old"), "every refusal leaves the vault as it was");
        put_frame(&st.vault("admin", &s).unwrap(), "b.md", 4);
        st.rotate_vault("admin", &v, &s, "old", ver(&st, &v)).unwrap();
        assert_eq!(key_of(&st, &v).as_deref(), Some("new"));
    }

    #[test]
    fn a_failed_or_interrupted_swap_leaves_exactly_one_whole_vault() {
        let dir = tempfile::tempdir().unwrap();
        let (v, s);
        {
            let st = AppState::for_test(dir.path());
            (v, s) = rotation_fixture(&st);
            FAIL_ROTATE_SWAP.set(true);
            let r = st.rotate_vault("admin", &v, &s, "old", ver(&st, &v));
            FAIL_ROTATE_SWAP.set(false);
            assert!(r.is_err());
            assert_eq!(key_of(&st, &v).as_deref(), Some("old"), "rolled back and served again at once");
            assert!(st.vault("admin", &v).unwrap().vault.read().unwrap().manifest().unwrap().contains_key("a.md"));
        }
        let (home, parked) = (dir.path().join("admin").join(&v), dir.path().join("admin").join(format!("{PARKED_PREFIX}{v}")));
        // Killed between the renames: the old vault is parked and its name is missing. The next start puts it back.
        std::fs::rename(&home, &parked).unwrap();
        {
            let st = AppState::for_test(dir.path());
            assert_eq!(key_of(&st, &v).as_deref(), Some("old"));
            assert!(!st.vault_exists("admin", &s), "an abandoned copy is dropped at start");
        }
        // Killed after both: the new vault holds the name and the parked one goes.
        std::fs::create_dir_all(&parked).unwrap();
        let st = AppState::for_test(dir.path());
        assert!(!parked.exists());
        assert_eq!(key_of(&st, &v).as_deref(), Some("old"));
    }

    // RS-1: the eviction predicate keeps a subscribed or recently-accessed handle and drops an
    // idle, unsubscribed one — so a busy/connected vault is never evicted while idle ones bound RAM.
    #[test]
    fn idle_handle_evictable_unless_subscribed_or_recent() {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::for_test(dir.path());
        let h = st.vault("admin", "vault").unwrap();
        // Backdate last access beyond the idle window; no WS subscriber -> evictable.
        *h.last_access.lock().unwrap() = Instant::now() - IDLE_EVICT - Duration::from_secs(1);
        assert!(!handle_in_use(&h, Instant::now()), "idle + no subscriber -> evictable");
        // A live WS subscriber pins it even when idle.
        let rx = h.tx.subscribe();
        assert!(handle_in_use(&h, Instant::now()), "idle but subscribed -> kept");
        drop(rx);
        // Recently accessed -> kept regardless of subscribers.
        *h.last_access.lock().unwrap() = Instant::now();
        assert!(handle_in_use(&h, Instant::now()), "recently accessed -> kept");
    }

    // Conc-R8 M1 (issueDoubleOpenRace): concurrent FIRST-access to the same cold vault must open it
    // exactly once behind the per-key open lock and hand every caller the SAME cached handle — never
    // several racing Vault::open/reindex runs (which serialize as SQLite writers → SQLITE_BUSY → a
    // corrupt handle can win the cache). Exercises the per-key lock + double-checked cache on my change.
    #[test]
    fn concurrent_cold_open_of_one_vault_opens_once_and_shares_a_single_handle() {
        let dir = tempfile::tempdir().unwrap();
        { let seed = AppState::for_test(dir.path()); seed.vault("admin", "sharedv").unwrap(); } // create it on disk
        let st = Arc::new(AppState::for_test(dir.path())); // fresh → cold ns cache, same data on disk
        let barrier = Arc::new(std::sync::Barrier::new(16));
        let threads: Vec<_> = (0..16)
            .map(|_| {
                let s = Arc::clone(&st);
                let b = Arc::clone(&barrier);
                std::thread::spawn(move || { b.wait(); s.vault("admin", "sharedv") }) // all pounce at once
            })
            .collect();
        let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert!(results.iter().all(|r| r.is_ok()), "every concurrent cold open succeeds (no BUSY/corrupt loser)");
        let first = results[0].as_ref().unwrap().vault.clone();
        for r in &results {
            assert!(Arc::ptr_eq(&r.as_ref().unwrap().vault, &first), "all concurrent opens share ONE cached handle");
        }
    }

    // A2 (RS-1 sibling leak): the per-key `opens` lock map must not grow unboundedly. Opening many
    // DISTINCT vaults sequentially leaves NO residual open-lock entries — each caller reaps its own
    // once it's the last holder (strong_count 2) — and purge_vault clears any that survive.
    #[test]
    fn opens_map_does_not_grow_across_distinct_vault_opens() {
        let dir = tempfile::tempdir().unwrap();
        let st = AppState::for_test(dir.path()); // provisions ("admin","vault") and self-reaps its open lock
        assert_eq!(st.opens_len(), 0, "a completed open leaves no open-lock entry");
        for i in 0..20 { st.vault("admin", &format!("v{i}")).unwrap(); }
        assert_eq!(st.opens_len(), 0, "sequential distinct opens leave no residual open-lock entries");
        st.vault("admin", "v0").unwrap();
        st.purge_vault("admin", "v0").unwrap();
        assert_eq!(st.opens_len(), 0, "purge_vault clears any open-lock entry for the purged vault");
    }
}

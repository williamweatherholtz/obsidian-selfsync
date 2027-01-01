// The per-vault SQLite index store (D0018) — SQLite (WAL) replacing the hand-rolled JSON snapshot +
// append-only journal. This is the storage-format-dependent scale + corruption answer: indexed
// changes(since) (RS-5), row-level writes with no whole-index clone (RS-2), no full snapshot (RS-6),
// bounded open (RS-7), and WAL + page checksums so bit-rot / a crash mid-write is a near-non-event.
//
// STEP 1 (this module): the store + schema + operations Vault needs, standalone + unit-tested. The
// live Vault still uses its JSON index; STEP 2 ports Vault onto this, STEP 3 forward-migrates the
// on-disk JSON index into it. Kept a concrete struct (the module IS the seam, D0018) — a trait/
// Postgres impl is deferred until a real need. The Connection lives behind a Mutex so the store is
// Sync (rusqlite::Connection is Send but !Sync) and drops into Arc<RwLock<Vault>> as axum State.
//
// SCHEMA (normalized so a chunk's reference count is an indexed query, not a stored counter):
//   meta(key TEXT PK, value INTEGER)                    -- 'version', 'history_floor'
//   files(path TEXT PK, hash, size, mtime, version)     -- + idx on version for changes(since)
//   file_chunks(path, seq, chunk, PK(path,seq))         -- ordered chunk list; + idx on chunk
//   deletions(path, version, author_*)                  -- tombstones (+ v3 deletion provenance); + idx on version

use crate::protocol::{ChangesResponse, Deletion, FileMeta};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use std::path::Path;
use std::sync::Mutex;
use unicode_normalization::UnicodeNormalization;

/// The ONE server fold: what "the same file" means for the index key (D0116, issue006). NFC-normalise the
/// path, then lower-case with fold_case. Every site that folds a path — insert_file, colliding_key, the
/// migration backfill and the reindex collision scan — calls this, so the write path, the guard and the
/// migration can never drift (the ASCII-only backfill defect was exactly such a drift). NFC before case is
/// the rule macOS and iOS apply, so the server refuses the state those devices cannot hold.
pub fn fold_key(path: &str) -> String {
    fold_case(&path.nfc().collect::<String>())
}

/// Code points that gained a lower-case mapping after Unicode 15. Devices and the server run different Unicode
/// versions, so these are never folded, anywhere. Must equal client/src/pathidentity.ts LATE_CASE.
fn is_late_case(c: char) -> bool {
    matches!(c, '\u{1C89}' | '\u{A7CB}'..='\u{A7CC}' | '\u{A7CE}' | '\u{A7D2}' | '\u{A7D4}' | '\u{A7DA}' | '\u{A7DC}'..='\u{A7DD}' | '\u{A7E2}' | '\u{AB6C}'..='\u{AB6D}' | '\u{10D50}'..='\u{10D65}' | '\u{16EA0}'..='\u{16EB8}' | '\u{1DF40}' | '\u{1DF48}' | '\u{1DF4A}' | '\u{1DF4D}' | '\u{1DF51}' | '\u{1DF68}' | '\u{1DF6A}' | '\u{1DF6C}' | '\u{1DF6E}' | '\u{1DF72}' | '\u{1DF74}' | '\u{1DF76}' | '\u{1DF78}' | '\u{1DF7A}' | '\u{1DF7C}' | '\u{1DF7E}')
}

/// Lower-case `s` the same way on every Unicode version from 15 on (issue021).
pub fn fold_case(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut start = 0;
    for (i, c) in s.char_indices().filter(|&(_, c)| is_late_case(c)) {
        out.push_str(&s[start..i].to_lowercase());
        out.push(c);
        start = i + c.len_utf8();
    }
    out.push_str(&s[start..].to_lowercase());
    out
}

fn io<E: std::fmt::Display>(e: E) -> std::io::Error {
    std::io::Error::other(e.to_string())
}

// Provenance columns store '' for "unknown" (NOT NULL DEFAULT '', like `fold`); the wire type uses
// Option, so an empty column reads back as None — one place so the read paths can't drift.
fn empty_to_none(s: String) -> Option<String> {
    if s.is_empty() { None } else { Some(s) }
}

pub struct SqliteIndex {
    conn: Mutex<Connection>,
}

const SCHEMA: &str = "
    PRAGMA journal_mode=WAL;
    -- FULL (not NORMAL): fsync the WAL on every commit so an acked write survives power loss. The
    -- index is the authority (a committed file is 'durable' only if its index row is), and a
    -- self-hosted server runs on consumer hardware where power loss is real. (R10-D1)
    PRAGMA synchronous=FULL;
    -- Wait up to 5s for a competing writer instead of erroring immediately with SQLITE_BUSY — two
    -- requests can race to open/reindex the same cold vault through separate connections. (R10-D2)
    PRAGMA busy_timeout=5000;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS files (
        path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL,
        mtime INTEGER NOT NULL, version INTEGER NOT NULL, fold TEXT NOT NULL,
        -- Provenance (schema v2): last-writer attribution. author_user is the server-authenticated
        -- username; author_device_id/_name are the client-asserted stable UUID + friendly label.
        -- '' = unknown (a reindex-from-disk row, or a commit by a pre-provenance client) — mapped
        -- back to None on read. NOT NULL DEFAULT '' mirrors the `fold` column so the ALTER-ADD
        -- migration and fresh-create agree on shape.
        author_user TEXT NOT NULL DEFAULT '',
        author_device_id TEXT NOT NULL DEFAULT '',
        author_device_name TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS idx_files_version ON files(version);
    -- NOTE: the idx_files_fold index is created in migrate(), NOT here — applying this batch to a
    -- pre-`fold` DB would otherwise fail creating an index on a column that doesn't exist yet (R12-CC1).
    CREATE TABLE IF NOT EXISTS file_chunks (
        path TEXT NOT NULL, seq INTEGER NOT NULL, chunk TEXT NOT NULL, PRIMARY KEY(path, seq));
    CREATE INDEX IF NOT EXISTS idx_fc_chunk ON file_chunks(chunk);
    CREATE INDEX IF NOT EXISTS idx_fc_path ON file_chunks(path);
    -- Provenance (schema v3): who deleted this path. Same columns/rules as `files` (v2). author_user is the
    -- server-authenticated username; author_device_id/_name are the client-asserted stable UUID + label.
    CREATE TABLE IF NOT EXISTS deletions (path TEXT NOT NULL, version INTEGER NOT NULL,
        author_user TEXT NOT NULL DEFAULT '',
        author_device_id TEXT NOT NULL DEFAULT '',
        author_device_name TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS idx_del_version ON deletions(version);
";

impl SqliteIndex {
    // The on-disk table-shape version this binary understands. Bump + add a migrate() step for any
    // change to the `files`/`file_chunks`/`deletions` columns.
    //   v2: add author_user / author_device_id / author_device_name to `files` (change provenance).
    //   v3: add the same author_user / author_device_id / author_device_name to `deletions` (deletion provenance).
    //   v4: add `cid` to `files` (E2EE keyed file identity, D0101) and the `encrypted` meta key (D0102). Bumped for
    //       EVERY vault, plaintext too, so a rolled-back pre-E2EE binary refuses any vault this server opened and
    //       can never serve frames as content or accept plaintext into an encrypted vault (spec section 4.4).
    //   v5: `fold` is recomputed with fold_key (NFC then lower-case, D0116 / issue006), so an NFC and an NFD
    //       spelling of one name share a fold and the collision guard refuses the second. Rows that already
    //       collide under the new rule are KEPT and logged (a migration never drops a note).
    pub const CURRENT_SCHEMA: u64 = 5;

    // Open (creating if absent) the per-vault index DB, apply the schema (idempotent), seed the
    // version + history_floor. WAL makes concurrent readers + a single writer crash-safe.
    pub fn open(path: &Path) -> std::io::Result<Self> {
        let conn = Connection::open(path).map_err(io)?;
        conn.execute_batch(SCHEMA).map_err(io)?; // creates tables on a FRESH db; a NO-OP on an existing one
        conn.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('version', 1)", []).map_err(io)?;
        conn.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('history_floor', 1)", []).map_err(io)?;
        conn.execute("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', 1)", []).map_err(io)?;
        Self::migrate(&conn)?;
        Ok(SqliteIndex { conn: Mutex::new(conn) })
    }

    // R12-CC1: a REAL schema-migration seam. `CREATE TABLE IF NOT EXISTS` can only create tables on
    // a fresh DB — it can NEVER add a column to an existing table — and `schema_version` was written
    // but never read, so any column added to an existing table silently broke every write (the
    // shipped `fold` column already proved this). Now: (a) refuse to open a DB from a NEWER binary
    // (downgrade guard — don't run queries against an unknown shape and corrupt it); (b) run explicit
    // per-version migrations; (c) stamp the current version. Future changes add an `if v < N { … }` step.
    fn migrate(conn: &Connection) -> std::io::Result<()> {
        let v = Self::meta_get(conn, "schema_version").unwrap_or(1);
        if v > Self::CURRENT_SCHEMA {
            // R14-DI1: use a DISTINCT ErrorKind (Unsupported) so Vault::open can tell "newer schema —
            // refuse to open" apart from "corrupt DB — quarantine + rebuild". These need opposite
            // handling: a downgrade must be a HARD refusal (the DB is intact and authoritative — a
            // rebuild-from-disk here would destroy tombstones + rewind the version epoch, exactly the
            // damage this guard exists to prevent), NOT quarantine. SQLite/other failures stay Other.
            return Err(std::io::Error::new(std::io::ErrorKind::Unsupported, format!(
                "this vault's index was written by a NEWER server (schema v{v} > v{}); refusing to open \
                 with an older binary to avoid corruption — upgrade the server binary", Self::CURRENT_SCHEMA
            )));
        }
        // Heal a pre-`fold` DB (files table created before the fold column existed): it opens fine
        // but every INSERT / case-collision check referencing `fold` would fail. Add + backfill it.
        let has_fold: i64 = conn
            .query_row("SELECT COUNT(*) FROM pragma_table_info('files') WHERE name='fold'", [], |r| r.get(0))
            .map_err(io)?;
        if has_fold == 0 {
            conn.execute("ALTER TABLE files ADD COLUMN fold TEXT NOT NULL DEFAULT ''", []).map_err(io)?;
            // Backfill fold in RUST (to_lowercase = full Unicode), NOT SQLite's lower(): the bundled
            // rusqlite lower() is ASCII-ONLY, but the write path (insert_file) and colliding_key both fold
            // with Rust to_lowercase(). An ASCII-only backfill would leave a legacy non-ASCII row's fold
            // (e.g. "CAFÉ.md" -> "cafÉ.md") disagreeing with the guard's probe ("café.md"), silently
            // missing the case-collision it exists to catch (the very drift the fold column single-sources).
            let paths: Vec<String> = {
                let mut stmt = conn.prepare("SELECT path FROM files").map_err(io)?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(io)?;
                rows.collect::<Result<Vec<_>, _>>().map_err(io)?
            };
            for p in &paths {
                conn.execute("UPDATE files SET fold=?1 WHERE path=?2", params![fold_key(p), p]).map_err(io)?;
            }
        }
        // Create the fold index here (moved out of SCHEMA) — now that the column is guaranteed to
        // exist on both a fresh and a just-healed DB. Idempotent on an already-indexed DB.
        conn.execute("CREATE INDEX IF NOT EXISTS idx_files_fold ON files(fold)", []).map_err(io)?;
        // v2 (change provenance) on `files`, v3 (deletion provenance) on `deletions`: add the three last-writer
        // columns. PER-COLUMN + idempotent (see ensure_provenance_columns) — NOT a single-column probe gating a
        // block of three: a crash between the three ALTERs (a rolling redeploy SIGKILL, OOM, power loss on
        // consumer hardware) would else leave author_user present + the others missing, the probe permanently
        // satisfied, and every commit/delete 500 forever with no self-heal (critique F1). No backfill — a pre-
        // provenance row/tombstone keeps '' (honest unknown author).
        Self::ensure_provenance_columns(conn, "files")?;
        Self::ensure_provenance_columns(conn, "deletions")?;
        // v4: the opaque E2EE file identity. Probe-idempotent like the provenance columns; '' = absent.
        Self::ensure_column(conn, "files", "cid")?;
        // v5: recompute every fold with fold_key (NFC then lower-case). Runs once per index (gated on the
        // stamped version, so a healed pre-fold DB above is folded twice at most, harmlessly). A pair of
        // rows that already collides under the new rule is KEPT: a migration never drops a note. It is
        // logged so the operator knows which twins a macOS/iOS device will hold (D0116).
        if v < 5 {
            let paths: Vec<String> = {
                let mut stmt = conn.prepare("SELECT path FROM files").map_err(io)?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(io)?;
                rows.collect::<Result<Vec<_>, _>>().map_err(io)?
            };
            let mut seen: std::collections::HashMap<String, String> = std::collections::HashMap::new();
            for p in &paths {
                let f = fold_key(p);
                if let Some(prev) = seen.insert(f.clone(), p.clone()) {
                    log::warn!("index: '{p}' and '{prev}' fold to one key under the v5 rule (NFC + case); both kept — remove one spelling by hand");
                }
                conn.execute("UPDATE files SET fold=?1 WHERE path=?2", params![f, p]).map_err(io)?;
            }
        }
        if v != Self::CURRENT_SCHEMA {
            conn.execute("UPDATE meta SET value=?1 WHERE key='schema_version'", params![Self::CURRENT_SCHEMA as i64]).map_err(io)?;
        }
        Ok(())
    }

    // Idempotently add the three provenance columns to `table`, one at a time. Each is guarded by its OWN
    // pragma_table_info probe, so a partially-migrated table (author_user present, the others missing — from a
    // crash between ALTERs on an older binary, or a killed migration) SELF-HEALS on the next open: the present
    // column is skipped, the missing ones are added. `table` is a hardcoded literal ("files"/"deletions"), never
    // user input, so the format! interpolation carries no injection risk.
    fn ensure_provenance_columns(conn: &Connection, table: &str) -> std::io::Result<()> {
        for col in ["author_user", "author_device_id", "author_device_name"] {
            Self::ensure_column(conn, table, col)?;
        }
        Ok(())
    }

    // One TEXT NOT NULL DEFAULT '' column, added iff its own pragma_table_info probe says it is missing.
    // `table` and `col` are hardcoded literals, never user input.
    fn ensure_column(conn: &Connection, table: &str, col: &str) -> std::io::Result<()> {
        let has: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name='{col}'"), [], |r| r.get(0))
            .map_err(io)?;
        if has == 0 {
            conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {col} TEXT NOT NULL DEFAULT ''"), []).map_err(io)?;
        }
        Ok(())
    }

    // E2EE (D0102): the `encrypted` meta flag. Absent reads as 0. The ONLY writer is set_encrypted, which Vault
    // calls when a zero-row index opens or rebuilds with a sidecar present (spec section 4.4).
    pub fn encrypted(&self) -> std::io::Result<bool> {
        let conn = self.conn.lock().map_err(io)?;
        Ok(Self::meta_get(&conn, "encrypted").unwrap_or(0) == 1)
    }

    pub fn set_encrypted(&self) -> std::io::Result<()> {
        let conn = self.conn.lock().map_err(io)?;
        conn.execute("INSERT INTO meta(key, value) VALUES ('encrypted', 1) ON CONFLICT(key) DO UPDATE SET value=1", []).map_err(io)?;
        Ok(())
    }

    // The schema version stamped on this index (tests pin the v4 stamp + the v3 upgrade).
    pub fn schema_version(&self) -> std::io::Result<u64> {
        let conn = self.conn.lock().map_err(io)?;
        Self::meta_get(&conn, "schema_version")
    }

    // files rows + deletions rows: zero means a FRESH index for the encrypted-flag derivation.
    pub fn row_count(&self) -> std::io::Result<u64> {
        let conn = self.conn.lock().map_err(io)?;
        let f: i64 = conn.query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0)).map_err(io)?;
        let d: i64 = conn.query_row("SELECT COUNT(*) FROM deletions", [], |r| r.get(0)).map_err(io)?;
        Ok((f + d) as u64)
    }

    fn meta_get(conn: &Connection, key: &str) -> std::io::Result<u64> {
        conn.query_row("SELECT value FROM meta WHERE key=?1", params![key], |r| r.get::<_, i64>(0))
            .optional().map_err(io)?.map(|v| v as u64).ok_or_else(|| io(format!("meta '{key}' missing")))
    }

    pub fn version(&self) -> std::io::Result<u64> {
        let conn = self.conn.lock().map_err(io)?;
        Self::meta_get(&conn, "version")
    }

    // The oldest version at/above which deletion history is COMPLETE. Below it, tombstones may have
    // been rebased away — a client whose cursor is under the floor must reconcile conservatively
    // (historyRebase / RC-1). Genesis = 1 (full history) until a rebase advances it.
    pub fn history_floor(&self) -> std::io::Result<u64> {
        let conn = self.conn.lock().map_err(io)?;
        Self::meta_get(&conn, "history_floor")
    }

    // Raise the deletion-history floor (D0019): the version at/above which tombstone history is
    // COMPLETE. Called when a reindex rebuilds from disk and tombstones are unrecoverable — the
    // history is reset, so the floor moves up to the current version. Set-exact (a corrupt reindex
    // starts a fresh version epoch, so a MAX against a lost old value is meaningless).
    pub fn set_history_floor(&self, version: u64) -> std::io::Result<()> {
        let conn = self.conn.lock().map_err(io)?;
        conn.execute("UPDATE meta SET value=?1 WHERE key='history_floor'", params![version as i64]).map_err(io)?;
        Ok(())
    }

    fn chunks_of(conn: &Connection, path: &str) -> std::io::Result<Vec<String>> {
        let mut stmt = conn.prepare_cached("SELECT chunk FROM file_chunks WHERE path=?1 ORDER BY seq").map_err(io)?;
        let rows = stmt.query_map(params![path], |r| r.get::<_, String>(0)).map_err(io)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(io)
    }

    // Insert (or upsert) a file row + its ordered chunk list. Shared by put() and replace_files() so the
    // `fold` derivation and the chunk-insert loop have ONE home — a drift between the write path and
    // colliding_key's fold check would be a silent collision-guard hole. prepare_cached: the per-chunk
    // INSERT is parsed once, not per row. (replace_files wiped the tables first, so the ON CONFLICT
    // upsert form and the DELETE-then-insert are harmless no-ops there.)
    fn insert_file(tx: &Transaction, meta: &FileMeta) -> std::io::Result<()> {
        // Provenance columns (schema v2): None → '' (unknown). Identity is the UUID; the name is display.
        let (au, ad, an) = (
            meta.author.clone().unwrap_or_default(),
            meta.device_id.clone().unwrap_or_default(),
            meta.device_name.clone().unwrap_or_default(),
        );
        let cid = meta.cid.clone().unwrap_or_default();
        tx.execute("INSERT INTO files(path, hash, size, mtime, version, fold, author_user, author_device_id, author_device_name, cid)
                    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
                    ON CONFLICT(path) DO UPDATE SET hash=?2, size=?3, mtime=?4, version=?5, fold=?6,
                    author_user=?7, author_device_id=?8, author_device_name=?9, cid=?10",
                   params![meta.path, meta.hash, meta.size as i64, meta.mtime, meta.version as i64, fold_key(&meta.path), au, ad, an, cid]).map_err(io)?;
        tx.execute("DELETE FROM file_chunks WHERE path=?1", params![meta.path]).map_err(io)?;
        let mut ins = tx.prepare_cached("INSERT INTO file_chunks(path, seq, chunk) VALUES (?1,?2,?3)").map_err(io)?;
        for (i, c) in meta.chunks.iter().enumerate() {
            ins.execute(params![meta.path, i as i64, c]).map_err(io)?;
        }
        Ok(())
    }

    // The chunks referenced by `old` that are NOT in `keep` and are now referenced by NO file — the
    // durability-critical decref-collect shared by put() (keep = the new chunk set) and delete() (keep = ∅).
    // ONE tested implementation so the two callers can't drift on the blob-GC logic. prepare_cached: the
    // EXISTS probe is parsed once, not per old chunk.
    fn dereferenced_after(tx: &Transaction, old: &[String], keep: &std::collections::HashSet<&String>) -> std::io::Result<Vec<String>> {
        let mut probe = tx.prepare_cached("SELECT EXISTS(SELECT 1 FROM file_chunks WHERE chunk=?1)").map_err(io)?;
        let mut out = Vec::new();
        for c in old {
            if keep.contains(c) { continue; }
            let still: i64 = probe.query_row(params![c], |r| r.get(0)).map_err(io)?;
            if still == 0 { out.push(c.clone()); }
        }
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)] // a flat row tuple (cols + provenance + cid) — grouping into a struct would only obscure it
    fn row_to_meta(conn: &Connection, path: String, hash: String, size: i64, mtime: i64, version: i64,
                   author_user: String, author_device_id: String, author_device_name: String, cid: String) -> std::io::Result<FileMeta> {
        let chunks = Self::chunks_of(conn, &path)?;
        Ok(FileMeta {
            path, hash, size: size as u64, mtime, version: version as u64, chunks,
            author: empty_to_none(author_user),
            device_id: empty_to_none(author_device_id),
            device_name: empty_to_none(author_device_name),
            cid: empty_to_none(cid),
        })
    }

    pub fn file_meta(&self, path: &str) -> std::io::Result<Option<FileMeta>> {
        let conn = self.conn.lock().map_err(io)?;
        let row = conn.query_row(
            "SELECT hash, size, mtime, version, author_user, author_device_id, author_device_name, cid FROM files WHERE path=?1",
            params![path],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?)))
            .optional().map_err(io)?;
        match row {
            Some((hash, size, mtime, version, au, ad, an, cid)) =>
                Ok(Some(Self::row_to_meta(&conn, path.to_string(), hash, size, mtime, version, au, ad, an, cid)?)),
            None => Ok(None),
        }
    }

    // All files with version > since (upserts) + all tombstones with version > since (deletes),
    // via the version indexes — O(changed), not O(all). The empty-since (0) full manifest is the
    // one whole-table scan (bounded by file count), used on first sync / a full reconcile.
    // @audit r2 2026-07-18 — FIXED (perf): the N+1 chunk fan-out is gone — one JOIN query fetches every
    // changed file's chunks (grouped by path in Rust, ORDER BY seq) instead of a per-row chunks_of SELECT,
    // so a full manifest (changes(0)) is 3 queries, not O(files). Output identical. (prepare_cached throughout.)
    // @audit-hash sha256:8503eabaf0ab8b16
    pub fn changes(&self, since: u64) -> std::io::Result<ChangesResponse> {
        let conn = self.conn.lock().map_err(io)?;
        let version = Self::meta_get(&conn, "version")?;
        let history_floor = Self::meta_get(&conn, "history_floor")?;
        // Batch the chunk lists for ALL changed files in one JOIN query, grouped by path (seq order
        // preserved), so hydrating the manifest is O(1) queries not O(files). A zero-chunk (empty) file
        // simply has no rows here → an empty Vec below, matching chunks_of.
        let mut chunks_by_path: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
        {
            let mut stmt = conn.prepare_cached("SELECT fc.path, fc.chunk FROM file_chunks fc JOIN files f ON fc.path = f.path WHERE f.version > ?1 ORDER BY fc.path, fc.seq").map_err(io)?;
            let rows = stmt.query_map(params![since as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(io)?;
            for row in rows { let (p, c) = row.map_err(io)?; chunks_by_path.entry(p).or_default().push(c); }
        }
        let mut upserts = Vec::new();
        {
            let mut stmt = conn.prepare_cached("SELECT path, hash, size, mtime, version, author_user, author_device_id, author_device_name, cid FROM files WHERE version > ?1").map_err(io)?;
            let rows = stmt.query_map(params![since as i64], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, i64>(4)?, r.get::<_, String>(5)?, r.get::<_, String>(6)?, r.get::<_, String>(7)?, r.get::<_, String>(8)?))).map_err(io)?;
            for row in rows {
                let (p, h, s, m, v, au, ad, an, cid) = row.map_err(io)?;
                let chunks = chunks_by_path.remove(&p).unwrap_or_default();
                upserts.push(FileMeta { path: p, hash: h, size: s as u64, mtime: m, version: v as u64, chunks,
                    author: empty_to_none(au), device_id: empty_to_none(ad), device_name: empty_to_none(an), cid: empty_to_none(cid) });
            }
        }
        let mut deletes = Vec::new();
        {
            let mut stmt = conn.prepare_cached("SELECT path, version, author_user, author_device_id, author_device_name FROM deletions WHERE version > ?1").map_err(io)?;
            let rows = stmt.query_map(params![since as i64], |r| Ok(Deletion { path: r.get(0)?, version: r.get::<_, i64>(1)? as u64,
                author: empty_to_none(r.get::<_, String>(2)?), device_id: empty_to_none(r.get::<_, String>(3)?), device_name: empty_to_none(r.get::<_, String>(4)?) })).map_err(io)?;
            for row in rows { deletes.push(row.map_err(io)?); }
        }
        Ok(ChangesResponse { version, upserts, deletes, history_floor })
    }

    // Every indexed path (for reindex's missing-from-disk / verify passes).
    pub fn all_paths(&self) -> std::io::Result<Vec<String>> {
        let conn = self.conn.lock().map_err(io)?;
        let mut stmt = conn.prepare("SELECT path FROM files").map_err(io)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(io)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(io)
    }

    pub fn chunk_referenced(&self, hash: &str) -> std::io::Result<bool> {
        let conn = self.conn.lock().map_err(io)?;
        conn.query_row("SELECT EXISTS(SELECT 1 FROM file_chunks WHERE chunk=?1)", params![hash], |r| r.get::<_, i64>(0))
            .map(|n| n != 0).map_err(io)
    }

    pub fn all_referenced_chunks(&self) -> std::io::Result<Vec<String>> {
        let conn = self.conn.lock().map_err(io)?;
        let mut stmt = conn.prepare("SELECT DISTINCT chunk FROM file_chunks").map_err(io)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(io)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(io)
    }

    // Upsert a file version (caller sets meta.version = next). Atomic: replace the row + its chunk
    // list, clear any tombstone for the path, and bump the stored version. Returns the chunks that
    // are now UNREFERENCED (were on the old version, not on the new, and used by no other file) so
    // the caller can drop those blobs — mirrors the JSON index's decref-collect.
    // @audit r2 2026-07-18 — FIXED (DRY + idiom): the file+chunk insert is now insert_file() (shared with
    // replace_files, fold single-sourced) and the decref-collect is dereferenced_after() (shared with
    // delete()); both prepare_cached their loop SQL. Core invariants unchanged (version-monotonic MAX guard,
    // single-tx read-old→mutate→decref, decref ordering: old captured before insert, EXISTS probed after).
    // @audit-hash sha256:d9b96f7e95318082
    pub fn put(&self, meta: &FileMeta) -> std::io::Result<Vec<String>> {
        let mut conn = self.conn.lock().map_err(io)?;
        let tx = conn.transaction().map_err(io)?;
        let old = Self::chunks_of(&tx, &meta.path)?;
        Self::insert_file(&tx, meta)?;
        tx.execute("DELETE FROM deletions WHERE path=?1", params![meta.path]).map_err(io)?;
        tx.execute("UPDATE meta SET value=MAX(value, ?1) WHERE key='version'", params![meta.version as i64]).map_err(io)?;
        let newset: std::collections::HashSet<&String> = meta.chunks.iter().collect();
        let dereferenced = Self::dereferenced_after(&tx, &old, &newset)?;
        tx.commit().map_err(io)?;
        Ok(dereferenced)
    }

    // Deliberate operator PRUNE (D0019 / tombstonePrune): physically drop tombstones strictly below
    // `floor` AND raise history_floor to it, atomically. Reclaims tombstone space; safe because a
    // client that ends up below the raised floor reconciles conservatively (keep + push + notify) per
    // the horizon. Returns the number of tombstones removed. Caller clamps floor to [current_floor, version].
    pub fn prune_tombstones(&self, floor: u64) -> std::io::Result<usize> {
        let mut conn = self.conn.lock().map_err(io)?;
        let tx = conn.transaction().map_err(io)?;
        let n = tx.execute("DELETE FROM deletions WHERE version < ?1", params![floor as i64]).map_err(io)?;
        tx.execute("UPDATE meta SET value=?1 WHERE key='history_floor'", params![floor as i64]).map_err(io)?;
        tx.commit().map_err(io)?;
        Ok(n)
    }

    // An existing index key that folds (fold_key: NFC, then full Unicode lower-case) to the same name as
    // `path` but is NOT `path` — the case/Unicode-collision guard commit uses (a folding FS would collapse
    // them). Uses the `fold` column, written by the same fold_key, so the probe and the stored key agree.
    // @audit r2 2026-07-18 — clean: `fold=?1 AND path<>?2 LIMIT 1` + .optional() is exactly right, and it
    // reuses the same fold as the write path (soundness depends on that lockstep). (Note: to_lowercase is
    // lowercasing, not true Unicode case-fold — documented + internally consistent; fine.)
    pub fn colliding_key(&self, path: &str) -> std::io::Result<Option<String>> {
        let conn = self.conn.lock().map_err(io)?;
        conn.query_row("SELECT path FROM files WHERE fold=?1 AND path<>?2 LIMIT 1",
                       params![fold_key(path), path], |r| r.get::<_, String>(0)).optional().map_err(io)
    }

    // Transactionally REPLACE all file rows (+ their chunk lists) with `metas` and set the version —
    // reindex's rebuild. Tombstones (deletions) are left intact (a healthy reindex keeps history).
    // @audit r2 2026-07-18 — FIXED (DRY): the file+chunk insert is now the shared insert_file() (fold rule
    // single-sourced with put + colliding_key). Still deliberately PRESERVES the deletions table (no wipe)
    // + MAX version bump — correct for a healthy reindex.
    // @audit-hash sha256:bfc01846bd4b3019
    pub fn replace_files(&self, metas: &[FileMeta], version: u64) -> std::io::Result<()> {
        let mut conn = self.conn.lock().map_err(io)?;
        let tx = conn.transaction().map_err(io)?;
        tx.execute("DELETE FROM file_chunks", []).map_err(io)?;
        tx.execute("DELETE FROM files", []).map_err(io)?;
        for m in metas { Self::insert_file(&tx, m)?; }
        tx.execute("UPDATE meta SET value=MAX(value, ?1) WHERE key='version'", params![version as i64]).map_err(io)?;
        tx.commit().map_err(io)?;
        Ok(())
    }

    // Delete a path: remove its row + chunks, record a tombstone at `version`, bump the stored
    // version. Returns the Deletion + the chunks now unreferenced (None if the path wasn't present).
    // @audit r2 2026-07-18 — FIXED: dropped the redundant EXISTS pre-check — the DELETE's rows-affected IS
    // the authoritative presence signal within the tx (one fewer query), and the decref-collect is now the
    // shared dereferenced_after() (∅ keep). tx auto-rolls back on the early return. Behavior unchanged.
    // @audit-hash sha256:1f738781736ce5a2
    pub fn delete(&self, path: &str, version: u64, author_user: &str, author_device_id: &str, author_device_name: &str) -> std::io::Result<Option<(Deletion, Vec<String>)>> {
        let mut conn = self.conn.lock().map_err(io)?;
        let tx = conn.transaction().map_err(io)?;
        let old = Self::chunks_of(&tx, path)?;
        let hit = tx.execute("DELETE FROM files WHERE path=?1", params![path]).map_err(io)?;
        if hit == 0 { return Ok(None); } // absent (or a bad-name non-key) → nothing to delete; tx drops → rollback
        tx.execute("DELETE FROM file_chunks WHERE path=?1", params![path]).map_err(io)?;
        // Record deletion provenance on the tombstone (schema v3). author_user is the SERVER-authenticated
        // caller; the device fields are client-asserted. '' == unknown (an older client omits them).
        tx.execute("INSERT INTO deletions(path, version, author_user, author_device_id, author_device_name) VALUES (?1,?2,?3,?4,?5)",
                   params![path, version as i64, author_user, author_device_id, author_device_name]).map_err(io)?;
        tx.execute("UPDATE meta SET value=MAX(value, ?1) WHERE key='version'", params![version as i64]).map_err(io)?;
        let dereferenced = Self::dereferenced_after(&tx, &old, &std::collections::HashSet::new())?;
        tx.commit().map_err(io)?;
        Ok(Some((Deletion { path: path.to_string(), version,
            author: empty_to_none(author_user.to_string()), device_id: empty_to_none(author_device_id.to_string()), device_name: empty_to_none(author_device_name.to_string()) }, dereferenced)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn meta(path: &str, hash: &str, ver: u64, chunks: &[&str]) -> FileMeta {
        FileMeta { path: path.into(), hash: hash.into(), size: 4, mtime: 1, version: ver, chunks: chunks.iter().map(|s| s.to_string()).collect(), ..Default::default() }
    }

    #[test]
    fn migrate_heals_a_pre_fold_index() { // R12-CC1
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("i.db");
        // Simulate a DB created before the `fold` column existed: files table WITHOUT fold.
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);\n\
                 CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, version INTEGER NOT NULL);\n\
                 INSERT INTO files VALUES ('A.md','h',1,0,1);\n\
                 INSERT INTO meta(key,value) VALUES ('schema_version',1),('version',1),('history_floor',1);",
            ).unwrap();
        }
        // Opening must ADD + backfill `fold` (lowercased path), not leave a broken write path.
        let s = SqliteIndex::open(&p).unwrap();
        let conn = s.conn.lock().unwrap();
        let fold: String = conn.query_row("SELECT fold FROM files WHERE path='A.md'", [], |r| r.get(0)).unwrap();
        assert_eq!(fold, "a.md");
    }

    // MUTATION-TESTING (D0030): the R12-CC1 migration seam stamps schema_version up to CURRENT after a
    // migration. With a single schema version the branch was never exercised (a fresh DB is already at
    // CURRENT), so a mutant flipping `v != CURRENT` to `==` survived. Simulate a stale DB (below current)
    // and assert the stamp advances it — the contract every future schema bump will depend on.
    #[test]
    fn migrate_stamps_a_stale_schema_version_up_to_current() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("i.db");
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);\n\
                 CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, version INTEGER NOT NULL, fold TEXT NOT NULL);\n\
                 INSERT INTO meta(key,value) VALUES ('schema_version',0),('version',1),('history_floor',1);",
            ).unwrap();
        }
        let s = SqliteIndex::open(&p).unwrap();
        let conn = s.conn.lock().unwrap();
        let v: i64 = conn.query_row("SELECT value FROM meta WHERE key='schema_version'", [], |r| r.get(0)).unwrap();
        assert_eq!(v, SqliteIndex::CURRENT_SCHEMA as i64, "migrate must stamp a below-current schema_version up to CURRENT");
    }

    // E2EE (D0101/D0102, schema v4): a fresh index is stamped 4; a v3 index (provenance present, no cid) opens,
    // gains the probe-idempotent `cid` column with '' on its old row (read back as None), and is stamped 4. The
    // encrypted meta key is absent (false) until set_encrypted, and then reads true across a reopen.
    #[test]
    fn schema_v4_stamps_fresh_and_upgrades_v3_with_cid() {
        let dir = tempfile::tempdir().unwrap();
        let fresh = SqliteIndex::open(&dir.path().join("fresh.db")).unwrap();
        assert_eq!(fresh.schema_version().unwrap(), 5); // v5: the NFC fold (D0116) stamps every index
        assert_eq!(SqliteIndex::CURRENT_SCHEMA, 5);
        assert!(!fresh.encrypted().unwrap());
        let p = dir.path().join("v3.db");
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);\n\
                 CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, version INTEGER NOT NULL, fold TEXT NOT NULL,\n\
                   author_user TEXT NOT NULL DEFAULT '', author_device_id TEXT NOT NULL DEFAULT '', author_device_name TEXT NOT NULL DEFAULT '');\n\
                 CREATE TABLE file_chunks (path TEXT NOT NULL, seq INTEGER NOT NULL, chunk TEXT NOT NULL, PRIMARY KEY(path, seq));\n\
                 CREATE TABLE deletions (path TEXT NOT NULL, version INTEGER NOT NULL, author_user TEXT NOT NULL DEFAULT '', author_device_id TEXT NOT NULL DEFAULT '', author_device_name TEXT NOT NULL DEFAULT '');\n\
                 INSERT INTO meta(key,value) VALUES ('schema_version',3),('version',2),('history_floor',1);\n\
                 INSERT INTO files(path,hash,size,mtime,version,fold) VALUES ('old.md','h',1,1,2,'old.md');",
            ).unwrap();
        }
        let s = SqliteIndex::open(&p).unwrap();
        assert_eq!(s.schema_version().unwrap(), 5, "a v3 index is stamped to CURRENT (5)");
        let old = s.file_meta("old.md").unwrap().unwrap();
        assert_eq!(old.cid, None, "a pre-v4 row reads cid as absent");
        s.put(&FileMeta { path: "enc.md".into(), hash: "h2".into(), size: 1, mtime: 1, version: 3, chunks: vec![], cid: Some("ab".repeat(32)), ..Default::default() }).unwrap();
        assert_eq!(s.file_meta("enc.md").unwrap().unwrap().cid.as_deref(), Some("abababababababababababababababababababababababababababababababab"));
        assert!(s.changes(0).unwrap().upserts.iter().any(|m| m.path == "enc.md" && m.cid.is_some()));
        assert_eq!(s.row_count().unwrap(), 2);
        s.set_encrypted().unwrap();
        drop(s);
        let again = SqliteIndex::open(&p).unwrap();
        assert!(again.encrypted().unwrap(), "the encrypted flag survives a reopen");
        again.set_encrypted().unwrap(); // idempotent
        assert!(again.encrypted().unwrap());
    }

    // v2 (change provenance): opening a pre-v2 `files` table (fold present, but no author_* columns) must
    // ADD the three provenance columns (NOT NULL DEFAULT ''), leave the existing row's author UNKNOWN
    // (None on read — never a bogus ""), keep the write path intact, and record provenance on a fresh put.
    #[test]
    fn migrate_adds_provenance_columns_to_a_pre_v2_index() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("i.db");
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);\n\
                 CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, version INTEGER NOT NULL, fold TEXT NOT NULL);\n\
                 INSERT INTO files VALUES ('old.md','h',1,0,1,'old.md');\n\
                 INSERT INTO meta(key,value) VALUES ('schema_version',1),('version',1),('history_floor',1);",
            ).unwrap();
        }
        let s = SqliteIndex::open(&p).unwrap(); // must ALTER-ADD the three author_* columns
        // Pre-existing row: unknown provenance -> None (not "").
        let old = s.file_meta("old.md").unwrap().expect("pre-v2 row survives migration");
        assert_eq!((old.author, old.device_id, old.device_name), (None, None, None));
        assert_eq!(SqliteIndex::meta_get(&s.conn.lock().unwrap(), "schema_version").unwrap(), SqliteIndex::CURRENT_SCHEMA);
        // Write path works on the migrated table and records provenance.
        s.put(&FileMeta { path: "new.md".into(), hash: "h2".into(), size: 1, mtime: 1, version: 2, chunks: vec![],
            author: Some("will".into()), device_id: Some("dev-uuid".into()), device_name: Some("Desktop".into()), cid: None }).unwrap();
        let n = s.file_meta("new.md").unwrap().unwrap();
        assert_eq!((n.author.as_deref(), n.device_id.as_deref(), n.device_name.as_deref()), (Some("will"), Some("dev-uuid"), Some("Desktop")));
    }

    // v2->v3 (deletion provenance): a pre-v3 index (files already have provenance, `deletions` does NOT) must
    // ALTER-ADD the three author_* columns to `deletions`; a legacy tombstone reads None, and the delete path
    // records provenance on the migrated table. Mirrors the v1->v2 files test above.
    #[test]
    fn migrate_adds_provenance_columns_to_a_pre_v3_deletions() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("i.db");
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);\n\
                 CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, version INTEGER NOT NULL, fold TEXT NOT NULL, author_user TEXT NOT NULL DEFAULT '', author_device_id TEXT NOT NULL DEFAULT '', author_device_name TEXT NOT NULL DEFAULT '');\n\
                 CREATE TABLE deletions (path TEXT NOT NULL, version INTEGER NOT NULL);\n\
                 INSERT INTO deletions VALUES ('gone.md', 3);\n\
                 INSERT INTO meta(key,value) VALUES ('schema_version',2),('version',3),('history_floor',1);",
            ).unwrap();
        }
        let s = SqliteIndex::open(&p).unwrap(); // must ALTER-ADD the three deletions author_* columns
        // Legacy tombstone survives migration with UNKNOWN provenance (None, not "").
        let d = s.changes(0).unwrap().deletes.into_iter().find(|d| d.path == "gone.md").unwrap();
        assert_eq!((d.author, d.device_id, d.device_name), (None, None, None), "pre-v3 tombstone survives with unknown provenance");
        assert_eq!(SqliteIndex::meta_get(&s.conn.lock().unwrap(), "schema_version").unwrap(), SqliteIndex::CURRENT_SCHEMA);
        // Delete path works on the migrated table and records provenance.
        s.put(&FileMeta { path: "x.md".into(), hash: "h".into(), size: 1, mtime: 1, version: 4, chunks: vec![], author: None, device_id: None, device_name: None, cid: None }).unwrap();
        s.delete("x.md", 5, "alice", "dev-9", "Phone").unwrap();
        let dx = s.changes(3).unwrap().deletes.into_iter().find(|d| d.path == "x.md").unwrap();
        assert_eq!((dx.author.as_deref(), dx.device_id.as_deref(), dx.device_name.as_deref()), (Some("alice"), Some("dev-9"), Some("Phone")));
    }

    // F1 (critique): a PARTIALLY-migrated provenance table — author_user present, the other two columns MISSING,
    // schema_version already stamped to CURRENT (the bricked state an old single-column-probe block left after a
    // crash between its ALTERs) — must SELF-HEAL on the next open. The old code skipped the whole block (probe
    // satisfied) so delete() 500'd forever with 'no such column: author_device_id'.
    #[test]
    fn migrate_self_heals_a_partial_provenance_migration() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("i.db");
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);\n\
                 CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, version INTEGER NOT NULL, fold TEXT NOT NULL, author_user TEXT NOT NULL DEFAULT '', author_device_id TEXT NOT NULL DEFAULT '', author_device_name TEXT NOT NULL DEFAULT '');\n\
                 CREATE TABLE deletions (path TEXT NOT NULL, version INTEGER NOT NULL, author_user TEXT NOT NULL DEFAULT '');\n\
                 INSERT INTO meta(key,value) VALUES ('schema_version',3),('version',3),('history_floor',1);", // v==CURRENT yet deletions is only partly migrated
            ).unwrap();
        }
        let s = SqliteIndex::open(&p).unwrap(); // migrate() runs every open → re-adds the two missing columns
        s.put(&FileMeta { path: "x.md".into(), hash: "h".into(), size: 1, mtime: 1, version: 4, chunks: vec![], author: None, device_id: None, device_name: None, cid: None }).unwrap();
        // The delete INSERT references all five columns — it would '500: no such column' on the bricked DB.
        s.delete("x.md", 5, "alice", "dev-9", "Phone").unwrap();
        let d = s.changes(3).unwrap().deletes.into_iter().find(|d| d.path == "x.md").unwrap();
        assert_eq!((d.author.as_deref(), d.device_id.as_deref(), d.device_name.as_deref()), (Some("alice"), Some("dev-9"), Some("Phone")));
    }

    // CRITIQUE R+1 (issueFoldBackfillAsciiOnly): healing a pre-fold DB must backfill fold with the SAME
    // fold the write path + colliding_key use (Rust to_lowercase, full Unicode) — NOT SQLite's ASCII-only
    // lower(), which would leave a legacy non-ASCII row's fold disagreeing with the guard's probe.
    #[test]
    fn migrate_backfills_non_ascii_fold_so_the_collision_guard_still_fires() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("i.db");
        // A pre-fold DB (no fold column) holding an uppercase NON-ASCII path.
        {
            let conn = Connection::open(&p).unwrap();
            conn.execute_batch(
                "CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);\n\
                 CREATE TABLE files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, version INTEGER NOT NULL);\n\
                 INSERT INTO files VALUES ('CAFÉ.md','h',1,0,1);\n\
                 INSERT INTO meta(key,value) VALUES ('schema_version',1),('version',1),('history_floor',1);",
            ).unwrap();
        }
        let s = SqliteIndex::open(&p).unwrap(); // heals: adds + backfills fold
        // The Unicode-case variant must be detected as a collision (fold matches via Rust to_lowercase).
        assert_eq!(s.colliding_key("café.md").unwrap().as_deref(), Some("CAFÉ.md"),
            "a healed non-ASCII fold must match the guard's Rust to_lowercase probe (ASCII lower() would miss it)");
    }

    #[test]
    fn refuses_to_open_a_newer_schema_db() { // R12-CC1 downgrade guard
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("i.db");
        drop(SqliteIndex::open(&p).unwrap());
        { let conn = Connection::open(&p).unwrap(); conn.execute("UPDATE meta SET value=999 WHERE key='schema_version'", []).unwrap(); }
        let err = match SqliteIndex::open(&p) { Ok(_) => panic!("must refuse a DB written by a newer binary"), Err(e) => e };
        // R14-DI1: the downgrade error MUST be a distinct kind so Vault::open can refuse (not quarantine).
        assert_eq!(err.kind(), std::io::ErrorKind::Unsupported);
    }

    #[test]
    fn open_seeds_version_and_floor() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        assert_eq!(s.version().unwrap(), 1);
        assert_eq!(s.history_floor().unwrap(), 1);
    }

    #[test]
    fn put_then_file_meta_and_changes() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        s.put(&meta("a.md", "ha", 2, &["c1", "c2"])).unwrap();
        s.put(&meta("b.md", "hb", 3, &["c3"])).unwrap();
        assert_eq!(s.version().unwrap(), 3);
        let m = s.file_meta("a.md").unwrap().unwrap();
        assert_eq!(m.hash, "ha"); assert_eq!(m.chunks, vec!["c1", "c2"]); assert_eq!(m.version, 2);
        // changes(since) is incremental: since=2 returns only b.md (version 3), not a.md.
        let ch = s.changes(2).unwrap();
        assert_eq!(ch.version, 3);
        assert_eq!(ch.upserts.iter().map(|m| m.path.clone()).collect::<Vec<_>>(), vec!["b.md"]);
        // full manifest
        assert_eq!(s.changes(0).unwrap().upserts.len(), 2);
        assert!(s.file_meta("missing.md").unwrap().is_none());
    }

    #[test]
    fn put_dereferences_replaced_chunks_but_keeps_shared() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        s.put(&meta("a.md", "h1", 2, &["shared", "old"])).unwrap();
        s.put(&meta("b.md", "h2", 3, &["shared"])).unwrap(); // shares 'shared'
        // re-commit a.md dropping 'old' and 'shared' -> 'old' de-refs (only a had it); 'shared' stays (b has it).
        let deref = s.put(&meta("a.md", "h3", 4, &["new"])).unwrap();
        assert_eq!(deref, vec!["old"]);
        assert!(s.chunk_referenced("shared").unwrap(), "still referenced by b.md");
        assert!(!s.chunk_referenced("old").unwrap());
    }

    #[test]
    fn delete_tombstones_and_dereferences() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        s.put(&meta("a.md", "h1", 2, &["c1", "shared"])).unwrap();
        s.put(&meta("b.md", "h2", 3, &["shared"])).unwrap();
        let (del, deref) = s.delete("a.md", 4, "", "", "").unwrap().unwrap();
        assert_eq!(del.version, 4);
        assert_eq!(deref, vec!["c1"]);                 // c1 dropped, 'shared' kept (b.md)
        assert!(s.file_meta("a.md").unwrap().is_none());
        assert_eq!(s.changes(3).unwrap().deletes.iter().map(|d| d.path.clone()).collect::<Vec<_>>(), vec!["a.md"]);
        assert!(s.delete("a.md", 5, "", "", "").unwrap().is_none(), "deleting an absent path is a no-op");
    }

    #[test]
    fn colliding_key_finds_unicode_fold() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        s.put(&meta("CAFÉ.md", "h", 2, &["c"])).unwrap();
        assert_eq!(s.colliding_key("café.md").unwrap().as_deref(), Some("CAFÉ.md")); // Unicode fold
        assert_eq!(s.colliding_key("CAFÉ.md").unwrap(), None);                        // same key, not a collision
        assert_eq!(s.colliding_key("other.md").unwrap(), None);
    }

    // D0116 / issue006: an NFD spelling (e + U+0301) of a stored NFC name (U+00E9) is the SAME file on a
    // macOS/iOS filesystem, so the guard must see it as a collision; before v5 both committed as two files.
    #[test]
    fn colliding_key_finds_nfd_twin_of_an_nfc_name() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        s.put(&meta("caf\u{e9}.md", "h", 2, &["c"])).unwrap();
        assert_eq!(s.colliding_key("cafe\u{301}.md").unwrap().as_deref(), Some("caf\u{e9}.md"), "NFD twin");
        assert_eq!(s.colliding_key("CAFE\u{301}.md").unwrap().as_deref(), Some("caf\u{e9}.md"), "NFD + case twin");
        assert_eq!(s.colliding_key("caf\u{e9}.md").unwrap(), None, "the stored spelling is not its own collision");
        assert_eq!(fold_key("Cafe\u{301}.md"), fold_key("caf\u{e9}.md"));
    }

    // D0116: a v4 index whose fold column was written with the old rule (lower-case only) is refolded on
    // open; the NFD probe then finds the NFC row. Twin rows that already collide are kept, not dropped.
    #[test]
    fn migrate_v5_refolds_with_nfc_and_keeps_existing_twins() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("i.db");
        {
            let s = SqliteIndex::open(&p).unwrap();
            s.put(&meta("caf\u{e9}.md", "h", 2, &["c"])).unwrap();
            // Simulate the pre-v5 state: an NFD twin row stored under the OLD fold (no NFC), and the v4 stamp.
            let conn = s.conn.lock().unwrap();
            conn.execute("INSERT INTO files(path, hash, size, mtime, version, fold) VALUES (?1,'h',1,0,3,?2)",
                         params!["cafe\u{301}.md", "cafe\u{301}.md".to_lowercase()]).unwrap();
            conn.execute("UPDATE files SET fold=?1 WHERE path=?2", params!["caf\u{e9}.md".to_lowercase(), "caf\u{e9}.md"]).unwrap();
            conn.execute("UPDATE meta SET value=4 WHERE key='schema_version'", []).unwrap();
        }
        let s = SqliteIndex::open(&p).unwrap(); // v4 -> v5: refold
        assert_eq!(s.schema_version().unwrap(), 5);
        assert_eq!(s.row_count().unwrap(), 2, "a migration never drops a note: both twins survive");
        // A THIRD spelling now collides with one of them (the guard fires), and the two stored twins share a fold.
        assert!(s.colliding_key("CAF\u{c9}.md").unwrap().is_some());
        let conn = s.conn.lock().unwrap();
        let distinct: i64 = conn.query_row("SELECT COUNT(DISTINCT fold) FROM files", [], |r| r.get(0)).unwrap();
        assert_eq!(distinct, 1, "both rows fold to one key under v5");
    }

    #[test]
    fn replace_files_rebuilds_and_keeps_tombstones() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        s.put(&meta("old.md", "h", 2, &["c1"])).unwrap();
        s.delete("gone.md", 3, "", "", "").ok(); // no-op (absent) — but record a real tombstone via put+delete:
        s.put(&meta("t.md", "h", 4, &["c1"])).unwrap();
        s.delete("t.md", 5, "", "", "").unwrap();
        // Rebuild with a fresh set; tombstone for t.md must survive.
        s.replace_files(&[meta("new.md", "h2", 9, &["c2"])], 9).unwrap();
        assert_eq!(s.all_paths().unwrap(), vec!["new.md"]);
        assert!(s.file_meta("old.md").unwrap().is_none());
        assert_eq!(s.version().unwrap(), 9);
        assert!(s.changes(4).unwrap().deletes.iter().any(|d| d.path == "t.md"), "tombstone kept across rebuild");
    }

    #[test]
    fn history_floor_set_and_reported_in_changes() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        assert_eq!(s.changes(0).unwrap().history_floor, 1, "genesis floor reported in changes");
        s.put(&meta("a.md", "h", 5, &["c"])).unwrap();
        s.set_history_floor(5).unwrap();
        assert_eq!(s.history_floor().unwrap(), 5);
        assert_eq!(s.changes(0).unwrap().history_floor, 5, "raised floor reported in changes");
    }

    #[test]
    fn prune_tombstones_drops_below_floor_and_raises_it() {
        let dir = tempfile::tempdir().unwrap();
        let s = SqliteIndex::open(&dir.path().join("i.db")).unwrap();
        s.put(&meta("a.md", "h", 2, &["c"])).unwrap(); s.delete("a.md", 3, "", "", "").unwrap();
        s.put(&meta("b.md", "h", 4, &["c"])).unwrap(); s.delete("b.md", 5, "", "", "").unwrap();
        // Prune below floor 4: a.md's tombstone (v3) goes, b.md's (v5) stays; floor raised to 4.
        let n = s.prune_tombstones(4).unwrap();
        assert_eq!(n, 1);
        assert_eq!(s.history_floor().unwrap(), 4);
        let dels: Vec<_> = s.changes(0).unwrap().deletes.iter().map(|d| d.path.clone()).collect();
        assert_eq!(dels, vec!["b.md"], "only the below-floor tombstone pruned");
    }

    #[test]
    fn survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("i.db");
        { let s = SqliteIndex::open(&path).unwrap(); s.put(&meta("n.md", "h", 2, &["c"])).unwrap(); }
        let s2 = SqliteIndex::open(&path).unwrap();
        assert_eq!(s2.version().unwrap(), 2);
        assert_eq!(s2.file_meta("n.md").unwrap().unwrap().chunks, vec!["c"]);
    }
}

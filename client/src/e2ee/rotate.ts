// Key rotation (D0125): re-encrypt every file of an encrypted vault under a new vault key into a staging copy,
// then ask the server to swap it in. The source is the SERVER's content, not this device's, so files this
// device does not sync are carried too. Other devices keep syncing throughout: the swap names the version the
// copy was taken at, and when the vault moved on, only the difference is copied before asking again.
import { sha256 } from "@noble/hashes/sha2.js";
import { mapPool, type SyncApi } from "../sync";
import { Sha256 } from "../streamhash";
import type { FileMeta } from "../protocol";
import type { BaseStore } from "../base";
import type { ContentCodec } from "./codec";
import { hex, utf8 } from "./bytes";

export const ROTATE_ENDPOINT = "POST /api/v/:vault/rotate";
/** The copy's reserved name on the server: hidden there, the same for every attempt, so a leftover is replaced. */
export function stagingName(vault: string): string { return `.rotate-${hex(sha256(utf8(vault))).slice(0, 16)}`; }

const FILES_AT_ONCE = 4;
const CHUNKS_AT_ONCE = 4; // per file; one window of chunks is all a file holds in memory
const FILE_ATTEMPTS = 3;
const MAX_ROUNDS = 10;

export interface RotateJob {
  src: SyncApi; dst: SyncApi; from: ContentCodec; to: ContentCodec;
  /** Ask for the swap at this source version. False: the vault moved on since. */
  swap(version: number): Promise<boolean>;
  onProgress?(done: number, total: number): void;
  retryDelayMs?: number;
}
/** Old identity -> new identity, for every version seen during the copy. An identity covers the path, so it is the whole key. */
export type RekeyedIdentities = Map<string, string>;

export async function reencryptVault(job: RotateJob): Promise<{ files: number; ids: RekeyedIdentities }> {
  const ids: RekeyedIdentities = new Map(), copied = new Set<string>();
  let since = 0;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const ch = await job.src.changes(since);
    // Deletes first: a case-only rename is a delete plus an upsert, and the server refuses both names at once.
    for (const d of ch.deletes) if (copied.delete(d.path)) await job.dst.deleteFile(d.path);
    let done = 0;
    job.onProgress?.(0, ch.upserts.length);
    await mapPool(ch.upserts, FILES_AT_ONCE, async (f) => {
      const id = await copyWithRetry(job, f);
      if (id) { ids.set(id.from, id.to); copied.add(f.path); }
      job.onProgress?.(++done, ch.upserts.length);
    });
    if (await job.swap(ch.version)) return { files: copied.size, ids };
    since = ch.version;
  }
  throw new Error("The vault kept changing while its key was being changed. Nothing was changed. Try again when other devices are quiet.");
}

async function copyWithRetry(job: RotateJob, f: FileMeta): Promise<{ from: string; to: string } | undefined> {
  for (let attempt = 1; ; attempt++) {
    try { return await copyFile(job, f); }
    catch (e) {
      // An edit during the copy can retire this version's chunks, so retry with the row as it is now. A file that is
      // gone is skipped: the next round sees its delete.
      if (attempt >= FILE_ATTEMPTS) throw e;
      await new Promise((r) => setTimeout(r, (job.retryDelayMs ?? 1000) * attempt));
      const now = await job.src.fileMeta(f.path);
      if (!now) return undefined;
      f = now;
    }
  }
}

async function copyFile({ src, dst, from, to }: RotateJob, f: FileMeta): Promise<{ from: string; to: string }> {
  const oldId = from.identityStream(f.path), newId = to.identityStream(f.path), stream = new Sha256();
  const chunks: string[] = [];
  let size = 0;
  for (let i = 0; i < f.chunks.length; i += CHUNKS_AT_ONCE) {
    const window = await Promise.all(f.chunks.slice(i, i + CHUNKS_AT_ONCE).map(async (h) => {
      const stored = await src.getChunk(h);
      if ((await from.address(stored)) !== h) throw new Error(`chunk ${h.slice(0, 8)} failed content verification`);
      const pt = await from.decodeChunk(stored);
      const frame = await to.encodeChunk(pt);
      const hash = await to.address(frame);
      await dst.putChunk(hash, frame);
      return { pt, frame, hash };
    }));
    for (const c of window) { oldId.update(c.pt); newId.update(c.pt); stream.update(c.frame); chunks.push(c.hash); size += c.pt.length; }
  }
  const was = oldId.hexDigest();
  // Never re-sign content the old key does not vouch for: the new identity would launder a tampered row.
  if (was !== f.cid || size !== f.size) throw new Error(`'${f.path}' on the server failed its integrity check. The key was not changed.`);
  const cid = newId.hexDigest();
  await dst.commit({ path: f.path, hash: stream.hexDigest(), size, mtime: f.mtime, chunks, cid });
  return { from: was, to: cid };
}

/**
 * Add the merge ancestors the copy never saw: this device was behind on a file, or the file was deleted before the
 * copy. Each is identified again from the ancestor's text, or from the local file while it still equals the ancestor.
 */
export async function addAncestors(ids: RekeyedIdentities, base: BaseStore, from: ContentCodec, to: ContentCodec, read: (path: string) => Promise<Uint8Array>): Promise<void> {
  for (const path of base.paths()) {
    const e = base.get(path);
    if (!e || ids.has(e.hash)) continue;
    for (const content of [async () => (e.text === undefined ? null : utf8(e.text)), () => read(path).catch(() => null)]) {
      const bytes = await content();
      if (bytes && (await from.fileIdentity(path, bytes)) === e.hash) { ids.set(e.hash, await to.fileIdentity(path, bytes)); break; }
    }
  }
}

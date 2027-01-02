import { test, expect, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  launchObsidian, getMainWindow, waitForVaultReady, obsidianAvailable, OBSIDIAN_EXECUTABLE,
  createNote, modifyNote, readNote, pluginStatus, type ObsidianHandle,
  obsidianBelowMinAppVersion,
} from "./helpers/obsidianDriver";
import { startServer, createVault, stageVault, cleanup, serverFiles, type RunningServer, type StagedVault } from "./helpers/env";

// A combined folder (mount) through REAL Obsidian (issue038). Device A composes the vault "src" into its own vault
// "main" at Shared/Src; device B is an ordinary client of "src". The headless suites cover the path maths and the
// reconcile rules; only this covers the plugin's event, poll, persistence and restart wiring, which is where one
// vault's sync records could leak into the other's. The leak check is the whole server file list of BOTH vaults.
test.skip(!obsidianAvailable, `Obsidian not installed (set OBSIDIAN_PATH). Looked for: ${OBSIDIAN_EXECUTABLE ?? "none"}`);
test.setTimeout(600_000); // mounts are poll-driven (~60s), and the spec crosses several polls and a restart

const AT = "Shared/Src";
const SYNC = { timeout: 150_000, intervals: [1_500] };

let server: RunningServer | undefined;
const staged: StagedVault[] = [];
const apps: ObsidianHandle[] = [];

test.afterEach(async () => {
  for (const a of apps.splice(0)) await a.close();
  for (const s of staged.splice(0)) cleanup(s.root);
  server?.close(); server = undefined;
});

async function open(s: StagedVault, port: number): Promise<{ app: ObsidianHandle; page: Page }> {
  const app = await launchObsidian(s.appDataDir, s.vaultDir, port);
  apps.push(app);
  const page = await getMainWindow(app);
  await waitForVaultReady(page);
  const old = await obsidianBelowMinAppVersion(page);
  test.skip(!!old, old || "");
  await expect.poll(() => pluginStatus(page), { timeout: 60_000 }).toMatch(/^(idle|syncing)$/);
  return { app, page };
}

test("a combined folder syncs both ways, keeps the two vaults apart, and survives a restart", async () => {
  server = await startServer(path.join(os.tmpdir(), `selfsync-e2e-mount-${Date.now()}`));
  const url = server.url;
  await createVault(url, "main");
  await createVault(url, "src");
  const vaults = async () => ({ main: await serverFiles(url, "main"), src: await serverFiles(url, "src") });

  const b = stageVault(url, "src", { "from-src.md": "hello from src" });
  const a = stageVault(url, "main", { "own.md": "only in main" }, {
    mounts: [{ source: { owner: "", vaultId: "src", sourcePath: "" }, mountPoint: AT, direction: "sync" }],
  });
  staged.push(b, a);

  const { page: pageB } = await open(b, 19226);
  await expect.poll(async () => (await vaults()).src, SYNC).toEqual(["from-src.md"]);
  let { app: appA, page: pageA } = await open(a, 19227);

  // The mount fills its folder from the source.
  await expect.poll(() => readNote(pageA, `${AT}/from-src.md`), SYNC).toBe("hello from src");

  // An edit and a new note in the folder reach the source; an edit in the source reaches the folder.
  await modifyNote(pageA, `${AT}/from-src.md`, "edited in the folder");
  await createNote(pageA, `${AT}/added.md`, "made in the folder");
  await expect.poll(() => readNote(pageB, "from-src.md"), SYNC).toBe("edited in the folder");
  await expect.poll(() => readNote(pageB, "added.md"), SYNC).toBe("made in the folder");
  await modifyNote(pageB, "from-src.md", "edited in the source");
  await expect.poll(() => readNote(pageA, `${AT}/from-src.md`), SYNC).toBe("edited in the source");

  // Neither vault holds a file of the other.
  const settled = { main: ["own.md"], src: ["added.md", "from-src.md"] };
  await expect.poll(vaults, SYNC).toEqual(settled);

  // Restart A. An edit made in the source meanwhile arrives; nothing is deleted, duplicated or moved across.
  // Its records for the folder must be on disk by now without any other save: left stale, the next edit from the source
  // comes back as a conflict copy (issue039).
  const savedHash = () => {
    const d = JSON.parse(fs.readFileSync(path.join(a.vaultDir, ".obsidian/plugins/selfsync/data.json"), "utf8")) as { mountState?: Record<string, { base: Record<string, { hash: string }> }> };
    return Object.values(d.mountState ?? {})[0]?.base["from-src.md"]?.hash;
  };
  await expect.poll(savedHash, { timeout: 15_000 }).toBe(createHash("sha256").update("edited in the source").digest("hex"));
  await appA.close(); apps.splice(apps.indexOf(appA), 1);
  await modifyNote(pageB, "from-src.md", "edited while A was closed");
  ({ app: appA, page: pageA } = await open(a, 19227));
  await expect.poll(() => readNote(pageA, `${AT}/from-src.md`), SYNC).toBe("edited while A was closed");
  await modifyNote(pageA, `${AT}/added.md`, "edited after the restart");
  await expect.poll(() => readNote(pageB, "added.md"), SYNC).toBe("edited after the restart");
  await modifyNote(pageA, "own.md", "still only in main");
  await pageA.waitForTimeout(70_000); // one more whole mount poll, so a late leak or delete would show
  expect(await vaults()).toEqual(settled);
  expect(await readNote(pageA, "own.md")).toBe("still only in main");
  expect(fs.readdirSync(path.join(a.vaultDir, AT)).sort()).toEqual(["added.md", "from-src.md"]);
  expect(fs.readdirSync(b.vaultDir).filter((f) => f.endsWith(".md")).sort()).toEqual(["added.md", "from-src.md"]);
});

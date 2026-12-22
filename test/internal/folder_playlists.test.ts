// Folder playlists and first-upload registration against the real schema.
// Run: npx tsx test/internal/folder_playlists.test.ts

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { browseRoutes } from "../../worker/src/endpoints/storage/browse";
import { filesRoutes } from "../../worker/src/endpoints/storage/files";
import { compareTrackNames, folderPlaylistName, mergeFolderSongs } from "../../worker/src/utils/folderPlaylists";
import { consumeReadableStream, installFixedLengthStream } from "../helpers/fixedLengthStream";

installFixedLengthStream();

let failures = 0;
function assert(condition: unknown, message: string) {
  if (condition) console.log(`  ✓ ${message}`);
  else { failures++; console.error(`  ✗ ${message}`); }
}

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync("worker/migrations/Schema.sql", "utf8"));
sqlite.exec("PRAGMA foreign_keys = ON");
sqlite.exec("INSERT OR IGNORE INTO users (username, master_password, level) VALUES ('root', 'x', 3)");

function prepare(sql: string, args: any[] = []): any {
  const run = () => {
    const statement = sqlite.prepare(sql);
    return statement.columns().length ? { results: statement.all(...args), meta: {} } : { results: [], meta: statement.run(...args) };
  };
  return {
    bind: (...next: any[]) => prepare(sql, next),
    first: async () => (sqlite.prepare(sql).get(...args) as any) ?? null,
    all: async () => run(),
    run: async () => run(),
    exec: run,
  };
}
const db = {
  prepare: (sql: string) => prepare(sql),
  async batch(statements: any[]) {
    sqlite.exec("BEGIN");
    try { const out = statements.map((s) => s.exec()); sqlite.exec("COMMIT"); return out; }
    catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  },
};
const objects = new Map<string, number>();
const bucket = {
  async head(key: string) { return objects.has(key) ? { size: objects.get(key) } : null; },
  async put(key: string, body: unknown) { await consumeReadableStream(body as any); objects.set(key, 4); return { key, size: 4 }; },
  async delete(keys: string | string[]) { for (const key of [keys].flat()) objects.delete(key); },
  async list() { return { objects: [], truncated: false }; },
};

const app = new Hono<{ Bindings: any; Variables: any }>();
app.use("*", async (c, next) => { c.set("user", { username: "root", level: 3, enabled: 1 }); return next(); });
app.route("/storage", filesRoutes);
app.route("/storage", browseRoutes);
const ctx = { waitUntil() {}, passThroughOnException() {} } as any;
const call = async (url: string, init: RequestInit) => {
  const response = await app.fetch(new Request(`http://test/storage/files/${url}`, init), { DB: db, MUSIC_BUCKET: bucket }, ctx);
  return { status: response.status, body: await response.json() as any };
};
const upload = (path: string, name: string, conflict = "error") =>
  call(`upload?${new URLSearchParams({ name, path, conflict })}`, { method: "POST", headers: { "Content-Length": "4" }, body: new Uint8Array(4) });
const post = (route: string, body: unknown) =>
  call(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const sync = (path: string, create = true) => post("folder-playlists", { path, create });
const titles = (id: string) => (sqlite.prepare(
  "SELECT sm.title FROM playlist_songs ps JOIN song_masters sm ON sm.id = ps.song_master_id WHERE ps.playlist_id = ? ORDER BY ps.position",
).all(id) as any[]).map((row) => row.title).join(",");
const row = (id: string) => sqlite.prepare("SELECT * FROM playlists WHERE id = ?").get(id) as any;

async function main() {
  console.log("helpers:");
  assert(folderPlaylistName("music/Trip/Day") === "Trip · Day" && folderPlaylistName("music") === "", "names come from the folder path");
  assert(["10 b", "2 a"].sort(compareTrackNames)[0] === "2 a", "file names sort naturally");
  assert(mergeFolderSongs(["a", "c"], ["a", "b", "c"]).join("") === "abc", "an untouched playlist stays sorted");
  assert(mergeFolderSongs(["c", "a"], ["a", "b", "c"]).join("") === "cab", "a rearranged playlist keeps its order");

  console.log("uploads:");
  const emptyRoot = await call("list?source=r2&path=music", {});
  assert(emptyRoot.status === 200 && emptyRoot.body.files.length === 0, "an empty library lists as empty, not as an error");
  assert((await call("list?source=r2&path=music/none", {})).status === 404, "a missing folder is still reported");
  const first = await upload("Trip/Day", "10 ten.mp3");
  assert(first.status === 200, `first song on an empty library uploads (${JSON.stringify(first.body)})`);
  const again = await upload("Trip/Day", "10 ten.mp3", "overwrite");
  assert(again.status === 200 && again.body.id === first.body.id, "overwrite keeps the instance");
  const parallel = await Promise.all(["2 two.mp3", "1 one.mp3"].map((name) => upload("Trip/Day", name)));
  assert(parallel.every((r) => r.status === 200), "parallel uploads into one folder succeed");
  const conflicts = await post("upload-conflicts", { files: [{ name: "1 one.mp3", path: "Trip/Day" }, { name: "new.mp3", path: "Trip/Day" }] });
  assert(conflicts.body.conflicts.length === 1 && conflicts.body.conflicts[0].size === 4, "preflight reports the stored size");

  console.log("playlists:");
  assert((await sync("Trip/Day", false)).body.playlist === null, "create=false does not create a playlist");
  const made = (await sync("Trip/Day")).body.playlist;
  assert(made.created && made.name === "Trip · Day" && titles(made.id) === "1 one,2 two,10 ten", "songs follow file-name order");
  assert(row(made.id).song_count === 3 && row(made.id).owner === "root" && row(made.id).public === 0, "playlist is private with correct totals");
  await upload("Trip/Day", "3 three.mp3");
  const synced = (await sync("Trip/Day", false)).body.playlist;
  assert(synced.id === made.id && synced.added === 1 && titles(made.id) === "1 one,2 two,3 three,10 ten", "a new song joins the same playlist");
  assert((await sync("Trip")).body.playlist === null, "a folder without direct songs gets no playlist");
  assert((await sync("../x")).status === 400 && (await sync("")).status === 400, "invalid folders are rejected");

  console.log("folder changes:");
  await upload("Other", "9 nine.mp3");
  const other = (await sync("Other")).body.playlist;
  await post("move", { key: parallel[0].body.key, dest: "music/Other/2 two.mp3" });
  assert(titles(made.id) === "1 one,3 three,10 ten" && titles(other.id) === "2 two,9 nine", "a moved song follows its folder");
  assert(row(made.id).song_count === 3 && row(other.id).song_count === 2, "totals follow a moved song");
  await post("move", { key: parallel[1].body.key, dest: "music/Trip/Day/11 one.mp3" });
  assert(titles(made.id) === "3 three,10 ten,1 one", "renaming a file re-sorts an untouched playlist");
  await post("move", { key: parallel[1].body.key, dest: "music/Trip/Day/1 one.mp3" });
  await post("move", { key: parallel[0].body.key, dest: "music/Trip/Day/2 two.mp3" });
  assert(titles(made.id) === "1 one,2 two,3 three,10 ten", "a song moved in lands in file-name order");
  await post("move", { key: parallel[0].body.key, dest: "music/Other/2 two.mp3" });
  await post("moveFolder", { path: "music/Trip", dest: "music/Travel" });
  assert(row(made.id).name === "Travel · Day", "renaming a folder renames its playlist");
  assert((await sync("Travel/Day")).body.playlist.id === made.id, "a renamed folder keeps its playlist");
  await post("delete", { key: parallel[1].body.key });
  assert(row(made.id).song_count === 2, "deleting a song updates totals");
  await post("deleteFolder", { path: "music/Travel" });
  assert(!row(made.id) && row(other.id), "deleting a folder removes only its playlist");

  console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
  process.exit(failures ? 1 : 0);
}
main();

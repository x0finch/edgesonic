// SPDX-License-Identifier: AGPL-3.0-or-later
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <https://www.gnu.org/licenses/>.

// Folder playlists: one playlist per folder that directly contains audio.
//
// Subsonic clients that have no folder view still show playlists, so a folder
// upload mirrors each folder as a playlist owned by the uploader. The link is
// carried by the playlist id (`fpl-<folder>-<owner>`): R2 folders use their
// stable storage_entries id, which survives renames and moves.

import { md5 } from "./md5";
import { R2_SOURCE_ID } from "./storageResolver";

const NAME_SEPARATOR = " · ";
const collator = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

export interface FolderPlaylistResult {
  id: string;
  name: string;
  path: string;
  songCount: number;
  added: number;
  created: boolean;
}

/** `music/Trip/Day` -> `Trip · Day`. The upload root itself has no playlist. */
export function folderPlaylistName(path: string): string {
  return path.replace(/^music(\/|$)/, "").split("/").filter(Boolean).join(NAME_SEPARATOR);
}

export function folderPlaylistId(folderId: string, owner: string): string {
  return `fpl-${folderId}-${md5(owner).substring(0, 10)}`;
}

export function compareTrackNames(a: string, b: string): number {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

function isFolderOrder(current: string[], folder: string[]): boolean {
  const rank = new Map(folder.map((id, index) => [id, index]));
  return current.every((id, index) =>
    rank.has(id) && (index === 0 || rank.get(current[index - 1])! < rank.get(id)!));
}

/**
 * Merge a folder's songs into the playlist's current order. A playlist still in
 * file-name order stays sorted; one the user rearranged, or added other songs
 * to, keeps its order and receives the new songs at the end.
 */
export function mergeFolderSongs(current: string[], folder: string[]): string[] {
  if (isFolderOrder(current, folder)) return folder;
  const present = new Set(current);
  return [...current, ...folder.filter((id) => !present.has(id))];
}

interface FolderSongs { folderId: string; songIds: string[] }

async function readFolder(db: D1Database, source: string, path: string): Promise<FolderSongs | null> {
  let folderId: string;
  let rows: Array<{ name: string; master_id: string }>;
  if (source === "r2") {
    const folder = await db.prepare(
      "SELECT id FROM storage_entries WHERE source_id = ? AND kind = 'folder' AND path = ?",
    ).bind(R2_SOURCE_ID, path).first<{ id: string }>();
    if (!folder) return null;
    folderId = folder.id;
    rows = (await db.prepare(
      `SELECT e.display_name AS name, si.master_id
         FROM storage_entries e JOIN song_instances si ON si.id = e.instance_id
        WHERE e.parent_id = ? AND e.kind = 'file' AND si.missing = 0`,
    ).bind(folder.id).all<{ name: string; master_id: string }>()).results;
  } else {
    // Uploads always target the first enabled WebDAV source.
    const dav = await db.prepare("SELECT id FROM storage_sources WHERE type = 'webdav' AND enabled = 1 LIMIT 1")
      .first<{ id: string }>();
    if (!dav) return null;
    folderId = `dav${md5(`${dav.id}/${path}`).substring(0, 16)}`;
    const prefix = `webdav://${dav.id}/${path}/`;
    rows = (await db.prepare(
      `SELECT substr(storage_uri, length(?1) + 1) AS name, master_id FROM song_instances
        WHERE source_id = ?2 AND source_type = 'original' AND missing = 0
          AND substr(storage_uri, 1, length(?1)) = ?1
          AND instr(substr(storage_uri, length(?1) + 1), '/') = 0`,
    ).bind(prefix, dav.id).all<{ name: string; master_id: string }>()).results;
  }
  rows.sort((a, b) => compareTrackNames(a.name, b.name));
  return { folderId, songIds: [...new Set(rows.map((row) => row.master_id))] };
}

function refreshTotals(db: D1Database, playlistId: string): D1PreparedStatement {
  return db.prepare(
    `UPDATE playlists SET
       song_count = (SELECT COUNT(*) FROM playlist_songs WHERE playlist_id = ?1),
       duration = (SELECT COALESCE(SUM(sm.duration), 0) FROM playlist_songs ps
                     JOIN song_masters sm ON sm.id = ps.song_master_id WHERE ps.playlist_id = ?1),
       updated_at = unixepoch()
     WHERE id = ?1`,
  ).bind(playlistId);
}

// One json_each insert keeps a large folder within D1's per-request statement
// and bind limits.
function writeSongs(db: D1Database, playlistId: string, songIds: string[]): D1PreparedStatement[] {
  return [
    db.prepare("DELETE FROM playlist_songs WHERE playlist_id = ?").bind(playlistId),
    db.prepare(
      `INSERT INTO playlist_songs (playlist_id, song_master_id, position, added_at)
       SELECT ?, value, key, unixepoch() FROM json_each(?)`,
    ).bind(playlistId, JSON.stringify(songIds)),
    refreshTotals(db, playlistId),
  ];
}

/**
 * Create or refresh the playlist mirroring one folder. With `create` false,
 * only an existing playlist is refreshed. Returns null when there is nothing
 * to mirror.
 */
export async function syncFolderPlaylist(
  db: D1Database,
  owner: string,
  source: string,
  path: string,
  create: boolean,
  attempt = 0,
): Promise<FolderPlaylistResult | null> {
  const name = folderPlaylistName(path);
  if (!name) return null;
  const folder = await readFolder(db, source, path);
  if (!folder || folder.songIds.length === 0) return null;

  const id = folderPlaylistId(folder.folderId, owner);
  const existing = await db.prepare("SELECT name FROM playlists WHERE id = ?").bind(id).first<{ name: string }>();
  if (!existing && !create) return null;
  const current = existing ? await playlistSongIds(db, id) : [];
  const songIds = mergeFolderSongs(current, folder.songIds);
  const changed = songIds.length !== current.length || songIds.some((songId, index) => songId !== current[index]);

  if (changed || !existing) {
    await db.batch([
      db.prepare(
        `INSERT INTO playlists (id, name, owner, public, song_count, duration, created_at, updated_at)
         VALUES (?, ?, ?, 0, 0, 0, unixepoch(), unixepoch()) ON CONFLICT(id) DO NOTHING`,
      ).bind(id, name, owner),
      ...writeSongs(db, id, songIds),
    ]);
  } else {
    // Tags may have filled in durations since the last sync.
    await refreshTotals(db, id).run();
  }
  const present = new Set(current);
  if (changed && attempt < 3) {
    // Moves run in parallel: a song that reached the folder after our read
    // could have been overwritten by our write, so look once more.
    const latest = await readFolder(db, source, path);
    if (latest?.songIds.some((songId) => !songIds.includes(songId))) {
      const retried = await syncFolderPlaylist(db, owner, source, path, create, attempt + 1);
      if (retried) return { ...retried, created: !existing };
    }
  }
  return {
    id,
    name: existing?.name ?? name,
    path,
    songCount: songIds.length,
    added: songIds.filter((songId) => !present.has(songId)).length,
    created: !existing,
  };
}

/** Rename playlists after their R2 folder moved, unless the user renamed them. */
export async function renameFolderPlaylists(
  db: D1Database,
  folders: Array<{ id: string; from: string; to: string }>,
): Promise<void> {
  const statements = folders
    .map(({ id, from, to }) => ({ id, from: folderPlaylistName(from), to: folderPlaylistName(to) }))
    .filter(({ from, to }) => from && to && from !== to)
    .map(({ id, from, to }) => db.prepare(
      "UPDATE playlists SET name = ?, updated_at = unixepoch() WHERE id LIKE ? AND name = ?",
    ).bind(to, `fpl-${id}-%`, from));
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
}

async function linkedPlaylists(db: D1Database, folderId: string | null): Promise<Array<{ id: string; owner: string }>> {
  if (!folderId) return [];
  return (await db.prepare("SELECT id, owner FROM playlists WHERE id LIKE ?")
    .bind(`fpl-${folderId}-%`).all<{ id: string; owner: string }>()).results;
}

async function playlistSongIds(db: D1Database, playlistId: string): Promise<string[]> {
  return (await db.prepare("SELECT song_master_id FROM playlist_songs WHERE playlist_id = ? ORDER BY position ASC")
    .bind(playlistId).all<{ song_master_id: string }>()).results.map((row) => row.song_master_id);
}

/** Follow a song that moved between R2 folders; call after the entry moved. */
export async function moveSongBetweenFolderPlaylists(
  db: D1Database,
  masterId: string,
  fromFolderId: string | null,
  to: { id: string | null; path: string },
): Promise<void> {
  if (fromFolderId === to.id) return;
  for (const { id } of await linkedPlaylists(db, fromFolderId)) {
    await db.batch([
      db.prepare("DELETE FROM playlist_songs WHERE playlist_id = ? AND song_master_id = ?").bind(id, masterId),
      refreshTotals(db, id),
    ]);
  }
  for (const { owner } of await linkedPlaylists(db, to.id)) await syncFolderPlaylist(db, owner, "r2", to.path, false);
  if (fromFolderId) await deleteEmptyFolderPlaylists(db, [fromFolderId]);
}

/**
 * Run a file rename and re-sort the folder's playlists afterwards. Playlists
 * the user rearranged are left alone.
 */
export async function renameSongInFolder(
  db: D1Database,
  folder: { id: string | null; path: string },
  rename: () => Promise<unknown>,
): Promise<void> {
  const linked = await linkedPlaylists(db, folder.id);
  const before = linked.length ? await readFolder(db, "r2", folder.path) : null;
  const sorted: Array<{ id: string; current: string[] }> = [];
  for (const { id } of linked) {
    const current = await playlistSongIds(db, id);
    if (before && isFolderOrder(current, before.songIds)) sorted.push({ id, current });
  }
  await rename();
  const after = sorted.length ? await readFolder(db, "r2", folder.path) : null;
  if (!after) return;
  for (const { id, current } of sorted) {
    const members = new Set(current);
    await db.batch(writeSongs(db, id, after.songIds.filter((songId) => members.has(songId))));
  }
}

export async function deleteEmptyFolderPlaylists(db: D1Database, folderIds: string[]): Promise<void> {
  const statements = folderIds.map((id) => db.prepare(
    `DELETE FROM playlists WHERE id LIKE ?
       AND NOT EXISTS (SELECT 1 FROM playlist_songs WHERE playlist_id = playlists.id)`,
  ).bind(`fpl-${id}-%`));
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
}

/** Playlists that list a song; call before the song row is deleted. */
export async function playlistsContaining(db: D1Database, masterId: string): Promise<string[]> {
  const rows = await db.prepare("SELECT DISTINCT playlist_id FROM playlist_songs WHERE song_master_id = ?")
    .bind(masterId).all<{ playlist_id: string }>();
  return rows.results.map((row) => row.playlist_id);
}

export async function refreshPlaylistTotals(db: D1Database, playlistIds: Iterable<string>): Promise<void> {
  const statements = [...new Set(playlistIds)].map((id) => refreshTotals(db, id));
  for (let i = 0; i < statements.length; i += 50) await db.batch(statements.slice(i, i + 50));
}

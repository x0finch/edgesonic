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

import { ref } from "vue";
import type { UploadItem } from "./uploadQueue";

export interface LocalConversionState {
  sourceName: string;
  status: "pending" | "converting" | "uploading" | "uploaded" | "skipped" | "failed";
  progress: number;
  cipher?: string;
  outputName?: string;
  error?: string;
  errorCode?: string;
}
export type LocalUploadItem = UploadItem<File> & { conversion?: LocalConversionState };

// An upload outlives the Files page, so its state does too: coming back shows
// the running progress or the final result instead of an idle panel.
export const uploadQueue = ref<LocalUploadItem[]>([]);
export const uploadProgressList = ref<number[]>([]); // 0-100 per file; -1 = failed, -2 = skipped
export const uploadDoneCount = ref(0);
export const uploadFailedNames = ref<string[]>([]);
export const uploadFailedReason = ref("");
export const uploadBusy = ref(false);
export const conversionBusy = ref(false);
export const uploadMsg = ref("");
export const uploadErr = ref(false);
export const createFolderPlaylists = ref(true);

export function warnBeforeUnload(event: BeforeUnloadEvent) { event.preventDefault(); }

export type UploadConflictChoice = "skip" | "overwrite" | "rename" | "cancel";
export interface UploadConflictEntry { name: string; key: string; size?: number }

// The question may come up while another page is open; it then waits here and
// is shown when the user returns.
export const uploadConflictModal = ref<{ files: UploadConflictEntry[] } | null>(null);
let conflictResolver: ((choice: UploadConflictChoice) => void) | null = null;
let conflictPromise: Promise<UploadConflictChoice> | null = null;

export function askUploadConflict(files: UploadConflictEntry[]): Promise<UploadConflictChoice> {
  if (conflictPromise) {
    const known = new Set(uploadConflictModal.value?.files.map((file) => file.key) || []);
    uploadConflictModal.value?.files.push(...files.filter((file) => !known.has(file.key)));
    return conflictPromise;
  }
  uploadConflictModal.value = { files: [...files] };
  conflictPromise = new Promise<UploadConflictChoice>((resolve) => { conflictResolver = resolve; });
  return conflictPromise;
}

export function chooseUploadConflict(choice: UploadConflictChoice) {
  const resolve = conflictResolver;
  conflictResolver = null;
  conflictPromise = null;
  uploadConflictModal.value = null;
  resolve?.(choice);
}

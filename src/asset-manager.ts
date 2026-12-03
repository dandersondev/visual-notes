import { App, TFile, Notice, Platform } from 'obsidian';
import { VisualNotesFile } from './file-types';
import { readBoardFile, writeBoardFile, isVisualNotesOwnedFile, ensureDir } from './file-io';
import { AUDIO_EXTS, isAudioFilePath, isVoiceMemoFilename } from './audio-files';

// ── Extension → subfolder mapping ─────────────────────────────

const IMAGE_EXTS = ['jpg','jpeg','png','gif','webp','svg','bmp','tiff','tif','avif'];
// Kept in step with VIDEO_EXTS in freeform-view-shared.ts, which decides what
// becomes a video card — a file rendering as video while being filed under
// Audio would be its own small confusion.
const VIDEO_EXTS = ['mp4','webm','mov','m4v','ogv','mkv','avi'];
const DOC_EXTS   = ['pdf'];

function assetSubfolder(ext: string): string {
  const e = ext.toLowerCase();
  if (IMAGE_EXTS.includes(e)) return 'Images';
  // Video before audio, because webm is in both lists and is far more often a
  // video — and since a dropped .webm now renders as a video card, filing it
  // under Audio would put the file somewhere its own card contradicts. Only
  // affects newly sorted files; nothing already in _Assets is moved.
  if (VIDEO_EXTS.includes(e)) return 'Video';
  if (AUDIO_EXTS.includes(e)) return 'Audio';
  if (DOC_EXTS.includes(e))   return 'Documents';
  return 'Other';
}

// ── Vault helpers ──────────────────────────────────────────────

// Returns a collision-safe path in dir for base.ext, incrementing -2/-3/… as needed.
function uniquePath(app: App, dir: string, base: string, ext: string): string {
  const candidate = (n: number) => n === 0 ? `${dir}/${base}.${ext}` : `${dir}/${base}-${n}.${ext}`;
  let i = 0;
  while (app.vault.getAbstractFileByPath(candidate(i))) i++;
  return candidate(i);
}

// ── Public API ─────────────────────────────────────────────────

// Move an existing vault file into _Assets/<type>/. Returns the new vault path.
// If the file is already in the correct folder, returns its current path unchanged.
export async function sortAssetFile(app: App, file: TFile, root = '_Assets'): Promise<string> {
  // Older versions moved WebM voice memos into Video. Reuse the recording
  // where it is so cards already pointing to it keep working.
  if (root === '_Assets' && file.path.startsWith('_Assets/Video/') && isVoiceMemoFilename(file.name)) return file.path;
  const sub  = isAudioFilePath(file.path) ? 'Audio' : assetSubfolder(file.extension);
  const dir  = `${root}/${sub}`;
  const want = `${dir}/${file.name}`;
  if (file.path === want) return file.path;
  await ensureDir(app, dir);
  if (root !== '_Assets' || /\/_assets\//i.test(file.path)) {
    const bytes = await app.vault.readBinary(file);
    const finalPath = uniquePath(app, dir, file.basename, file.extension);
    await app.vault.createBinary(finalPath, bytes);
    return finalPath;
  }
  const finalPath = uniquePath(app, dir, file.basename, file.extension);
  await app.fileManager.renameFile(file, finalPath);
  return finalPath;
}

/** Repairs paths and card kinds left by older sidebar drops of voice memos. */
export function repairVoiceMemoDrops(app: App, board: VisualNotesFile): number {
  let fixed = 0;
  const cards = [board.cards, board.archived ?? [],
    ...board.cards.flatMap(card => card.kind === 'column' ? [card.children] : [])];
  for (const list of cards) {
    for (const [index, card] of list.entries()) {
      if (card.kind === 'audio' && card.source.path.startsWith('_Assets/Audio/')) {
        const name = card.source.path.split('/').pop() ?? '';
        const movedPath = `_Assets/Video/${name}`;
        if (isVoiceMemoFilename(name) && !app.vault.getAbstractFileByPath(card.source.path)
          && app.vault.getAbstractFileByPath(movedPath) instanceof TFile) {
          card.source.path = movedPath;
          fixed++;
        }
      } else if (card.kind === 'video' && !card.source.sharedAsset
        && isVoiceMemoFilename(card.source.path.split('/').pop() ?? '')) {
        list[index] = { ...card, kind: 'audio' };
        fixed++;
      }
    }
  }
  return fixed;
}

// Write a new binary file (external drop / paste / upload) into _Assets/<type>/.
// The filename is used as-is (after stripping spaces for path safety); collisions
// are resolved by appending -2/-3/… before the extension.
/** Where exports land in the vault. Alongside _Assets, and as visible. */
export const EXPORT_DIR = '_Exports';

/**
 * Hands a finished export to the user, by whichever route the platform
 * actually supports.
 *
 * Desktop keeps the browser download it has always used. Mobile cannot: every
 * export was delivered by clicking a hidden `<a download>`, which Electron
 * honours and the iPad's WKWebView does not -- so on an iPad the export ran to
 * completion, reported success, and produced no file anywhere. Nothing failed
 * loudly enough to notice, because nothing failed at all; the file simply had
 * nowhere to go.
 *
 * There it is written into the vault instead, which is somewhere the user can
 * actually reach -- through Obsidian, the Files app, or whatever syncs the
 * vault -- and the Notice names the path so it is not a guess.
 *
 * Takes bytes rather than a data URL so both routes start from the same thing;
 * the caller converts once and neither branch has to care.
 *
 * Returns the vault path when it wrote one, or null when it handed the file to
 * the browser.
 */
export async function deliverExport(
  app: App, bytes: Uint8Array, filename: string, mimeType: string,
): Promise<string | null> {
  if (Platform.isMobile) {
    // `split('.').pop()` looks like it defaults to 'bin' for an extensionless
    // name, but pop() on a non-empty array never returns undefined -- it
    // returns the whole name, which lands the file at Board.Board. Split on
    // the last dot instead, and only when there is one past the first
    // character, so a dotfile keeps its name rather than losing it to `base`.
    const dot = filename.lastIndexOf('.');
    const hasExt = dot > 0;
    const ext = hasExt ? filename.slice(dot + 1) : 'bin';
    const base = hasExt ? filename.slice(0, dot) : filename;
    await ensureDir(app, EXPORT_DIR);
    const path = uniquePath(app, EXPORT_DIR, base, ext);
    // Copied into a fresh buffer: a Uint8Array view may be a window onto a
    // larger buffer, and handing that straight to createBinary would write
    // whatever else happens to share it.
    await app.vault.createBinary(path, bytes.slice().buffer);
    new Notice(`Saved to ${path}`);
    return path;
  }

  const url = URL.createObjectURL(new Blob([bytes.slice()], { type: mimeType }));
  try {
    createEl('a', { href: url, attr: { download: filename } }).click();
  } finally {
    // Freed on the next tick rather than immediately: revoking synchronously
    // can cancel the download the click above has only just started.
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return null;
}

/**
 * Where a shared collaboration asset lands in a peer's own vault.
 *
 * Deterministic on purpose: every peer computes the same path from the asset
 * alone, so a card can find a previously downloaded file without anything
 * being recorded anywhere. That matters because the card's own `source.path`
 * is *shared* board state -- rewriting it to point at a local copy would
 * publish that path to everyone else and break it for all of them. The hash
 * suffix also makes a collision impossible: two different files can never
 * claim the same name.
 */
export function sharedAssetVaultPath(name: string | undefined, hash: string): string {
  // A shared asset need not carry a name; the hash is what identifies it.
  const safe = name ?? 'shared';
  // The name arrives from another machine, so it is untrusted input on a
  // filesystem path. A name with no dot has no extension to take -- reading
  // the whole name as one would file "holiday" as a .holiday.
  const dot = safe.lastIndexOf('.');
  const ext = (dot > 0 ? safe.slice(dot + 1).toLowerCase().match(/^[a-z0-9]{1,8}$/)?.[0] : undefined) ?? 'bin';
  // Strip every separator and reserved character, collapse any run of dots,
  // and trim dots and spaces off both ends -- so a crafted name cannot climb
  // out of _Assets, and cannot land as a name Windows refuses to create.
  const base = safe.slice(0, dot > 0 ? dot : undefined)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    || 'shared';
  return `_Assets/${assetSubfolder(ext)}/${base}-${hash.slice(0, 8)}.${ext}`;
}

/**
 * Writes a downloaded shared asset into this vault, so it survives the room.
 *
 * A guest used to see shared pictures only while connected: the bytes lived in
 * an in-memory blob URL and were never saved, so they vanished the moment the
 * host went away and the board was left full of holes. Returns the path, or
 * undefined if it could not be written -- a failure here must never stop the
 * picture being shown from memory.
 */
export async function saveSharedAsset(
  app: App, name: string | undefined, hash: string, data: ArrayBuffer,
): Promise<string | undefined> {
  const path = sharedAssetVaultPath(name, hash);
  try {
    if (app.vault.getAbstractFileByPath(path)) return path;
    await ensureDir(app, path.slice(0, path.lastIndexOf('/')));
    await app.vault.createBinary(path, data);
    return path;
  } catch (error) {
    console.error('Visual Notes: could not save shared asset', error);
    return undefined;
  }
}

export async function saveNewAsset(app: App, data: ArrayBuffer, filename: string, assetType?: 'Audio', root = '_Assets'): Promise<string> {
  const ext      = filename.split('.').pop() ?? 'bin';
  const base     = filename.replace(/\.[^.]+$/, '');
  // Audio recorders can produce WebM or MP4 containers. Their known media
  // type takes precedence over the video default for an ambiguous extension.
  const sub      = assetType ?? assetSubfolder(ext);
  const dir      = `${root}/${sub}`;
  await ensureDir(app, dir);
  const finalPath = uniquePath(app, dir, base, ext);
  await app.vault.createBinary(finalPath, data);
  return finalPath;
}

// ── Relink ────────────────────────────────────────────────────

// Mutates board in place: for each broken vault path, searches the vault by filename.
// Auto-fixes if exactly one match is found. Returns the number of links fixed.
//
// Synchronous: every lookup goes through findMatch, which only consults
// Vault's in-memory file list. It was previously declared async despite never
// awaiting anything, which made callers look as though they were waiting on
// disk I/O that never happened.
export function relinkBoardData(app: App, board: VisualNotesFile): number {
  let fixed = 0;
  for (const card of board.cards) {
    if (card.kind === 'image' && card.source.type === 'vault') {
      const r = findMatch(app, card.source.path);
      if (r) { card.source.path = r; fixed++; }
    } else if (card.kind === 'audio') {
      const r = findMatch(app, card.source.path);
      if (r) { card.source.path = r; fixed++; }
    } else if (card.kind === 'note-link') {
      const r = findMatch(app, card.path);
      if (r) { card.path = r; fixed++; }
    } else if (card.kind === 'file') {
      const r = findMatch(app, card.path);
      if (r) { card.path = r; fixed++; }
    } else if (card.kind === 'tile' && card.target.kind !== 'folder') {
      const r = findMatch(app, card.target.path);
      if (r) { card.target.path = r; fixed++; }
    } else if (card.kind === 'kanban-column') {
      for (const item of card.items) {
        if (item.imagePath)      { const r = findMatch(app, item.imagePath);      if (r) { item.imagePath      = r; fixed++; } }
        if (item.audioPath)      { const r = findMatch(app, item.audioPath);      if (r) { item.audioPath      = r; fixed++; } }
        if (item.linkedNotePath) { const r = findMatch(app, item.linkedNotePath); if (r) { item.linkedNotePath = r; fixed++; } }
      }
    }
  }
  return fixed;
}

// Scans every .canvas file carrying Visual Notes' marker, fixes broken
// paths, saves changed files. Deliberately skips plain native .canvas files
// that weren't created by Visual Notes, so this never rewrites someone
// else's canvas. Returns the total number of links fixed across all boards.
export async function relinkAllBoards(app: App): Promise<number> {
  const candidates = app.vault.getFiles().filter(f => f.extension === 'canvas');
  let total = 0;
  for (const bf of candidates) {
    try {
      if (!(await isVisualNotesOwnedFile(app, bf))) continue;
      const board = await readBoardFile(app, bf);
      const n = relinkBoardData(app, board);
      if (n > 0) { await writeBoardFile(app, bf, board); total += n; }
    } catch { /* skip unreadable boards */ }
  }
  return total;
}

// Returns a new path if path is broken and a unique filename match exists, else null.
function findMatch(app: App, path: string): string | null {
  if (!path || app.vault.getAbstractFileByPath(path)) return null;
  const name    = path.split('/').pop()!;
  const matches = app.vault.getFiles().filter(f => f.name === name);
  return matches.length === 1 ? matches[0].path : null;
}

// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TFile } from 'obsidian';
import { FreeformRenderer } from '../src/freeform-view';
import { canvasToVisualNotes, visualNotesToCanvas } from '../src/canvas-format';
import { repairVoiceMemoDrops } from '../src/asset-manager';
import type { AudioCard, VisualNotesFile } from '../src/file-types';
import { fakeApp } from './fake-app';
import { FakeVault } from './fake-vault';

// Exercise the real recording controller and renderer. Only the microphone and
// browser encoder are fake; final chunks are delivered asynchronously like the
// platform API, so saving too early loses bytes and fails these assertions.
class FakeTrack extends EventTarget {
  stop = vi.fn();
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported(mime: string): boolean { return mime.startsWith('audio/webm'); }
  state = 'inactive';
  readonly mimeType: string;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  stop = vi.fn(() => {
    this.state = 'inactive';
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(['last chunk'], { type: this.mimeType }) });
      this.onstop?.();
    });
  });
  constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
    this.mimeType = options?.mimeType ?? 'audio/webm';
    FakeMediaRecorder.instances.push(this);
  }
  start(): void {
    this.state = 'recording';
    this.ondataavailable?.({ data: new Blob(['first chunk;'], { type: this.mimeType }) });
  }
}

const live = new Set<FreeformRenderer>();
let getUserMedia: ReturnType<typeof vi.fn>;
let track: FakeTrack;
let mediaDevicesDescriptor: PropertyDescriptor | undefined;

function setup(cards: VisualNotesFile['cards'] = [], vault = new FakeVault()) {
  const app = fakeApp(vault);
  const container = document.body.createDiv();
  const board: VisualNotesFile = {
    version: 3, layout: 'freeform', cards, connections: [], drawings: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
  const file = { path: 'Board.canvas', basename: 'Board', name: 'Board.canvas', extension: 'canvas' } as TFile;
  const saved = vi.fn(async (_board: VisualNotesFile) => {});
  const renderer = new FreeformRenderer(
    app, container, board, file, async () => {}, saved,
    30, undefined, 'left', undefined, false, 1, false, false,
  );
  renderer.render();
  live.add(renderer);
  return { app, container, board, renderer, vault, saved };
}

function button(container: HTMLElement): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>('.visual-notes-voice-memo-button');
  expect(found).not.toBeNull();
  return found!;
}

function memo(board: VisualNotesFile): AudioCard {
  const found = board.cards.find((card): card is AudioCard => card.kind === 'audio' && !!card.voiceMemo);
  expect(found).toBeDefined();
  return found!;
}

async function begin(renderer: FreeformRenderer, container: HTMLElement): Promise<void> {
  renderer.addVoiceMemoAt(40, 60);
  button(container).click();
  await vi.waitFor(() => expect(button(container).textContent).toMatch(/stop/i));
}

beforeEach(() => {
  FakeMediaRecorder.instances = [];
  track = new FakeTrack();
  getUserMedia = vi.fn(async () => ({ getTracks: () => [track] } as unknown as MediaStream));
  mediaDevicesDescriptor = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
  // jsdom's Blob lacks arrayBuffer(); the browser has it, as does Node's Blob.
  vi.stubGlobal('Blob', NodeBlob);
});

afterEach(async () => {
  for (const renderer of live) await renderer.destroy();
  live.clear();
  if (mediaDevicesDescriptor) Object.defineProperty(navigator, 'mediaDevices', mediaDevicesDescriptor);
  else Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.empty();
});

describe('voice memo cards', () => {
  it('adds an idle card, records final bytes to the vault and plays after reloading', async () => {
    const { renderer, container, board, vault, saved } = setup();
    renderer.addVoiceMemoAt(40, 60);
    expect(memo(board)).toMatchObject({ x: 40, y: 60, voiceMemo: true, source: { type: 'vault', path: '' } });
    const title = container.querySelector<HTMLInputElement>('.visual-notes-memo-title')!;
    title.value = 'Lighting idea';
    title.dispatchEvent(new Event('change'));
    expect(getUserMedia).not.toHaveBeenCalled();
    button(container).click();
    await vi.waitFor(() => expect(button(container).textContent).toMatch(/stop/i));
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    button(container).click();
    await vi.waitFor(() => expect(memo(board).source.path).toMatch(/^_Assets\/Audio\/voice-memo-.+\.webm$/));
    const path = memo(board).source.path;
    expect(new TextDecoder().decode(vault.binaryAt(path))).toBe('first chunk;last chunk');
    expect(track.stop).toHaveBeenCalled();
    expect(saved).toHaveBeenCalled();
    const player = container.querySelector<HTMLAudioElement>('audio');
    expect(player?.controls).toBe(true);
    expect(player?.getAttribute('src')).toBe(`fake-resource://${path}`);

    const canvas = visualNotesToCanvas(board);
    expect(canvas.nodes[0]).toMatchObject({ type: 'file', file: path });
    const reloaded = setup(canvasToVisualNotes(JSON.parse(JSON.stringify(canvas))).cards, vault);
    expect(memo(reloaded.board).title).toBe('Lighting idea');
    expect(memo(reloaded.board).durationSeconds).toBeTypeOf('number');
    expect(reloaded.container.querySelector('.visual-notes-voice-memo-time')?.textContent).toMatch(/^\d+:\d\d$/);
    expect(reloaded.container.querySelector('audio')?.getAttribute('src')).toBe(`fake-resource://${path}`);
    expect(reloaded.container.querySelector('.visual-notes-voice-memo-button')).toBeNull();
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it('records beside a project board when its toolbar option is enabled', async () => {
    const { renderer, container, board } = setup();
    renderer.file = { ...renderer.file, path: 'Project/Board.canvas', parent: { path: 'Project' } } as TFile;
    container.querySelector<HTMLElement>('.visual-notes-tb-overflow-btn')!.click();
    const option = Array.from(container.querySelectorAll<HTMLElement>('.visual-notes-tb-overflow-item'))
      .find(item => item.textContent === 'Store new assets beside this board');
    expect(option).toBeDefined();
    option!.click();
    expect(canvasToVisualNotes(visualNotesToCanvas(board)).localAssets).toBe(true);
    await begin(renderer, container);
    button(container).click();
    await vi.waitFor(() => expect(memo(board).source.path).toMatch(/^Project\/_assets\/Audio\//));
  });

  it('releases late microphone permission when the card was deleted', async () => {
    let allow!: (stream: MediaStream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>(resolve => { allow = resolve; }));
    const { renderer, container, board, app } = setup();
    const write = vi.spyOn(app.vault, 'createBinary');
    renderer.addVoiceMemoAt(0, 0);
    button(container).click();
    expect(getUserMedia).toHaveBeenCalledOnce();
    renderer.selection.select(memo(board).id);
    renderer.deleteSelected();
    allow({ getTracks: () => [track] } as unknown as MediaStream);
    await vi.waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
    expect(FakeMediaRecorder.instances).toHaveLength(0);
    expect(board.cards).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
  });

  it('keeps recording through a rebuild and saves into the current card object', async () => {
    const { renderer, container, board, vault } = setup();
    await begin(renderer, container);
    const original = memo(board);
    // Undo/remote updates replace card objects as well as their DOM nodes.
    board.cards = JSON.parse(JSON.stringify(board.cards)) as VisualNotesFile['cards'];
    renderer.rebuildCards();
    expect(button(container).textContent).toMatch(/stop/i);
    expect(track.stop).not.toHaveBeenCalled();
    button(container).click();
    await vi.waitFor(() => expect(memo(board).source.path).not.toBe(''));
    expect(memo(board)).not.toBe(original);
    expect(original.source.path).toBe('');
    expect(vault.has(memo(board).source.path)).toBe(true);
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it('shows microphone denial and lets the user retry', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('Blocked', 'NotAllowedError'));
    const { renderer, container, board } = setup();
    renderer.addVoiceMemoAt(0, 0);
    button(container).click();
    await vi.waitFor(() => expect(container.textContent).toMatch(/microphone access was denied/i));
    expect(button(container).disabled).toBe(false);
    expect(memo(board).source.path).toBe('');
    button(container).click();
    await vi.waitFor(() => expect(button(container).textContent).toMatch(/stop/i));
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('retains a completed take when vault writing fails and retries without recording again', async () => {
    const { renderer, container, board, app, vault } = setup();
    const write = vi.spyOn(app.vault, 'createBinary').mockRejectedValueOnce(new Error('Disk full'));
    await begin(renderer, container);
    button(container).click();
    await vi.waitFor(() => expect(button(container).textContent).toMatch(/retry save/i));
    expect(memo(board).source.path).toBe('');
    expect(track.stop).toHaveBeenCalled();
    button(container).click();
    await vi.waitFor(() => expect(memo(board).source.path).not.toBe(''));
    expect(new TextDecoder().decode(vault.binaryAt(memo(board).source.path))).toBe('first chunk;last chunk');
    expect(write).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it('stops and saves the active take when the board closes', async () => {
    const { renderer, container, board, vault } = setup();
    await begin(renderer, container);
    await renderer.destroy();
    live.delete(renderer);
    expect(track.stop).toHaveBeenCalled();
    expect(memo(board).source.path).not.toBe('');
    expect(new TextDecoder().decode(vault.binaryAt(memo(board).source.path))).toBe('first chunk;last chunk');
  });

  it('prevents view-only participants from adding or starting a recording', () => {
    const { renderer, container, board } = setup();
    renderer.addVoiceMemoAt(0, 0);
    renderer.collaborationState = {
      status: 'connected', board, collaborators: [], pendingOperations: 0,
      lastSequence: 0, compatibilityWarnings: [], role: 'viewer',
    };
    // A stale, enabled button must still check the current role on click.
    button(container).click();
    expect(getUserMedia).not.toHaveBeenCalled();
    renderer.rebuildCards();
    expect(button(container).disabled).toBe(true);
    renderer.addVoiceMemoAt(100, 100);
    expect(board.cards).toHaveLength(1);
  });

  it('allows only one microphone session on a board at a time', async () => {
    const { renderer, container, board } = setup();
    await begin(renderer, container);
    const first = memo(board);
    renderer.addVoiceMemoAt(400, 60);
    const second = board.cards[1] as AudioCard;
    const secondEl = renderer.cardEls.get(second.id)!;
    button(secondEl).click();
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    expect(button(renderer.cardEls.get(first.id)!).textContent).toMatch(/stop/i);
    expect(second.source.path).toBe('');
    button(renderer.cardEls.get(first.id)!).click();
    await vi.waitFor(() => expect(first.source.path).not.toBe(''));
    button(secondEl).click();
    await vi.waitFor(() => expect(button(secondEl).textContent).toMatch(/stop/i));
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it('undoes and redoes the recorded card without deleting its audio file', async () => {
    const { renderer, container, board, vault } = setup();
    await begin(renderer, container);
    button(container).click();
    await vi.waitFor(() => expect(memo(board).source.path).not.toBe(''));
    const path = memo(board).source.path;
    renderer.undo();
    expect(memo(board).source.path).toBe('');
    expect(vault.has(path)).toBe(true);
    expect(button(container).textContent).toMatch(/record/i);
    expect(getUserMedia).toHaveBeenCalledOnce();
    renderer.redo();
    expect(memo(board).source.path).toBe(path);
    expect(container.querySelector('audio')?.getAttribute('src')).toBe(`fake-resource://${path}`);
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it('never uses an imported card ID as part of the audio file path', async () => {
    const card: AudioCard = {
      id: '../../outside\\nested/../memo', kind: 'audio', voiceMemo: true,
      x: 0, y: 0, w: 280, h: 160, title: 'Voice memo', source: { type: 'vault', path: '' },
    };
    const { container, vault } = setup([card]);
    button(container).click();
    await vi.waitFor(() => expect(button(container).textContent).toMatch(/stop/i));
    button(container).click();
    await vi.waitFor(() => expect(card.source.path).not.toBe(''));
    expect(card.source.path).toMatch(/^_Assets\/Audio\/voice-memo-[\dTZ-]+-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.webm$/);
    expect(card.source.path).not.toContain('outside');
    expect(card.source.path.split('/')).toHaveLength(3);
    expect(vault.has(card.source.path)).toBe(true);
  });

  it('does not attach a recording if edit access is revoked while the file is being saved', async () => {
    const { renderer, container, board, app, vault } = setup();
    let finishWrite!: () => void;
    const gate = new Promise<void>(resolve => { finishWrite = resolve; });
    const createBinary = app.vault.createBinary.bind(app.vault);
    const write = vi.spyOn(app.vault, 'createBinary').mockImplementationOnce(async (path, data) => {
      await gate;
      return createBinary(path, data);
    });
    await begin(renderer, container);
    const card = memo(board);
    button(container).click();
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    const saving = renderer.voiceMemos.get(card.id)!.saving!;
    renderer.collaborationState = {
      status: 'connected', board, collaborators: [], pendingOperations: 0,
      lastSequence: 0, compatibilityWarnings: [], role: 'viewer',
    };
    finishWrite();
    await saving;
    expect(card.source.path).toBe('');
    expect(container.querySelector('audio')).toBeNull();
    // The completed local recording remains recoverable even though this
    // participant can no longer publish the reference into the shared board.
    expect(vault.has(write.mock.calls[0][0])).toBe(true);
  });

  it('keeps a recording on the board when archiving its selected card is requested', async () => {
    const { renderer, container, board } = setup();
    await begin(renderer, container);
    const card = memo(board);
    renderer.selection.select(card.id);
    renderer.archiveSelected();
    expect(board.cards).toContain(card);
    expect(board.archived ?? []).toHaveLength(0);
    expect(track.stop).not.toHaveBeenCalled();
    expect(button(container).textContent).toMatch(/stop/i);
    button(container).click();
    await vi.waitFor(() => expect(card.source.path).not.toBe(''));
    renderer.archiveSelected();
    expect(board.cards).toHaveLength(0);
    expect(board.archived).toContain(card);
  });

  it('updates recorder controls when collaboration permissions change without a board edit', async () => {
    const { renderer, container, board } = setup();
    await begin(renderer, container);
    const state = {
      status: 'connected' as const, board, collaborators: [], pendingOperations: 0,
      lastSequence: 0, compatibilityWarnings: [], role: 'viewer' as const,
    };
    renderer.applyCollaborationState(state);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(button(container).disabled).toBe(true);
    expect(button(container).textContent).toBe('Record');
    renderer.applyCollaborationState({ ...state, role: 'editor' });
    expect(button(container).disabled).toBe(false);
    button(container).click();
    await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
  });

  it('closes without waiting for microphone permission and releases a late stream', async () => {
    let allow!: (stream: MediaStream) => void;
    getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>(resolve => { allow = resolve; }));
    const { renderer, container, board, app } = setup();
    const write = vi.spyOn(app.vault, 'createBinary');
    renderer.addVoiceMemoAt(0, 0);
    button(container).click();
    expect(getUserMedia).toHaveBeenCalledOnce();
    await renderer.destroy();
    live.delete(renderer);
    expect(track.stop).not.toHaveBeenCalled();
    allow({ getTracks: () => [track] } as unknown as MediaStream);
    await vi.waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
    expect(FakeMediaRecorder.instances).toHaveLength(0);
    expect(memo(board).source.path).toBe('');
    expect(write).not.toHaveBeenCalled();
  });

  it('preserves the format when an M4A recording is added as an audio file', async () => {
    const { renderer, board, vault, container } = setup();
    const bytes = new TextEncoder().encode('m4a recording').buffer;
    const file = new File([], 'Voice idea.m4a', { type: 'audio/mp4' });
    Object.defineProperty(file, 'arrayBuffer', { value: async () => bytes });
    await renderer.handleDroppedAudio(file, 10, 20);
    const card = board.cards[0] as AudioCard;
    expect(card.source.path).toMatch(/^_Assets\/Audio\/.+\.m4a$/);
    expect(vault.binaryAt(card.source.path)).toEqual(bytes);
    expect(container.querySelector('audio')?.getAttribute('src')).toBe(`fake-resource://${card.source.path}`);
  });

  it.each(['webm', 'mp4'])('reuses a recorded %s from the sidebar as audio without moving it', async ext => {
    const name = `voice-memo-2026-12-01T22-27-21-866Z-113092f7-abec-4a48-8ef5-73973454593f.${ext}`;
    const path = `_Assets/Audio/${name}`;
    const card: AudioCard = {
      id: 'recorded', kind: 'audio', voiceMemo: true, source: { type: 'vault', path },
    };
    const vault = new FakeVault();
    const file = await vault.toApp().vault.createBinary(path, new Uint8Array([1, 2, 3]).buffer);
    const { renderer, app, board, container } = setup([card], vault);
    const rename = vi.spyOn(app.fileManager, 'renameFile');
    expect(await renderer.dropVaultDraggableAt({ type: 'file', file }, 400, 300)).toBe(true);
    expect(board.cards[1]).toMatchObject({ kind: 'audio', source: { path } });
    expect(rename).not.toHaveBeenCalled();
    expect(vault.has(path)).toBe(true);
    expect(vault.has(`_Assets/Video/${name}`)).toBe(false);
    expect(Array.from(container.querySelectorAll('audio'), el => el.getAttribute('src')))
      .toEqual([`fake-resource://${path}`, `fake-resource://${path}`]);
  });

  it('repairs the original memo and the video card left by an older sidebar drop', async () => {
    const name = 'voice-memo-2026-12-01T22-27-21-866Z-113092f7-abec-4a48-8ef5-73973454593f.webm';
    const oldPath = `_Assets/Audio/${name}`;
    const path = `_Assets/Video/${name}`;
    const vault = new FakeVault();
    const file = await vault.toApp().vault.createBinary(path, new ArrayBuffer(3));
    const board: VisualNotesFile = {
      version: 3, layout: 'freeform', connections: [], cards: [
        { id: 'original', kind: 'audio', voiceMemo: true, source: { type: 'vault', path: oldPath } },
        { id: 'drop', kind: 'video', source: { type: 'vault', path } },
        { id: 'actual-video', kind: 'video', source: { type: 'vault', path: '_Assets/Video/clip.webm' } },
      ],
    };
    expect(repairVoiceMemoDrops(vault.toApp(), board)).toBe(2);
    expect(repairVoiceMemoDrops(vault.toApp(), board)).toBe(0);
    expect(board.cards[2].kind).toBe('video');
    const { renderer, app, container } = setup(board.cards, vault);
    const rename = vi.spyOn(app.fileManager, 'renameFile');
    await renderer.dropVaultDraggableAt({ type: 'file', file }, 400, 300);
    expect(rename).not.toHaveBeenCalled();
    expect(Array.from(container.querySelectorAll('audio'), el => el.getAttribute('src')))
      .toEqual(Array(3).fill(`fake-resource://${path}`));
  });
});

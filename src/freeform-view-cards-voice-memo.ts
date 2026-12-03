import { Notice, setIcon } from 'obsidian';
import type { AudioCard, Card } from './file-types';
import type { FreeformRenderer } from './freeform-view';
import { AUDIO_DEFAULT_W, formatVideoTime } from './freeform-view-shared';
import { saveNewAsset } from './asset-manager';
import { VoiceRecorder } from './voice-recorder';

export const VOICE_MEMO_HEIGHT = 160;

export interface VoiceMemoSession {
  recorder: VoiceRecorder;
  refresh?: () => void;
  saving?: Promise<void>;
  saveError?: string;
}

function findMemo(cards: Card[], id: string): AudioCard | undefined {
  for (const card of cards) {
    if (card.id === id && card.kind === 'audio' && card.voiceMemo) return card;
    if (card.kind === 'column') {
      const child = findMemo(card.children, id);
      if (child) return child;
    }
  }
}

function canPersist(renderer: FreeformRenderer): boolean {
  return !renderer.board.unreadable
    && (renderer.collaborationSession?.getState().role ?? renderer.collaborationState?.role) !== 'viewer';
}

function canRecord(renderer: FreeformRenderer): boolean {
  return !renderer.voiceMemoClosing && canPersist(renderer);
}

export function renderMemoTitle(renderer: FreeformRenderer, header: HTMLElement, card: AudioCard): void {
  const input = header.createEl('input', {
    cls: 'visual-notes-memo-title', value: card.title || 'Voice memo',
    attr: { type: 'text', 'aria-label': 'Voice memo title', placeholder: 'Voice memo' },
  });
  input.readOnly = !canPersist(renderer);
  for (const event of ['pointerdown', 'click', 'dblclick', 'keydown', 'keyup']) {
    input.addEventListener(event, e => e.stopPropagation());
  }
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') input.blur();
  });
  input.addEventListener('change', () => {
    const live = findMemo(renderer.board.cards, card.id);
    if (!live || !canPersist(renderer)) return;
    const title = input.value.trim() || 'Voice memo';
    input.value = title;
    if (title === live.title) return;
    renderer.pushUndo();
    live.title = title;
    renderer.scheduleSave();
  });
}

declare module './freeform-view' {
  interface FreeformRenderer {
    addVoiceMemoAt(x: number, y: number): void;
    renderVoiceMemoContent(el: HTMLElement, card: AudioCard): void;
    saveVoiceMemo(id: string, session: VoiceMemoSession): Promise<void>;
    pruneVoiceMemos(): void;
    hasUnsavedVoiceMemos(cards: Card[]): boolean;
    finishVoiceMemos(): Promise<void>;
  }
}

export const cardsVoiceMemoMethods = {
  addVoiceMemoAt(this: FreeformRenderer, x: number, y: number): void {
    if (!canRecord(this)) return;
    const card: AudioCard = {
      id: crypto.randomUUID(), kind: 'audio', voiceMemo: true, title: 'Voice memo',
      x, y, w: AUDIO_DEFAULT_W, h: VOICE_MEMO_HEIGHT, z: this.nextZ(),
      source: { type: 'vault', path: '' },
    };
    this.pushUndo();
    this.board.cards.push(card);
    this.createCardEl(card);
    this.selection.select(card.id);
    this.refreshSelectionVisuals();
    this.scheduleSave();
  },

  renderVoiceMemoContent(this: FreeformRenderer, el: HTMLElement, card: AudioCard): void {
    el.addClass('visual-notes-freeform-audio-card');
    const header = el.createDiv('visual-notes-audio-header');
    setIcon(header.createDiv('visual-notes-audio-icon'), 'mic');
    renderMemoTitle(this, header, card);
    const controls = el.createDiv('visual-notes-voice-memo-controls');
    const button = controls.createEl('button', {
      cls: 'visual-notes-voice-memo-button', text: 'Record', attr: { type: 'button' },
    });
    const timer = controls.createSpan({ cls: 'visual-notes-voice-memo-time', text: '0:00' });
    const status = el.createDiv({ cls: 'visual-notes-voice-memo-status', attr: { role: 'status' } });
    for (const event of ['pointerdown', 'click', 'dblclick', 'keydown', 'keyup']) {
      controls.addEventListener(event, e => e.stopPropagation());
    }
    const refresh = () => {
      const live = findMemo(this.board.cards, card.id);
      if (live?.source.path) {
        this.renderCardContent(el, live);
        return;
      }
      const session = this.voiceMemos.get(card.id);
      const state = session?.recorder.state ?? 'idle';
      const recording = state === 'recording';
      timer.setText(formatVideoTime(session?.recorder.elapsedSeconds ?? 0));
      controls.toggleClass('is-recording', recording);
      button.setText(session?.saving ? 'Saving…' : session?.saveError ? 'Retry save'
        : recording ? 'Stop' : state === 'requesting' ? 'Waiting…'
        : state === 'stopping' ? 'Stopping…' : 'Record');
      button.disabled = !canRecord(this) || !!session?.saving || state === 'requesting' || state === 'stopping';
      status.setText(session?.saveError ?? session?.recorder.error
        ?? (!canRecord(this) ? 'Recording is unavailable on this board.'
          : recording ? 'Recording — click Stop to save.'
            : state === 'requesting' ? 'Allow microphone access to start.'
              : 'Record an idea directly on the board.'));
    };
    const existing = this.voiceMemos.get(card.id);
    if (existing) existing.refresh = refresh;
    refresh();
    button.addEventListener('click', () => {
      if (!canRecord(this)) return;
      const live = findMemo(this.board.cards, card.id);
      if (!live || live.source.path) return;
      let session = this.voiceMemos.get(card.id);
      if (session?.recorder.state === 'recording') {
        void session.recorder.stop();
        return;
      }
      if (session?.recorder.result) {
        void this.saveVoiceMemo(card.id, session);
        return;
      }
      if (session && ['requesting', 'stopping'].includes(session.recorder.state)) return;
      if ([...this.voiceMemos.values()].some(s => ['requesting', 'recording', 'stopping'].includes(s.recorder.state))) {
        new Notice('Stop the current voice memo before recording another.');
        return;
      }
      session?.recorder.dispose();
      const host = el.ownerDocument.defaultView;
      if (!host) return;
      session = { recorder: new VoiceRecorder(host), refresh };
      this.voiceMemos.set(card.id, session);
      const current = session;
      current.recorder.subscribe(() => {
        this.pruneVoiceMemos();
        if (this.voiceMemos.get(card.id) !== current) return;
        current.refresh?.();
        if (current.recorder.state === 'ready' && !current.saving && !current.saveError) {
          void this.saveVoiceMemo(card.id, current);
        }
      });
      void current.recorder.start();
    });
    this.appendResizeHandles(el);
  },

  saveVoiceMemo(this: FreeformRenderer, id: string, session: VoiceMemoSession): Promise<void> {
    if (session.saving) return session.saving;
    const result = session.recorder.result;
    if (!result || this.voiceMemos.get(id) !== session) return Promise.resolve();
    delete session.saveError;
    // Keep the finished Blob in the session until the vault write succeeds,
    // so a failed write can be retried without recording the idea again.
    session.saving = (async () => {
      try {
        const bytes = await result.blob.arrayBuffer();
        const live = findMemo(this.board.cards, id);
        if (!live || live.source.path || this.voiceMemos.get(id) !== session || !canPersist(this)) return;
        const filename = `voice-memo-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}.${result.extension}`;
        const path = await saveNewAsset(this.app, bytes, filename, 'Audio', this.assetRoot);
        const current = findMemo(this.board.cards, id);
        if (current && !current.source.path && this.voiceMemos.get(id) === session && canPersist(this)) {
          this.pushUndo();
          current.durationSeconds = session.recorder.elapsedSeconds;
          current.source = { type: 'vault', path };
          this.voiceMemos.delete(id);
          session.recorder.dispose();
          session.refresh?.();
          this.scheduleSave();
          await this.saveNow();
        } else {
          new Notice(`Voice memo saved to ${path}.`);
        }
      } catch (error) {
        console.error('Visual Notes: could not save voice memo', error);
        session.saveError = 'Could not save the recording. Free up space or check vault access, then retry.';
      } finally {
        delete session.saving;
        session.refresh?.();
      }
    })();
    session.refresh?.();
    return session.saving;
  },

  pruneVoiceMemos(this: FreeformRenderer): void {
    for (const [id, session] of this.voiceMemos) {
      const card = findMemo(this.board.cards, id);
      if (!card || card.source.path || !canPersist(this)) {
        this.voiceMemos.delete(id);
        session.recorder.dispose();
      }
    }
  },

  hasUnsavedVoiceMemos(this: FreeformRenderer, cards: Card[]): boolean {
    return [...this.voiceMemos].some(([id, session]) => !!findMemo(cards, id)
      && (session.recorder.result !== null || ['requesting', 'recording', 'stopping'].includes(session.recorder.state)));
  },

  async finishVoiceMemos(this: FreeformRenderer): Promise<void> {
    this.voiceMemoClosing = true;
    for (const [id, session] of this.voiceMemos) {
      if (session.recorder.state === 'recording' || session.recorder.state === 'stopping') {
        await session.recorder.stop();
      }
      if (session.recorder.result) await this.saveVoiceMemo(id, session);
      if (session.saveError) new Notice('The voice memo could not be saved before the board closed.', 10000);
      session.recorder.dispose();
    }
    this.voiceMemos.clear();
  },
};

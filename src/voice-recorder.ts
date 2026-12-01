export type VoiceRecorderState = 'idle' | 'requesting' | 'recording' | 'stopping' | 'ready' | 'error' | 'disposed';

/** APIs come from the card's window, including when it lives in a popout. */
export type VoiceRecorderHost = Pick<Window, 'navigator' | 'setInterval' | 'clearInterval'> & {
  MediaRecorder?: typeof MediaRecorder;
  Blob: typeof Blob;
};

export interface VoiceRecording {
  blob: Blob;
  extension: string;
}

const MIME_CANDIDATES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'];

function recordingExtension(mime: string): string | undefined {
  switch (mime.split(';')[0].trim().toLowerCase()) {
    case 'audio/webm': case 'video/webm': return 'webm';
    case 'audio/mp4': return 'm4a';
    case 'video/mp4': return 'mp4';
    case 'audio/ogg': case 'application/ogg': return 'ogg';
    case 'audio/wav': case 'audio/wave': case 'audio/x-wav': return 'wav';
    case 'audio/mpeg': return 'mp3';
    case 'audio/aac': return 'aac';
    case 'audio/flac': return 'flac';
    default: return undefined;
  }
}

function microphoneError(error: unknown): string {
  const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : '';
  switch (name) {
    case 'NotAllowedError': case 'SecurityError':
      return 'Microphone access was denied. Allow microphone access for Obsidian, then try again.';
    case 'NotFoundError':
      return 'No microphone was found. Connect a microphone, then try again.';
    case 'NotReadableError': case 'AbortError':
      return 'The microphone could not be opened. Check whether another app is using it, then try again.';
    default:
      return 'Recording could not start. Check your microphone and try again.';
  }
}

/** Owns a single take. Completed bytes stay available until explicitly disposed. */
export class VoiceRecorder {
  private currentState: VoiceRecorderState = 'idle';
  private currentError: string | null = null;
  private recording: VoiceRecording | null = null;
  private listeners = new Set<() => void>();
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private generation = 0;
  private timer: number | null = null;
  private startedAt = 0;
  private elapsed = 0;
  private stopPromise: Promise<void> = Promise.resolve();
  private resolveStop: (() => void) | null = null;
  private trackEnded: (() => void) | null = null;

  constructor(private readonly host: VoiceRecorderHost) {}

  get state(): VoiceRecorderState { return this.currentState; }
  get error(): string | null { return this.currentError; }
  get result(): VoiceRecording | null { return this.recording; }
  get elapsedSeconds(): number {
    return this.currentState === 'recording' ? Math.max(0, (Date.now() - this.startedAt) / 1000) : this.elapsed;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async start(): Promise<void> {
    if (this.currentState !== 'idle' && this.currentState !== 'error') return;
    const Recorder = this.host.MediaRecorder;
    if (!Recorder || !this.host.navigator.mediaDevices?.getUserMedia) {
      this.currentError = 'Audio recording is not available on this device. You can still add an existing audio file.';
      this.setState('error');
      return;
    }
    const generation = ++this.generation;
    this.currentError = null;
    this.recording = null;
    this.chunks = [];
    this.elapsed = 0;
    this.setState('requesting');
    if (generation !== this.generation) return;
    try {
      const stream = await this.host.navigator.mediaDevices.getUserMedia({ audio: true });
      // Permission prompts can outlive a card, its board, or an explicit cancel.
      if (generation !== this.generation) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.stream = stream;
      const mimeType = typeof Recorder.isTypeSupported === 'function'
        ? MIME_CANDIDATES.find(mime => Recorder.isTypeSupported(mime)) : undefined;
      const recorder = this.recorder = mimeType ? new Recorder(stream, { mimeType }) : new Recorder(stream);
      this.stopPromise = new Promise(resolve => { this.resolveStop = resolve; });
      recorder.ondataavailable = event => {
        if (generation === this.generation && event.data.size > 0) this.chunks.push(event.data);
      };
      recorder.onstop = () => {
        if (generation === this.generation) this.finish(recorder);
      };
      recorder.onerror = () => {
        if (generation !== this.generation) return;
        this.currentError = 'Recording was interrupted. Any captured audio has been kept.';
        this.elapsed = this.elapsedSeconds;
        this.setState('stopping');
        this.releaseMicrophone();
        // MediaRecorder delivers its final data and stop events after an error.
        // Keep those listeners attached so a partial take can still be saved.
        if (recorder.state !== 'inactive') {
          try { recorder.stop(); } catch { this.finish(recorder); }
        }
      };
      this.trackEnded = () => { void this.stop(); };
      for (const track of stream.getTracks()) track.addEventListener('ended', this.trackEnded);
      recorder.start(1000);
      this.startedAt = Date.now();
      this.timer = this.host.setInterval(() => this.emit(), 1000);
      this.setState('recording');
    } catch (error) {
      if (generation !== this.generation) return;
      this.releaseMicrophone();
      this.detachRecorder();
      this.resolveStopped();
      this.currentError = microphoneError(error);
      this.setState('error');
    }
  }

  stop(): Promise<void> {
    if (this.currentState === 'requesting') {
      ++this.generation;
      this.setState('idle');
      return Promise.resolve();
    }
    if (this.currentState === 'stopping') return this.stopPromise;
    if (this.currentState !== 'recording' || !this.recorder) return Promise.resolve();
    const recorder = this.recorder;
    this.elapsed = this.elapsedSeconds;
    this.setState('stopping');
    try {
      if (recorder.state !== 'inactive') recorder.stop();
      // An already-inactive recorder has queued its final data and stop events.
    } catch {
      this.currentError = 'Recording stopped unexpectedly. Any captured audio has been kept.';
      this.finish(recorder);
    } finally {
      this.releaseMicrophone();
    }
    return this.stopPromise;
  }

  dispose(): void {
    if (this.currentState === 'disposed') return;
    ++this.generation;
    this.elapsed = this.elapsedSeconds;
    const recorder = this.recorder;
    this.detachRecorder();
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch { /* The device may already have disconnected. */ }
    }
    this.releaseMicrophone();
    this.chunks = [];
    this.recording = null;
    this.resolveStopped();
    this.setState('disposed');
    this.listeners.clear();
  }

  private finish(recorder: MediaRecorder): void {
    this.elapsed = this.elapsedSeconds;
    this.releaseMicrophone();
    const mime = this.chunks.find(chunk => chunk.type)?.type || recorder.mimeType;
    const extension = recordingExtension(mime);
    const blob = new this.host.Blob(this.chunks, { type: mime });
    this.chunks = [];
    this.detachRecorder();
    if (!blob.size) {
      this.currentError = 'No audio was captured. Try recording again.';
      this.setState('error');
    } else if (!extension) {
      this.currentError = 'This device produced an unsupported audio format. Try adding an audio file instead.';
      this.setState('error');
    } else {
      this.recording = { blob, extension };
      this.setState('ready');
    }
    this.resolveStopped();
  }

  private releaseMicrophone(): void {
    if (this.timer !== null) this.host.clearInterval(this.timer);
    this.timer = null;
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        if (this.trackEnded) track.removeEventListener('ended', this.trackEnded);
        track.stop();
      }
    }
    this.stream = null;
    this.trackEnded = null;
  }

  private detachRecorder(): void {
    if (this.recorder) {
      this.recorder.ondataavailable = null;
      this.recorder.onstop = null;
      this.recorder.onerror = null;
    }
    this.recorder = null;
  }

  private resolveStopped(): void {
    this.resolveStop?.();
    this.resolveStop = null;
  }

  private setState(state: VoiceRecorderState): void {
    this.currentState = state;
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

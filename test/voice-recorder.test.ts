// @vitest-environment jsdom
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceRecorder, type VoiceRecorderHost } from '../src/voice-recorder';

const BlobImpl = NodeBlob as unknown as typeof Blob;

class FakeTrack extends EventTarget {
  stop = vi.fn();
}

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static supported = ['audio/webm;codecs=opus'];
  static defaultMime = 'audio/webm;codecs=opus';
  static failConstructor = false;
  static failStart = false;
  static isTypeSupported = (mime: string) => FakeRecorder.supported.includes(mime);
  state = 'inactive';
  mimeType: string;
  ondataavailable: ((event: BlobEvent) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  finalBytes = 'final';
  autoFinish = true;
  constructor(_stream: MediaStream, readonly options?: MediaRecorderOptions) {
    if (FakeRecorder.failConstructor) throw new Error('Constructor failed');
    this.mimeType = options?.mimeType ?? FakeRecorder.defaultMime;
    FakeRecorder.instances.push(this);
  }
  start = vi.fn(() => {
    if (FakeRecorder.failStart) throw new Error('Start failed');
    this.state = 'recording';
  });
  stop = vi.fn(() => {
    this.state = 'inactive';
    if (this.autoFinish) Promise.resolve().then(() => this.finish());
  });
  data(bytes: string, mime = this.mimeType) {
    this.ondataavailable?.({ data: new BlobImpl([bytes], { type: mime }) } as BlobEvent);
  }
  finish() {
    this.data(this.finalBytes);
    this.onstop?.();
  }
}

const live: VoiceRecorder[] = [];

function setup(getUserMedia = vi.fn()) {
  const tracks = [new FakeTrack(), new FakeTrack()];
  const stream = { getTracks: () => tracks } as unknown as MediaStream;
  if (getUserMedia.getMockImplementation() === undefined) getUserMedia.mockResolvedValue(stream);
  const host: VoiceRecorderHost = {
    navigator: { mediaDevices: { getUserMedia } } as unknown as Navigator,
    MediaRecorder: FakeRecorder as unknown as typeof MediaRecorder,
    Blob: BlobImpl,
    setInterval: window.setInterval.bind(window),
    clearInterval: window.clearInterval.bind(window),
  };
  const recorder = new VoiceRecorder(host);
  live.push(recorder);
  return { recorder, getUserMedia, tracks, stream, host };
}

function readySetup() {
  const request = vi.fn();
  return setup(request);
}

beforeEach(() => {
  FakeRecorder.instances = [];
  FakeRecorder.supported = ['audio/webm;codecs=opus'];
  FakeRecorder.defaultMime = 'audio/webm;codecs=opus';
  FakeRecorder.failConstructor = false;
  FakeRecorder.failStart = false;
});

afterEach(() => {
  for (const recorder of live.splice(0)) recorder.dispose();
  vi.useRealTimers();
});

describe('VoiceRecorder', () => {
  it('requests only audio and includes the last chunk before resolving stop', async () => {
    const { recorder, tracks, getUserMedia } = readySetup();
    await recorder.start();
    const media = FakeRecorder.instances[0];
    media.data('first-');
    const stopped = recorder.stop();
    expect(recorder.state).toBe('stopping');
    expect(recorder.result).toBeNull();
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
    await stopped;
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(media.start).toHaveBeenCalledWith(1000);
    expect(recorder.state).toBe('ready');
    expect(recorder.result?.extension).toBe('webm');
    expect(await recorder.result?.blob.text()).toBe('first-final');
    expect(media.ondataavailable).toBeNull();
    const take = recorder.result;
    await recorder.start();
    expect(recorder.result).toBe(take); // A retry-save UI cannot accidentally lose the take.
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it('releases a microphone granted after the recorder is disposed', async () => {
    let grant!: (stream: MediaStream) => void;
    const { recorder, tracks, stream } = setup(vi.fn().mockReturnValue(new Promise(resolve => { grant = resolve; })));
    const starting = recorder.start();
    expect(recorder.state).toBe('requesting');
    recorder.dispose();
    grant(stream);
    await starting;
    expect(recorder.state).toBe('disposed');
    expect(FakeRecorder.instances).toHaveLength(0);
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
  });

  it('cancels a permission request without blocking and ignores a late grant', async () => {
    let grant!: (stream: MediaStream) => void;
    const { recorder, tracks, stream } = setup(vi.fn().mockReturnValue(new Promise(resolve => { grant = resolve; })));
    const starting = recorder.start();
    await recorder.stop();
    expect(recorder.state).toBe('idle');
    grant(stream);
    await starting;
    expect(FakeRecorder.instances).toHaveLength(0);
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
  });

  it('does not issue duplicate permission requests from rapid clicks', async () => {
    let grant!: (stream: MediaStream) => void;
    const { recorder, stream, getUserMedia } = setup(vi.fn().mockReturnValue(new Promise(resolve => { grant = resolve; })));
    const first = recorder.start();
    await recorder.start();
    expect(getUserMedia).toHaveBeenCalledOnce();
    grant(stream);
    await first;
    expect(FakeRecorder.instances).toHaveLength(1);
  });

  it('does not request the microphone when a subscriber cancels immediately', async () => {
    const { recorder, getUserMedia } = readySetup();
    recorder.subscribe(() => {
      if (recorder.state === 'requesting') recorder.dispose();
    });
    await recorder.start();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(recorder.state).toBe('disposed');
  });

  it('does not leak a timer if the board closes as permission is granted', async () => {
    vi.useFakeTimers();
    const { recorder, tracks } = readySetup();
    recorder.subscribe(() => {
      if (recorder.state === 'recording') recorder.dispose();
    });
    await recorder.start();
    expect(recorder.state).toBe('disposed');
    expect(vi.getTimerCount()).toBe(0);
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
  });

  it.each([
    ['NotAllowedError', 'denied'],
    ['NotFoundError', 'No microphone'],
    ['NotReadableError', 'could not be opened'],
  ])('explains %s and allows another attempt', async (name, text) => {
    const request = vi.fn().mockRejectedValue({ name });
    const { recorder, stream } = setup(request);
    await recorder.start();
    expect(recorder.state).toBe('error');
    expect(recorder.error).toContain(text);
    request.mockResolvedValue(stream);
    await recorder.start();
    expect(recorder.state).toBe('recording');
    expect(recorder.error).toBeNull();
  });

  it('reports unsupported devices before asking for microphone permission', async () => {
    const { recorder, host, getUserMedia } = readySetup();
    delete host.MediaRecorder;
    await recorder.start();
    expect(recorder.state).toBe('error');
    expect(recorder.error).toContain('not available');
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it.each(['constructor', 'start'])('cleans up after a MediaRecorder %s failure', async failure => {
    const { recorder, tracks } = readySetup();
    if (failure === 'constructor') FakeRecorder.failConstructor = true;
    else FakeRecorder.failStart = true;
    await recorder.start();
    expect(recorder.state).toBe('error');
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
    recorder.dispose();
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
  });

  it('uses supported MP4 recording and the matching audio extension', async () => {
    FakeRecorder.supported = ['audio/mp4'];
    const { recorder } = readySetup();
    await recorder.start();
    expect(FakeRecorder.instances[0].options?.mimeType).toBe('audio/mp4');
    await recorder.stop();
    expect(recorder.result?.extension).toBe('m4a');
    expect(recorder.result?.blob.type).toBe('audio/mp4');
  });

  it('uses actual output MIME instead of relabeling the requested format', async () => {
    const { recorder } = readySetup();
    await recorder.start();
    FakeRecorder.instances[0].mimeType = 'audio/ogg;codecs=opus';
    await recorder.stop();
    expect(recorder.result?.extension).toBe('ogg');
    expect(recorder.result?.blob.type).toBe('audio/ogg;codecs=opus');
  });

  it('lets the browser pick a format if no preferred format is supported', async () => {
    FakeRecorder.supported = [];
    FakeRecorder.defaultMime = 'audio/wav';
    const { recorder } = readySetup();
    await recorder.start();
    expect(FakeRecorder.instances[0].options).toBeUndefined();
    await recorder.stop();
    expect(recorder.result?.extension).toBe('wav');
  });

  it('does not give unknown bytes an invented audio extension', async () => {
    FakeRecorder.supported = [];
    FakeRecorder.defaultMime = 'audio/unknown';
    const { recorder } = readySetup();
    await recorder.start();
    await recorder.stop();
    expect(recorder.state).toBe('error');
    expect(recorder.result).toBeNull();
    expect(recorder.error).toContain('unsupported audio format');
  });

  it('reports an empty recording and releases all tracks', async () => {
    const { recorder, tracks } = readySetup();
    await recorder.start();
    FakeRecorder.instances[0].finalBytes = '';
    await recorder.stop();
    expect(recorder.state).toBe('error');
    expect(recorder.error).toContain('No audio');
    expect(recorder.result).toBeNull();
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
  });

  it('finalizes audio when a microphone disconnects', async () => {
    const { recorder, tracks } = readySetup();
    await recorder.start();
    tracks[0].dispatchEvent(new Event('ended'));
    await recorder.stop();
    expect(recorder.state).toBe('ready');
    expect(await recorder.result?.blob.text()).toBe('final');
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
  });

  it('keeps partial audio on a device error and waits for its final data', async () => {
    const { recorder, tracks } = readySetup();
    await recorder.start();
    const media = FakeRecorder.instances[0];
    media.data('partial-');
    media.state = 'inactive';
    media.onerror?.();
    const stopping = recorder.stop();
    expect(recorder.state).toBe('stopping');
    expect(recorder.error).toContain('interrupted');
    for (const track of tracks) expect(track.stop).toHaveBeenCalledOnce();
    media.finish();
    await stopping;
    expect(recorder.state).toBe('ready');
    expect(await recorder.result?.blob.text()).toBe('partial-final');
  });

  it('resolves an outstanding stop on disposal and ignores queued data', async () => {
    const { recorder } = readySetup();
    await recorder.start();
    const media = FakeRecorder.instances[0];
    media.autoFinish = false;
    const stopping = recorder.stop();
    const lateData = media.ondataavailable;
    const lateStop = media.onstop;
    recorder.dispose();
    await stopping;
    lateData?.({ data: new BlobImpl(['late'], { type: 'audio/webm' }) } as BlobEvent);
    lateStop?.();
    expect(recorder.state).toBe('disposed');
    expect(recorder.result).toBeNull();
  });

  it('updates elapsed time while recording and stops the owning-window timer', async () => {
    vi.useFakeTimers();
    const { recorder, host } = readySetup();
    const clear = vi.spyOn(host, 'clearInterval');
    const changed = vi.fn();
    const unsubscribe = recorder.subscribe(changed);
    await recorder.start();
    vi.advanceTimersByTime(2500);
    expect(recorder.elapsedSeconds).toBe(2.5);
    expect(changed).toHaveBeenCalledTimes(4); // Request, start, two timer ticks.
    await recorder.stop();
    expect(clear).toHaveBeenCalledOnce();
    unsubscribe();
    changed.mockClear();
    vi.advanceTimersByTime(5000);
    expect(recorder.elapsedSeconds).toBe(2.5);
    expect(changed).not.toHaveBeenCalled();
  });
});

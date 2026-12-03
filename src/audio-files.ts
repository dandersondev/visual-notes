export const AUDIO_EXTS = ['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'opus'];

export function isVoiceMemoFilename(name: string): boolean {
  // Match the recorder's timestamp and UUID, including a possible suffix
  // from older versions that moved the file on drop.
  return /^voice-memo-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?:-\d+)?\.(?:webm|mp4)$/i.test(name);
}

export function isAudioFilePath(path: string): boolean {
  const name = path.split('/').pop() ?? '';
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return AUDIO_EXTS.includes(ext)
    || (/(?:^|\/)_assets\/Audio\//i.test(path) && (ext === 'webm' || ext === 'mp4'))
    || isVoiceMemoFilename(name);
}

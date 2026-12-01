import { convertWavBlobToMp3 } from './voicevoxApi';

export type TranscribeFormat = 'plain' | 'lines' | 'timestamps' | 'srt';

export interface TranscribeOptions {
  format: TranscribeFormat;
  diarize: boolean;
}

export interface TranscribeResult {
  text: string;
  mimeType: 'audio/wav' | 'audio/mp3';
  bytes: number;
  compressedFromWav: boolean;
}

const MAX_UPLOAD_BYTES = 19.5 * 1024 * 1024;
const AUTO_COMPRESS_WAV_THRESHOLD_BYTES = 15 * 1024 * 1024;

export function detectSelectedAudioKind(file: File): 'wav' | 'mp3' | null {
  const lowerName = file.name.toLowerCase();
  const lowerType = file.type.toLowerCase();

  if (
    lowerName.endsWith('.wav') ||
    lowerType === 'audio/wav' ||
    lowerType === 'audio/x-wav' ||
    lowerType === 'audio/wave'
  ) {
    return 'wav';
  }
  if (
    lowerName.endsWith('.mp3') ||
    lowerType === 'audio/mpeg' ||
    lowerType === 'audio/mp3'
  ) {
    return 'mp3';
  }
  return null;
}

export async function transcribeAudioFile(
  file: File,
  options: TranscribeOptions,
  onPhaseChange?: (phase: 'compressing' | 'transcribing') => void,
  signal?: AbortSignal
): Promise<TranscribeResult> {
  const kind = detectSelectedAudioKind(file);
  if (!kind) {
    throw new Error('WAV（.wav）または MP3（.mp3）形式の音声ファイルを選択してください。');
  }

  let uploadBlob: Blob = file;
  let contentType: 'audio/wav' | 'audio/mp3' =
    kind === 'wav' ? 'audio/wav' : 'audio/mp3';
  let compressedFromWav = false;

  // Large uncompressed WAV files are automatically encoded to compact MP3 in-browser
  if (kind === 'wav' && file.size > AUTO_COMPRESS_WAV_THRESHOLD_BYTES) {
    onPhaseChange?.('compressing');
    if (signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    uploadBlob = await convertWavBlobToMp3(file, 128);
    contentType = 'audio/mp3';
    compressedFromWav = true;
  }

  if (uploadBlob.size > MAX_UPLOAD_BYTES) {
    throw new Error(
      '音声ファイルが上限（約20MB）を超えています。ファイルを短く分割するか、ビットレートを下げた MP3 ファイルでお試しください。'
    );
  }

  onPhaseChange?.('transcribing');

  const params = new URLSearchParams({
    format: options.format,
    diarize: options.diarize ? 'true' : 'false',
  });

  const res = await fetch(`/api/transcribe?${params.toString()}`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
    },
    body: uploadBlob,
    signal,
  });

  let data: { text?: string; mimeType?: 'audio/wav' | 'audio/mp3'; bytes?: number; error?: string };
  try {
    data = await res.json();
  } catch {
    throw new Error(`文字起こしサーバーから不正な応答がありました (HTTP ${res.status})。`);
  }

  if (!res.ok) {
    throw new Error(data.error || `文字起こしに失敗しました (HTTP ${res.status})。`);
  }

  return {
    text: typeof data.text === 'string' ? data.text : '',
    mimeType: data.mimeType ?? contentType,
    bytes: data.bytes ?? uploadBlob.size,
    compressedFromWav,
  };
}

import { convertWavBlobToMp3 } from './voicevoxApi';

export type TranscribeFormat = 'plain' | 'lines' | 'timestamps' | 'srt';
export type TranscribeEngine = 'whisper' | 'gemini';
export type WhisperModel =
  | 'tiny'
  | 'base'
  | 'small'
  | 'medium'
  | 'large-v3'
  | 'turbo';
export type WhisperLanguage = 'ja' | 'en' | 'auto';

export interface TranscribeOptions {
  engine: TranscribeEngine;
  format: TranscribeFormat;
  diarize?: boolean;
  whisperModel?: WhisperModel;
  language?: WhisperLanguage;
}

export interface TranscribeResult {
  text: string;
  mimeType: 'audio/wav' | 'audio/mp3';
  bytes: number;
  compressedFromWav: boolean;
}

export interface TranscriptionEnginesStatus {
  whisperAvailable: boolean;
  whisperCommand: string | null;
  geminiConfigured: boolean;
}

const GEMINI_MAX_UPLOAD_BYTES = 19.5 * 1024 * 1024;
const GEMINI_AUTO_COMPRESS_WAV_THRESHOLD_BYTES = 15 * 1024 * 1024;
const WHISPER_MAX_UPLOAD_BYTES = 99 * 1024 * 1024;

export async function fetchTranscriptionEngines(
  refresh = false,
  signal?: AbortSignal
): Promise<TranscriptionEnginesStatus> {
  const url = refresh
    ? '/api/transcribe/engines?refresh=true'
    : '/api/transcribe/engines';
  const res = await fetch(url, { cache: 'no-store', signal });
  if (!res.ok) {
    return {
      whisperAvailable: false,
      whisperCommand: null,
      geminiConfigured: false,
    };
  }
  const data = (await res.json()) as Partial<TranscriptionEnginesStatus>;
  return {
    whisperAvailable: Boolean(data.whisperAvailable),
    whisperCommand:
      typeof data.whisperCommand === 'string' ? data.whisperCommand : null,
    geminiConfigured: Boolean(data.geminiConfigured),
  };
}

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

  if (options.engine === 'gemini') {
    // Large uncompressed WAV files are automatically encoded to compact MP3 in-browser for Gemini API
    if (kind === 'wav' && file.size > GEMINI_AUTO_COMPRESS_WAV_THRESHOLD_BYTES) {
      onPhaseChange?.('compressing');
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      uploadBlob = await convertWavBlobToMp3(file, 128);
      contentType = 'audio/mp3';
      compressedFromWav = true;
    }

    if (uploadBlob.size > GEMINI_MAX_UPLOAD_BYTES) {
      throw new Error(
        '音声ファイルが上限（約20MB）を超えています。ファイルを短く分割するか、ビットレートを下げた MP3 ファイルでお試しください。'
      );
    }
  } else if (uploadBlob.size > WHISPER_MAX_UPLOAD_BYTES) {
    throw new Error(
      '音声ファイルが上限（約100MB）を超えています。MP3 形式へ変換するか、ファイルを分割してお試しください。'
    );
  }

  onPhaseChange?.('transcribing');

  const params = new URLSearchParams({
    engine: options.engine,
    format: options.format,
  });

  if (options.engine === 'whisper') {
    params.set('whisperModel', options.whisperModel ?? 'small');
    params.set('language', options.language ?? 'ja');
  } else {
    params.set('diarize', options.diarize ? 'true' : 'false');
  }

  const res = await fetch(`/api/transcribe?${params.toString()}`, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
    },
    body: uploadBlob,
    signal,
  });

  let data: {
    text?: string;
    mimeType?: 'audio/wav' | 'audio/mp3';
    bytes?: number;
    error?: string;
  };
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

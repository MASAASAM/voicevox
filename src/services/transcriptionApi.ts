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
export type WhisperDevice = 'auto' | 'cpu' | 'cuda';

export interface TranscribeOptions {
  engine: TranscribeEngine;
  format: TranscribeFormat;
  diarize?: boolean;
  whisperModel?: WhisperModel;
  language?: WhisperLanguage;
  whisperDevice?: WhisperDevice;
}

export interface TranscribeProgressUpdate {
  percent: number;
  stage: string;
  detail?: string;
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

function uploadBlobWithProgress(
  url: string,
  blob: Blob,
  contentType: string,
  onUploadRatio: (ratio: number) => void,
  signal?: AbortSignal
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Content-Type', contentType);

    const onAbort = () => {
      xhr.abort();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onUploadRatio(Math.min(1, ev.loaded / ev.total));
      }
    };

    xhr.onload = () => {
      cleanup();
      onUploadRatio(1);
      resolve({ status: xhr.status, text: xhr.responseText });
    };

    xhr.onerror = () => {
      cleanup();
      reject(new Error('音声データの送信中に通信エラーが発生しました。'));
    };

    xhr.send(blob);
  });
}

export interface TranscribeApiErrorDetails {
  stage?: string;
  command?: string;
  exitCode?: number | null;
  httpStatus?: number;
  stderr?: string;
  rawMessage?: string;
}

export class TranscribeApiError extends Error {
  readonly details: TranscribeApiErrorDetails | null;

  constructor(message: string, details?: TranscribeApiErrorDetails | null) {
    super(message);
    this.name = 'TranscribeApiError';
    this.details = details ?? null;
  }
}

interface TranscribeSseEvent {
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  percent: number;
  stage: string;
  detail?: string;
  error?: string;
  errorDetails?: TranscribeApiErrorDetails;
  result?: {
    text: string;
    mimeType: 'audio/wav' | 'audio/mp3';
    bytes: number;
    engine: 'whisper' | 'gemini';
  };
}

export async function transcribeAudioFile(
  file: File,
  options: TranscribeOptions,
  onProgress?: (update: TranscribeProgressUpdate) => void,
  signal?: AbortSignal
): Promise<TranscribeResult> {
  const kind = detectSelectedAudioKind(file);
  if (!kind) {
    throw new TranscribeApiError(
      'WAV（.wav）または MP3（.mp3）形式の音声ファイルを選択してください。',
      { stage: 'ファイル形式チェック' }
    );
  }

  let currentPercent = 0;
  const emitProgress = (percent: number, stage: string, detail?: string) => {
    currentPercent = Math.max(currentPercent, Math.min(100, Math.round(percent)));
    onProgress?.({ percent: currentPercent, stage, detail });
  };

  let uploadBlob: Blob = file;
  let contentType: 'audio/wav' | 'audio/mp3' =
    kind === 'wav' ? 'audio/wav' : 'audio/mp3';
  let compressedFromWav = false;

  const needsCompression =
    options.engine === 'gemini' &&
    kind === 'wav' &&
    file.size > GEMINI_AUTO_COMPRESS_WAV_THRESHOLD_BYTES;

  if (options.engine === 'gemini') {
    if (needsCompression) {
      emitProgress(1, '大容量 WAV を MP3 へ圧縮中...');
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      uploadBlob = await convertWavBlobToMp3(file, 128, (ratio) => {
        emitProgress(1 + ratio * 14, '大容量 WAV を MP3 へ圧縮中...');
      });
      contentType = 'audio/mp3';
      compressedFromWav = true;
    }

    if (uploadBlob.size > GEMINI_MAX_UPLOAD_BYTES) {
      throw new TranscribeApiError(
        '音声ファイルが上限（約20MB）を超えています。ファイルを短く分割するか、ビットレートを下げた MP3 ファイルでお試しください。',
        {
          stage: 'ファイルサイズ検証',
          rawMessage: `Upload size ${uploadBlob.size} bytes exceeds Gemini 20MB limit`,
        }
      );
    }
  } else if (uploadBlob.size > WHISPER_MAX_UPLOAD_BYTES) {
    throw new TranscribeApiError(
      '音声ファイルが上限（約100MB）を超えています。MP3 形式へ変換するか、ファイルを分割してお試しください。',
      {
        stage: 'ファイルサイズ検証',
        rawMessage: `Upload size ${uploadBlob.size} bytes exceeds Whisper 100MB limit`,
      }
    );
  }

  const params = new URLSearchParams({
    engine: options.engine,
    format: options.format,
  });

  if (options.engine === 'whisper') {
    params.set('whisperModel', options.whisperModel ?? 'small');
    params.set('language', options.language ?? 'ja');
    params.set('device', options.whisperDevice ?? 'auto');
  } else {
    params.set('diarize', options.diarize ? 'true' : 'false');
  }

  const uploadStartPct = needsCompression ? 15 : 0;
  const uploadSpanPct = needsCompression ? 10 : 12;
  emitProgress(uploadStartPct + 1, '音声ファイルを送信中...');

  const startRes = await uploadBlobWithProgress(
    `/api/transcribe/jobs?${params.toString()}`,
    uploadBlob,
    contentType,
    (ratio) => {
      emitProgress(
        uploadStartPct + ratio * uploadSpanPct,
        '音声ファイルを送信中...'
      );
    },
    signal
  );

  let startData: {
    jobId?: string;
    error?: string;
    errorDetails?: TranscribeApiErrorDetails;
  };
  try {
    startData = JSON.parse(startRes.text) as {
      jobId?: string;
      error?: string;
      errorDetails?: TranscribeApiErrorDetails;
    };
  } catch {
    throw new TranscribeApiError(
      `文字起こしサーバーから不正な応答がありました (HTTP ${startRes.status})。`,
      {
        stage: 'ジョブ開始',
        httpStatus: startRes.status,
        rawMessage: startRes.text.slice(0, 600),
      }
    );
  }

  if (startRes.status < 200 || startRes.status >= 300 || !startData.jobId) {
    throw new TranscribeApiError(
      startData.error || `文字起こしの開始に失敗しました (HTTP ${startRes.status})。`,
      startData.errorDetails ?? {
        stage: 'ジョブ開始',
        httpStatus: startRes.status,
      }
    );
  }

  const jobId = startData.jobId;
  const cancelServerJob = () => {
    void fetch(`/api/transcribe/jobs/${jobId}`, {
      method: 'DELETE',
      keepalive: true,
    }).catch(() => {});
  };

  if (signal?.aborted) {
    cancelServerJob();
    throw new DOMException('Aborted', 'AbortError');
  }
  signal?.addEventListener('abort', cancelServerJob, { once: true });

  try {
    const sseRes = await fetch(`/api/transcribe/jobs/${jobId}/events`, {
      cache: 'no-store',
      signal,
    });
    if (!sseRes.ok || !sseRes.body) {
      throw new TranscribeApiError(
        `進捗の取得に失敗しました (HTTP ${sseRes.status})。`,
        {
          stage: '進捗ストリーム接続',
          httpStatus: sseRes.status,
        }
      );
    }

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const serverStartPct = uploadStartPct + uploadSpanPct;
    const serverSpanPct = 100 - serverStartPct;

    let finalResult: TranscribeSseEvent['result'] | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const blocks = buffer.split('\n\n');
      buffer = blocks.pop() ?? '';

      for (const block of blocks) {
        const dataLines = block
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim());
        if (dataLines.length === 0) continue;

        let evt: TranscribeSseEvent;
        try {
          evt = JSON.parse(dataLines.join('\n')) as TranscribeSseEvent;
        } catch {
          continue;
        }

        const mappedPct =
          evt.status === 'completed'
            ? 100
            : serverStartPct + (evt.percent / 100) * serverSpanPct;
        emitProgress(mappedPct, evt.stage, evt.detail);

        if (evt.status === 'completed' && evt.result) {
          finalResult = evt.result;
          break;
        }
        if (evt.status === 'failed') {
          throw new TranscribeApiError(
            evt.error || '文字起こしに失敗しました。',
            evt.errorDetails ?? { stage: evt.stage }
          );
        }
        if (evt.status === 'cancelled') {
          throw new DOMException('Aborted', 'AbortError');
        }
      }

      if (finalResult) break;
    }

    if (!finalResult) {
      throw new TranscribeApiError('文字起こし処理の完了前に接続が終了しました。', {
        stage: '進捗ストリーム',
      });
    }

    return {
      text: typeof finalResult.text === 'string' ? finalResult.text : '',
      mimeType: finalResult.mimeType ?? contentType,
      bytes: finalResult.bytes ?? uploadBlob.size,
      compressedFromWav,
    };
  } finally {
    signal?.removeEventListener('abort', cancelServerJob);
  }
}

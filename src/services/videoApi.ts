import { consumeReconnectingSse } from './sseStream';

export type VideoResolutionPreset =
  | 'source'
  | '1280x720'
  | '1920x1080'
  | '1080x1920';

export type SubtitleAlignment = 'bottom' | 'middle' | 'top';

export type VideoCodecOption =
  | 'libx264'
  | 'libx265'
  | 'h264_nvenc'
  | 'h264_qsv'
  | 'hevc_qsv'
  | 'h264_amf'
  | 'h264_videotoolbox';

export type VideoPresetOption =
  | 'ultrafast'
  | 'superfast'
  | 'veryfast'
  | 'fast'
  | 'medium'
  | 'slow';

export type VideoFpsOption = 'auto' | '5' | '15' | '24' | '30' | '60';

export type AudioBitrateOption = '96k' | '128k' | '160k' | '192k' | '256k' | '320k';

export type VideoTuneOption = 'stillimage' | 'none' | 'animation' | 'film';

export type SubtitleFontOption =
  | 'auto'
  | 'Unifont-JP'
  | 'Yu Gothic'
  | 'Meiryo'
  | 'MS Gothic'
  | 'Hiragino Sans'
  | 'Noto Sans CJK JP';

export type LocalShellTarget = 'powershell' | 'cmd' | 'posix';

export interface FfmpegCapabilities {
  available: boolean;
  command: string;
  version: string | null;
  encoders: VideoCodecOption[];
  hasSubtitlesFilter: boolean;
  hasIntelQsvHevc?: boolean;
  recommendedCodec?: VideoCodecOption;
}

export interface VideoEncodingOptions {
  resolution: VideoResolutionPreset;
  fontSize: number;
  marginV: number;
  alignment: SubtitleAlignment;
  maxCharsPerLine?: number | null;
  fontName: SubtitleFontOption;
  outline: number;
  videoCodec: VideoCodecOption;
  preset: VideoPresetOption;
  crf: number;
  fps: VideoFpsOption;
  audioBitrate: AudioBitrateOption;
  tune: VideoTuneOption;
  faststart: boolean;
}

export interface CreateVideoParams extends VideoEncodingOptions {
  audioFile: File;
  imageFile: File;
  subtitleFile: File;
}

export interface ExecutedFfmpegStep {
  label: string;
  executable: string;
  args: string[];
  cwd: string;
  command: string;
}

export interface VideoProgressUpdate {
  percent: number;
  stage: string;
  detail?: string;
  executedCommand?: string | null;
  executedCommands?: ExecutedFfmpegStep[];
}

export interface CreateVideoResult {
  blob: Blob;
  durationSec: number | null;
  executedCommand: string | null;
  executedCommands: ExecutedFfmpegStep[];
  appliedMaxChars: number | null;
}

export const VIDEO_CODEC_OPTIONS: {
  id: VideoCodecOption;
  label: string;
  shortLabel: string;
}[] = [
  { id: 'libx264', label: 'H.264 / libx264（CPU・標準）', shortLabel: 'libx264' },
  { id: 'libx265', label: 'H.265 / libx265（CPU・高圧縮）', shortLabel: 'libx265' },
  { id: 'h264_nvenc', label: 'H.264 / NVENC（NVIDIA GPU）', shortLabel: 'h264_nvenc' },
  { id: 'h264_qsv', label: 'H.264 / QSV（Intel GPU）', shortLabel: 'h264_qsv' },
  { id: 'hevc_qsv', label: 'H.265 / QSV（Intel GPU・高圧縮）', shortLabel: 'hevc_qsv' },
  { id: 'h264_amf', label: 'H.264 / AMF（AMD GPU）', shortLabel: 'h264_amf' },
  {
    id: 'h264_videotoolbox',
    label: 'H.264 / VideoToolbox（macOS）',
    shortLabel: 'h264_videotoolbox',
  },
];

export const VIDEO_PRESET_OPTIONS: { id: VideoPresetOption; label: string }[] = [
  { id: 'ultrafast', label: 'ultrafast（最速）' },
  { id: 'superfast', label: 'superfast（超高速）' },
  { id: 'veryfast', label: 'veryfast（高速）' },
  { id: 'fast', label: 'fast（やや高速）' },
  { id: 'medium', label: 'medium（標準）' },
  { id: 'slow', label: 'slow（高圧縮・低速）' },
];

export const VIDEO_FPS_OPTIONS: { id: VideoFpsOption; label: string }[] = [
  { id: 'auto', label: '自動（静止画 5fps）' },
  { id: '5', label: '5 fps（軽量）' },
  { id: '15', label: '15 fps' },
  { id: '24', label: '24 fps' },
  { id: '30', label: '30 fps（標準）' },
  { id: '60', label: '60 fps' },
];

export const AUDIO_BITRATE_OPTIONS: { id: AudioBitrateOption; label: string }[] = [
  { id: '96k', label: '96 kbps（軽量）' },
  { id: '128k', label: '128 kbps' },
  { id: '160k', label: '160 kbps（標準）' },
  { id: '192k', label: '192 kbps' },
  { id: '256k', label: '256 kbps（高音質）' },
  { id: '320k', label: '320 kbps（最高音質）' },
];

export const VIDEO_TUNE_OPTIONS: { id: VideoTuneOption; label: string }[] = [
  { id: 'stillimage', label: 'stillimage（静止画向け）' },
  { id: 'none', label: '指定なし' },
  { id: 'animation', label: 'animation（アニメ・イラスト）' },
  { id: 'film', label: 'film（実写）' },
];

export const SUBTITLE_FONT_OPTIONS: { id: SubtitleFontOption; label: string }[] = [
  { id: 'auto', label: '自動（環境標準）' },
  { id: 'Yu Gothic', label: 'Yu Gothic（Windows）' },
  { id: 'Meiryo', label: 'Meiryo（Windows）' },
  { id: 'MS Gothic', label: 'MS Gothic（Windows）' },
  { id: 'Hiragino Sans', label: 'Hiragino Sans（macOS）' },
  { id: 'Noto Sans CJK JP', label: 'Noto Sans CJK JP' },
  { id: 'Unifont-JP', label: 'Unifont-JP（Linux）' },
];

export function detectVideoAudioKind(file: File): 'wav' | 'mp3' | null {
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  if (
    name.endsWith('.wav') ||
    type === 'audio/wav' ||
    type === 'audio/x-wav' ||
    type === 'audio/wave'
  ) {
    return 'wav';
  }
  if (
    name.endsWith('.mp3') ||
    type === 'audio/mpeg' ||
    type === 'audio/mp3'
  ) {
    return 'mp3';
  }
  return null;
}

export function detectVideoImageKind(file: File): 'jpeg' | 'png' | 'gif' | null {
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  if (name.endsWith('.jpg') || name.endsWith('.jpeg') || type === 'image/jpeg') {
    return 'jpeg';
  }
  if (name.endsWith('.png') || type === 'image/png') {
    return 'png';
  }
  if (name.endsWith('.gif') || type === 'image/gif') {
    return 'gif';
  }
  return null;
}

export function isSrtFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return name.endsWith('.srt');
}

export async function fetchFfmpegCapabilities(
  refresh = false
): Promise<FfmpegCapabilities> {
  const res = await fetch(
    `/api/video/ffmpeg-info${refresh ? '?refresh=true' : ''}`
  );
  if (!res.ok) {
    throw new Error('FFmpeg の検出状態の取得に失敗しました。');
  }
  return (await res.json()) as FfmpegCapabilities;
}

export interface VideoApiErrorDetails {
  stage?: string;
  command?: string;
  exitCode?: number | null;
  httpStatus?: number;
  stderr?: string;
  rawMessage?: string;
}

export class VideoApiError extends Error {
  readonly details: VideoApiErrorDetails | null;

  constructor(message: string, details?: VideoApiErrorDetails | null) {
    super(message);
    this.name = 'VideoApiError';
    this.details = details ?? null;
  }
}

function uploadFormDataWithProgress(
  url: string,
  formData: FormData,
  onUploadRatio: (ratio: number) => void,
  signal?: AbortSignal
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);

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
      reject(
        new VideoApiError('動画素材ファイルの送信中に通信エラーが発生しました。', {
          stage: 'ファイルアップロード',
          rawMessage: 'Network error during multipart upload to /api/video/jobs',
        })
      );
    };

    xhr.send(formData);
  });
}

interface VideoJobSseEvent {
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  percent: number;
  stage: string;
  detail?: string;
  error?: string;
  errorDetails?: VideoApiErrorDetails;
  durationSec?: number | null;
  executedCommand?: string | null;
  executedCommands?: ExecutedFfmpegStep[];
  appliedMaxChars?: number | null;
}

export async function createVideoWithFfmpeg(
  params: CreateVideoParams,
  onProgress?: (update: VideoProgressUpdate) => void,
  signal?: AbortSignal
): Promise<CreateVideoResult> {
  const formData = new FormData();
  formData.append('audio', params.audioFile);
  formData.append('image', params.imageFile);
  formData.append('subtitle', params.subtitleFile);
  formData.append('resolution', params.resolution);
  formData.append('fontSize', String(params.fontSize));
  formData.append('marginV', String(params.marginV));
  formData.append('alignment', params.alignment);
  formData.append('fontName', params.fontName);
  formData.append('outline', String(params.outline));
  formData.append('videoCodec', params.videoCodec);
  formData.append('preset', params.preset);
  formData.append('crf', String(params.crf));
  formData.append('fps', params.fps);
  formData.append('audioBitrate', params.audioBitrate);
  formData.append('tune', params.tune);
  formData.append('faststart', String(params.faststart));

  if (
    typeof params.maxCharsPerLine === 'number' &&
    Number.isFinite(params.maxCharsPerLine)
  ) {
    formData.append('maxCharsPerLine', String(params.maxCharsPerLine));
  }

  let currentPercent = 0;
  let lastExecutedCommand: string | null = null;
  let lastExecutedCommands: ExecutedFfmpegStep[] = [];
  const emitProgress = (
    percent: number,
    stage: string,
    detail?: string,
    executedCommand?: string | null,
    executedCommands?: ExecutedFfmpegStep[]
  ) => {
    currentPercent = Math.max(currentPercent, Math.min(100, Math.round(percent)));
    if (executedCommand) {
      lastExecutedCommand = executedCommand;
    }
    if (executedCommands && executedCommands.length > 0) {
      lastExecutedCommands = executedCommands;
    }
    onProgress?.({
      percent: currentPercent,
      stage,
      detail,
      executedCommand: lastExecutedCommand,
      executedCommands: lastExecutedCommands,
    });
  };

  emitProgress(1, '音声・画像・字幕ファイルを送信中...');

  const startRes = await uploadFormDataWithProgress(
    '/api/video/jobs',
    formData,
    (ratio) => {
      emitProgress(1 + ratio * 7, '音声・画像・字幕ファイルを送信中...');
    },
    signal
  );

  let startData: {
    jobId?: string;
    error?: string;
    errorDetails?: VideoApiErrorDetails;
  };
  try {
    startData = JSON.parse(startRes.text) as {
      jobId?: string;
      error?: string;
      errorDetails?: VideoApiErrorDetails;
    };
  } catch {
    throw new VideoApiError(
      `動画作成サーバーから不正な応答がありました (HTTP ${startRes.status})。`,
      {
        stage: 'ジョブ開始',
        httpStatus: startRes.status,
        rawMessage: startRes.text.slice(0, 600),
      }
    );
  }

  if (startRes.status < 200 || startRes.status >= 300 || !startData.jobId) {
    throw new VideoApiError(
      startData.error || `動画作成の開始に失敗しました (HTTP ${startRes.status})。`,
      startData.errorDetails ?? {
        stage: '入力検証・ジョブ開始',
        httpStatus: startRes.status,
      }
    );
  }

  const jobId = startData.jobId;
  const cancelServerJob = () => {
    void fetch(`/api/video/jobs/${jobId}`, {
      method: 'DELETE',
      keepalive: true,
    }).catch(() => {});
  };

  if (signal?.aborted) {
    cancelServerJob();
    throw new DOMException('Aborted', 'AbortError');
  }
  signal?.addEventListener('abort', cancelServerJob, { once: true });

  let lastStage = 'FFmpeg で動画をエンコード中...';

  try {
    let completedEvent: VideoJobSseEvent | null = null;

    await consumeReconnectingSse<VideoJobSseEvent>({
      url: `/api/video/jobs/${jobId}/events`,
      signal,
      onReconnecting: (attempt) => {
        emitProgress(
          currentPercent,
          lastStage,
          `進捗通信を再接続中...（${attempt}回目）`
        );
      },
      createError: (message, httpStatus) =>
        new VideoApiError(message, {
          stage: '進捗ストリーム接続',
          httpStatus,
        }),
      onEvent: (evt) => {
        lastStage = evt.stage || lastStage;
        if (evt.executedCommand) {
          lastExecutedCommand = evt.executedCommand;
        }
        if (evt.executedCommands && evt.executedCommands.length > 0) {
          lastExecutedCommands = evt.executedCommands;
        }
        if (evt.status === 'running') {
          emitProgress(
            Math.min(98, evt.percent),
            evt.stage,
            evt.detail,
            evt.executedCommand,
            evt.executedCommands
          );
          return false;
        }
        if (evt.status === 'completed') {
          emitProgress(
            99,
            'MP4 ファイルをダウンロード中...',
            undefined,
            evt.executedCommand,
            evt.executedCommands
          );
          completedEvent = evt;
          return true;
        }
        if (evt.status === 'failed') {
          const baseDetails = evt.errorDetails ?? { stage: evt.stage };
          const mergedDetails: VideoApiErrorDetails =
            !baseDetails.command && lastExecutedCommand
              ? { ...baseDetails, command: lastExecutedCommand }
              : baseDetails;
          throw new VideoApiError(
            evt.error || 'FFmpeg による動画作成に失敗しました。',
            mergedDetails
          );
        }
        if (evt.status === 'cancelled') {
          throw new DOMException('Aborted', 'AbortError');
        }
        return false;
      },
    });

    const resolvedCompleted = completedEvent as VideoJobSseEvent | null;
    if (!resolvedCompleted) {
      throw new VideoApiError('動画作成の完了通知を受け取れませんでした。', {
        stage: '進捗ストリーム',
      });
    }

    const resultRes = await fetch(`/api/video/jobs/${jobId}/result`, {
      cache: 'no-store',
      signal,
    });
    if (!resultRes.ok) {
      let errText = '';
      try {
        errText = await resultRes.text();
      } catch {
        // ignore
      }
      throw new VideoApiError(
        `完成した動画ファイルの取得に失敗しました (HTTP ${resultRes.status})。`,
        {
          stage: 'MP4 ダウンロード',
          httpStatus: resultRes.status,
          rawMessage: errText.slice(0, 600) || undefined,
        }
      );
    }

    const blob = await resultRes.blob();
    emitProgress(100, '動画の作成が完了しました');

    const durationHeader = resultRes.headers.get('X-Video-Duration');
    const parsedDuration = durationHeader ? Number.parseFloat(durationHeader) : NaN;
    const durationSec =
      Number.isFinite(parsedDuration) && parsedDuration > 0
        ? parsedDuration
        : (resolvedCompleted.durationSec ?? null);

    const maxCharsHeader = resultRes.headers.get('X-Video-Max-Chars');
    const parsedMaxChars = maxCharsHeader ? Number.parseInt(maxCharsHeader, 10) : NaN;
    const appliedMaxChars =
      Number.isFinite(parsedMaxChars) && parsedMaxChars > 0
        ? parsedMaxChars
        : (resolvedCompleted.appliedMaxChars ?? null);

    const executedCommand =
      resolvedCompleted.executedCommand ??
      lastExecutedCommand ??
      resultRes.headers.get('X-FFmpeg-Command') ??
      null;
    const executedCommands =
      resolvedCompleted.executedCommands && resolvedCompleted.executedCommands.length > 0
        ? resolvedCompleted.executedCommands
        : lastExecutedCommands;

    return { blob, durationSec, executedCommand, executedCommands, appliedMaxChars };
  } finally {
    signal?.removeEventListener('abort', cancelServerJob);
  }
}

// --- Client-side SRT wrapping & local FFmpeg command generator ---

const KINSOKU_HEAD_FORBIDDEN = new Set(
  '、。，．！？!?,.)）】」』》〉・ー〜～：；:;'.split('')
);
const PREFERRED_BREAK_AFTER = new Set(
  '、。，．！？!?・」』）】》〉：； '.split('')
);

function getCharDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  if ((code >= 0x20 && code <= 0x7e) || (code >= 0xff61 && code <= 0xff9f)) {
    return 0.55;
  }
  return 1.0;
}

function wrapSubtitleLineClient(line: string, maxUnits: number): string[] {
  const chars = Array.from(line);
  const totalWidth = chars.reduce((sum, ch) => sum + getCharDisplayWidth(ch), 0);
  if (totalWidth <= maxUnits) return [line];

  const result: string[] = [];
  let cursor = 0;

  while (cursor < chars.length) {
    while (cursor < chars.length && result.length > 0 && chars[cursor] === ' ') {
      cursor++;
    }
    if (cursor >= chars.length) break;

    let accWidth = 0;
    let end = cursor;
    while (end < chars.length) {
      const w = getCharDisplayWidth(chars[end]);
      if (accWidth + w > maxUnits && end > cursor) {
        break;
      }
      accWidth += w;
      end++;
    }

    if (end >= chars.length) {
      const tail = chars.slice(cursor).join('').trimEnd();
      if (tail) result.push(tail);
      break;
    }

    let breakAt = end;
    const minSearchIdx = Math.max(
      cursor + 1,
      end - Math.max(2, Math.floor((end - cursor) * 0.35))
    );
    for (let i = end - 1; i >= minSearchIdx; i--) {
      if (PREFERRED_BREAK_AFTER.has(chars[i])) {
        breakAt = i + 1;
        break;
      }
    }

    if (breakAt < chars.length && KINSOKU_HEAD_FORBIDDEN.has(chars[breakAt])) {
      if (breakAt - cursor > 1) {
        const lineWidth = chars
          .slice(cursor, breakAt)
          .reduce((s, c) => s + getCharDisplayWidth(c), 0);
        if (lineWidth + getCharDisplayWidth(chars[breakAt]) <= maxUnits + 0.6) {
          breakAt += 1;
        } else if (breakAt - cursor > 2) {
          breakAt -= 1;
        }
      }
    }

    const segment = chars.slice(cursor, breakAt).join('').trimEnd();
    if (segment) result.push(segment);
    cursor = breakAt;
  }

  return result.length > 0 ? result : [line];
}

export function computeAutoMaxCharsClient(
  targetWidth: number,
  targetHeight: number,
  fontSize: number
): number {
  const charWidthPx = Math.max(1, fontSize * (targetHeight / 288));
  const usableWidthPx = targetWidth * 0.86;
  return Math.max(4, Math.floor(usableWidthPx / charWidthPx));
}

export function wrapSrtClient(srtText: string, maxUnitsPerLine: number): string {
  const safeMax = Math.max(4, maxUnitsPerLine);
  const blocks = srtText.split(/\n{2,}/);
  return blocks
    .map((block) => {
      const lines = block.split('\n');
      const tcIdx = lines.findIndex((l) => l.includes('-->'));
      if (tcIdx === -1) return block;
      const header = lines.slice(0, tcIdx + 1);
      const body = lines
        .slice(tcIdx + 1)
        .flatMap((line) => (line.trim() ? wrapSubtitleLineClient(line, safeMax) : [line]));
      return [...header, ...body].join('\n');
    })
    .join('\n\n');
}

function escapeSubtitlesFilterFilename(filename: string): string {
  return filename
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');
}

function quoteShellArg(arg: string, shell: LocalShellTarget): string {
  if (/^[a-zA-Z0-9._/:+-]+$/.test(arg)) {
    return arg;
  }
  if (shell === 'posix') {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }
  // Windows PowerShell / CMD double-quoting
  return `"${arg.replace(/"/g, '\\"')}"`;
}

export interface LocalCommandBuildInput {
  options: VideoEncodingOptions;
  shell: LocalShellTarget;
  imageFilename: string;
  audioFilename: string;
  subtitleFilename: string;
  outputFilename: string;
  isGif: boolean;
  audioDurationSec: number | null;
}

export function buildLocalFfmpegCommand(input: LocalCommandBuildInput): string {
  const {
    options,
    shell,
    imageFilename,
    audioFilename,
    subtitleFilename,
    outputFilename,
    isGif,
    audioDurationSec,
  } = input;

  const assAlignment =
    options.alignment === 'top' ? 6 : options.alignment === 'middle' ? 10 : 2;
  const isVertical = options.resolution === '1080x1920';
  const marginLR = isVertical ? 12 : 20;

  const scalePart =
    options.resolution === 'source'
      ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1'
      : (() => {
          const [w, h] = options.resolution.split('x');
          return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`;
        })();

  const fontPart =
    options.fontName !== 'auto' ? `FontName=${options.fontName},` : '';
  const forceStyle = `${fontPart}FontSize=${options.fontSize},Alignment=${assAlignment},MarginV=${options.marginV},MarginL=${marginLR},MarginR=${marginLR},Outline=${options.outline},Shadow=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000`;

  const outputPixFmt =
    options.videoCodec === 'h264_qsv' || options.videoCodec === 'hevc_qsv'
      ? 'nv12'
      : 'yuv420p';
  const escapedSrt = escapeSubtitlesFilterFilename(subtitleFilename);
  const vfFilter = `${scalePart},subtitles=${escapedSrt}:force_style='${forceStyle}',format=${outputPixFmt}`;

  const args: string[] = ['-hide_banner'];
  if (isGif) {
    args.push('-stream_loop', '-1', '-i', imageFilename);
  } else {
    const staticFps = options.fps === 'auto' ? '5' : options.fps;
    args.push('-loop', '1', '-framerate', staticFps, '-i', imageFilename);
  }
  args.push('-i', audioFilename);
  args.push('-map', '0:v:0', '-map', '1:a:0');
  args.push('-vf', vfFilter);

  if (isGif && options.fps !== 'auto') {
    args.push('-r', options.fps);
  }

  // Video codec options
  args.push('-c:v', options.videoCodec);
  if (options.videoCodec === 'libx264') {
    args.push('-preset', options.preset, '-crf', String(options.crf));
    if (options.tune !== 'none' && !(options.tune === 'stillimage' && isGif)) {
      args.push('-tune', options.tune);
    }
  } else if (options.videoCodec === 'libx265') {
    args.push('-preset', options.preset, '-crf', String(options.crf), '-tag:v', 'hvc1');
    if (options.tune === 'animation') {
      args.push('-tune', 'animation');
    }
  } else if (options.videoCodec === 'h264_nvenc') {
    const nvencMap: Record<VideoPresetOption, string> = {
      ultrafast: 'p1',
      superfast: 'p2',
      veryfast: 'p3',
      fast: 'p4',
      medium: 'p5',
      slow: 'p6',
    };
    args.push('-preset', nvencMap[options.preset], '-rc', 'vbr', '-cq', String(options.crf), '-b:v', '0');
  } else if (options.videoCodec === 'h264_qsv' || options.videoCodec === 'hevc_qsv') {
    const qsvMap: Record<VideoPresetOption, string> = {
      ultrafast: 'veryfast',
      superfast: 'veryfast',
      veryfast: 'veryfast',
      fast: 'fast',
      medium: 'medium',
      slow: 'slow',
    };
    args.push('-preset', qsvMap[options.preset], '-global_quality', String(options.crf));
    if (options.videoCodec === 'hevc_qsv') {
      args.push('-tag:v', 'hvc1');
    }
  } else if (options.videoCodec === 'h264_amf') {
    const amfQuality =
      options.preset === 'ultrafast' ||
      options.preset === 'superfast' ||
      options.preset === 'veryfast'
        ? 'speed'
        : options.preset === 'slow'
          ? 'quality'
          : 'balanced';
    args.push('-quality', amfQuality, '-rc', 'cqp', '-qp_i', String(options.crf), '-qp_p', String(options.crf));
  } else if (options.videoCodec === 'h264_videotoolbox') {
    const vtQuality = Math.min(95, Math.max(30, Math.round(115 - options.crf * 2.1)));
    args.push('-q:v', String(vtQuality));
  }

  args.push('-pix_fmt', outputPixFmt, '-c:a', 'aac', '-b:a', options.audioBitrate);
  if (options.faststart) {
    args.push('-movflags', '+faststart');
  }
  if (audioDurationSec !== null && Number.isFinite(audioDurationSec) && audioDurationSec > 0) {
    args.push('-t', audioDurationSec.toFixed(3));
  }
  args.push('-shortest', '-y', outputFilename);

  return `ffmpeg ${args.map((a) => quoteShellArg(a, shell)).join(' ')}`;
}

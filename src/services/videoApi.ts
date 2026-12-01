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

export type AudioBitrateOption = '96k' | '128k' | '192k' | '256k' | '320k';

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

export interface CreateVideoResult {
  blob: Blob;
  durationSec: number | null;
  executedCommand: string | null;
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
  { id: '192k', label: '192 kbps（標準）' },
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

export async function createVideoWithFfmpeg(
  params: CreateVideoParams,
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

  const res = await fetch('/api/create-video', {
    method: 'POST',
    body: formData,
    signal,
  });

  if (!res.ok) {
    let errorMessage = `動画作成に失敗しました (HTTP ${res.status})。`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) {
        errorMessage = data.error;
      }
    } catch {
      // ignore JSON parse error
    }
    throw new Error(errorMessage);
  }

  const durationHeader = res.headers.get('X-Video-Duration');
  const parsedDuration = durationHeader ? Number.parseFloat(durationHeader) : NaN;
  const durationSec =
    Number.isFinite(parsedDuration) && parsedDuration > 0
      ? parsedDuration
      : null;

  const maxCharsHeader = res.headers.get('X-Video-Max-Chars');
  const parsedMaxChars = maxCharsHeader ? Number.parseInt(maxCharsHeader, 10) : NaN;
  const appliedMaxChars =
    Number.isFinite(parsedMaxChars) && parsedMaxChars > 0 ? parsedMaxChars : null;

  const executedCommand = res.headers.get('X-FFmpeg-Command');

  const blob = await res.blob();
  return { blob, durationSec, executedCommand, appliedMaxChars };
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

  const escapedSrt = escapeSubtitlesFilterFilename(subtitleFilename);
  const vfFilter = `${scalePart},subtitles=${escapedSrt}:force_style='${forceStyle}',format=yuv420p`;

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
  } else if (options.videoCodec === 'h264_qsv') {
    const qsvMap: Record<VideoPresetOption, string> = {
      ultrafast: 'veryfast',
      superfast: 'veryfast',
      veryfast: 'veryfast',
      fast: 'fast',
      medium: 'medium',
      slow: 'slow',
    };
    args.push('-preset', qsvMap[options.preset], '-global_quality', String(options.crf));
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

  args.push('-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', options.audioBitrate);
  if (options.faststart) {
    args.push('-movflags', '+faststart');
  }
  if (audioDurationSec !== null && Number.isFinite(audioDurationSec) && audioDurationSec > 0) {
    args.push('-t', audioDurationSec.toFixed(3));
  }
  args.push('-shortest', '-y', outputFilename);

  return `ffmpeg ${args.map((a) => quoteShellArg(a, shell)).join(' ')}`;
}

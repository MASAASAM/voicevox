import 'dotenv/config';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import multer from 'multer';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { createReadStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let cachedGeminiClient: GoogleGenAI | null = null;

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY が設定されていません。Settings > Secrets パネルで API キーを確認してください。'
    );
  }
  if (!cachedGeminiClient) {
    cachedGeminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
  }
  return cachedGeminiClient;
}

type TranscribeFormat = 'plain' | 'lines' | 'timestamps' | 'srt';

function detectAudioMimeType(buffer: Buffer, contentTypeHeader: string): 'audio/wav' | 'audio/mp3' | null {
  if (buffer.length < 4) return null;

  // Check RIFF....WAVE signature for WAV
  const isWavHeader =
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WAVE';
  if (isWavHeader) {
    return 'audio/wav';
  }

  // Check ID3 tag or MPEG audio frame sync (0xFF followed by 0xE0 mask) for MP3
  const hasId3 = buffer.subarray(0, 3).toString('ascii') === 'ID3';
  const hasMpegSync = buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
  if (hasId3 || hasMpegSync) {
    return 'audio/mp3';
  }

  // Scan first 4KB for MPEG sync in case of leading zero padding
  const scanLimit = Math.min(buffer.length - 1, 4096);
  for (let i = 0; i < scanLimit; i++) {
    if (buffer[i] === 0xff && (buffer[i + 1] & 0xe0) === 0xe0) {
      const normalizedHeader = contentTypeHeader.toLowerCase();
      if (normalizedHeader.includes('mpeg') || normalizedHeader.includes('mp3')) {
        return 'audio/mp3';
      }
      break;
    }
  }

  return null;
}

interface TimedSegment {
  startSeconds: number;
  endSeconds: number;
  speaker?: string;
  text: string;
}

function buildTimedTranscriptionPrompt(
  format: TranscribeFormat,
  diarize: boolean,
  audioDurationSec: number | null
): string {
  const lines: string[] = [
    'Transcribe the provided audio accurately into timed segments in its original spoken language.',
    'Each segment must have accurate startSeconds and endSeconds (in seconds, e.g. 0.0, 1.85) matching when the words are actually spoken in the audio.',
    'Do not translate, summarize, or invent words that are not spoken.',
  ];

  if (audioDurationSec !== null) {
    lines.push(
      `The total audio duration is ${audioDurationSec.toFixed(2)} seconds. Keep all startSeconds and endSeconds within 0 to ${audioDurationSec.toFixed(2)} seconds.`
    );
  }

  if (format === 'srt') {
    lines.push(
      'Split the transcript into concise, natural subtitle cues (roughly 1 sentence or short clause per segment) suitable for SRT subtitles.'
    );
  } else if (format === 'lines' || format === 'timestamps') {
    lines.push(
      'Split the transcript cleanly at each sentence or natural utterance boundary, adding natural punctuation.'
    );
  } else {
    lines.push('Group into natural spoken utterances with natural punctuation.');
  }

  if (diarize) {
    lines.push(
      'Identify distinct speakers and populate the "speaker" field consistently (e.g., "話者A", "話者B").'
    );
  } else {
    lines.push('Leave the "speaker" field empty.');
  }

  return lines.join('\n');
}

function formatSecondsToSrt(totalSeconds: number): string {
  const clampedMs = Math.max(0, Math.round(totalSeconds * 1000));
  const hours = Math.floor(clampedMs / 3600000);
  const minutes = Math.floor((clampedMs % 3600000) / 60000);
  const seconds = Math.floor((clampedMs % 60000) / 1000);
  const ms = clampedMs % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function formatSecondsToMmSs(totalSeconds: number): string {
  const clampedSec = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(clampedSec / 3600);
  const minutes = Math.floor((clampedSec % 3600) / 60);
  const seconds = clampedSec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function sanitizeTimedSegments(
  rawSegments: unknown,
  audioDurationSec: number | null
): TimedSegment[] {
  if (!Array.isArray(rawSegments)) return [];

  const cleaned: TimedSegment[] = [];
  for (const item of rawSegments) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === 'string' ? rec.text.trim() : '';
    if (!text) continue;

    const rawStart = Number(rec.startSeconds);
    const rawEnd = Number(rec.endSeconds);
    const speaker =
      typeof rec.speaker === 'string' && rec.speaker.trim()
        ? rec.speaker.trim()
        : undefined;

    cleaned.push({
      startSeconds: Number.isFinite(rawStart) && rawStart >= 0 ? rawStart : 0,
      endSeconds: Number.isFinite(rawEnd) && rawEnd >= 0 ? rawEnd : 0,
      speaker,
      text,
    });
  }

  if (cleaned.length === 0) return [];

  // Fallback if model returned all-zero timestamps: distribute proportionally by character length
  const hasAnyTiming = cleaned.some((seg) => seg.endSeconds > 0 || seg.startSeconds > 0);
  if (!hasAnyTiming) {
    const totalDur = audioDurationSec ?? cleaned.length * 2.5;
    const totalChars = cleaned.reduce((sum, s) => sum + Math.max(1, s.text.length), 0);
    let cursor = 0;
    return cleaned.map((seg, idx) => {
      const share = (Math.max(1, seg.text.length) / totalChars) * totalDur;
      const start = cursor;
      const end = idx === cleaned.length - 1 ? totalDur : Math.min(totalDur, cursor + share);
      cursor = end;
      return { ...seg, startSeconds: start, endSeconds: Math.max(start + 0.1, end) };
    });
  }

  // Sort by startSeconds and enforce monotonic, non-overlapping bounds
  cleaned.sort((a, b) => a.startSeconds - b.startSeconds);

  const normalized: TimedSegment[] = [];
  let prevEnd = 0;

  for (let i = 0; i < cleaned.length; i++) {
    const seg = cleaned[i];
    let start = Math.max(prevEnd, seg.startSeconds);
    if (audioDurationSec !== null && start > audioDurationSec) {
      start = Math.max(0, audioDurationSec - 0.1);
    }

    let end = seg.endSeconds;
    const nextStart = i + 1 < cleaned.length ? cleaned[i + 1].startSeconds : null;
    if (end <= start) {
      if (nextStart !== null && nextStart > start) {
        end = nextStart;
      } else if (audioDurationSec !== null && audioDurationSec > start) {
        end = audioDurationSec;
      } else {
        end = start + 1.5;
      }
    }

    if (audioDurationSec !== null && end > audioDurationSec) {
      end = Math.max(start + 0.1, audioDurationSec);
    }

    normalized.push({
      startSeconds: start,
      endSeconds: end,
      speaker: seg.speaker,
      text: seg.text,
    });
    prevEnd = end;
  }

  return normalized;
}

function formatTimedSegments(
  segments: TimedSegment[],
  format: TranscribeFormat,
  diarize: boolean
): string {
  if (segments.length === 0) return '';

  const withSpeaker = (seg: TimedSegment) =>
    diarize && seg.speaker ? `${seg.speaker}: ${seg.text}` : seg.text;

  if (format === 'srt') {
    return segments
      .map((seg, index) => {
        const startTc = formatSecondsToSrt(seg.startSeconds);
        const endTc = formatSecondsToSrt(seg.endSeconds);
        return `${index + 1}\n${startTc} --> ${endTc}\n${withSpeaker(seg)}`;
      })
      .join('\n\n');
  }

  if (format === 'timestamps') {
    return segments
      .map((seg) => `[${formatSecondsToMmSs(seg.startSeconds)}] ${withSpeaker(seg)}`)
      .join('\n');
  }

  if (format === 'lines') {
    return segments.map((seg) => withSpeaker(seg)).join('\n');
  }

  // plain + diarize
  return segments.map((seg) => withSpeaker(seg)).join('\n');
}

async function probeAudioDurationFromBuffer(
  buffer: Buffer,
  mimeType: 'audio/wav' | 'audio/mp3'
): Promise<number | null> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voicevox-probe-'));
  try {
    const filename = mimeType === 'audio/wav' ? 'input.wav' : 'input.mp3';
    await fs.writeFile(path.join(workDir, filename), buffer);
    return await probeAudioDuration(workDir, filename);
  } catch {
    return null;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function classifyGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const upper = raw.toUpperCase();

  if (upper.includes('GEMINI_API_KEY')) {
    return { status: 500, message: raw };
  }
  if (
    upper.includes('API_KEY_INVALID') ||
    upper.includes('PERMISSION_DENIED') ||
    upper.includes('403')
  ) {
    return {
      status: 403,
      message:
        'Gemini API の認証に失敗しました。Settings > Secrets パネルで API キーを確認してください。',
    };
  }
  if (upper.includes('RESOURCE_EXHAUSTED') || upper.includes('429')) {
    return {
      status: 429,
      message:
        'API の利用上限に達しました。しばらく待ってから再試行するか、Settings > Secrets パネルで課金設定済みの API キーをご確認ください。',
    };
  }
  if (upper.includes('NOT_FOUND') || upper.includes('404')) {
    return {
      status: 502,
      message: '文字起こしモデルへの接続に失敗しました。しばらくしてから再度お試しください。',
    };
  }

  return {
    status: 502,
    message: `文字起こしの実行中にエラーが発生しました: ${raw.slice(0, 200)}`,
  };
}

type ImageKind = 'jpg' | 'png' | 'gif';
type VideoResolutionPreset = 'source' | '1280x720' | '1920x1080' | '1080x1920';
type SubtitleAlignment = 'bottom' | 'middle' | 'top';
type VideoCodecOption =
  | 'libx264'
  | 'libx265'
  | 'h264_nvenc'
  | 'h264_qsv'
  | 'hevc_qsv'
  | 'h264_amf'
  | 'h264_videotoolbox';
type VideoPresetOption =
  | 'ultrafast'
  | 'superfast'
  | 'veryfast'
  | 'fast'
  | 'medium'
  | 'slow';
type VideoFpsOption = 'auto' | '5' | '15' | '24' | '30' | '60';
type AudioBitrateOption = '96k' | '128k' | '160k' | '192k' | '256k' | '320k';
type VideoTuneOption = 'stillimage' | 'none' | 'animation' | 'film';
type SubtitleFontOption =
  | 'auto'
  | 'Unifont-JP'
  | 'Yu Gothic'
  | 'Meiryo'
  | 'MS Gothic'
  | 'Hiragino Sans'
  | 'Noto Sans CJK JP';

const ALLOWED_VIDEO_CODECS: readonly VideoCodecOption[] = [
  'libx264',
  'libx265',
  'h264_nvenc',
  'h264_qsv',
  'hevc_qsv',
  'h264_amf',
  'h264_videotoolbox',
];

const ALLOWED_VIDEO_PRESETS: readonly VideoPresetOption[] = [
  'ultrafast',
  'superfast',
  'veryfast',
  'fast',
  'medium',
  'slow',
];

const ALLOWED_VIDEO_FPS: readonly VideoFpsOption[] = [
  'auto',
  '5',
  '15',
  '24',
  '30',
  '60',
];

const ALLOWED_AUDIO_BITRATES: readonly AudioBitrateOption[] = [
  '96k',
  '128k',
  '160k',
  '192k',
  '256k',
  '320k',
];

const ALLOWED_VIDEO_TUNES: readonly VideoTuneOption[] = [
  'stillimage',
  'none',
  'animation',
  'film',
];

const ALLOWED_SUBTITLE_FONTS: readonly SubtitleFontOption[] = [
  'auto',
  'Unifont-JP',
  'Yu Gothic',
  'Meiryo',
  'MS Gothic',
  'Hiragino Sans',
  'Noto Sans CJK JP',
];

function getFfmpegBin(): string {
  const configured = process.env.FFMPEG_PATH?.trim();
  return configured || 'ffmpeg';
}

function getFfprobeBin(): string {
  const configured = process.env.FFPROBE_PATH?.trim();
  return configured || 'ffprobe';
}

interface FfmpegCapabilities {
  available: boolean;
  command: string;
  version: string | null;
  encoders: VideoCodecOption[];
  hasSubtitlesFilter: boolean;
  hasIntelQsvHevc: boolean;
  recommendedCodec: VideoCodecOption;
}

let cachedFfmpegCaps: { caps: FfmpegCapabilities; checkedAt: number } | null = null;

async function probeIntelQsvHevcAvailable(bin: string): Promise<boolean> {
  try {
    await runProcess(
      bin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=256x256:d=0.1',
        '-frames:v',
        '1',
        '-vf',
        'format=nv12',
        '-c:v',
        'hevc_qsv',
        '-f',
        'null',
        '-',
      ],
      {
        cwd: os.tmpdir(),
        timeoutMs: 5000,
        captureStdout: false,
      }
    );
    return true;
  } catch {
    return false;
  }
}

async function detectFfmpegCapabilities(forceRefresh = false): Promise<FfmpegCapabilities> {
  const now = Date.now();
  if (!forceRefresh && cachedFfmpegCaps && now - cachedFfmpegCaps.checkedAt < 30000) {
    return cachedFfmpegCaps.caps;
  }

  const bin = getFfmpegBin();
  try {
    const { stdout: versionOut } = await runProcess(bin, ['-version'], {
      cwd: os.tmpdir(),
      timeoutMs: 8000,
    });
    const firstLine = versionOut.split('\n')[0]?.trim() ?? '';
    const versionMatch = firstLine.match(/ffmpeg\s+version\s+([^\s]+)/i);
    const version = versionMatch ? versionMatch[1] : firstLine.slice(0, 48) || null;

    const [encodersRes, filtersRes] = await Promise.all([
      runProcess(bin, ['-hide_banner', '-encoders'], {
        cwd: os.tmpdir(),
        timeoutMs: 8000,
      }).catch(() => ({ stdout: '', stderr: '' })),
      runProcess(bin, ['-hide_banner', '-filters'], {
        cwd: os.tmpdir(),
        timeoutMs: 8000,
      }).catch(() => ({ stdout: '', stderr: '' })),
    ]);

    const detectedEncoderNames = new Set<string>();
    for (const line of encodersRes.stdout.split('\n')) {
      const m = line.match(/^\s*[A-Z.]{6}\s+([a-z0-9_]+)\b/i);
      if (m?.[1]) {
        detectedEncoderNames.add(m[1].toLowerCase());
      }
    }

    const encoders = ALLOWED_VIDEO_CODECS.filter((codec) =>
      detectedEncoderNames.has(codec)
    );
    const hasSubtitlesFilter = /\bsubtitles\b/i.test(filtersRes.stdout);
    const hasIntelQsvHevc = encoders.includes('hevc_qsv')
      ? await probeIntelQsvHevcAvailable(bin)
      : false;
    const recommendedCodec: VideoCodecOption = hasIntelQsvHevc
      ? 'hevc_qsv'
      : 'libx264';

    const caps: FfmpegCapabilities = {
      available: true,
      command: bin,
      version,
      encoders: encoders.length > 0 ? encoders : ['libx264'],
      hasSubtitlesFilter,
      hasIntelQsvHevc,
      recommendedCodec,
    };
    cachedFfmpegCaps = { caps, checkedAt: now };
    return caps;
  } catch {
    const caps: FfmpegCapabilities = {
      available: false,
      command: bin,
      version: null,
      encoders: [],
      hasSubtitlesFilter: false,
      hasIntelQsvHevc: false,
      recommendedCodec: 'libx264',
    };
    cachedFfmpegCaps = { caps, checkedAt: now };
    return caps;
  }
}

function buildVideoCodecArgs(
  codec: VideoCodecOption,
  preset: VideoPresetOption,
  crf: number,
  tune: VideoTuneOption,
  isAnimated: boolean
): string[] {
  const args: string[] = ['-c:v', codec];

  if (codec === 'libx264') {
    args.push('-preset', preset, '-crf', String(crf));
    if (tune !== 'none') {
      if (!(tune === 'stillimage' && isAnimated)) {
        args.push('-tune', tune);
      }
    }
    return args;
  }

  if (codec === 'libx265') {
    args.push('-preset', preset, '-crf', String(crf), '-tag:v', 'hvc1');
    if (tune === 'animation') {
      args.push('-tune', 'animation');
    }
    return args;
  }

  if (codec === 'h264_nvenc') {
    const nvencPresetMap: Record<VideoPresetOption, string> = {
      ultrafast: 'p1',
      superfast: 'p2',
      veryfast: 'p3',
      fast: 'p4',
      medium: 'p5',
      slow: 'p6',
    };
    args.push('-preset', nvencPresetMap[preset], '-rc', 'vbr', '-cq', String(crf), '-b:v', '0');
    return args;
  }

  if (codec === 'h264_qsv' || codec === 'hevc_qsv') {
    const qsvPresetMap: Record<VideoPresetOption, string> = {
      ultrafast: 'veryfast',
      superfast: 'veryfast',
      veryfast: 'veryfast',
      fast: 'fast',
      medium: 'medium',
      slow: 'slow',
    };
    args.push('-preset', qsvPresetMap[preset], '-global_quality', String(crf));
    if (codec === 'hevc_qsv') {
      args.push('-tag:v', 'hvc1');
    }
    return args;
  }

  if (codec === 'h264_amf') {
    const amfQuality =
      preset === 'ultrafast' || preset === 'superfast' || preset === 'veryfast'
        ? 'speed'
        : preset === 'slow'
          ? 'quality'
          : 'balanced';
    args.push('-quality', amfQuality, '-rc', 'cqp', '-qp_i', String(crf), '-qp_p', String(crf));
    return args;
  }

  // h264_videotoolbox (macOS)
  // VideoToolbox -q:v scale is 1..100 (higher = better quality); map CRF 15..35 -> 85..40
  const vtQuality = Math.min(95, Math.max(30, Math.round(115 - crf * 2.1)));
  args.push('-q:v', String(vtQuality));
  return args;
}

function getOutputPixelFormat(codec: VideoCodecOption): 'nv12' | 'yuv420p' {
  return codec === 'h264_qsv' || codec === 'hevc_qsv' ? 'nv12' : 'yuv420p';
}

function detectImageKind(buffer: Buffer): ImageKind | null {
  if (buffer.length < 6) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  // GIF: GIF87a or GIF89a
  const gifSig = buffer.subarray(0, 6).toString('ascii');
  if (gifSig === 'GIF87a' || gifSig === 'GIF89a') {
    return 'gif';
  }
  return null;
}

function decodeSrtBuffer(buffer: Buffer): string {
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    decoded = new TextDecoder('shift_jis').decode(buffer);
  }
  return decoded.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

interface ErrorDetails {
  stage?: string;
  command?: string;
  exitCode?: number | null;
  httpStatus?: number;
  stderr?: string;
  rawMessage?: string;
}

function sanitizeErrorDetailText(text: string): string {
  return text
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [REDACTED]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(-4000)
    .trim();
}

class ProcessFailureError extends Error {
  readonly command: string;
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly timedOut: boolean;

  constructor(
    message: string,
    opts: {
      command: string;
      exitCode: number | null;
      stderr: string;
      timedOut?: boolean;
    }
  ) {
    super(message);
    this.name = 'ProcessFailureError';
    this.command = opts.command;
    this.exitCode = opts.exitCode;
    this.stderr = opts.stderr;
    this.timedOut = Boolean(opts.timedOut);
  }
}

function buildErrorDetails(
  err: unknown,
  context: {
    stage?: string;
    command?: string;
    httpStatus?: number;
  }
): ErrorDetails {
  const details: ErrorDetails = {};
  if (context.stage) details.stage = context.stage;
  if (context.command) details.command = sanitizeErrorDetailText(context.command);
  if (context.httpStatus !== undefined) details.httpStatus = context.httpStatus;

  if (err instanceof ProcessFailureError) {
    details.exitCode = err.exitCode;
    const cleanedStderr = sanitizeErrorDetailText(err.stderr);
    if (cleanedStderr) {
      details.stderr = cleanedStderr;
    }
    const cleanedMsg = sanitizeErrorDetailText(err.message);
    if (cleanedMsg) {
      details.rawMessage = cleanedMsg;
    }
  } else if (err instanceof Error) {
    const cleanedMsg = sanitizeErrorDetailText(err.message);
    if (cleanedMsg) {
      details.rawMessage = cleanedMsg;
    }
  } else if (err !== undefined && err !== null) {
    const cleanedMsg = sanitizeErrorDetailText(String(err));
    if (cleanedMsg) {
      details.rawMessage = cleanedMsg;
    }
  }

  return details;
}

function formatTimeoutDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec % 60 === 0) {
    return `${totalSec / 60}分`;
  }
  if (totalSec > 60) {
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}分${secs}秒`;
  }
  return `${totalSec}秒`;
}

function runProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    /** Maximum total runtime in ms. Omit or pass 0 for no timeout limit. */
    timeoutMs?: number | null;
    /** Maximum silence duration in ms. Omit or pass 0 for no idle timeout. */
    inactivityTimeoutMs?: number | null;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    onStdout?: (chunk: string) => void;
    onStderr?: (chunk: string) => void;
    captureStdout?: boolean;
  }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const shouldCaptureStdout = options.captureStdout !== false;
    let overallTimer: ReturnType<typeof setTimeout> | null = null;
    let inactivityTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      if (overallTimer) {
        clearTimeout(overallTimer);
        overallTimer = null;
      }
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
        inactivityTimer = null;
      }
    };

    const failWithTimeout = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimers();
      options.signal?.removeEventListener('abort', onAbort);
      child.kill('SIGKILL');
      reject(
        new ProcessFailureError(message, {
          command,
          exitCode: null,
          stderr,
          timedOut: true,
        })
      );
    };

    if (typeof options.timeoutMs === 'number' && options.timeoutMs > 0) {
      const limitMs = options.timeoutMs;
      overallTimer = setTimeout(() => {
        failWithTimeout(
          `${command} の処理が最大実行時間（${formatTimeoutDuration(limitMs)}）を超過してタイムアウトしました。`
        );
      }, limitMs);
    }

    const resetInactivityTimer = () => {
      if (
        typeof options.inactivityTimeoutMs !== 'number' ||
        options.inactivityTimeoutMs <= 0 ||
        settled
      ) {
        return;
      }
      if (inactivityTimer) {
        clearTimeout(inactivityTimer);
      }
      const idleMs = options.inactivityTimeoutMs;
      inactivityTimer = setTimeout(() => {
        failWithTimeout(
          `${command} から ${formatTimeoutDuration(idleMs)} 間出力がなかったためタイムアウトしました。`
        );
      }, idleMs);
    };

    resetInactivityTimer();

    const onAbort = () => {
      if (!settled) {
        settled = true;
        clearTimers();
        child.kill('SIGKILL');
        reject(new Error('処理がキャンセルされました。'));
      }
    };

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (chunk: Buffer) => {
      resetInactivityTimer();
      const text = chunk.toString('utf-8');
      if (shouldCaptureStdout) {
        stdout += text;
      }
      options.onStdout?.(text);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      resetInactivityTimer();
      const text = chunk.toString('utf-8');
      if (stderr.length < 32768) {
        stderr += text;
      } else {
        stderr = stderr.slice(-24576) + text;
      }
      options.onStderr?.(text);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      options.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      options.signal?.removeEventListener('abort', onAbort);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new ProcessFailureError(
            `${command} が終了コード ${code ?? 'unknown'} で失敗しました。`,
            {
              command,
              exitCode: code,
              stderr,
            }
          )
        );
      }
    });
  });
}

// --- Real-time Progress Parsing & Job Tracking Helpers ---

const JOB_ID_PATTERN = /^[a-f0-9]{48}$/;
const MAX_ACTIVE_JOBS = 6;
// Keep completed/failed jobs for 30 minutes so clients waking from sleep can recover results on SSE reconnect.
const JOB_TTL_MS = 30 * 60 * 1000;

function generateJobId(): string {
  return crypto.randomBytes(24).toString('hex');
}

function formatSecCompact(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function parseClockTimeToSeconds(raw: string): number | null {
  const m = raw.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2}(?:\.\d+)?)$/);
  if (!m) return null;
  const hours = m[1] ? Number.parseInt(m[1], 10) : 0;
  const mins = Number.parseInt(m[2], 10);
  const secs = Number.parseFloat(m[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(mins) || !Number.isFinite(secs)) {
    return null;
  }
  return hours * 3600 + mins * 60 + secs;
}

function extractLatestWhisperEndSeconds(text: string): number | null {
  const regex =
    /\[\s*(?:\d+:)?\d{2}:\d{2}\.\d+\s*-->\s*((?:\d+:)?\d{2}:\d{2}\.\d+)\s*\]/g;
  let latest: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const parsed = parseClockTimeToSeconds(match[1]);
    if (parsed !== null && (latest === null || parsed > latest)) {
      latest = parsed;
    }
  }
  return latest;
}

function extractLatestTqdmPercent(text: string): number | null {
  const regex = /(\d{1,3})%\|/g;
  let latest: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const val = Number.parseInt(match[1], 10);
    if (Number.isFinite(val) && val >= 0 && val <= 100) {
      latest = val;
    }
  }
  return latest;
}

function extractLatestEndSecondsFromJsonStream(text: string): number | null {
  const regex = /"endSeconds"\s*:\s*([0-9]+(?:\.[0-9]+)?)/g;
  let latest: number | null = null;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const val = Number.parseFloat(match[1]);
    if (Number.isFinite(val) && val >= 0 && (latest === null || val > latest)) {
      latest = val;
    }
  }
  return latest;
}

type JobStatus = 'running' | 'completed' | 'failed' | 'cancelled';

interface BaseJobSnapshot {
  status: JobStatus;
  percent: number;
  stage: string;
  detail?: string;
  error?: string;
  errorDetails?: ErrorDetails;
}

interface ExecutedFfmpegStep {
  label: string;
  executable: string;
  args: string[];
  cwd: string;
  command: string;
}

function formatShellArg(token: string): string {
  if (token.length === 0) return '""';
  if (/[\s'"`,=;|&()$<>!*?]/.test(token)) {
    return `"${token.replace(/"/g, '\\"')}"`;
  }
  return token;
}

function formatExecutedCommand(bin: string, args: readonly string[]): string {
  return [bin, ...args].map(formatShellArg).join(' ');
}

interface VideoJobSnapshot extends BaseJobSnapshot {
  durationSec?: number | null;
  executedCommand?: string | null;
  executedCommands?: ExecutedFfmpegStep[];
  appliedMaxChars?: number | null;
}

interface TranscribeJobSnapshot extends BaseJobSnapshot {
  result?: {
    text: string;
    mimeType: 'audio/wav' | 'audio/mp3';
    bytes: number;
    engine: 'whisper' | 'gemini';
  };
}

interface ManagedVideoJob {
  id: string;
  createdAt: number;
  updatedAt: number;
  workDir: string | null;
  outputPath: string | null;
  abortController: AbortController;
  snapshot: VideoJobSnapshot;
  listeners: Set<(snap: VideoJobSnapshot) => void>;
}

interface ManagedTranscribeJob {
  id: string;
  createdAt: number;
  updatedAt: number;
  workDir: string | null;
  abortController: AbortController;
  snapshot: TranscribeJobSnapshot;
  listeners: Set<(snap: TranscribeJobSnapshot) => void>;
}

const videoJobs = new Map<string, ManagedVideoJob>();
const transcribeJobs = new Map<string, ManagedTranscribeJob>();

function countActiveJobs(): number {
  let count = 0;
  for (const job of videoJobs.values()) {
    if (job.snapshot.status === 'running') count++;
  }
  for (const job of transcribeJobs.values()) {
    if (job.snapshot.status === 'running') count++;
  }
  return count;
}

function updateVideoJob(
  job: ManagedVideoJob,
  patch: Partial<VideoJobSnapshot>
): void {
  const nextPercent =
    typeof patch.percent === 'number'
      ? patch.status === 'completed'
        ? 100
        : Math.max(job.snapshot.percent, Math.min(99, Math.round(patch.percent)))
      : job.snapshot.percent;

  job.snapshot = {
    ...job.snapshot,
    ...patch,
    percent: nextPercent,
  };
  job.updatedAt = Date.now();
  for (const listener of job.listeners) {
    listener(job.snapshot);
  }
}

function updateTranscribeJob(
  job: ManagedTranscribeJob,
  patch: Partial<TranscribeJobSnapshot>
): void {
  const nextPercent =
    typeof patch.percent === 'number'
      ? patch.status === 'completed'
        ? 100
        : Math.max(job.snapshot.percent, Math.min(99, Math.round(patch.percent)))
      : job.snapshot.percent;

  job.snapshot = {
    ...job.snapshot,
    ...patch,
    percent: nextPercent,
  };
  job.updatedAt = Date.now();
  for (const listener of job.listeners) {
    listener(job.snapshot);
  }
}

async function cleanupVideoJobFiles(job: ManagedVideoJob): Promise<void> {
  const dir = job.workDir;
  job.workDir = null;
  job.outputPath = null;
  if (dir) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function cleanupTranscribeJobFiles(job: ManagedTranscribeJob): Promise<void> {
  const dir = job.workDir;
  job.workDir = null;
  if (dir) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of videoJobs.entries()) {
    if (job.snapshot.status !== 'running' && now - job.updatedAt > JOB_TTL_MS) {
      videoJobs.delete(id);
      void cleanupVideoJobFiles(job);
    }
  }
  for (const [id, job] of transcribeJobs.entries()) {
    if (job.snapshot.status !== 'running' && now - job.updatedAt > JOB_TTL_MS) {
      transcribeJobs.delete(id);
      void cleanupTranscribeJobFiles(job);
    }
  }
}, 60000).unref();

function attachSseToJob<T extends BaseJobSnapshot>(
  req: Request,
  res: Response,
  getSnapshot: () => T,
  listeners: Set<(snap: T) => void>
): void {
  req.setTimeout(0);
  res.setTimeout(0);
  req.socket?.setTimeout(0);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(keepAlive);
    listeners.delete(sendSnapshot);
  };

  const sendSnapshot = (snap: T) => {
    if (closed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(snap)}\n\n`);
    if (snap.status !== 'running') {
      cleanup();
      res.end();
    }
  };

  const keepAlive = setInterval(() => {
    if (closed || res.writableEnded) {
      cleanup();
      return;
    }
    res.write(': keepalive\n\n');
  }, 10000);

  res.on('close', cleanup);

  listeners.add(sendSnapshot);
  sendSnapshot(getSnapshot());
}

async function probeAudioDuration(
  workDir: string,
  audioFilename: string,
  signal?: AbortSignal
): Promise<number | null> {
  try {
    const { stdout } = await runProcess(
      getFfprobeBin(),
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        audioFilename,
      ],
      { cwd: workDir, timeoutMs: 15000, signal }
    );
    const value = Number.parseFloat(stdout.trim());
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

async function isAnimatedGif(
  workDir: string,
  gifFilename: string,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    const { stdout } = await runProcess(
      getFfprobeBin(),
      [
        '-v',
        'error',
        '-count_frames',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=nb_read_frames',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        gifFilename,
      ],
      { cwd: workDir, timeoutMs: 15000, signal }
    );
    const frames = Number.parseInt(stdout.trim(), 10);
    return Number.isFinite(frames) && frames > 1;
  } catch {
    return false;
  }
}

async function probeVideoDimensions(
  workDir: string,
  filename: string,
  signal?: AbortSignal
): Promise<{ width: number; height: number } | null> {
  try {
    const { stdout } = await runProcess(
      getFfprobeBin(),
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height',
        '-of',
        'csv=s=x:p=0',
        filename,
      ],
      { cwd: workDir, timeoutMs: 15000, signal }
    );
    const [wStr, hStr] = stdout.trim().split('x');
    const width = Number.parseInt(wStr ?? '', 10);
    const height = Number.parseInt(hStr ?? '', 10);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      return {
        width: Math.floor(width / 2) * 2,
        height: Math.floor(height / 2) * 2,
      };
    }
    return null;
  } catch {
    return null;
  }
}

const KINSOKU_HEAD_FORBIDDEN = new Set(
  '、。，．！？!?,.)）】」』》〉・ー〜～：；:;'.split('')
);
const PREFERRED_BREAK_AFTER = new Set(
  '、。，．！？!?・」』）】》〉：； '.split('')
);

function getCharDisplayWidth(ch: string): number {
  const code = ch.codePointAt(0) ?? 0;
  // ASCII printable characters and half-width Katakana
  if ((code >= 0x20 && code <= 0x7e) || (code >= 0xff61 && code <= 0xff9f)) {
    return 0.55;
  }
  return 1.0;
}

function wrapSubtitleLine(line: string, maxUnits: number): string[] {
  const chars = Array.from(line);
  const totalWidth = chars.reduce((sum, ch) => sum + getCharDisplayWidth(ch), 0);
  if (totalWidth <= maxUnits) {
    return [line];
  }

  const result: string[] = [];
  let cursor = 0;

  while (cursor < chars.length) {
    // Skip leading ASCII spaces on wrapped continuation lines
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

    // Prefer breaking at natural Japanese punctuation or ASCII space within the last 35% of the line
    let breakAt = end;
    const minSearchIdx = Math.max(cursor + 1, end - Math.max(2, Math.floor((end - cursor) * 0.35)));
    for (let i = end - 1; i >= minSearchIdx; i--) {
      if (PREFERRED_BREAK_AFTER.has(chars[i])) {
        breakAt = i + 1;
        break;
      }
    }

    // Basic Japanese kinsoku: avoid starting the next line with punctuation
    if (breakAt < chars.length && KINSOKU_HEAD_FORBIDDEN.has(chars[breakAt])) {
      if (breakAt - cursor > 1) {
        // Pull the single punctuation char onto this line if it barely fits, else push previous char to next line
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
    if (segment) {
      result.push(segment);
    }
    cursor = breakAt;
  }

  return result.length > 0 ? result : [line];
}

function wrapSrtSubtitles(srtText: string, maxUnitsPerLine: number): string {
  const safeMax = Math.max(4, maxUnitsPerLine);
  const blocks = srtText.split(/\n{2,}/);
  const wrappedBlocks = blocks.map((block) => {
    const lines = block.split('\n');
    const tcIdx = lines.findIndex((l) => l.includes('-->'));
    if (tcIdx === -1) {
      return block;
    }
    const header = lines.slice(0, tcIdx + 1);
    const bodyLines = lines.slice(tcIdx + 1);
    const wrappedBody = bodyLines.flatMap((line) =>
      line.trim() ? wrapSubtitleLine(line, safeMax) : [line]
    );
    return [...header, ...wrappedBody].join('\n');
  });
  return wrappedBlocks.join('\n\n');
}

function computeAutoMaxCharsPerLine(
  targetWidth: number,
  targetHeight: number,
  fontSize: number
): number {
  // libass scales SRT FontSize against virtual PlayResY=288
  const charWidthPx = Math.max(1, fontSize * (targetHeight / 288));
  // Leave generous horizontal breathing room (~7% on each side)
  const usableWidthPx = targetWidth * 0.86;
  return Math.max(4, Math.floor(usableWidthPx / charWidthPx));
}

type WhisperModel = 'tiny' | 'base' | 'small' | 'medium' | 'large-v3' | 'turbo';
type WhisperLanguage = 'ja' | 'en' | 'auto';
type WhisperDevice = 'auto' | 'cpu' | 'cuda';

function buildWhisperDeviceArgs(device: WhisperDevice): string[] {
  if (device === 'cpu') {
    return ['--device', 'cpu', '--fp16', 'False'];
  }
  if (device === 'cuda') {
    return ['--device', 'cuda'];
  }
  return [];
}

interface WhisperRunner {
  command: 'whisper' | 'python3' | 'python';
  prefixArgs: string[];
  displayName: string;
}

const WHISPER_RUNNER_CANDIDATES: WhisperRunner[] = [
  { command: 'whisper', prefixArgs: [], displayName: 'whisper' },
  { command: 'python3', prefixArgs: ['-m', 'whisper'], displayName: 'python3 -m whisper' },
  { command: 'python', prefixArgs: ['-m', 'whisper'], displayName: 'python -m whisper' },
];

let cachedWhisperCheck: { runner: WhisperRunner | null; checkedAt: number } | null =
  null;

async function detectWhisperRunner(forceRefresh = false): Promise<WhisperRunner | null> {
  const now = Date.now();
  if (!forceRefresh && cachedWhisperCheck && now - cachedWhisperCheck.checkedAt < 30000) {
    return cachedWhisperCheck.runner;
  }

  for (const candidate of WHISPER_RUNNER_CANDIDATES) {
    try {
      await runProcess(candidate.command, [...candidate.prefixArgs, '--help'], {
        cwd: os.tmpdir(),
        timeoutMs: 8000,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      });
      cachedWhisperCheck = { runner: candidate, checkedAt: now };
      return candidate;
    } catch {
      // try next candidate
    }
  }

  cachedWhisperCheck = { runner: null, checkedAt: now };
  return null;
}

const ALLOWED_TUNNEL_SUFFIXES = [
  '.trycloudflare.com',
  '.ngrok-free.app',
  '.ngrok-free.dev',
  '.ngrok.app',
  '.ngrok.io',
  '.loca.lt',
  '.lhr.life',
  '.serveo.net',
  '.pinggy.link',
  '.share.zrok.io',
  '.ts.net',
];

const ALLOWED_ENDPOINTS: Record<string, 'GET' | 'POST'> = {
  '/docs': 'GET',
  '/openapi.json': 'GET',
  '/speakers': 'GET',
  '/audio_query': 'POST',
  '/audio/query': 'POST',
  '/synthesis': 'POST',
};

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4(normalized);
  }
  if (ipVersion === 6) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('::ffff:')) {
      const mappedV4 = normalized.slice('::ffff:'.length);
      if (net.isIP(mappedV4) === 4) {
        return isPrivateOrReservedIpv4(mappedV4);
      }
      return true;
    }
    if (
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb') ||
      normalized.startsWith('ff')
    ) {
      return true;
    }
    return false;
  }
  return true;
}

async function validateTunnelBaseUrl(rawBaseUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl.trim());
  } catch {
    throw new Error('接続先 URL の形式が正しくありません。');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('サーバー経由プロキシは HTTPS トンネル URL のみ対応しています。');
  }

  if (parsed.username || parsed.password) {
    throw new Error('認証情報付きの URL は使用できません。');
  }

  const host = parsed.hostname.toLowerCase();
  if (net.isIP(host) !== 0 || host === 'localhost') {
    throw new Error('IP アドレスや localhost はプロキシ経由では指定できません。');
  }

  const matchesAllowlist = ALLOWED_TUNNEL_SUFFIXES.some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length
  );
  if (!matchesAllowlist) {
    throw new Error(
      '対応している HTTPS トンネルドメイン（*.trycloudflare.com / *.ngrok-free.app / *.ngrok.app / *.loca.lt / *.lhr.life / *.serveo.net / *.pinggy.link / *.share.zrok.io / *.ts.net）を指定してください。'
    );
  }

  const resolvedRecords = await dns.lookup(host, { all: true });
  if (resolvedRecords.length === 0) {
    throw new Error('トンネル URL のホスト名を解決できませんでした。');
  }
  for (const record of resolvedRecords) {
    if (isPrivateOrReservedIp(record.address)) {
      throw new Error('プライベートネットワークアドレスへの接続は許可されていません。');
    }
  }

  return parsed;
}

interface ProxyRequestBody {
  targetBaseUrl?: unknown;
  endpointPath?: unknown;
  method?: unknown;
  queryParams?: unknown;
  payload?: unknown;
}

async function startServer() {
  const app = express();

  const isCloudHosted = Boolean(
    process.env.K_SERVICE ||
      process.env.K_REVISION ||
      process.env.CLOUD_RUN_TIMEOUT_SECONDS
  );
  const configuredHost = process.env.HOST?.trim();
  const bindHost = configuredHost || (isCloudHosted ? '0.0.0.0' : '127.0.0.1');
  const enforceLocalLoopbackOnly =
    !isCloudHosted &&
    (bindHost === '127.0.0.1' || bindHost.toLowerCase() === 'localhost');

  if (enforceLocalLoopbackOnly) {
    app.use((req: Request, res: Response, next: NextFunction) => {
      const remoteAddr = req.socket.remoteAddress ?? '';
      const isLoopbackRemote =
        remoteAddr === '127.0.0.1' || remoteAddr === '::ffff:127.0.0.1';
      if (!isLoopbackRemote) {
        res.status(403).json({
          error: 'ローカル実行時は 127.0.0.1 からのアクセスのみ許可されています。',
        });
        return;
      }

      const rawHost = (req.headers.host ?? '').trim().toLowerCase();
      if (rawHost) {
        const hostWithoutPort = rawHost.startsWith('[')
          ? rawHost
          : rawHost.split(':')[0];
        if (hostWithoutPort !== '127.0.0.1' && hostWithoutPort !== 'localhost') {
          res.status(403).json({
            error: '不正な Host ヘッダーです（127.0.0.1 からのみアクセス可能です）。',
          });
          return;
        }
      }

      next();
    });
  }

  app.use(express.json({ limit: '5mb' }));

  // Secure server-side proxy for HTTPS VOICEVOX tunnel URLs (eliminates browser CORS & PNA blocks)
  app.post('/api/voicevox-proxy', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as ProxyRequestBody;
    const rawTarget = typeof body.targetBaseUrl === 'string' ? body.targetBaseUrl : '';
    const endpointPath = typeof body.endpointPath === 'string' ? body.endpointPath : '';
    const requestedMethod = typeof body.method === 'string' ? body.method.toUpperCase() : '';

    const expectedMethod = ALLOWED_ENDPOINTS[endpointPath];
    if (!expectedMethod) {
      res.status(400).json({ error: `許可されていないエンドポイントです: ${endpointPath}` });
      return;
    }

    if (requestedMethod !== expectedMethod) {
      res.status(405).json({ error: `許可されていない HTTP メソッドです: ${requestedMethod}` });
      return;
    }

    let validatedBase: URL;
    try {
      validatedBase = await validateTunnelBaseUrl(rawTarget);
    } catch (err) {
      const message = err instanceof Error ? err.message : '接続先 URL が不正です。';
      res.status(400).json({ error: message });
      return;
    }

    const upstreamUrl = new URL(endpointPath, validatedBase.origin);

    if (body.queryParams && typeof body.queryParams === 'object') {
      const qp = body.queryParams as Record<string, unknown>;
      if (typeof qp.text === 'string') {
        upstreamUrl.searchParams.set('text', qp.text);
      }
      if (qp.speaker !== undefined) {
        const speakerStr = String(qp.speaker);
        if (!/^\d+$/.test(speakerStr)) {
          res.status(400).json({ error: 'speaker パラメータは数値で指定してください。' });
          return;
        }
        upstreamUrl.searchParams.set('speaker', speakerStr);
      }
    }

    const headers: Record<string, string> = {
      'ngrok-skip-browser-warning': 'true',
      'Bypass-Tunnel-Reminder': 'true',
      Accept: endpointPath === '/synthesis' ? 'audio/wav' : '*/*',
    };

    let fetchBody: string | undefined;
    if (endpointPath === '/synthesis') {
      if (!body.payload || typeof body.payload !== 'object') {
        res.status(400).json({ error: '音声クエリ JSON が指定されていません。' });
        return;
      }
      headers['Content-Type'] = 'application/json';
      fetchBody = JSON.stringify(body.payload);
    }

    try {
      const upstreamRes = await fetch(upstreamUrl.toString(), {
        method: expectedMethod,
        headers,
        body: fetchBody,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });

      const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
      const arrayBuffer = await upstreamRes.arrayBuffer();
      res.status(upstreamRes.status);
      res.setHeader('Content-Type', contentType);
      res.send(Buffer.from(arrayBuffer));
    } catch (err) {
      const message =
        err instanceof Error
          ? `トンネル先 (${validatedBase.origin}) への接続に失敗しました: ${err.message}`
          : 'トンネル先への接続に失敗しました。';
      res.status(502).json({ error: message });
    }
  });

  // Check available transcription engines on this host (local Whisper CLI vs Gemini API)
  app.get('/api/transcribe/engines', async (req: Request, res: Response) => {
    const force = String(req.query.refresh ?? '') === 'true';
    const runner = await detectWhisperRunner(force);
    res.json({
      whisperAvailable: runner !== null,
      whisperCommand: runner ? runner.displayName : null,
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    });
  });

  // Server-side audio transcription via local Whisper CLI or Gemini API
  const rawAudioParser = express.raw({
    type: [
      'audio/wav',
      'audio/x-wav',
      'audio/wave',
      'audio/mpeg',
      'audio/mp3',
      'application/octet-stream',
    ],
    limit: '100mb',
  });

  app.post(
    '/api/transcribe',
    (req: Request, res: Response, next: NextFunction) => {
      rawAudioParser(req, res, (err: unknown) => {
        if (err) {
          const status =
            typeof err === 'object' &&
            err !== null &&
            'status' in err &&
            typeof (err as { status?: unknown }).status === 'number'
              ? (err as { status: number }).status
              : 400;
          if (status === 413) {
            res.status(413).json({
              error:
                '音声ファイルサイズが上限（100MB）を超えています。MP3形式に変換するか、短い音声ファイルをお試しください。',
            });
            return;
          }
          res.status(400).json({ error: '音声データの読み込みに失敗しました。' });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({ error: '音声ファイルが空です。WAV または MP3 ファイルを選択してください。' });
        return;
      }

      const contentTypeHeader = String(req.headers['content-type'] ?? '');
      const detectedMime = detectAudioMimeType(req.body, contentTypeHeader);
      if (!detectedMime) {
        res.status(400).json({
          error: '未対応のファイル形式です。有効な WAV または MP3 ファイルを選択してください。',
        });
        return;
      }

      const rawEngine = String(req.query.engine ?? 'whisper');
      const engine: 'whisper' | 'gemini' =
        rawEngine === 'gemini' ? 'gemini' : 'whisper';

      const rawFormat = String(req.query.format ?? 'plain');
      const format: TranscribeFormat =
        rawFormat === 'lines' ||
        rawFormat === 'timestamps' ||
        rawFormat === 'srt'
          ? rawFormat
          : 'plain';
      const diarize =
        engine === 'gemini' && String(req.query.diarize ?? 'false') === 'true';

      if (engine === 'whisper') {
        const rawModel = String(req.query.whisperModel ?? 'small');
        const whisperModel: WhisperModel =
          rawModel === 'tiny' ||
          rawModel === 'base' ||
          rawModel === 'small' ||
          rawModel === 'medium' ||
          rawModel === 'large-v3' ||
          rawModel === 'turbo'
            ? rawModel
            : 'small';

        const rawLang = String(req.query.language ?? 'ja');
        const language: WhisperLanguage =
          rawLang === 'en' || rawLang === 'auto' ? rawLang : 'ja';

        const rawDevice = String(req.query.device ?? 'auto');
        const whisperDevice: WhisperDevice =
          rawDevice === 'cpu' || rawDevice === 'cuda' ? rawDevice : 'auto';

        const runner = await detectWhisperRunner();
        if (!runner) {
          res.status(503).json({
            error:
              'この環境に Whisper コマンド（whisper / python -m whisper）が見つかりません。ローカル PC に openai-whisper をインストールして本アプリを起動するか、エンジンを「Gemini API」へ切り替えてください。',
          });
          return;
        }

        req.setTimeout(0);
        res.setTimeout(0);

        const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voicevox-whisper-'));
        const abortController = new AbortController();
        const onClientClose = () => {
          if (!res.writableFinished) {
            abortController.abort();
          }
        };
        res.on('close', onClientClose);

        try {
          const ext = detectedMime === 'audio/wav' ? 'wav' : 'mp3';
          const inputFilename = `input.${ext}`;
          await fs.writeFile(path.join(workDir, inputFilename), req.body);

          const audioDurationSec = await probeAudioDuration(
            workDir,
            inputFilename,
            abortController.signal
          );

          const whisperArgs: string[] = [
            ...runner.prefixArgs,
            inputFilename,
            '--model',
            whisperModel,
            '--output_format',
            'json',
            '--output_dir',
            '.',
            '--verbose',
            'True',
          ];
          if (language !== 'auto') {
            whisperArgs.push('--language', language);
          }
          whisperArgs.push(...buildWhisperDeviceArgs(whisperDevice));

          await runProcess(runner.command, whisperArgs, {
            cwd: workDir,
            timeoutMs: 0,
            signal: abortController.signal,
            captureStdout: false,
            env: {
              ...process.env,
              PYTHONUTF8: '1',
              PYTHONIOENCODING: 'utf-8',
              PYTHONUNBUFFERED: '1',
            },
          });

          const jsonOutputPath = path.join(workDir, 'input.json');
          const rawJson = await fs.readFile(jsonOutputPath, 'utf-8');
          const parsed = JSON.parse(rawJson) as {
            text?: unknown;
            segments?: Array<{ start?: unknown; end?: unknown; text?: unknown }>;
          };

          const rawSegments = Array.isArray(parsed.segments)
            ? parsed.segments.map((seg) => ({
                startSeconds: Number(seg.start ?? 0),
                endSeconds: Number(seg.end ?? 0),
                text: typeof seg.text === 'string' ? seg.text.trim() : '',
              }))
            : [];

          let text = '';
          if (format === 'plain') {
            text =
              typeof parsed.text === 'string' && parsed.text.trim()
                ? parsed.text.trim()
                : rawSegments.map((s) => s.text).filter(Boolean).join('');
          } else {
            const segments = sanitizeTimedSegments(rawSegments, audioDurationSec);
            text = formatTimedSegments(segments, format, false);
          }

          res.json({
            text,
            mimeType: detectedMime,
            bytes: req.body.length,
            engine: 'whisper',
          });
          return;
        } catch (err) {
          if (!res.headersSent) {
            const message =
              err instanceof Error
                ? `ローカル Whisper の実行に失敗しました: ${err.message}`
                : 'ローカル Whisper の実行に失敗しました。';
            res.status(500).json({ error: message });
          }
          return;
        } finally {
          res.off('close', onClientClose);
          await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
      }

      // Gemini API branch (20MB inlineData cap)
      if (req.body.length > 20 * 1024 * 1024) {
        res.status(413).json({
          error:
            'Gemini API での文字起こしは 20MB 以下が上限です。MP3形式に変換するか、短い音声ファイルでお試しください。',
        });
        return;
      }

      const needsStructuredSegments = format !== 'plain' || diarize;
      const base64Audio = req.body.toString('base64');
      const audioDurationSec = needsStructuredSegments
        ? await probeAudioDurationFromBuffer(req.body, detectedMime)
        : null;

      let lastErr: unknown = null;
      const maxAttempts = 2;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const ai = getGeminiClient();
          let text = '';

          if (!needsStructuredSegments) {
            const response = await ai.models.generateContent({
              model: 'gemini-3.5-transcribe',
              contents: {
                parts: [
                  {
                    inlineData: {
                      mimeType: detectedMime,
                      data: base64Audio,
                    },
                  },
                  { text: 'Transcribe this audio accurately in its original spoken language.' },
                ],
              },
            });
            text = (response.text ?? '').trim();
          } else {
            const timedPrompt = buildTimedTranscriptionPrompt(
              format,
              diarize,
              audioDurationSec
            );
            const candidateModels: {
              model: 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite';
              thinkingLevel: ThinkingLevel;
            }[] = [
              { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
              { model: 'gemini-3.1-flash-lite', thinkingLevel: ThinkingLevel.MINIMAL },
            ];

            let structuredResponseText: string | null = null;
            let modelErr: unknown = null;

            for (const candidate of candidateModels) {
              try {
                const response = await ai.models.generateContent({
                  model: candidate.model,
                  contents: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: detectedMime,
                          data: base64Audio,
                        },
                      },
                      { text: timedPrompt },
                    ],
                  },
                  config: {
                    thinkingConfig: { thinkingLevel: candidate.thinkingLevel },
                    responseMimeType: 'application/json',
                    responseSchema: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          startSeconds: {
                            type: Type.NUMBER,
                            description: 'Start timestamp in seconds (e.g. 0.0)',
                          },
                          endSeconds: {
                            type: Type.NUMBER,
                            description: 'End timestamp in seconds (e.g. 2.5)',
                          },
                          speaker: {
                            type: Type.STRING,
                            description: 'Speaker label when diarization is requested',
                          },
                          text: {
                            type: Type.STRING,
                            description: 'Spoken text for this segment',
                          },
                        },
                        required: ['startSeconds', 'endSeconds', 'text'],
                      },
                    },
                  },
                });
                structuredResponseText = (response.text ?? '[]').trim();
                break;
              } catch (err) {
                modelErr = err;
                const upperErr = err instanceof Error ? err.message.toUpperCase() : '';
                const isDemandSpike =
                  upperErr.includes('503') ||
                  upperErr.includes('UNAVAILABLE') ||
                  upperErr.includes('OVERLOADED') ||
                  upperErr.includes('HIGH DEMAND');
                if (!isDemandSpike) {
                  throw err;
                }
              }
            }

            if (structuredResponseText === null) {
              throw modelErr ?? new Error('文字起こしモデルが一時的に混雑しています。');
            }

            const parsed: unknown = JSON.parse(structuredResponseText);
            const segments = sanitizeTimedSegments(parsed, audioDurationSec);
            text = formatTimedSegments(segments, format, diarize);
          }

          res.json({
            text,
            mimeType: detectedMime,
            bytes: req.body.length,
          });
          return;
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message.toUpperCase() : '';
          const isRetryable =
            attempt < maxAttempts &&
            (msg.includes('503') ||
              msg.includes('UNAVAILABLE') ||
              msg.includes('TIMEOUT') ||
              msg.includes('ECONNRESET'));
          if (isRetryable) {
            await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
            continue;
          }
          break;
        }
      }

      const classified = classifyGeminiError(lastErr);
      res.status(classified.status).json({ error: classified.message });
    }
  );

  // Inspect FFmpeg binary & available video encoders on this host (local PC or server)
  app.get('/api/video/ffmpeg-info', async (req: Request, res: Response) => {
    const force = String(req.query.refresh ?? '') === 'true';
    const caps = await detectFfmpegCapabilities(force);
    res.json(caps);
  });

  // Server-side / Local PC FFmpeg video creation: audio (WAV/MP3) + background image (JPEG/PNG/GIF) + SRT subtitles
  const videoUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      files: 3,
      fileSize: 100 * 1024 * 1024, // 100MB per file ceiling (supports longer local WAVs)
    },
  }).fields([
    { name: 'audio', maxCount: 1 },
    { name: 'image', maxCount: 1 },
    { name: 'subtitle', maxCount: 1 },
  ]);

  app.post(
    '/api/create-video',
    (req: Request, res: Response, next: NextFunction) => {
      videoUpload(req, res, (err: unknown) => {
        if (err) {
          if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
            res.status(413).json({
              error: 'ファイルサイズが上限（100MB）を超えています。より小さいファイルを選択してください。',
            });
            return;
          }
          res.status(400).json({ error: 'アップロードファイルの読み込みに失敗しました。' });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      const files = req.files as
        | Record<string, Express.Multer.File[]>
        | undefined;
      const audioFile = files?.audio?.[0];
      const imageFile = files?.image?.[0];
      const subtitleFile = files?.subtitle?.[0];

      if (!audioFile || !imageFile || !subtitleFile) {
        res.status(400).json({
          error: '音声（WAV/MP3）、背景画像（JPEG/PNG/GIF）、字幕（SRT）の3ファイルをすべて選択してください。',
        });
        return;
      }

      if (audioFile.buffer.length > 100 * 1024 * 1024) {
        res.status(413).json({ error: '音声ファイルは 100MB 以下にしてください。' });
        return;
      }
      if (imageFile.buffer.length > 20 * 1024 * 1024) {
        res.status(413).json({ error: '背景画像は 20MB 以下にしてください。' });
        return;
      }
      if (subtitleFile.buffer.length > 5 * 1024 * 1024) {
        res.status(413).json({ error: 'SRT ファイルは 5MB 以下にしてください。' });
        return;
      }

      const audioMime = detectAudioMimeType(audioFile.buffer, audioFile.mimetype || '');
      if (!audioMime) {
        res.status(400).json({
          error: '音声ファイルは有効な WAV または MP3 形式で指定してください。',
        });
        return;
      }

      const imageKind = detectImageKind(imageFile.buffer);
      if (!imageKind) {
        res.status(400).json({
          error: '背景画像は有効な JPEG・PNG・GIF 形式で指定してください。',
        });
        return;
      }

      const srtText = decodeSrtBuffer(subtitleFile.buffer).trim();
      if (!srtText || !srtText.includes('-->')) {
        res.status(400).json({
          error: 'SRT ファイルの形式が正しくありません（タイムコード "-->" が見つかりません）。',
        });
        return;
      }

      const ffmpegCaps = await detectFfmpegCapabilities();
      if (!ffmpegCaps.available) {
        res.status(503).json({
          error:
            'この環境に FFmpeg が見つかりません。ローカル PC に FFmpeg をインストールして PATH を通すか（または .env の FFMPEG_PATH に設定）、モードを「ローカル PC 用コマンド生成」へ切り替えてください。',
        });
        return;
      }

      const rawResolution = String(req.body?.resolution ?? '1280x720');
      const resolution: VideoResolutionPreset =
        rawResolution === 'source' ||
        rawResolution === '1280x720' ||
        rawResolution === '1920x1080' ||
        rawResolution === '1080x1920'
          ? rawResolution
          : '1280x720';

      const parsedFontSize = Number.parseInt(String(req.body?.fontSize ?? '24'), 10);
      const fontSize =
        Number.isFinite(parsedFontSize) && parsedFontSize >= 12 && parsedFontSize <= 72
          ? parsedFontSize
          : 24;

      const parsedMarginV = Number.parseInt(String(req.body?.marginV ?? '28'), 10);
      const marginV =
        Number.isFinite(parsedMarginV) && parsedMarginV >= 0 && parsedMarginV <= 200
          ? parsedMarginV
          : 28;

      const parsedOutline = Number.parseInt(String(req.body?.outline ?? '2'), 10);
      const outline =
        Number.isFinite(parsedOutline) && parsedOutline >= 0 && parsedOutline <= 6
          ? parsedOutline
          : 2;

      const rawAlignment = String(req.body?.alignment ?? 'top');
      const alignment: SubtitleAlignment =
        rawAlignment === 'bottom' || rawAlignment === 'middle' ? rawAlignment : 'top';
      const assAlignment = alignment === 'top' ? 6 : alignment === 'middle' ? 10 : 2;

      const rawMaxChars = String(req.body?.maxCharsPerLine ?? '').trim();
      const parsedMaxChars = rawMaxChars ? Number.parseInt(rawMaxChars, 10) : NaN;
      const explicitMaxChars =
        Number.isFinite(parsedMaxChars) && parsedMaxChars >= 4 && parsedMaxChars <= 60
          ? parsedMaxChars
          : null;

      const rawFontName = String(req.body?.fontName ?? 'auto');
      const fontName: SubtitleFontOption = ALLOWED_SUBTITLE_FONTS.includes(
        rawFontName as SubtitleFontOption
      )
        ? (rawFontName as SubtitleFontOption)
        : 'auto';

      const rawCodec = String(req.body?.videoCodec ?? 'libx264');
      const videoCodec: VideoCodecOption = ALLOWED_VIDEO_CODECS.includes(
        rawCodec as VideoCodecOption
      )
        ? (rawCodec as VideoCodecOption)
        : 'libx264';

      if (!ffmpegCaps.encoders.includes(videoCodec)) {
        res.status(400).json({
          error: `選択された映像コーデック（${videoCodec}）はこの環境の FFmpeg で利用できません。利用可能なコーデック: ${ffmpegCaps.encoders.join(', ')}`,
        });
        return;
      }

      const rawPreset = String(req.body?.preset ?? 'slow');
      const preset: VideoPresetOption = ALLOWED_VIDEO_PRESETS.includes(
        rawPreset as VideoPresetOption
      )
        ? (rawPreset as VideoPresetOption)
        : 'slow';

      const parsedCrf = Number.parseInt(String(req.body?.crf ?? '30'), 10);
      const crf =
        Number.isFinite(parsedCrf) && parsedCrf >= 15 && parsedCrf <= 35
          ? parsedCrf
          : 30;

      const rawFps = String(req.body?.fps ?? 'auto');
      const fps: VideoFpsOption = ALLOWED_VIDEO_FPS.includes(rawFps as VideoFpsOption)
        ? (rawFps as VideoFpsOption)
        : 'auto';

      const rawAudioBitrate = String(req.body?.audioBitrate ?? '160k');
      const audioBitrate: AudioBitrateOption = ALLOWED_AUDIO_BITRATES.includes(
        rawAudioBitrate as AudioBitrateOption
      )
        ? (rawAudioBitrate as AudioBitrateOption)
        : '160k';

      const rawTune = String(req.body?.tune ?? 'stillimage');
      const tune: VideoTuneOption = ALLOWED_VIDEO_TUNES.includes(
        rawTune as VideoTuneOption
      )
        ? (rawTune as VideoTuneOption)
        : 'stillimage';

      const faststart = String(req.body?.faststart ?? 'true') !== 'false';

      req.setTimeout(0);
      res.setTimeout(0);

      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voicevox-video-'));
      const abortController = new AbortController();
      const onClientClose = () => {
        if (!res.writableFinished) {
          abortController.abort();
        }
      };
      res.on('close', onClientClose);

      let ffmpegCommandDisplay = '';

      try {
        const ffmpegBin = getFfmpegBin();

        // Fixed safe filenames inside isolated temp directory (never trust user filenames)
        const audioExt = audioMime === 'audio/wav' ? 'wav' : 'mp3';
        const audioFilename = `audio.${audioExt}`;
        const bgFilename = `background.${imageKind}`;
        const srtFilename = 'subtitles.srt';
        const outputFilename = 'output.mp4';

        await Promise.all([
          fs.writeFile(path.join(workDir, audioFilename), audioFile.buffer),
          fs.writeFile(path.join(workDir, bgFilename), imageFile.buffer),
        ]);

        const [audioDuration, animatedGif, sourceDims] = await Promise.all([
          probeAudioDuration(workDir, audioFilename, abortController.signal),
          imageKind === 'gif'
            ? isAnimatedGif(workDir, bgFilename, abortController.signal)
            : Promise.resolve(false),
          resolution === 'source'
            ? probeVideoDimensions(workDir, bgFilename, abortController.signal)
            : Promise.resolve(null),
        ]);

        const targetDims =
          resolution === 'source'
            ? (sourceDims ?? { width: 1280, height: 720 })
            : (() => {
                const [wStr, hStr] = resolution.split('x');
                return {
                  width: Number.parseInt(wStr, 10),
                  height: Number.parseInt(hStr, 10),
                };
              })();

        const maxUnitsPerLine =
          explicitMaxChars ??
          computeAutoMaxCharsPerLine(targetDims.width, targetDims.height, fontSize);
        const wrappedSrt = wrapSrtSubtitles(srtText, maxUnitsPerLine);
        await fs.writeFile(
          path.join(workDir, srtFilename),
          `${wrappedSrt}\n`,
          'utf-8'
        );

        const scaleFilter =
          resolution === 'source'
            ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1'
            : (() => {
                const [w, h] = resolution.split('x');
                return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`;
              })();

        const marginLR = targetDims.width < targetDims.height ? 12 : 20;
        const resolvedFontName =
          fontName === 'auto'
            ? process.platform === 'linux'
              ? 'Unifont-JP'
              : null
            : fontName;
        const fontStylePart = resolvedFontName ? `FontName=${resolvedFontName},` : '';
        const forceStyle = `${fontStylePart}FontSize=${fontSize},Alignment=${assAlignment},MarginV=${marginV},MarginL=${marginLR},MarginR=${marginLR},Outline=${outline},Shadow=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000`;

        const outputPixFmt = getOutputPixelFormat(videoCodec);
        const bgInputPath = path.join(workDir, bgFilename);
        const audioInputPath = path.join(workDir, audioFilename);
        const outputPath = path.join(workDir, outputFilename);
        const ffmpegArgs: string[] = ['-hide_banner', '-loglevel', 'error'];
        let vfFilter: string;

        if (animatedGif) {
          vfFilter = `${scaleFilter},subtitles=${srtFilename}:force_style='${forceStyle}',format=${outputPixFmt}`;
          ffmpegArgs.push('-stream_loop', '-1', '-i', bgInputPath);
        } else {
          // Pre-scale static background image (JPEG/PNG/static GIF) once so FFmpeg does not rescale thousands of frames
          const scaledBgFilename = 'bg_scaled.jpg';
          const scaledBgPath = path.join(workDir, scaledBgFilename);
          const bgScaleArgs = [
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            bgInputPath,
            '-vf',
            `${scaleFilter},format=yuv420p`,
            '-q:v',
            '2',
            '-frames:v',
            '1',
            '-y',
            scaledBgPath,
          ];
          ffmpegCommandDisplay = formatExecutedCommand(ffmpegBin, bgScaleArgs);
          await runProcess(ffmpegBin, bgScaleArgs, {
            cwd: workDir,
            timeoutMs: 30000,
            signal: abortController.signal,
          });

          const staticFps = fps === 'auto' ? '5' : fps;
          vfFilter = `subtitles=${srtFilename}:force_style='${forceStyle}',format=${outputPixFmt}`;
          ffmpegArgs.push('-loop', '1', '-framerate', staticFps, '-i', scaledBgPath);
        }

        ffmpegArgs.push('-i', audioInputPath);
        // Explicitly map background video and input audio (ignores any embedded MP3 album art)
        ffmpegArgs.push('-map', '0:v:0', '-map', '1:a:0');
        ffmpegArgs.push('-vf', vfFilter);
        if (animatedGif && fps !== 'auto') {
          ffmpegArgs.push('-r', fps);
        }
        ffmpegArgs.push(
          ...buildVideoCodecArgs(videoCodec, preset, crf, tune, animatedGif)
        );
        ffmpegArgs.push(
          '-pix_fmt',
          outputPixFmt,
          '-c:a',
          'aac',
          '-b:a',
          audioBitrate
        );
        if (faststart) {
          ffmpegArgs.push('-movflags', '+faststart');
        }

        if (audioDuration !== null) {
          ffmpegArgs.push('-t', audioDuration.toFixed(3));
        }
        ffmpegArgs.push('-shortest', '-y', outputPath);

        ffmpegCommandDisplay = formatExecutedCommand(ffmpegBin, ffmpegArgs);

        await runProcess(ffmpegBin, ffmpegArgs, {
          cwd: workDir,
          timeoutMs: 0,
          signal: abortController.signal,
        });
        const videoBuffer = await fs.readFile(outputPath);

        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Length', String(videoBuffer.length));
        res.setHeader('Content-Disposition', 'attachment; filename="video.mp4"');
        if (audioDuration !== null) {
          res.setHeader('X-Video-Duration', audioDuration.toFixed(3));
        }
        res.setHeader('X-Video-Max-Chars', String(maxUnitsPerLine));
        const asciiCmd = ffmpegCommandDisplay.replace(/[^\x20-\x7e]/g, '');
        if (asciiCmd) {
          res.setHeader('X-FFmpeg-Command', asciiCmd);
        }
        res.send(videoBuffer);
      } catch (err) {
        if (!res.headersSent) {
          const baseMessage =
            err instanceof Error
              ? err.message
              : 'FFmpeg による動画作成に失敗しました。';
          const message = ffmpegCommandDisplay
            ? `${baseMessage}\n実行コマンド: ${ffmpegCommandDisplay}`
            : baseMessage;
          res.status(500).json({ error: message });
        }
      } finally {
        res.off('close', onClientClose);
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  );

  // --- Real-time Progress Job Endpoints: Transcription (/api/transcribe/jobs/*) ---

  app.post(
    '/api/transcribe/jobs',
    (req: Request, res: Response, next: NextFunction) => {
      rawAudioParser(req, res, (err: unknown) => {
        if (err) {
          const status =
            typeof err === 'object' &&
            err !== null &&
            'status' in err &&
            typeof (err as { status?: unknown }).status === 'number'
              ? (err as { status: number }).status
              : 400;
          if (status === 413) {
            res.status(413).json({
              error:
                '音声ファイルサイズが上限（100MB）を超えています。MP3形式に変換するか、短い音声ファイルをお試しください。',
            });
            return;
          }
          res.status(400).json({ error: '音声データの読み込みに失敗しました。' });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({ error: '音声ファイルが空です。WAV または MP3 ファイルを選択してください。' });
        return;
      }

      const contentTypeHeader = String(req.headers['content-type'] ?? '');
      const detectedMime = detectAudioMimeType(req.body, contentTypeHeader);
      if (!detectedMime) {
        res.status(400).json({
          error: '未対応のファイル形式です。有効な WAV または MP3 ファイルを選択してください。',
        });
        return;
      }

      if (countActiveJobs() >= MAX_ACTIVE_JOBS) {
        res.status(429).json({
          error: '同時に実行できる処理数の上限に達しています。現在実行中の処理が完了してからお試しください。',
        });
        return;
      }

      const rawEngine = String(req.query.engine ?? 'whisper');
      const engine: 'whisper' | 'gemini' =
        rawEngine === 'gemini' ? 'gemini' : 'whisper';

      const rawFormat = String(req.query.format ?? 'plain');
      const format: TranscribeFormat =
        rawFormat === 'lines' ||
        rawFormat === 'timestamps' ||
        rawFormat === 'srt'
          ? rawFormat
          : 'plain';
      const diarize =
        engine === 'gemini' && String(req.query.diarize ?? 'false') === 'true';

      const rawModel = String(req.query.whisperModel ?? 'small');
      const whisperModel: WhisperModel =
        rawModel === 'tiny' ||
        rawModel === 'base' ||
        rawModel === 'small' ||
        rawModel === 'medium' ||
        rawModel === 'large-v3' ||
        rawModel === 'turbo'
          ? rawModel
          : 'small';

      const rawLang = String(req.query.language ?? 'ja');
      const language: WhisperLanguage =
        rawLang === 'en' || rawLang === 'auto' ? rawLang : 'ja';

      const rawDevice = String(req.query.device ?? 'auto');
      const whisperDevice: WhisperDevice =
        rawDevice === 'cpu' || rawDevice === 'cuda' ? rawDevice : 'auto';

      let whisperRunner: WhisperRunner | null = null;
      if (engine === 'whisper') {
        whisperRunner = await detectWhisperRunner();
        if (!whisperRunner) {
          res.status(503).json({
            error:
              'この環境に Whisper コマンド（whisper / python -m whisper）が見つかりません。ローカル PC に openai-whisper をインストールして本アプリを起動するか、エンジンを「Gemini API」へ切り替えてください。',
          });
          return;
        }
      } else if (req.body.length > 20 * 1024 * 1024) {
        res.status(413).json({
          error:
            'Gemini API での文字起こしは 20MB 以下が上限です。MP3形式に変換するか、短い音声ファイルでお試しください。',
        });
        return;
      }

      const audioBuffer = Buffer.from(req.body);
      const jobId = generateJobId();
      const abortController = new AbortController();
      const job: ManagedTranscribeJob = {
        id: jobId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        workDir: null,
        abortController,
        snapshot: {
          status: 'running',
          percent: 5,
          stage: '音声データを準備中...',
        },
        listeners: new Set(),
      };
      transcribeJobs.set(jobId, job);

      res.status(202).json({ jobId });

      void (async () => {
        let whisperCommandDisplay = '';
        try {
          if (engine === 'whisper' && whisperRunner) {
            const workDir = await fs.mkdtemp(
              path.join(os.tmpdir(), 'voicevox-whisper-')
            );
            job.workDir = workDir;

            const ext = detectedMime === 'audio/wav' ? 'wav' : 'mp3';
            const inputFilename = `input.${ext}`;
            await fs.writeFile(path.join(workDir, inputFilename), audioBuffer);

            updateTranscribeJob(job, {
              percent: 10,
              stage: '音声の長さを解析中...',
            });

            const audioDurationSec = await probeAudioDuration(
              workDir,
              inputFilename,
              abortController.signal
            );

            updateTranscribeJob(job, {
              percent: 14,
              stage: `ローカル Whisper（${whisperModel}）を読み込み中...`,
              detail:
                audioDurationSec !== null
                  ? `音声長 ${formatSecCompact(audioDurationSec)}`
                  : undefined,
            });

            const whisperArgs: string[] = [
              ...whisperRunner.prefixArgs,
              inputFilename,
              '--model',
              whisperModel,
              '--output_format',
              'json',
              '--output_dir',
              '.',
              '--verbose',
              'True',
            ];
            if (language !== 'auto') {
              whisperArgs.push('--language', language);
            }
            whisperArgs.push(...buildWhisperDeviceArgs(whisperDevice));
            whisperCommandDisplay = `${whisperRunner.command} ${whisperArgs.join(' ')}`;

            let stdoutLineBuffer = '';
            let latestEndSec = 0;

            await runProcess(whisperRunner.command, whisperArgs, {
              cwd: workDir,
              timeoutMs: 0,
              signal: abortController.signal,
              captureStdout: false,
              env: {
                ...process.env,
                PYTHONUTF8: '1',
                PYTHONIOENCODING: 'utf-8',
                PYTHONUNBUFFERED: '1',
              },
              onStdout: (chunk) => {
                stdoutLineBuffer += chunk;
                const lines = stdoutLineBuffer.split(/\r?\n/);
                stdoutLineBuffer = lines.pop() ?? '';
                const joined = lines.join('\n');
                const endSec = extractLatestWhisperEndSeconds(joined);
                if (endSec !== null && endSec > latestEndSec) {
                  latestEndSec = endSec;
                  if (audioDurationSec && audioDurationSec > 0) {
                    const ratio = Math.min(1, endSec / audioDurationSec);
                    const pct = Math.min(96, Math.round(16 + ratio * 80));
                    updateTranscribeJob(job, {
                      percent: pct,
                      stage: `ローカル Whisper で文字起こし中...`,
                      detail: `${formatSecCompact(endSec)} / ${formatSecCompact(audioDurationSec)}`,
                    });
                  } else {
                    updateTranscribeJob(job, {
                      percent: Math.min(92, job.snapshot.percent + 2),
                      stage: `ローカル Whisper で文字起こし中...`,
                      detail: `処理済み ${formatSecCompact(endSec)}`,
                    });
                  }
                }
              },
              onStderr: (chunk) => {
                const tqdmPct = extractLatestTqdmPercent(chunk);
                if (tqdmPct !== null) {
                  const pct = Math.min(96, Math.round(16 + (tqdmPct / 100) * 80));
                  updateTranscribeJob(job, {
                    percent: pct,
                    stage: `ローカル Whisper で文字起こし中...`,
                    detail: `${tqdmPct}%`,
                  });
                }
              },
            });

            updateTranscribeJob(job, {
              percent: 97,
              stage: '文字起こし結果を整形中...',
            });

            const jsonOutputPath = path.join(workDir, 'input.json');
            const rawJson = await fs.readFile(jsonOutputPath, 'utf-8');
            const parsed = JSON.parse(rawJson) as {
              text?: unknown;
              segments?: Array<{ start?: unknown; end?: unknown; text?: unknown }>;
            };

            const rawSegments = Array.isArray(parsed.segments)
              ? parsed.segments.map((seg) => ({
                  startSeconds: Number(seg.start ?? 0),
                  endSeconds: Number(seg.end ?? 0),
                  text: typeof seg.text === 'string' ? seg.text.trim() : '',
                }))
              : [];

            let text = '';
            if (format === 'plain') {
              text =
                typeof parsed.text === 'string' && parsed.text.trim()
                  ? parsed.text.trim()
                  : rawSegments.map((s) => s.text).filter(Boolean).join('');
            } else {
              const segments = sanitizeTimedSegments(rawSegments, audioDurationSec);
              text = formatTimedSegments(segments, format, false);
            }

            updateTranscribeJob(job, {
              status: 'completed',
              percent: 100,
              stage: '文字起こしが完了しました',
              result: {
                text,
                mimeType: detectedMime,
                bytes: audioBuffer.length,
                engine: 'whisper',
              },
            });
            return;
          }

          // Gemini API branch with real-time streaming progress
          updateTranscribeJob(job, {
            percent: 10,
            stage: '音声の長さを解析中...',
          });

          const audioDurationSec = await probeAudioDurationFromBuffer(
            audioBuffer,
            detectedMime
          );
          if (abortController.signal.aborted) {
            throw new Error('処理がキャンセルされました。');
          }

          const needsStructuredSegments = format !== 'plain' || diarize;
          const base64Audio = audioBuffer.toString('base64');

          updateTranscribeJob(job, {
            percent: 16,
            stage: 'Gemini API へ音声を送信中...',
            detail:
              audioDurationSec !== null
                ? `音声長 ${formatSecCompact(audioDurationSec)}`
                : undefined,
          });

          let lastErr: unknown = null;
          const maxAttempts = 2;

          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            // Smooth pre-token analysis ticker so user sees steady progress while Gemini analyzes audio
            const expectedAnalyzeMs = Math.min(
              45000,
              Math.max(5000, (audioDurationSec ?? 15) * 350)
            );
            const analyzeStart = Date.now();
            let hasReceivedTokens = false;
            const analyzeTicker = setInterval(() => {
              if (hasReceivedTokens || abortController.signal.aborted) return;
              const elapsed = Date.now() - analyzeStart;
              const ratio = 1 - Math.exp((-2.2 * elapsed) / expectedAnalyzeMs);
              const pct = Math.min(48, Math.round(18 + ratio * 30));
              updateTranscribeJob(job, {
                percent: pct,
                stage: 'Gemini で音声を解析中...',
                detail:
                  audioDurationSec !== null
                    ? `音声長 ${formatSecCompact(audioDurationSec)}`
                    : undefined,
              });
            }, 600);

            try {
              const ai = getGeminiClient();
              let text = '';

              if (!needsStructuredSegments) {
                const stream = await ai.models.generateContentStream({
                  model: 'gemini-3.5-transcribe',
                  contents: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: detectedMime,
                          data: base64Audio,
                        },
                      },
                      {
                        text: 'Transcribe this audio accurately in its original spoken language.',
                      },
                    ],
                  },
                });

                let accumulated = '';
                const estimatedChars = Math.max(40, (audioDurationSec ?? 15) * 5.5);
                for await (const chunk of stream) {
                  if (abortController.signal.aborted) {
                    throw new Error('処理がキャンセルされました。');
                  }
                  const partText = chunk.text ?? '';
                  if (partText) {
                    hasReceivedTokens = true;
                    accumulated += partText;
                    const ratio = Math.min(1, accumulated.length / estimatedChars);
                    const pct = Math.min(95, Math.round(48 + ratio * 47));
                    updateTranscribeJob(job, {
                      percent: pct,
                      stage: '文字起こし結果を生成中...',
                      detail: `${accumulated.length} 文字を受信中`,
                    });
                  }
                }
                text = accumulated.trim();
              } else {
                const timedPrompt = buildTimedTranscriptionPrompt(
                  format,
                  diarize,
                  audioDurationSec
                );
                const candidateModels: {
                  model: 'gemini-4-hydrogen' | 'gemini-3.1-flash-lite';
                  thinkingLevel: ThinkingLevel;
                }[] = [
                  { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW },
                  {
                    model: 'gemini-3.1-flash-lite',
                    thinkingLevel: ThinkingLevel.MINIMAL,
                  },
                ];

                let structuredResponseText: string | null = null;
                let modelErr: unknown = null;

                for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
                  const candidate = candidateModels[mIdx];
                  if (mIdx > 0) {
                    updateTranscribeJob(job, {
                      stage: '混雑のため代替モデルで処理中...',
                    });
                  }
                  try {
                    const stream = await ai.models.generateContentStream({
                      model: candidate.model,
                      contents: {
                        parts: [
                          {
                            inlineData: {
                              mimeType: detectedMime,
                              data: base64Audio,
                            },
                          },
                          { text: timedPrompt },
                        ],
                      },
                      config: {
                        thinkingConfig: { thinkingLevel: candidate.thinkingLevel },
                        responseMimeType: 'application/json',
                        responseSchema: {
                          type: Type.ARRAY,
                          items: {
                            type: Type.OBJECT,
                            properties: {
                              startSeconds: {
                                type: Type.NUMBER,
                                description: 'Start timestamp in seconds (e.g. 0.0)',
                              },
                              endSeconds: {
                                type: Type.NUMBER,
                                description: 'End timestamp in seconds (e.g. 2.5)',
                              },
                              speaker: {
                                type: Type.STRING,
                                description: 'Speaker label when diarization is requested',
                              },
                              text: {
                                type: Type.STRING,
                                description: 'Spoken text for this segment',
                              },
                            },
                            required: ['startSeconds', 'endSeconds', 'text'],
                          },
                        },
                      },
                    });

                    let accumulated = '';
                    let maxSeenEndSec = 0;
                    for await (const chunk of stream) {
                      if (abortController.signal.aborted) {
                        throw new Error('処理がキャンセルされました。');
                      }
                      const partText = chunk.text ?? '';
                      if (partText) {
                        hasReceivedTokens = true;
                        accumulated += partText;
                        const seenEnd = extractLatestEndSecondsFromJsonStream(accumulated);
                        if (seenEnd !== null && seenEnd > maxSeenEndSec) {
                          maxSeenEndSec = seenEnd;
                        }
                        if (audioDurationSec && audioDurationSec > 0 && maxSeenEndSec > 0) {
                          const ratio = Math.min(1, maxSeenEndSec / audioDurationSec);
                          const pct = Math.min(96, Math.round(48 + ratio * 48));
                          updateTranscribeJob(job, {
                            percent: pct,
                            stage: 'タイムスタンプ付きで文字起こし中...',
                            detail: `${formatSecCompact(maxSeenEndSec)} / ${formatSecCompact(audioDurationSec)}`,
                          });
                        } else {
                          const pct = Math.min(
                            92,
                            Math.round(48 + Math.min(1, accumulated.length / 4000) * 44)
                          );
                          updateTranscribeJob(job, {
                            percent: pct,
                            stage: '文字起こし結果を生成中...',
                          });
                        }
                      }
                    }

                    structuredResponseText = accumulated.trim() || '[]';
                    break;
                  } catch (err) {
                    modelErr = err;
                    const upperErr =
                      err instanceof Error ? err.message.toUpperCase() : '';
                    const isDemandSpike =
                      upperErr.includes('503') ||
                      upperErr.includes('UNAVAILABLE') ||
                      upperErr.includes('OVERLOADED') ||
                      upperErr.includes('HIGH DEMAND');
                    if (!isDemandSpike) {
                      throw err;
                    }
                  }
                }

                if (structuredResponseText === null) {
                  throw (
                    modelErr ??
                    new Error('文字起こしモデルが一時的に混雑しています。')
                  );
                }

                updateTranscribeJob(job, {
                  percent: 98,
                  stage: '字幕・テキストを整形中...',
                });

                const parsed: unknown = JSON.parse(structuredResponseText);
                const segments = sanitizeTimedSegments(parsed, audioDurationSec);
                text = formatTimedSegments(segments, format, diarize);
              }

              clearInterval(analyzeTicker);
              updateTranscribeJob(job, {
                status: 'completed',
                percent: 100,
                stage: '文字起こしが完了しました',
                result: {
                  text,
                  mimeType: detectedMime,
                  bytes: audioBuffer.length,
                  engine: 'gemini',
                },
              });
              return;
            } catch (err) {
              clearInterval(analyzeTicker);
              lastErr = err;
              if (abortController.signal.aborted) {
                throw err;
              }
              const msg = err instanceof Error ? err.message.toUpperCase() : '';
              const isRetryable =
                attempt < maxAttempts &&
                (msg.includes('503') ||
                  msg.includes('UNAVAILABLE') ||
                  msg.includes('TIMEOUT') ||
                  msg.includes('ECONNRESET'));
              if (isRetryable) {
                updateTranscribeJob(job, {
                  stage: '再接続してリトライ中...',
                });
                await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
                continue;
              }
              break;
            }
          }

          const failedStage = job.snapshot.stage;
          const classified = classifyGeminiError(lastErr);
          updateTranscribeJob(job, {
            status: 'failed',
            stage: 'エラーが発生しました',
            error: classified.message,
            errorDetails: buildErrorDetails(lastErr, {
              stage: failedStage,
              httpStatus: classified.status,
            }),
          });
        } catch (err) {
          const failedStage = job.snapshot.stage;
          if (abortController.signal.aborted) {
            updateTranscribeJob(job, {
              status: 'cancelled',
              stage: '中止されました',
              error: '処理がキャンセルされました。',
            });
          } else {
            const classified =
              engine === 'gemini' ? classifyGeminiError(err) : null;
            const whisperTimedOutHint =
              engine === 'whisper' &&
              err instanceof ProcessFailureError &&
              err.timedOut
                ? ' CPU 実行ではモデルが大きいと時間がかかります。モデルを「tiny」または「base」に変更するか、NVIDIA GPU がある場合はデバイスで「CUDA（GPU）」をお試しください。'
                : '';
            const msg =
              engine === 'whisper'
                ? err instanceof Error
                  ? `ローカル Whisper の実行に失敗しました: ${err.message}${whisperTimedOutHint}`
                  : 'ローカル Whisper の実行に失敗しました。'
                : (classified?.message ?? '文字起こしの実行中にエラーが発生しました。');
            updateTranscribeJob(job, {
              status: 'failed',
              stage: 'エラーが発生しました',
              error: msg,
              errorDetails: buildErrorDetails(err, {
                stage: failedStage,
                command: whisperCommandDisplay || undefined,
                httpStatus: classified?.status,
              }),
            });
          }
        } finally {
          await cleanupTranscribeJobFiles(job);
        }
      })();
    }
  );

  app.get('/api/transcribe/jobs/:jobId/events', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId ?? '');
    if (!JOB_ID_PATTERN.test(jobId)) {
      res.status(400).json({ error: 'ジョブ ID の形式が不正です。' });
      return;
    }
    const job = transcribeJobs.get(jobId);
    if (!job) {
      res.status(404).json({ error: '指定された文字起こしジョブが見つかりません。' });
      return;
    }
    attachSseToJob(req, res, () => job.snapshot, job.listeners);
  });

  app.delete('/api/transcribe/jobs/:jobId', async (req: Request, res: Response) => {
    const jobId = String(req.params.jobId ?? '');
    if (!JOB_ID_PATTERN.test(jobId)) {
      res.status(400).json({ error: 'ジョブ ID の形式が不正です。' });
      return;
    }
    const job = transcribeJobs.get(jobId);
    if (!job) {
      res.status(204).end();
      return;
    }
    job.abortController.abort();
    updateTranscribeJob(job, {
      status: 'cancelled',
      stage: '中止されました',
    });
    await cleanupTranscribeJobFiles(job);
    transcribeJobs.delete(jobId);
    res.status(204).end();
  });

  // --- Real-time Progress Job Endpoints: Video Creation (/api/video/jobs/*) ---

  app.post(
    '/api/video/jobs',
    (req: Request, res: Response, next: NextFunction) => {
      videoUpload(req, res, (err: unknown) => {
        if (err) {
          if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
            res.status(413).json({
              error: 'ファイルサイズが上限（100MB）を超えています。より小さいファイルを選択してください。',
            });
            return;
          }
          res.status(400).json({ error: 'アップロードファイルの読み込みに失敗しました。' });
          return;
        }
        next();
      });
    },
    async (req: Request, res: Response) => {
      const files = req.files as
        | Record<string, Express.Multer.File[]>
        | undefined;
      const audioFile = files?.audio?.[0];
      const imageFile = files?.image?.[0];
      const subtitleFile = files?.subtitle?.[0];

      if (!audioFile || !imageFile || !subtitleFile) {
        res.status(400).json({
          error: '音声（WAV/MP3）、背景画像（JPEG/PNG/GIF）、字幕（SRT）の3ファイルをすべて選択してください。',
        });
        return;
      }

      if (audioFile.buffer.length > 100 * 1024 * 1024) {
        res.status(413).json({ error: '音声ファイルは 100MB 以下にしてください。' });
        return;
      }
      if (imageFile.buffer.length > 20 * 1024 * 1024) {
        res.status(413).json({ error: '背景画像は 20MB 以下にしてください。' });
        return;
      }
      if (subtitleFile.buffer.length > 5 * 1024 * 1024) {
        res.status(413).json({ error: 'SRT ファイルは 5MB 以下にしてください。' });
        return;
      }

      const audioMime = detectAudioMimeType(audioFile.buffer, audioFile.mimetype || '');
      if (!audioMime) {
        res.status(400).json({
          error: '音声ファイルは有効な WAV または MP3 形式で指定してください。',
        });
        return;
      }

      const imageKind = detectImageKind(imageFile.buffer);
      if (!imageKind) {
        res.status(400).json({
          error: '背景画像は有効な JPEG・PNG・GIF 形式で指定してください。',
        });
        return;
      }

      const srtText = decodeSrtBuffer(subtitleFile.buffer).trim();
      if (!srtText || !srtText.includes('-->')) {
        res.status(400).json({
          error: 'SRT ファイルの形式が正しくありません（タイムコード "-->" が見つかりません）。',
        });
        return;
      }

      if (countActiveJobs() >= MAX_ACTIVE_JOBS) {
        res.status(429).json({
          error: '同時に実行できる処理数の上限に達しています。現在実行中の処理が完了してからお試しください。',
        });
        return;
      }

      const ffmpegCaps = await detectFfmpegCapabilities();
      if (!ffmpegCaps.available) {
        res.status(503).json({
          error:
            'この環境に FFmpeg が見つかりません。ローカル PC に FFmpeg をインストールして PATH を通すか（または .env の FFMPEG_PATH に設定）、モードを「ローカル PC 用コマンド生成」へ切り替えてください。',
        });
        return;
      }

      const rawResolution = String(req.body?.resolution ?? '1280x720');
      const resolution: VideoResolutionPreset =
        rawResolution === 'source' ||
        rawResolution === '1280x720' ||
        rawResolution === '1920x1080' ||
        rawResolution === '1080x1920'
          ? rawResolution
          : '1280x720';

      const parsedFontSize = Number.parseInt(String(req.body?.fontSize ?? '24'), 10);
      const fontSize =
        Number.isFinite(parsedFontSize) && parsedFontSize >= 12 && parsedFontSize <= 72
          ? parsedFontSize
          : 24;

      const parsedMarginV = Number.parseInt(String(req.body?.marginV ?? '28'), 10);
      const marginV =
        Number.isFinite(parsedMarginV) && parsedMarginV >= 0 && parsedMarginV <= 200
          ? parsedMarginV
          : 28;

      const parsedOutline = Number.parseInt(String(req.body?.outline ?? '2'), 10);
      const outline =
        Number.isFinite(parsedOutline) && parsedOutline >= 0 && parsedOutline <= 6
          ? parsedOutline
          : 2;

      const rawAlignment = String(req.body?.alignment ?? 'top');
      const alignment: SubtitleAlignment =
        rawAlignment === 'bottom' || rawAlignment === 'middle' ? rawAlignment : 'top';
      const assAlignment = alignment === 'top' ? 6 : alignment === 'middle' ? 10 : 2;

      const rawMaxChars = String(req.body?.maxCharsPerLine ?? '').trim();
      const parsedMaxChars = rawMaxChars ? Number.parseInt(rawMaxChars, 10) : NaN;
      const explicitMaxChars =
        Number.isFinite(parsedMaxChars) && parsedMaxChars >= 4 && parsedMaxChars <= 60
          ? parsedMaxChars
          : null;

      const rawFontName = String(req.body?.fontName ?? 'auto');
      const fontName: SubtitleFontOption = ALLOWED_SUBTITLE_FONTS.includes(
        rawFontName as SubtitleFontOption
      )
        ? (rawFontName as SubtitleFontOption)
        : 'auto';

      const rawCodec = String(req.body?.videoCodec ?? 'libx264');
      const videoCodec: VideoCodecOption = ALLOWED_VIDEO_CODECS.includes(
        rawCodec as VideoCodecOption
      )
        ? (rawCodec as VideoCodecOption)
        : 'libx264';

      if (!ffmpegCaps.encoders.includes(videoCodec)) {
        res.status(400).json({
          error: `選択された映像コーデック（${videoCodec}）はこの環境の FFmpeg で利用できません。利用可能なコーデック: ${ffmpegCaps.encoders.join(', ')}`,
        });
        return;
      }

      const rawPreset = String(req.body?.preset ?? 'slow');
      const preset: VideoPresetOption = ALLOWED_VIDEO_PRESETS.includes(
        rawPreset as VideoPresetOption
      )
        ? (rawPreset as VideoPresetOption)
        : 'slow';

      const parsedCrf = Number.parseInt(String(req.body?.crf ?? '30'), 10);
      const crf =
        Number.isFinite(parsedCrf) && parsedCrf >= 15 && parsedCrf <= 35
          ? parsedCrf
          : 30;

      const rawFps = String(req.body?.fps ?? 'auto');
      const fps: VideoFpsOption = ALLOWED_VIDEO_FPS.includes(rawFps as VideoFpsOption)
        ? (rawFps as VideoFpsOption)
        : 'auto';

      const rawAudioBitrate = String(req.body?.audioBitrate ?? '160k');
      const audioBitrate: AudioBitrateOption = ALLOWED_AUDIO_BITRATES.includes(
        rawAudioBitrate as AudioBitrateOption
      )
        ? (rawAudioBitrate as AudioBitrateOption)
        : '160k';

      const rawTune = String(req.body?.tune ?? 'stillimage');
      const tune: VideoTuneOption = ALLOWED_VIDEO_TUNES.includes(
        rawTune as VideoTuneOption
      )
        ? (rawTune as VideoTuneOption)
        : 'stillimage';

      const faststart = String(req.body?.faststart ?? 'true') !== 'false';

      const audioBuffer = Buffer.from(audioFile.buffer);
      const imageBuffer = Buffer.from(imageFile.buffer);

      const jobId = generateJobId();
      const abortController = new AbortController();
      const job: ManagedVideoJob = {
        id: jobId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        workDir: null,
        outputPath: null,
        abortController,
        snapshot: {
          status: 'running',
          percent: 8,
          stage: '作業ファイルを準備中...',
        },
        listeners: new Set(),
      };
      videoJobs.set(jobId, job);

      res.status(202).json({ jobId });

      void (async () => {
        let ffmpegCommandDisplay = '';
        try {
          const workDir = await fs.mkdtemp(
            path.join(os.tmpdir(), 'voicevox-video-')
          );
          job.workDir = workDir;
          const ffmpegBin = getFfmpegBin();

          const audioExt = audioMime === 'audio/wav' ? 'wav' : 'mp3';
          const audioFilename = `audio.${audioExt}`;
          const bgFilename = `background.${imageKind}`;
          const srtFilename = 'subtitles.srt';
          const outputFilename = 'output.mp4';

          await Promise.all([
            fs.writeFile(path.join(workDir, audioFilename), audioBuffer),
            fs.writeFile(path.join(workDir, bgFilename), imageBuffer),
          ]);

          updateVideoJob(job, {
            percent: 11,
            stage: '音声長・画像サイズを解析中...',
          });

          const [audioDuration, animatedGif, sourceDims] = await Promise.all([
            probeAudioDuration(workDir, audioFilename, abortController.signal),
            imageKind === 'gif'
              ? isAnimatedGif(workDir, bgFilename, abortController.signal)
              : Promise.resolve(false),
            resolution === 'source'
              ? probeVideoDimensions(workDir, bgFilename, abortController.signal)
              : Promise.resolve(null),
          ]);

          const targetDims =
            resolution === 'source'
              ? (sourceDims ?? { width: 1280, height: 720 })
              : (() => {
                  const [wStr, hStr] = resolution.split('x');
                  return {
                    width: Number.parseInt(wStr, 10),
                    height: Number.parseInt(hStr, 10),
                  };
                })();

          const maxUnitsPerLine =
            explicitMaxChars ??
            computeAutoMaxCharsPerLine(targetDims.width, targetDims.height, fontSize);
          const wrappedSrt = wrapSrtSubtitles(srtText, maxUnitsPerLine);
          await fs.writeFile(
            path.join(workDir, srtFilename),
            `${wrappedSrt}\n`,
            'utf-8'
          );

          const scaleFilter =
            resolution === 'source'
              ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1'
              : (() => {
                  const [w, h] = resolution.split('x');
                  return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`;
                })();

          const marginLR = targetDims.width < targetDims.height ? 12 : 20;
          const resolvedFontName =
            fontName === 'auto'
              ? process.platform === 'linux'
                ? 'Unifont-JP'
                : null
              : fontName;
          const fontStylePart = resolvedFontName ? `FontName=${resolvedFontName},` : '';
          const forceStyle = `${fontStylePart}FontSize=${fontSize},Alignment=${assAlignment},MarginV=${marginV},MarginL=${marginLR},MarginR=${marginLR},Outline=${outline},Shadow=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000`;

          const executedCommands: ExecutedFfmpegStep[] = [];
          const bgInputPath = path.join(workDir, bgFilename);
          const audioInputPath = path.join(workDir, audioFilename);
          const outputPath = path.join(workDir, outputFilename);

          const execArgs: string[] = [
            '-hide_banner',
            '-loglevel',
            'error',
            '-nostats',
            '-progress',
            'pipe:1',
          ];
          const outputPixFmt = getOutputPixelFormat(videoCodec);
          let vfFilter: string;

          if (animatedGif) {
            vfFilter = `${scaleFilter},subtitles=${srtFilename}:force_style='${forceStyle}',format=${outputPixFmt}`;
            execArgs.push('-stream_loop', '-1', '-i', bgInputPath);
          } else {
            const scaledBgFilename = 'bg_scaled.jpg';
            const scaledBgPath = path.join(workDir, scaledBgFilename);
            const bgScaleArgs: string[] = [
              '-hide_banner',
              '-loglevel',
              'error',
              '-i',
              bgInputPath,
              '-vf',
              `${scaleFilter},format=yuv420p`,
              '-q:v',
              '2',
              '-frames:v',
              '1',
              '-y',
              scaledBgPath,
            ];
            const bgScaleCommand = formatExecutedCommand(ffmpegBin, bgScaleArgs);
            ffmpegCommandDisplay = bgScaleCommand;
            executedCommands.push({
              label: '背景画像の最適化',
              executable: ffmpegBin,
              args: [...bgScaleArgs],
              cwd: workDir,
              command: bgScaleCommand,
            });

            updateVideoJob(job, {
              percent: 14,
              stage: '背景画像を最適化中...',
              executedCommand: bgScaleCommand,
              executedCommands: [...executedCommands],
            });

            await runProcess(ffmpegBin, bgScaleArgs, {
              cwd: workDir,
              timeoutMs: 30000,
              signal: abortController.signal,
            });

            const staticFps = fps === 'auto' ? '5' : fps;
            vfFilter = `subtitles=${srtFilename}:force_style='${forceStyle}',format=${outputPixFmt}`;
            execArgs.push('-loop', '1', '-framerate', staticFps, '-i', scaledBgPath);
          }

          execArgs.push(
            '-i',
            audioInputPath,
            '-map',
            '0:v:0',
            '-map',
            '1:a:0',
            '-vf',
            vfFilter
          );
          if (animatedGif && fps !== 'auto') {
            execArgs.push('-r', fps);
          }
          execArgs.push(
            ...buildVideoCodecArgs(videoCodec, preset, crf, tune, animatedGif),
            '-pix_fmt',
            outputPixFmt,
            '-c:a',
            'aac',
            '-b:a',
            audioBitrate
          );
          if (faststart) {
            execArgs.push('-movflags', '+faststart');
          }
          if (audioDuration !== null) {
            execArgs.push('-t', audioDuration.toFixed(3));
          }
          execArgs.push('-shortest', '-y', outputPath);

          ffmpegCommandDisplay = formatExecutedCommand(ffmpegBin, execArgs);
          executedCommands.push({
            label: '動画エンコード',
            executable: ffmpegBin,
            args: [...execArgs],
            cwd: workDir,
            command: ffmpegCommandDisplay,
          });

          updateVideoJob(job, {
            percent: 16,
            stage: 'FFmpeg で動画をエンコード中...',
            detail:
              audioDuration !== null
                ? `00:00 / ${formatSecCompact(audioDuration)}`
                : undefined,
            executedCommand: ffmpegCommandDisplay,
            executedCommands: [...executedCommands],
          });

          let progressBuf = '';
          let currentOutTimeSec: number | null = null;
          let currentSpeed = '';

          await runProcess(ffmpegBin, execArgs, {
            cwd: workDir,
            timeoutMs: 0,
            signal: abortController.signal,
            captureStdout: false,
            onStdout: (chunk) => {
              progressBuf += chunk;
              const lines = progressBuf.split(/\r?\n/);
              progressBuf = lines.pop() ?? '';

              for (const rawLine of lines) {
                const eqIdx = rawLine.indexOf('=');
                if (eqIdx === -1) continue;
                const key = rawLine.slice(0, eqIdx).trim();
                const val = rawLine.slice(eqIdx + 1).trim();

                if (key === 'out_time_us' && val !== 'N/A') {
                  const us = Number.parseInt(val, 10);
                  if (Number.isFinite(us) && us >= 0) {
                    currentOutTimeSec = us / 1_000_000;
                  }
                } else if (
                  key === 'out_time' &&
                  val !== 'N/A' &&
                  currentOutTimeSec === null
                ) {
                  const parsed = parseClockTimeToSeconds(val);
                  if (parsed !== null) currentOutTimeSec = parsed;
                } else if (key === 'speed' && val !== 'N/A') {
                  currentSpeed = val;
                } else if (key === 'progress') {
                  if (val === 'end') {
                    updateVideoJob(job, {
                      percent: 98,
                      stage: 'MP4 ファイルを仕上げ中...',
                    });
                  } else if (currentOutTimeSec !== null) {
                    if (audioDuration && audioDuration > 0) {
                      const ratio = Math.min(
                        1,
                        Math.max(0, currentOutTimeSec / audioDuration)
                      );
                      const pct = Math.min(97, Math.round(16 + ratio * 81));
                      const speedPart = currentSpeed ? ` · ${currentSpeed}` : '';
                      updateVideoJob(job, {
                        percent: pct,
                        stage: 'FFmpeg で動画をエンコード中...',
                        detail: `${formatSecCompact(currentOutTimeSec)} / ${formatSecCompact(audioDuration)}${speedPart}`,
                      });
                    } else {
                      updateVideoJob(job, {
                        percent: Math.min(94, job.snapshot.percent + 1),
                        stage: 'FFmpeg で動画をエンコード中...',
                        detail: `処理済み ${formatSecCompact(currentOutTimeSec)}`,
                      });
                    }
                  }
                  currentOutTimeSec = null;
                }
              }
            },
          });

          job.outputPath = outputPath;

          updateVideoJob(job, {
            status: 'completed',
            percent: 100,
            stage: '動画の作成が完了しました',
            durationSec: audioDuration,
            appliedMaxChars: maxUnitsPerLine,
            executedCommand: ffmpegCommandDisplay || null,
            executedCommands: [...executedCommands],
          });
        } catch (err) {
          const failedStage = job.snapshot.stage;
          await cleanupVideoJobFiles(job);
          if (abortController.signal.aborted) {
            updateVideoJob(job, {
              status: 'cancelled',
              stage: '中止されました',
              error: '処理がキャンセルされました。',
            });
          } else {
            const baseMessage =
              err instanceof Error
                ? err.message
                : 'FFmpeg による動画作成に失敗しました。';
            updateVideoJob(job, {
              status: 'failed',
              stage: 'エラーが発生しました',
              error: baseMessage,
              errorDetails: buildErrorDetails(err, {
                stage: failedStage,
                command: ffmpegCommandDisplay || undefined,
              }),
            });
          }
        }
      })();
    }
  );

  app.get('/api/video/jobs/:jobId/events', (req: Request, res: Response) => {
    const jobId = String(req.params.jobId ?? '');
    if (!JOB_ID_PATTERN.test(jobId)) {
      res.status(400).json({ error: 'ジョブ ID の形式が不正です。' });
      return;
    }
    const job = videoJobs.get(jobId);
    if (!job) {
      res.status(404).json({ error: '指定された動画作成ジョブが見つかりません。' });
      return;
    }
    attachSseToJob(req, res, () => job.snapshot, job.listeners);
  });

  app.get('/api/video/jobs/:jobId/result', async (req: Request, res: Response) => {
    const jobId = String(req.params.jobId ?? '');
    if (!JOB_ID_PATTERN.test(jobId)) {
      res.status(400).json({ error: 'ジョブ ID の形式が不正です。' });
      return;
    }
    const job = videoJobs.get(jobId);
    if (!job || job.snapshot.status !== 'completed' || !job.outputPath) {
      res.status(404).json({ error: '完成した動画ファイルが見つかりません。' });
      return;
    }

    try {
      const stat = await fs.stat(job.outputPath);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Length', String(stat.size));
      res.setHeader('Content-Disposition', 'attachment; filename="video.mp4"');
      if (job.snapshot.durationSec !== undefined && job.snapshot.durationSec !== null) {
        res.setHeader('X-Video-Duration', job.snapshot.durationSec.toFixed(3));
      }
      if (job.snapshot.appliedMaxChars) {
        res.setHeader('X-Video-Max-Chars', String(job.snapshot.appliedMaxChars));
      }
      if (job.snapshot.executedCommand) {
        const asciiCmd = job.snapshot.executedCommand.replace(/[^\x20-\x7e]/g, '');
        if (asciiCmd) {
          res.setHeader('X-FFmpeg-Command', asciiCmd);
        }
      }

      const stream = createReadStream(job.outputPath);
      const finalize = () => {
        videoJobs.delete(jobId);
        void cleanupVideoJobFiles(job);
      };
      stream.on('error', () => {
        if (!res.headersSent) {
          res.status(500).json({ error: '動画ファイルの読み込みに失敗しました。' });
        }
        finalize();
      });
      res.on('finish', finalize);
      res.on('close', finalize);
      stream.pipe(res);
    } catch {
      videoJobs.delete(jobId);
      await cleanupVideoJobFiles(job);
      if (!res.headersSent) {
        res.status(404).json({ error: '完成した動画ファイルが見つかりません。' });
      }
    }
  });

  app.delete('/api/video/jobs/:jobId', async (req: Request, res: Response) => {
    const jobId = String(req.params.jobId ?? '');
    if (!JOB_ID_PATTERN.test(jobId)) {
      res.status(400).json({ error: 'ジョブ ID の形式が不正です。' });
      return;
    }
    const job = videoJobs.get(jobId);
    if (!job) {
      res.status(204).end();
      return;
    }
    job.abortController.abort();
    updateVideoJob(job, {
      status: 'cancelled',
      stage: '中止されました',
    });
    await cleanupVideoJobFiles(job);
    videoJobs.delete(jobId);
    res.status(204).end();
  });

  // --- CeVIO AI & A.I.VOICE External TTS Integration ---

  const EXTERNAL_TTS_ALLOWED_ENDPOINTS: Record<string, 'GET' | 'POST'> = {
    '/health': 'GET',
    '/speakers': 'GET',
    '/synthesize': 'POST',
    '/speech/start': 'POST',
    '/speech/poll': 'POST',
    '/speech/stop': 'POST',
  };

  function clampNum(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function splitTextForCevioServer(text: string, maxChars = 180): string[] {
    const trimmed = text.trim();
    if (!trimmed) return [];
    if (trimmed.length <= maxChars) return [trimmed];

    const chunks: string[] = [];
    let current = '';
    const segments = trimmed.split(/(?<=[。！？!?、\n])/);
    for (const seg of segments) {
      if (!seg) continue;
      if ((current + seg).length <= maxChars) {
        current += seg;
      } else {
        if (current.trim()) chunks.push(current.trim());
        if (seg.length <= maxChars) {
          current = seg;
        } else {
          for (let i = 0; i < seg.length; i += maxChars) {
            const slice = seg.slice(i, i + maxChars).trim();
            if (slice) chunks.push(slice);
          }
          current = '';
        }
      }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks.length > 0 ? chunks : [trimmed.slice(0, maxChars)];
  }

  function concatPcmWavBuffers(buffers: Buffer[]): Buffer {
    if (buffers.length === 1) return buffers[0];

    interface ParsedWav {
      numChannels: number;
      sampleRate: number;
      bitsPerSample: number;
      pcm: Buffer;
    }

    const parseOne = (buf: Buffer): ParsedWav | null => {
      if (buf.length < 44) return null;
      if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
        return null;
      }
      let offset = 12;
      let audioFormat = 1;
      let numChannels = 1;
      let sampleRate = 48000;
      let bitsPerSample = 16;
      let pcm: Buffer | null = null;

      while (offset + 8 <= buf.length) {
        const chunkId = buf.toString('ascii', offset, offset + 4);
        const chunkSize = buf.readUInt32LE(offset + 4);
        const dataStart = offset + 8;
        const dataEnd = Math.min(buf.length, dataStart + chunkSize);

        if (chunkId === 'fmt ' && dataEnd - dataStart >= 16) {
          audioFormat = buf.readUInt16LE(dataStart);
          numChannels = buf.readUInt16LE(dataStart + 2);
          sampleRate = buf.readUInt32LE(dataStart + 4);
          bitsPerSample = buf.readUInt16LE(dataStart + 14);
        } else if (chunkId === 'data') {
          pcm = buf.subarray(dataStart, dataEnd);
        }

        offset = dataStart + chunkSize + (chunkSize % 2);
      }

      if (audioFormat !== 1 || !pcm) return null;
      return { numChannels, sampleRate, bitsPerSample, pcm };
    };

    const parsed = buffers.map(parseOne);
    const first = parsed[0];
    if (
      !first ||
      parsed.some(
        (p) =>
          !p ||
          p.numChannels !== first.numChannels ||
          p.sampleRate !== first.sampleRate ||
          p.bitsPerSample !== first.bitsPerSample
      )
    ) {
      return buffers[0];
    }

    const totalPcmBytes = parsed.reduce((sum, p) => sum + (p?.pcm.length ?? 0), 0);
    const out = Buffer.alloc(44 + totalPcmBytes);
    const byteRate = first.sampleRate * first.numChannels * (first.bitsPerSample / 8);
    const blockAlign = first.numChannels * (first.bitsPerSample / 8);

    out.write('RIFF', 0, 'ascii');
    out.writeUInt32LE(36 + totalPcmBytes, 4);
    out.write('WAVE', 8, 'ascii');
    out.write('fmt ', 12, 'ascii');
    out.writeUInt32LE(16, 16);
    out.writeUInt16LE(1, 20);
    out.writeUInt16LE(first.numChannels, 22);
    out.writeUInt32LE(first.sampleRate, 24);
    out.writeUInt32LE(byteRate, 28);
    out.writeUInt16LE(blockAlign, 32);
    out.writeUInt16LE(first.bitsPerSample, 34);
    out.write('data', 36, 'ascii');
    out.writeUInt32LE(totalPcmBytes, 40);

    let cursor = 44;
    for (const p of parsed) {
      if (!p) continue;
      p.pcm.copy(out, cursor);
      cursor += p.pcm.length;
    }
    return out;
  }

  function getPcmWavDurationSeconds(buf: Buffer): number | null {
    if (buf.length < 44) return null;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
      return null;
    }
    let offset = 12;
    let numChannels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataBytes = 0;

    while (offset + 8 <= buf.length) {
      const chunkId = buf.toString('ascii', offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      const dataEnd = Math.min(buf.length, dataStart + chunkSize);

      if (chunkId === 'fmt ' && dataEnd - dataStart >= 16) {
        numChannels = buf.readUInt16LE(dataStart + 2);
        sampleRate = buf.readUInt32LE(dataStart + 4);
        bitsPerSample = buf.readUInt16LE(dataStart + 14);
      } else if (chunkId === 'data') {
        dataBytes = Math.max(0, dataEnd - dataStart);
      }
      offset = dataStart + chunkSize + (chunkSize % 2);
    }

    const bytesPerFrame = (numChannels * bitsPerSample) / 8;
    if (bytesPerFrame <= 0 || sampleRate <= 0 || dataBytes <= 0) {
      return null;
    }
    return dataBytes / (bytesPerFrame * sampleRate);
  }

  interface BatchAudioResultEntry {
    tmpDir: string;
    filePath: string;
    size: number;
    timer: ReturnType<typeof setTimeout>;
  }

  const batchAudioResults = new Map<string, BatchAudioResultEntry>();

  async function registerBatchAudioResult(wavBuffer: Buffer): Promise<string> {
    const id = crypto.randomUUID();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vv-batch-wav-'));
    const filePath = path.join(tmpDir, 'merged.wav');
    await fs.writeFile(filePath, wavBuffer);

    const timer = setTimeout(() => {
      const entry = batchAudioResults.get(id);
      if (entry) {
        batchAudioResults.delete(id);
        void fs.rm(entry.tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    }, 10 * 60 * 1000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    batchAudioResults.set(id, {
      tmpDir,
      filePath,
      size: wavBuffer.length,
      timer,
    });
    return id;
  }

  app.get('/api/tts/batch-result/:id', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      res.status(400).json({ error: '不正なバッチ結果 ID です。' });
      return;
    }
    const entry = batchAudioResults.get(id);
    if (!entry) {
      res.status(404).json({ error: '生成済み音声が見つからないか、有効期限が切れています。' });
      return;
    }
    batchAudioResults.delete(id);
    clearTimeout(entry.timer);

    const cleanup = () => {
      void fs.rm(entry.tmpDir, { recursive: true, force: true }).catch(() => {});
    };

    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', String(entry.size));
    res.setHeader('Cache-Control', 'no-store');
    const stream = createReadStream(entry.filePath);
    stream.on('error', () => {
      cleanup();
      if (!res.headersSent) {
        res.status(500).json({ error: '生成済み音声の読み込みに失敗しました。' });
      } else {
        res.end();
      }
    });
    res.on('close', cleanup);
    res.on('finish', cleanup);
    stream.pipe(res);
  });

  function resolveWindowsPowerShellExe(): string {
    if (process.platform === 'win32' && process.arch === 'ia32' && process.env.PROCESSOR_ARCHITEW6432) {
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const sysnativePs = path.join(sysRoot, 'Sysnative', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      if (existsSync(sysnativePs)) {
        return sysnativePs;
      }
    }
    return 'powershell.exe';
  }

  let cevioLocalQueue: Promise<void> = Promise.resolve();

  function enqueueCevioLocalTask<T>(
    task: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const run = async (): Promise<T> => {
      if (signal?.aborted) {
        throw new Error('処理がキャンセルされました。');
      }
      return await task();
    };
    const next = cevioLocalQueue.then(run, run);
    cevioLocalQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async function runWindowsPowerShellScript(
    scriptContent: string,
    payload: Record<string, unknown>,
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number | null;
    }
  ): Promise<{ jsonText: string; stdout: string; stderr: string; lastStage: string }> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vv-ext-tts-'));
    const scriptPath = path.join(tempDir, 'run.ps1');
    const payloadPath = path.join(tempDir, 'payload.json');
    const outPath = path.join(tempDir, 'out.json');
    const stdoutPath = path.join(tempDir, 'stdout.log');
    const stderrPath = path.join(tempDir, 'stderr.log');
    const stagePath = path.join(tempDir, 'stage.txt');
    const stdoutFh = await fs.open(stdoutPath, 'w');
    const stderrFh = await fs.open(stderrPath, 'w');
    try {
      await fs.writeFile(scriptPath, `\uFEFF${scriptContent}`, 'utf8');
      await fs.writeFile(
        payloadPath,
        `\uFEFF${JSON.stringify({ ...payload, stagePath })}`,
        'utf8'
      );

      const psExe = resolveWindowsPowerShellExe();
      const psArgs = [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-STA',
        '-File',
        scriptPath,
        '-PayloadPath',
        payloadPath,
        '-OutPath',
        outPath,
      ];

      await new Promise<void>((resolve, reject) => {
        const child = spawn(psExe, psArgs, {
          cwd: tempDir,
          shell: false,
          stdio: ['ignore', stdoutFh.fd, stderrFh.fd],
        });

        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const cleanupListeners = () => {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          options?.signal?.removeEventListener('abort', onAbort);
        };

        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          try {
            child.kill();
          } catch {
            // ignore
          }
          reject(new Error('処理がキャンセルされました。'));
        };

        if (options?.signal) {
          if (options.signal.aborted) {
            onAbort();
            return;
          }
          options.signal.addEventListener('abort', onAbort, { once: true });
        }

        const timeoutMs = options?.timeoutMs ?? 0;
        if (typeof timeoutMs === 'number' && timeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            try {
              child.kill();
            } catch {
              // ignore
            }
            reject(
              new ProcessFailureError(
                `${psExe} の処理が最大実行時間（${formatTimeoutDuration(timeoutMs)}）を超過してタイムアウトしました。`,
                {
                  command: psExe,
                  exitCode: null,
                  stderr: '',
                  timedOut: true,
                }
              )
            );
          }, timeoutMs);
        }

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          reject(err);
        });

        // Listen on 'exit' (not 'close') with file-backed stdio so even if CeVIO AI.exe
        // is spawned by StartHost($false) and inherits handles, Node never hangs waiting for close.
        child.on('exit', (code) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          if (code === 0) {
            resolve();
          } else {
            reject(
              new ProcessFailureError(
                `${psExe} が終了コード ${code ?? 'unknown'} で失敗しました。`,
                {
                  command: psExe,
                  exitCode: code,
                  stderr: '',
                  timedOut: false,
                }
              )
            );
          }
        });
      });

      await Promise.all([
        stdoutFh.close().catch(() => {}),
        stderrFh.close().catch(() => {}),
      ]);

      const [stdout, stderr, lastStage] = await Promise.all([
        fs.readFile(stdoutPath, 'utf8').catch(() => ''),
        fs.readFile(stderrPath, 'utf8').catch(() => ''),
        fs
          .readFile(stagePath, 'utf8')
          .then((s) => s.trim())
          .catch(() => ''),
      ]);

      let jsonText = '';
      if (existsSync(outPath)) {
        jsonText = (await fs.readFile(outPath, 'utf8')).replace(/^\uFEFF/, '').trim();
      }
      if (!jsonText) {
        const trimmed = stdout.trim();
        jsonText = trimmed.split(/\r?\n/).filter(Boolean).pop() ?? '{}';
      }
      return { jsonText, stdout, stderr, lastStage };
    } catch (err) {
      await Promise.all([
        stdoutFh.close().catch(() => {}),
        stderrFh.close().catch(() => {}),
      ]);
      const [stderr, lastStage] = await Promise.all([
        fs
          .readFile(stderrPath, 'utf8')
          .then((s) => s.trim())
          .catch(() => ''),
        fs
          .readFile(stagePath, 'utf8')
          .then((s) => s.trim())
          .catch(() => ''),
      ]);
      if (err instanceof ProcessFailureError) {
        const stageSuffix = lastStage ? ` [実行中ステップ: ${lastStage}]` : '';
        throw new ProcessFailureError(`${err.message}${stageSuffix}`, {
          command: err.command,
          exitCode: err.exitCode,
          stderr: stderr || err.stderr,
          timedOut: err.timedOut,
        });
      }
      throw err;
    } finally {
      await Promise.all([
        stdoutFh.close().catch(() => {}),
        stderrFh.close().catch(() => {}),
      ]);
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  app.get('/api/external-tts/capabilities', (_req: Request, res: Response) => {
    res.json({
      platform: process.platform,
      isWindows: process.platform === 'win32',
      defaultCevioBridgeUrl: 'http://127.0.0.1:50031',
    });
  });

  app.post('/api/external-tts-proxy', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as ProxyRequestBody;
    const rawTarget = typeof body.targetBaseUrl === 'string' ? body.targetBaseUrl : '';
    const endpointPath = typeof body.endpointPath === 'string' ? body.endpointPath : '';
    const requestedMethod = typeof body.method === 'string' ? body.method.toUpperCase() : '';

    const expectedMethod = EXTERNAL_TTS_ALLOWED_ENDPOINTS[endpointPath];
    if (!expectedMethod) {
      res.status(400).json({ error: `許可されていないエンドポイントです: ${endpointPath}` });
      return;
    }

    if (requestedMethod !== expectedMethod) {
      res.status(405).json({ error: `許可されていない HTTP メソッドです: ${requestedMethod}` });
      return;
    }

    let validatedBase: URL;
    try {
      validatedBase = await validateTunnelBaseUrl(rawTarget);
    } catch (err) {
      const message = err instanceof Error ? err.message : '接続先 URL が不正です。';
      res.status(400).json({ error: message });
      return;
    }

    const upstreamUrl = new URL(endpointPath, validatedBase.origin);
    const headers: Record<string, string> = {
      'ngrok-skip-browser-warning': 'true',
      'Bypass-Tunnel-Reminder': 'true',
      Accept: endpointPath === '/synthesize' ? 'audio/wav, application/json' : 'application/json',
    };

    let fetchBody: string | undefined;
    if (expectedMethod === 'POST') {
      if (!body.payload || typeof body.payload !== 'object') {
        res.status(400).json({ error: 'リクエストボディが指定されていません。' });
        return;
      }
      headers['Content-Type'] = 'application/json';
      fetchBody = JSON.stringify(body.payload);
    }

    req.setTimeout(0);
    res.setTimeout(0);
    const proxyAbort = new AbortController();
    const onProxyClose = () => {
      if (!res.writableFinished) {
        proxyAbort.abort();
      }
    };
    res.on('close', onProxyClose);

    try {
      const fetchSignal =
        endpointPath === '/synthesize'
          ? proxyAbort.signal
          : AbortSignal.any([proxyAbort.signal, AbortSignal.timeout(180000)]);
      const upstreamRes = await fetch(upstreamUrl.toString(), {
        method: expectedMethod,
        headers,
        body: fetchBody,
        redirect: 'error',
        signal: fetchSignal,
      });

      const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
      const arrayBuffer = await upstreamRes.arrayBuffer();
      res.status(upstreamRes.status);
      res.setHeader('Content-Type', contentType);
      res.send(Buffer.from(arrayBuffer));
    } catch (err) {
      if (!res.headersSent && !proxyAbort.signal.aborted) {
        const message =
          err instanceof Error
            ? `トンネル先 (${validatedBase.origin}) への接続に失敗しました: ${err.message}`
            : 'トンネル先への接続に失敗しました。';
        res.status(502).json({ error: message });
      }
    } finally {
      res.off('close', onProxyClose);
    }
  });

  const CEVIO_POWERSHELL_HELPERS = `
$CevioHostNotStartedMessage = "CeVIO AI が起動していません。自動起動は無効化されているため、あらかじめ CeVIO AI を手動で起動してから接続してください。"

function Load-CevioDotNetAssembly {
  $candidates = @()
  if ($env:ProgramW6432) {
    $candidates += (Join-Path $env:ProgramW6432 "CeVIO\\CeVIO AI\\CeVIO.Talk.RemoteService2.dll")
  }
  if ($env:ProgramFiles) {
    $candidates += (Join-Path $env:ProgramFiles "CeVIO\\CeVIO AI\\CeVIO.Talk.RemoteService2.dll")
  }
  $prog86 = [Environment]::GetEnvironmentVariable("ProgramFiles(x86)")
  if ($prog86) {
    $candidates += (Join-Path $prog86 "CeVIO\\CeVIO AI\\CeVIO.Talk.RemoteService2.dll")
  }
  $candidates += "C:\\Program Files\\CeVIO\\CeVIO AI\\CeVIO.Talk.RemoteService2.dll"
  foreach ($p in $candidates) {
    if ($p -and (Test-Path -LiteralPath $p)) {
      Add-Type -Path $p
      return $true
    }
  }
  return $false
}

function Set-CevioStage([string]$StagePath, [string]$Label) {
  if ([string]::IsNullOrWhiteSpace($StagePath)) { return }
  try {
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($StagePath, $Label, $enc)
  } catch {}
}

function Open-CevioContext([string]$StagePath = "") {
  $service = $null
  $talker = $null
  $mode = "COM"
  $comError = $null
  $hostNotStarted = $false

  try {
    Set-CevioStage $StagePath "COM ServiceControl2 接続"
    try {
      $service = New-Object -ComObject "CeVIO.Talk.RemoteService2.ServiceControl2V40"
    } catch {
      $service = New-Object -ComObject "CeVIO.Talk.RemoteService2.ServiceControl2"
    }
    Set-CevioStage $StagePath "CeVIO AI 起動状態確認 (IsHostStarted)"
    $alreadyStarted = $false
    try { $alreadyStarted = [bool]$service.IsHostStarted } catch {}
    if (-not $alreadyStarted) {
      $hostNotStarted = $true
      throw $CevioHostNotStartedMessage
    }
    Set-CevioStage $StagePath "COM Talker2 取得"
    try {
      $talker = New-Object -ComObject "CeVIO.Talk.RemoteService2.Talker2V40"
    } catch {
      $talker = New-Object -ComObject "CeVIO.Talk.RemoteService2.Talker2"
    }
  } catch {
    $comError = $_.Exception.Message
    if ($null -ne $talker) {
      try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($talker.PSObject.BaseObject) | Out-Null } catch {}
    }
    if ($null -ne $service) {
      try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($service.PSObject.BaseObject) | Out-Null } catch {}
    }
    $service = $null
    $talker = $null
  }

  if ($hostNotStarted) {
    throw $CevioHostNotStartedMessage
  }

  if ($null -eq $talker) {
    Set-CevioStage $StagePath ".NET アセンブリ読込"
    $loaded = Load-CevioDotNetAssembly
    if (-not $loaded) {
      throw "CeVIO AI の COM / .NET インターフェイスを開けませんでした。CeVIO AI がインストールされているか確認してください。(詳細: $comError)"
    }
    $mode = "DotNet"
    Set-CevioStage $StagePath ".NET CeVIO AI 起動状態確認 (IsHostStarted)"
    $alreadyStarted = $false
    try {
      $alreadyStarted = [bool]([CeVIO.Talk.RemoteService2.ServiceControl2V40]::IsHostStarted)
    } catch {
      try {
        $alreadyStarted = [bool]([CeVIO.Talk.RemoteService2.ServiceControl2]::IsHostStarted)
      } catch {}
    }
    if (-not $alreadyStarted) {
      throw $CevioHostNotStartedMessage
    }
    Set-CevioStage $StagePath ".NET Talker2 取得"
    try {
      $talker = New-Object CeVIO.Talk.RemoteService2.Talker2V40
    } catch {
      $talker = New-Object CeVIO.Talk.RemoteService2.Talker2
    }
  }

  $version = ""
  try {
    if ($mode -eq "DotNet") {
      try {
        $version = [string][CeVIO.Talk.RemoteService2.ServiceControl2V40]::HostVersion
      } catch {
        $version = [string][CeVIO.Talk.RemoteService2.ServiceControl2]::HostVersion
      }
    } elseif ($null -ne $service) {
      $version = [string]$service.HostVersion
    }
  } catch {}

  return @{
    Service = $service
    Talker = $talker
    Version = $version
    Mode = $mode
  }
}

function Close-CevioContext($CtxObj) {
  if ($null -eq $CtxObj) { return }
  if ($null -ne $CtxObj.Talker) {
    try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($CtxObj.Talker.PSObject.BaseObject) | Out-Null } catch {}
  }
  if ($null -ne $CtxObj.Service) {
    try { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($CtxObj.Service.PSObject.BaseObject) | Out-Null } catch {}
  }
}

function Write-Utf8JsonFile([string]$Path, $Obj) {
  $json = $Obj | ConvertTo-Json -Depth 8 -Compress
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $json, $enc)
}
`;

  function formatPowerShellFailure(prefix: string, err: unknown): string {
    if (err instanceof ProcessFailureError) {
      const detail = err.stderr.trim();
      return detail ? `${prefix}: ${err.message} (${detail})` : `${prefix}: ${err.message}`;
    }
    if (err instanceof Error) {
      return `${prefix}: ${err.message}`;
    }
    return `${prefix}。`;
  }

  app.get('/api/cevio/local/speakers', async (_req: Request, res: Response) => {
    if (process.platform !== 'win32') {
      res.status(400).json({
        error:
          'CeVIO AI の直接 COM 実行は Windows 環境のみ対応しています。クラウド環境または Linux/macOS からは、Windows 側で cevio-bridge.ps1 を起動し、ブリッジ URL / トンネル URL 経由で接続してください。',
      });
      return;
    }

    const psScript = `
param([string]$PayloadPath, [string]$OutPath)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

${CEVIO_POWERSHELL_HELPERS}

$ctxObj = $null
try {
  $cfg = Get-Content -Path $PayloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $stagePath = [string]$cfg.stagePath
  $ctxObj = Open-CevioContext $stagePath
  $talker = $ctxObj.Talker
  $speakers = New-Object System.Collections.Generic.List[object]
  $castErrors = New-Object System.Collections.Generic.List[string]
  $availableNames = New-Object System.Collections.Generic.List[string]

  Set-CevioStage $stagePath "AvailableCasts 取得"
  $availableCasts = $talker.AvailableCasts
  if ($null -ne $availableCasts) {
    if ($availableCasts -is [System.Array]) {
      foreach ($c in $availableCasts) {
        $s = [string]$c
        if (-not [string]::IsNullOrWhiteSpace($s)) { $availableNames.Add($s) }
      }
    } else {
      $castCount = [int]$availableCasts.Length
      for ($i = 0; $i -lt $castCount; $i++) {
        $s = [string]$availableCasts.At($i)
        if (-not [string]::IsNullOrWhiteSpace($s)) { $availableNames.Add($s) }
      }
    }
  }

  foreach ($castStr in $availableNames) {
    $styles = New-Object System.Collections.Generic.List[object]
    try {
      Set-CevioStage $stagePath "Components 取得 ($castStr)"
      $talker.Cast = $castStr
      $components = $talker.Components
      if ($null -ne $components) {
        if ($components -is [System.Array]) {
          foreach ($comp in $components) {
            $styles.Add(@{
              id = [string]$comp.Name
              name = [string]$comp.Name
              defaultValue = [int]$comp.Value
            })
          }
        } else {
          $compCount = [int]$components.Length
          for ($j = 0; $j -lt $compCount; $j++) {
            $comp = $components.At($j)
            $styles.Add(@{
              id = [string]$comp.Name
              name = [string]$comp.Name
              defaultValue = [int]$comp.Value
            })
          }
        }
      }
      $speakers.Add(@{
        id = $castStr
        name = $castStr
        styles = [object[]]$styles.ToArray()
      })
    } catch {
      $castErrMsg = $_.Exception.Message
      $castErrors.Add("$castStr => $castErrMsg")
    }
  }

  if ($speakers.Count -eq 0 -and $castErrors.Count -gt 0) {
    $availJoin = [string]::Join(", ", $availableNames)
    $errJoin = [string]::Join(" / ", $castErrors)
    throw "利用可能なキャスト ($availJoin) の設定に失敗しました ($($ctxObj.Mode) モード): $errJoin"
  }

  Set-CevioStage $stagePath "JSON 出力"
  $result = @{
    ok = $true
    engine = "cevio"
    mode = $ctxObj.Mode
    version = $ctxObj.Version
    speakers = [object[]]$speakers.ToArray()
  }
  Write-Utf8JsonFile $OutPath $result
  Set-CevioStage $stagePath "完了"
} catch {
  $msg = $_.Exception.Message
  if ($_.Exception.InnerException) {
    $msg = "$msg ($($_.Exception.InnerException.Message))"
  }
  Write-Utf8JsonFile $OutPath @{ ok = $false; error = $msg }
} finally {
  Close-CevioContext $ctxObj
}
`;

    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    res.on('close', onClientClose);

    try {
      const { jsonText } = await enqueueCevioLocalTask(
        () =>
          runWindowsPowerShellScript(
            psScript,
            {},
            { signal: abortController.signal, timeoutMs: 180000 }
          ),
        abortController.signal
      );
      const parsed = JSON.parse(jsonText) as {
        ok?: boolean;
        error?: string;
        engine?: string;
        version?: string;
        speakers?: unknown[];
      };
      if (parsed.ok === false) {
        res.status(502).json({
          error: `CeVIO AI の話者取得に失敗しました: ${parsed.error || '不明なエラー'}`,
        });
        return;
      }
      res.json(parsed);
    } catch (err) {
      if (!res.headersSent && !abortController.signal.aborted) {
        res.status(502).json({
          error: formatPowerShellFailure('CeVIO AI の話者取得に失敗しました', err),
        });
      }
    } finally {
      res.off('close', onClientClose);
    }
  });

  app.post('/api/cevio/local/synthesize', async (req: Request, res: Response) => {
    if (process.platform !== 'win32') {
      res.status(400).json({
        error:
          'CeVIO AI の直接 COM 実行は Windows 環境のみ対応しています。ブリッジ URL / トンネル URL 経由で接続してください。',
      });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const cast = typeof body.cast === 'string' ? body.cast.trim() : '';
    if (!text) {
      res.status(400).json({ error: '読み上げるテキストが指定されていません。' });
      return;
    }
    if (!cast) {
      res.status(400).json({ error: '話者（キャスト）が指定されていません。' });
      return;
    }

    const styleName = typeof body.styleName === 'string' ? body.styleName.trim() : '';
    const styleValue = Math.round(clampNum(body.styleValue, 0, 100, 100));
    const speed = Math.round(clampNum(body.speed, 0, 100, 50));
    const tone = Math.round(clampNum(body.tone, 0, 100, 50));
    const toneScale = Math.round(clampNum(body.toneScale, 0, 100, 50));
    const alpha = Math.round(clampNum(body.alpha, 0, 100, 50));
    const volume = Math.round(clampNum(body.volume, 0, 100, 50));
    const chunks = splitTextForCevioServer(text, 180);

    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vv-cevio-wav-'));
    const outFiles = chunks.map((_, idx) => path.join(outDir, `chunk_${idx}.wav`));

    const psScript = `
param([string]$PayloadPath, [string]$OutPath)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

${CEVIO_POWERSHELL_HELPERS}

$ctxObj = $null
try {
  $cfg = Get-Content -Path $PayloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $stagePath = [string]$cfg.stagePath
  $ctxObj = Open-CevioContext $stagePath
  $talker = $ctxObj.Talker

  $targetCast = [string]$cfg.cast
  Set-CevioStage $stagePath "Cast 設定 ($targetCast)"
  try {
    $talker.Cast = $targetCast
  } catch {
    $availNames = New-Object System.Collections.Generic.List[string]
    $availableCasts = $talker.AvailableCasts
    if ($null -ne $availableCasts) {
      if ($availableCasts -is [System.Array]) {
        foreach ($a in $availableCasts) { $availNames.Add([string]$a) }
      } else {
        $cnt = [int]$availableCasts.Length
        for ($i = 0; $i -lt $cnt; $i++) { $availNames.Add([string]$availableCasts.At($i)) }
      }
    }
    $availText = [string]::Join(", ", $availNames)
    throw "キャスト「$targetCast」を設定できませんでした ($($ctxObj.Mode) / 利用可能キャスト: [$availText]): $($_.Exception.Message)"
  }

  Set-CevioStage $stagePath "音声パラメータ設定"
  $talker.Speed = [uint32]$cfg.speed
  $talker.Tone = [uint32]$cfg.tone
  $talker.ToneScale = [uint32]$cfg.toneScale
  $talker.Alpha = [uint32]$cfg.alpha
  $talker.Volume = [uint32]$cfg.volume

  if ($cfg.styleName -and $cfg.styleName -ne "__default__") {
    Set-CevioStage $stagePath "感情スタイル設定 ($($cfg.styleName))"
    $components = $talker.Components
    if ($null -ne $components) {
      if ($components -is [System.Array]) {
        foreach ($comp in $components) {
          if ([string]$comp.Name -eq [string]$cfg.styleName) {
            $comp.Value = [uint32]$cfg.styleValue
          } else {
            $comp.Value = [uint32]0
          }
        }
      } else {
        $compCount = [int]$components.Length
        for ($j = 0; $j -lt $compCount; $j++) {
          $comp = $components.At($j)
          if ([string]$comp.Name -eq [string]$cfg.styleName) {
            $comp.Value = [uint32]$cfg.styleValue
          } else {
            $comp.Value = [uint32]0
          }
        }
      }
    }
  }

  $chunkList = @($cfg.chunks)
  $outFileList = @($cfg.outFiles)
  for ($i = 0; $i -lt $chunkList.Count; $i++) {
    $chunkText = [string]$chunkList[$i]
    $outFile = [string]$outFileList[$i]
    Set-CevioStage $stagePath "OutputWaveToFile ($($i + 1)/$($chunkList.Count))"
    $ok = $talker.OutputWaveToFile($chunkText, $outFile)
    if (-not $ok) {
      throw "CeVIO AI OutputWaveToFile が false を返しました (chunk $($i + 1)/$($chunkList.Count))。"
    }
  }
  Set-CevioStage $stagePath "完了"
  Write-Utf8JsonFile $OutPath @{ ok = $true }
} catch {
  $msg = $_.Exception.Message
  if ($_.Exception.InnerException) {
    $msg = "$msg ($($_.Exception.InnerException.Message))"
  }
  Write-Utf8JsonFile $OutPath @{ ok = $false; error = $msg }
} finally {
  Close-CevioContext $ctxObj
}
`;

    req.setTimeout(0);
    res.setTimeout(0);
    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    res.on('close', onClientClose);

    try {
      const { jsonText } = await enqueueCevioLocalTask(
        () =>
          runWindowsPowerShellScript(
            psScript,
            {
              cast,
              styleName,
              styleValue,
              speed,
              tone,
              toneScale,
              alpha,
              volume,
              chunks,
              outFiles,
            },
            { signal: abortController.signal, timeoutMs: 0 }
          ),
        abortController.signal
      );

      const parsed = JSON.parse(jsonText) as { ok?: boolean; error?: string };
      if (parsed.ok === false) {
        res.status(502).json({
          error: `CeVIO AI での音声合成に失敗しました: ${parsed.error || '不明なエラー'}`,
        });
        return;
      }

      const wavBuffers = await Promise.all(outFiles.map((f) => fs.readFile(f)));
      const merged = concatPcmWavBuffers(wavBuffers);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Length', String(merged.length));
      res.send(merged);
    } catch (err) {
      if (!res.headersSent && !abortController.signal.aborted) {
        res.status(502).json({
          error: formatPowerShellFailure('CeVIO AI での音声合成に失敗しました', err),
        });
      }
    } finally {
      res.off('close', onClientClose);
      await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // High-speed CeVIO AI batch synthesis: ONE PowerShell + ONE COM session for all lines
  // while outputting per-line WAVs to preserve exact SRT timestamp accuracy.
  app.post('/api/cevio/local/synthesize-batch', async (req: Request, res: Response) => {
    if (process.platform !== 'win32') {
      res.status(400).json({
        error:
          'CeVIO AI の直接 COM 実行は Windows 環境のみ対応しています。ブリッジ URL / トンネル URL 経由で接続してください。',
      });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawLines = Array.isArray(body.lines) ? body.lines : [];
    const lines = rawLines
      .filter((item): item is string => typeof item === 'string')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const cast = typeof body.cast === 'string' ? body.cast.trim() : '';

    if (lines.length === 0) {
      res.status(400).json({ error: '読み上げるテキスト行が指定されていません。' });
      return;
    }
    if (!cast) {
      res.status(400).json({ error: '話者（キャスト）が指定されていません。' });
      return;
    }

    const styleName = typeof body.styleName === 'string' ? body.styleName.trim() : '';
    const styleValue = Math.round(clampNum(body.styleValue, 0, 100, 100));
    const speed = Math.round(clampNum(body.speed, 0, 100, 50));
    const tone = Math.round(clampNum(body.tone, 0, 100, 50));
    const toneScale = Math.round(clampNum(body.toneScale, 0, 100, 50));
    const alpha = Math.round(clampNum(body.alpha, 0, 100, 50));
    const volume = Math.round(clampNum(body.volume, 0, 100, 50));

    const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vv-cevio-batch-'));
    const progressPath = path.join(outDir, 'progress.txt');

    const linePlans = lines.map((lineText, lineIdx) => {
      const chunks = splitTextForCevioServer(lineText, 180);
      const outFiles = chunks.map((_, chunkIdx) =>
        path.join(outDir, `line_${lineIdx}_chunk_${chunkIdx}.wav`)
      );
      return { lineIdx, text: lineText, chunks, outFiles };
    });

    const psScript = `
param([string]$PayloadPath, [string]$OutPath)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

${CEVIO_POWERSHELL_HELPERS}

$ctxObj = $null
try {
  $cfg = Get-Content -Path $PayloadPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $stagePath = [string]$cfg.stagePath
  $progressPath = [string]$cfg.progressPath
  $ctxObj = Open-CevioContext $stagePath
  $talker = $ctxObj.Talker

  $targetCast = [string]$cfg.cast
  Set-CevioStage $stagePath "Cast 設定 ($targetCast)"
  try {
    $talker.Cast = $targetCast
  } catch {
    $availNames = New-Object System.Collections.Generic.List[string]
    $availableCasts = $talker.AvailableCasts
    if ($null -ne $availableCasts) {
      if ($availableCasts -is [System.Array]) {
        foreach ($a in $availableCasts) { $availNames.Add([string]$a) }
      } else {
        $cnt = [int]$availableCasts.Length
        for ($i = 0; $i -lt $cnt; $i++) { $availNames.Add([string]$availableCasts.At($i)) }
      }
    }
    $availText = [string]::Join(", ", $availNames)
    throw "キャスト「$targetCast」を設定できませんでした ($($ctxObj.Mode) / 利用可能キャスト: [$availText]): $($_.Exception.Message)"
  }

  Set-CevioStage $stagePath "音声パラメータ設定"
  $talker.Speed = [uint32]$cfg.speed
  $talker.Tone = [uint32]$cfg.tone
  $talker.ToneScale = [uint32]$cfg.toneScale
  $talker.Alpha = [uint32]$cfg.alpha
  $talker.Volume = [uint32]$cfg.volume

  if ($cfg.styleName -and $cfg.styleName -ne "__default__") {
    Set-CevioStage $stagePath "感情スタイル設定 ($($cfg.styleName))"
    $components = $talker.Components
    if ($null -ne $components) {
      if ($components -is [System.Array]) {
        foreach ($comp in $components) {
          if ([string]$comp.Name -eq [string]$cfg.styleName) {
            $comp.Value = [uint32]$cfg.styleValue
          } else {
            $comp.Value = [uint32]0
          }
        }
      } else {
        $compCount = [int]$components.Length
        for ($j = 0; $j -lt $compCount; $j++) {
          $comp = $components.At($j)
          if ([string]$comp.Name -eq [string]$cfg.styleName) {
            $comp.Value = [uint32]$cfg.styleValue
          } else {
            $comp.Value = [uint32]0
          }
        }
      }
    }
  }

  $enc = New-Object System.Text.UTF8Encoding($false)
  $plans = @($cfg.linePlans)
  $totalLines = $plans.Count
  for ($li = 0; $li -lt $totalLines; $li++) {
    $plan = $plans[$li]
    $chunkList = @($plan.chunks)
    $outFileList = @($plan.outFiles)
    for ($ci = 0; $ci -lt $chunkList.Count; $ci++) {
      $chunkText = [string]$chunkList[$ci]
      $outFile = [string]$outFileList[$ci]
      Set-CevioStage $stagePath "一括合成 行 $($li + 1)/$totalLines (チャンク $($ci + 1)/$($chunkList.Count))"
      $ok = $talker.OutputWaveToFile($chunkText, $outFile)
      if (-not $ok) {
        throw "CeVIO AI OutputWaveToFile が false を返しました (行 $($li + 1)/$totalLines)。"
      }
    }
    try { [System.IO.File]::WriteAllText($progressPath, [string]($li + 1), $enc) } catch {}
  }

  Set-CevioStage $stagePath "完了"
  Write-Utf8JsonFile $OutPath @{ ok = $true }
} catch {
  $msg = $_.Exception.Message
  if ($_.Exception.InnerException) {
    $msg = "$msg ($($_.Exception.InnerException.Message))"
  }
  Write-Utf8JsonFile $OutPath @{ ok = $false; error = $msg }
} finally {
  Close-CevioContext $ctxObj
}
`;

    req.setTimeout(0);
    res.setTimeout(0);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify(payload)}\n`);
      }
    };

    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    res.on('close', onClientClose);

    let lastReported = 0;
    const progressTimer = setInterval(() => {
      if (abortController.signal.aborted) return;
      void fs
        .readFile(progressPath, 'utf8')
        .then((raw) => {
          const current = Number.parseInt(raw.trim(), 10);
          if (Number.isFinite(current) && current > lastReported) {
            lastReported = Math.min(lines.length, current);
            writeEvent({ type: 'progress', current: lastReported, total: lines.length });
          }
        })
        .catch(() => {});
    }, 120);

    try {
      writeEvent({ type: 'progress', current: 0, total: lines.length });

      const { jsonText } = await enqueueCevioLocalTask(
        () =>
          runWindowsPowerShellScript(
            psScript,
            {
              cast,
              styleName,
              styleValue,
              speed,
              tone,
              toneScale,
              alpha,
              volume,
              progressPath,
              linePlans: linePlans.map((p) => ({
                chunks: p.chunks,
                outFiles: p.outFiles,
              })),
            },
            { signal: abortController.signal, timeoutMs: 0 }
          ),
        abortController.signal
      );

      clearInterval(progressTimer);

      const parsed = JSON.parse(jsonText) as { ok?: boolean; error?: string };
      if (parsed.ok === false) {
        writeEvent({
          type: 'error',
          error: `CeVIO AI での一括音声合成に失敗しました: ${parsed.error || '不明なエラー'}`,
        });
        res.end();
        return;
      }

      if (lastReported < lines.length) {
        writeEvent({ type: 'progress', current: lines.length, total: lines.length });
      }

      const lineWavBuffers: Buffer[] = [];
      const lineDurations: { text: string; durationSec: number }[] = [];

      for (const plan of linePlans) {
        const chunkBufs = await Promise.all(plan.outFiles.map((f) => fs.readFile(f)));
        const lineWav = concatPcmWavBuffers(chunkBufs);
        const exactDur =
          getPcmWavDurationSeconds(lineWav) ?? Math.max(0.5, plan.text.length * 0.16);
        lineWavBuffers.push(lineWav);
        lineDurations.push({ text: plan.text, durationSec: exactDur });
      }

      const mergedWav = concatPcmWavBuffers(lineWavBuffers);
      const totalDurationSec =
        getPcmWavDurationSeconds(mergedWav) ??
        lineDurations.reduce((sum, item) => sum + item.durationSec, 0);
      const resultId = await registerBatchAudioResult(mergedWav);

      writeEvent({
        type: 'done',
        resultId,
        lineDurations,
        totalDurationSec,
      });
      res.end();
    } catch (err) {
      clearInterval(progressTimer);
      if (!abortController.signal.aborted && !res.writableEnded) {
        writeEvent({
          type: 'error',
          error: formatPowerShellFailure('CeVIO AI での一括音声合成に失敗しました', err),
        });
        res.end();
      }
    } finally {
      clearInterval(progressTimer);
      res.off('close', onClientClose);
      await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  // --- Windows OS built-in background speech recognition (System.Speech) for CeVIO AI ---

  interface WinSpeechEvent {
    seq: number;
    text: string;
    confidence: number;
  }

  interface WinSpeechSession {
    child: ReturnType<typeof spawn>;
    tempDir: string;
    stopFilePath: string;
    active: boolean;
    engine: string;
    recognizerName: string;
    interim: string;
    error: string | null;
    seq: number;
    events: WinSpeechEvent[];
  }

  let activeWinSpeechSession: WinSpeechSession | null = null;

  async function stopLocalWinSpeechSession(): Promise<void> {
    const session = activeWinSpeechSession;
    activeWinSpeechSession = null;
    if (!session) return;

    session.active = false;
    try {
      await fs.writeFile(session.stopFilePath, 'stop', 'utf8');
    } catch {
      // ignore if temp dir already removed
    }

    await new Promise<void>((resolve) => {
      if (session.child.exitCode !== null || session.child.killed) {
        resolve();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          session.child.kill();
        } catch {
          // ignore
        }
        resolve();
      }, 600);
      session.child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
    });

    await fs.rm(session.tempDir, { recursive: true, force: true }).catch(() => {});
  }

  process.once('exit', () => {
    if (activeWinSpeechSession) {
      try {
        activeWinSpeechSession.child.kill();
      } catch {
        // ignore
      }
      activeWinSpeechSession = null;
    }
  });

  const WIN_SPEECH_WORKER_PS = `
param([string]$Lang, [int]$EndSilenceMs, [string]$StopFile)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

function Emit-Json($Obj) {
  $line = $Obj | ConvertTo-Json -Depth 5 -Compress
  [Console]::Out.WriteLine($line)
  [Console]::Out.Flush()
}

$csCode = @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Speech.Recognition;

public class VvSpeechEventItem
{
    public int Seq;
    public string Text;
    public float Confidence;
}

public class VvSpeechPollSnapshot
{
    public bool Active;
    public string Engine;
    public string RecognizerName;
    public string Interim;
    public string Error;
    public int NextCursor;
    public VvSpeechEventItem[] Events;
}

public class VvWinSpeechRunner
{
    private static readonly object _lock = new object();
    private static SpeechRecognitionEngine _engine = null;
    private static bool _running = false;
    private static string _recognizerName = "";
    private static string _interim = "";
    private static string _lastError = "";
    private static int _seq = 0;
    private static List<VvSpeechEventItem> _events = new List<VvSpeechEventItem>();

    public static string Start(string lang, int endSilenceMs)
    {
        Stop();
        lock (_lock)
        {
            _interim = "";
            _lastError = "";
            _seq = 0;
            _events.Clear();

            RecognizerInfo selected = null;
            var installed = SpeechRecognitionEngine.InstalledRecognizers();
            if (installed == null || installed.Count == 0)
            {
                throw new InvalidOperationException("Windows の音声認識エンジンが見つかりません。Windows 設定 → 時刻と言語 → 言語と地域 → 日本語 → 言語のオプション から「音声認識」をインストールしてください。");
            }

            string target = string.IsNullOrEmpty(lang) ? "ja-JP" : lang;
            string prefix = target.Split('-')[0];

            for (int i = 0; i < installed.Count; i++)
            {
                var info = installed[i];
                if (info.Culture != null && string.Equals(info.Culture.Name, target, StringComparison.OrdinalIgnoreCase))
                {
                    selected = info;
                    break;
                }
            }
            if (selected == null)
            {
                for (int i = 0; i < installed.Count; i++)
                {
                    var info = installed[i];
                    if (info.Culture != null && string.Equals(info.Culture.TwoLetterISOLanguageName, prefix, StringComparison.OrdinalIgnoreCase))
                    {
                        selected = info;
                        break;
                    }
                }
            }
            if (selected == null)
            {
                throw new InvalidOperationException("日本語 (" + target + ") の Windows 音声認識パックが見つかりません。Windows 設定 → 時刻と言語 → 言語と地域 → 日本語 → 言語のオプション から「音声認識」をインストールしてください。");
            }

            var rec = new SpeechRecognitionEngine(selected);
            try
            {
                rec.InitialSilenceTimeout = TimeSpan.Zero;
                rec.BabbleTimeout = TimeSpan.Zero;
                int clampedSilence = Math.Max(250, Math.Min(3000, endSilenceMs));
                rec.EndSilenceTimeout = TimeSpan.FromMilliseconds(clampedSilence);
                rec.EndSilenceTimeoutAmbiguous = TimeSpan.FromMilliseconds(clampedSilence + 200);

                var grammar = new DictationGrammar();
                rec.LoadGrammar(grammar);

                try
                {
                    rec.SetInputToDefaultAudioDevice();
                }
                catch (Exception micEx)
                {
                    throw new InvalidOperationException("Windows の既定のマイクデバイスを開けませんでした。マイクの接続と Windows プライバシー設定（マイクアクセス）を確認してください。(" + micEx.Message + ")");
                }

                rec.SpeechHypothesized += OnHypothesized;
                rec.SpeechRecognized += OnRecognized;
                rec.SpeechRecognitionRejected += OnRejected;
                rec.RecognizeCompleted += OnCompleted;

                _engine = rec;
                _recognizerName = selected.Description;
                _running = true;
                rec.RecognizeAsync(RecognizeMode.Multiple);
                return _recognizerName;
            }
            catch
            {
                try { rec.Dispose(); } catch { }
                _engine = null;
                _running = false;
                throw;
            }
        }
    }

    private static void OnHypothesized(object sender, SpeechHypothesizedEventArgs e)
    {
        if (e == null || e.Result == null) return;
        string text = e.Result.Text;
        if (string.IsNullOrWhiteSpace(text)) return;
        lock (_lock)
        {
            if (!_running) return;
            _interim = text.Trim();
        }
    }

    private static void OnRecognized(object sender, SpeechRecognizedEventArgs e)
    {
        lock (_lock)
        {
            if (!_running) return;
            _interim = "";
            if (e == null || e.Result == null) return;
            string text = e.Result.Text;
            if (string.IsNullOrWhiteSpace(text)) return;
            if (e.Result.Confidence < 0.15f) return;
            _seq++;
            var item = new VvSpeechEventItem();
            item.Seq = _seq;
            item.Text = text.Trim();
            item.Confidence = e.Result.Confidence;
            _events.Add(item);
            if (_events.Count > 200)
            {
                _events.RemoveRange(0, _events.Count - 200);
            }
        }
    }

    private static void OnRejected(object sender, SpeechRecognitionRejectedEventArgs e)
    {
        lock (_lock)
        {
            _interim = "";
        }
    }

    private static void OnCompleted(object sender, RecognizeCompletedEventArgs e)
    {
        lock (_lock)
        {
            if (!_running) return;
            if (e != null && e.Error != null)
            {
                _lastError = e.Error.Message;
                _running = false;
            }
        }
    }

    public static VvSpeechPollSnapshot Poll(int cursor)
    {
        lock (_lock)
        {
            var list = new List<VvSpeechEventItem>();
            for (int i = 0; i < _events.Count; i++)
            {
                if (_events[i].Seq > cursor)
                {
                    list.Add(_events[i]);
                }
            }
            var snap = new VvSpeechPollSnapshot();
            snap.Active = _running;
            snap.Engine = "system-speech";
            snap.RecognizerName = _recognizerName;
            snap.Interim = _interim;
            snap.Error = _lastError;
            snap.NextCursor = _seq;
            snap.Events = list.ToArray();
            return snap;
        }
    }

    public static void Stop()
    {
        SpeechRecognitionEngine toDispose = null;
        lock (_lock)
        {
            _running = false;
            _interim = "";
            toDispose = _engine;
            _engine = null;
        }
        if (toDispose != null)
        {
            try { toDispose.RecognizeAsyncCancel(); } catch { }
            try { toDispose.Dispose(); } catch { }
        }
    }
}
'@

try {
  Add-Type -TypeDefinition $csCode -ReferencedAssemblies "System.Speech"
  $recName = [VvWinSpeechRunner]::Start($Lang, $EndSilenceMs)
  Emit-Json @{ type = "ready"; engine = "system-speech"; recognizerName = $recName }

  $cursor = 0
  $lastInterim = ""
  while ($true) {
    if (Test-Path -LiteralPath $StopFile) { break }
    $snap = [VvWinSpeechRunner]::Poll($cursor)
    foreach ($ev in $snap.Events) {
      Emit-Json @{ type = "final"; seq = $ev.Seq; text = $ev.Text; confidence = [Math]::Round([double]$ev.Confidence, 3) }
      $cursor = $ev.Seq
    }
    if ($snap.Interim -ne $lastInterim) {
      Emit-Json @{ type = "interim"; text = $snap.Interim }
      $lastInterim = $snap.Interim
    }
    if (-not $snap.Active) {
      if (-not [string]::IsNullOrWhiteSpace($snap.Error)) {
        Emit-Json @{ type = "error"; error = $snap.Error }
      }
      break
    }
    Start-Sleep -Milliseconds 120
  }
} catch {
  $msg = $_.Exception.Message
  if ($_.Exception.InnerException) {
    $msg = "$msg ($($_.Exception.InnerException.Message))"
  }
  Emit-Json @{ type = "error"; error = $msg }
} finally {
  try { [VvWinSpeechRunner]::Stop() } catch {}
}
`;

  app.post('/api/cevio/local/speech/start', async (req: Request, res: Response) => {
    if (process.platform !== 'win32') {
      res.status(400).json({
        error:
          'Windows 標準音声認識の直接実行は Windows 環境のみ対応しています。クラウド環境からは Windows 側で最新の cevio-bridge.ps1 を起動し、ブリッジ経由で接続してください。',
      });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawLang = typeof body.lang === 'string' ? body.lang.trim() : 'ja-JP';
    const lang = /^[a-zA-Z]{2,3}-[a-zA-Z]{2,4}$/.test(rawLang) ? rawLang : 'ja-JP';
    const endSilenceMs = Math.round(clampNum(body.endSilenceMs, 250, 3000, 700));

    await stopLocalWinSpeechSession();

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vv-win-speech-'));
    const scriptPath = path.join(tempDir, 'speech.ps1');
    const stopFilePath = path.join(tempDir, 'stop.flag');

    try {
      await fs.writeFile(scriptPath, `\uFEFF${WIN_SPEECH_WORKER_PS}`, 'utf8');
      const psExe = resolveWindowsPowerShellExe();
      const child = spawn(
        psExe,
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-STA',
          '-File',
          scriptPath,
          '-Lang',
          lang,
          '-EndSilenceMs',
          String(endSilenceMs),
          '-StopFile',
          stopFilePath,
        ],
        {
          cwd: tempDir,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );

      const session: WinSpeechSession = {
        child,
        tempDir,
        stopFilePath,
        active: false,
        engine: 'system-speech',
        recognizerName: '',
        interim: '',
        error: null,
        seq: 0,
        events: [],
      };
      activeWinSpeechSession = session;

      let stdoutBuf = '';
      let stderrBuf = '';
      let readySettled = false;

      const readyPromise = new Promise<{
        ok: boolean;
        engine?: string;
        recognizerName?: string;
        error?: string;
      }>((resolve) => {
        const readyTimer = setTimeout(() => {
          if (readySettled) return;
          readySettled = true;
          resolve({
            ok: false,
            error: 'Windows 標準音声認識の起動がタイムアウトしました。マイク設定を確認してください。',
          });
        }, 12000);

        const settle = (result: {
          ok: boolean;
          engine?: string;
          recognizerName?: string;
          error?: string;
        }) => {
          if (readySettled) return;
          readySettled = true;
          clearTimeout(readyTimer);
          resolve(result);
        };

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
          stdoutBuf += chunk;
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() ?? '';
          for (const rawLine of lines) {
            const trimmed = rawLine.replace(/^\uFEFF/, '').trim();
            if (!trimmed) continue;
            let ev: Record<string, unknown>;
            try {
              ev = JSON.parse(trimmed) as Record<string, unknown>;
            } catch {
              continue;
            }
            if (ev.type === 'ready') {
              session.active = true;
              session.engine =
                typeof ev.engine === 'string' ? ev.engine : 'system-speech';
              session.recognizerName =
                typeof ev.recognizerName === 'string' ? ev.recognizerName : '';
              settle({
                ok: true,
                engine: session.engine,
                recognizerName: session.recognizerName,
              });
            } else if (ev.type === 'interim') {
              session.interim = typeof ev.text === 'string' ? ev.text : '';
            } else if (ev.type === 'final') {
              const text = typeof ev.text === 'string' ? ev.text.trim() : '';
              if (text) {
                session.seq += 1;
                session.interim = '';
                session.events.push({
                  seq: session.seq,
                  text,
                  confidence:
                    typeof ev.confidence === 'number' ? ev.confidence : 0,
                });
                if (session.events.length > 200) {
                  session.events.splice(0, session.events.length - 200);
                }
              }
            } else if (ev.type === 'error') {
              const msg =
                typeof ev.error === 'string' && ev.error
                  ? ev.error
                  : 'Windows 標準音声認識でエラーが発生しました。';
              session.error = msg;
              session.active = false;
              settle({ ok: false, error: msg });
            }
          }
        });

        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
          stderrBuf = (stderrBuf + chunk).slice(-1000);
        });

        child.once('error', (err) => {
          session.active = false;
          session.error = err.message;
          settle({ ok: false, error: `音声認識プロセスの起動に失敗しました: ${err.message}` });
        });

        child.once('exit', (code) => {
          session.active = false;
          if (!readySettled) {
            const detail = stderrBuf.trim();
            settle({
              ok: false,
              error:
                session.error ||
                (detail
                  ? `Windows 標準音声認識の起動に失敗しました: ${detail}`
                  : `Windows 標準音声認識が終了しました (code ${code ?? 'unknown'})。`),
            });
          }
        });
      });

      const result = await readyPromise;
      if (!result.ok) {
        await stopLocalWinSpeechSession();
        res.status(502).json({
          error: result.error || 'Windows 標準音声認識の開始に失敗しました。',
        });
        return;
      }

      res.json({
        ok: true,
        engine: result.engine ?? 'system-speech',
        recognizerName: result.recognizerName ?? '',
      });
    } catch (err) {
      await stopLocalWinSpeechSession();
      res.status(502).json({
        error:
          err instanceof Error
            ? `Windows 標準音声認識の開始に失敗しました: ${err.message}`
            : 'Windows 標準音声認識の開始に失敗しました。',
      });
    }
  });

  app.post('/api/cevio/local/speech/poll', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawCursor = Number(body.cursor);
    const cursor =
      Number.isFinite(rawCursor) && rawCursor >= 0 ? Math.floor(rawCursor) : 0;

    const session = activeWinSpeechSession;
    if (!session) {
      res.json({
        active: false,
        engine: 'system-speech',
        recognizerName: '',
        interim: '',
        error: null,
        nextCursor: cursor,
        events: [],
      });
      return;
    }

    res.json({
      active: session.active,
      engine: session.engine,
      recognizerName: session.recognizerName,
      interim: session.interim,
      error: session.error,
      nextCursor: session.seq,
      events: session.events.filter((ev) => ev.seq > cursor),
    });
  });

  app.post('/api/cevio/local/speech/stop', async (_req: Request, res: Response) => {
    await stopLocalWinSpeechSession();
    res.json({ ok: true });
  });

  // --- VoiSona Talk REST API integration (default http://127.0.0.1:32766/api/talk/v1/) ---

  const DEFAULT_VOISONA_BASE_URL = 'http://127.0.0.1:32766';
  let voisonaTaskQueue: Promise<void> = Promise.resolve();

  function enqueueVoiSonaTask<T>(
    task: () => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const run = async (): Promise<T> => {
      if (signal?.aborted) {
        throw new Error('処理がキャンセルされました。');
      }
      return await task();
    };
    const next = voisonaTaskQueue.then(run, run);
    voisonaTaskQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async function resolveVoiSonaBaseUrl(
    rawUrl: unknown
  ): Promise<{ origin: string; isLocal: boolean }> {
    const envUrl = process.env.VOISONA_URL?.trim();
    const candidate =
      (typeof rawUrl === 'string' && rawUrl.trim()) ||
      envUrl ||
      DEFAULT_VOISONA_BASE_URL;

    const cleaned = candidate
      .trim()
      .replace(/\/api\/talk\/v1\/?$/i, '')
      .replace(/\/+$/, '');

    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      throw new Error('VoiSona Talk の接続先 URL 形式が不正です。');
    }

    const host = parsed.hostname.toLowerCase();
    const isLoopback =
      host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';

    if (isLoopback) {
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('ローカル接続 URL は http:// または https:// で指定してください。');
      }
      return { origin: parsed.origin, isLocal: true };
    }

    const validated = await validateTunnelBaseUrl(cleaned);
    return { origin: validated.origin, isLocal: false };
  }

  function buildVoiSonaHeaders(
    rawUsername: unknown,
    rawPassword: unknown,
    accept = 'application/json'
  ): Record<string, string> {
    const username =
      typeof rawUsername === 'string' && rawUsername.trim()
        ? rawUsername.trim()
        : (process.env.VOISONA_USERNAME?.trim() ?? '');
    const password =
      typeof rawPassword === 'string' && rawPassword.length > 0
        ? rawPassword
        : (process.env.VOISONA_PASSWORD ?? '');

    const headers: Record<string, string> = {
      Accept: accept,
      'ngrok-skip-browser-warning': 'true',
      'Bypass-Tunnel-Reminder': 'true',
    };
    if (username || password) {
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
    }
    return headers;
  }

  function pickJapaneseDisplayName(raw: unknown, fallback: string): string {
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim();
    }
    if (Array.isArray(raw)) {
      const jaItem = raw.find((item) => {
        if (!item || typeof item !== 'object') return false;
        const lang = String((item as Record<string, unknown>).language ?? '').toLowerCase();
        return lang.startsWith('ja');
      }) as Record<string, unknown> | undefined;
      if (jaItem && typeof jaItem.name === 'string' && jaItem.name.trim()) {
        return jaItem.name.trim();
      }
      for (const item of raw) {
        if (typeof item === 'string' && item.trim()) return item.trim();
        if (item && typeof item === 'object') {
          const obj = item as Record<string, unknown>;
          const v =
            typeof obj.name === 'string'
              ? obj.name
              : typeof obj.display_name === 'string'
                ? obj.display_name
                : '';
          if (v.trim()) return v.trim();
        }
      }
    }
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      for (const key of ['ja_JP', 'ja', 'en_US', 'en']) {
        if (typeof rec[key] === 'string' && (rec[key] as string).trim()) {
          return (rec[key] as string).trim();
        }
      }
      for (const val of Object.values(rec)) {
        if (typeof val === 'string' && val.trim()) return val.trim();
      }
    }
    return fallback;
  }

  function normalizeVoiSonaVoicesPayload(raw: unknown): {
    id: string;
    voiceName: string;
    voiceVersion: string;
    displayName: string;
    languages: string[];
    defaultLanguage: string;
    styles: { id: string; index: number; name: string }[];
  }[] {
    const list: unknown[] = Array.isArray(raw)
      ? raw
      : raw && typeof raw === 'object'
        ? Array.isArray((raw as Record<string, unknown>).voices)
          ? ((raw as Record<string, unknown>).voices as unknown[])
          : Array.isArray((raw as Record<string, unknown>).items)
            ? ((raw as Record<string, unknown>).items as unknown[])
            : []
        : [];

    const normalized: {
      id: string;
      voiceName: string;
      voiceVersion: string;
      displayName: string;
      languages: string[];
      defaultLanguage: string;
      styles: { id: string; index: number; name: string }[];
    }[] = [];

    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const obj = entry as Record<string, unknown>;
      const voiceName =
        typeof obj.voice_name === 'string'
          ? obj.voice_name.trim()
          : typeof obj.name === 'string'
            ? obj.name.trim()
            : '';
      if (!voiceName) continue;

      const voiceVersion =
        typeof obj.voice_version === 'string'
          ? obj.voice_version.trim()
          : typeof obj.version === 'string'
            ? obj.version.trim()
            : '';

      const displayName = pickJapaneseDisplayName(
        obj.display_names ?? obj.display_name,
        voiceName
      );

      const languages = Array.isArray(obj.languages)
        ? obj.languages
            .filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
            .map((l) => l.trim())
        : [];
      const defaultLanguage =
        languages.find((l) => l.toLowerCase().startsWith('ja')) ??
        languages[0] ??
        'ja_JP';

      const rawStyles = Array.isArray(obj.styles)
        ? obj.styles
        : Array.isArray(obj.style_names)
          ? obj.style_names
          : [];

      const styles: { id: string; index: number; name: string }[] = [];
      rawStyles.forEach((st, idx) => {
        if (typeof st === 'string' && st.trim()) {
          styles.push({ id: `${idx}:${st.trim()}`, index: idx, name: st.trim() });
        } else if (st && typeof st === 'object') {
          const stObj = st as Record<string, unknown>;
          const rawStyleKey =
            typeof stObj.style_name === 'string'
              ? stObj.style_name.trim()
              : typeof stObj.name === 'string'
                ? stObj.name.trim()
                : `style_${idx}`;
          const stDisplay = pickJapaneseDisplayName(
            stObj.display_names ?? stObj.display_name,
            rawStyleKey
          );
          styles.push({
            id: `${idx}:${rawStyleKey}`,
            index: idx,
            name: stDisplay,
          });
        }
      });

      const id = voiceVersion ? `${voiceName}@${voiceVersion}` : voiceName;
      normalized.push({
        id,
        voiceName,
        voiceVersion,
        displayName,
        languages: languages.length > 0 ? languages : [defaultLanguage],
        defaultLanguage,
        styles,
      });
    }

    return normalized;
  }

  function formatVoiSonaHttpError(
    status: number,
    rawBody: string,
    origin: string
  ): string {
    if (status === 401 || status === 403) {
      return 'VoiSona Talk の認証に失敗しました (HTTP 401)。ユーザー名（VoiSona アカウントのメールアドレス等）と、VoiSona Talk の「環境設定 > API」で設定した API パスワードを確認してください。';
    }
    const detail = rawBody.trim().slice(0, 240);
    return `VoiSona Talk API がエラーを返しました (${origin}, HTTP ${status})${detail ? `: ${detail}` : ''}`;
  }

  app.get('/api/voisona/config', (_req: Request, res: Response) => {
    const defaultBaseUrl =
      process.env.VOISONA_URL?.trim() || DEFAULT_VOISONA_BASE_URL;
    const hasEnvCredentials = Boolean(
      process.env.VOISONA_USERNAME?.trim() || process.env.VOISONA_PASSWORD
    );
    res.json({
      defaultBaseUrl,
      hasEnvCredentials,
    });
  });

  app.post('/api/voisona/voices', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let target: { origin: string; isLocal: boolean };
    try {
      target = await resolveVoiSonaBaseUrl(body.baseUrl);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : '接続先 URL が不正です。',
      });
      return;
    }

    const headers = buildVoiSonaHeaders(body.username, body.password, 'application/json');
    const voicesUrl = `${target.origin}/api/talk/v1/voices`;

    try {
      const upstream = await fetch(voicesUrl, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      });

      if (!upstream.ok) {
        const errText = await upstream.text().catch(() => '');
        res.status(upstream.status === 401 ? 401 : 502).json({
          error: formatVoiSonaHttpError(upstream.status, errText, target.origin),
        });
        return;
      }

      const rawJson = await upstream.json();
      const voices = normalizeVoiSonaVoicesPayload(rawJson);
      res.json({
        engine: 'voisona',
        baseUrl: target.origin,
        isLocal: target.isLocal,
        voices,
      });
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      res.status(502).json({
        error: `${target.origin} の VoiSona Talk API に接続できませんでした。VoiSona Talk を起動し、「編集 > 環境設定 > API」で REST API を有効にしてください。(${rawMsg})`,
      });
    }
  });

  app.post('/api/voisona/synthesize', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    let target: { origin: string; isLocal: boolean };
    try {
      target = await resolveVoiSonaBaseUrl(body.baseUrl);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : '接続先 URL が不正です。',
      });
      return;
    }

    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const voiceName = typeof body.voiceName === 'string' ? body.voiceName.trim() : '';
    const voiceVersion =
      typeof body.voiceVersion === 'string' ? body.voiceVersion.trim() : '';
    const language =
      typeof body.language === 'string' && body.language.trim()
        ? body.language.trim()
        : 'ja_JP';

    if (!text) {
      res.status(400).json({ error: '読み上げるテキストが指定されていません。' });
      return;
    }
    if (!voiceName) {
      res.status(400).json({ error: 'ボイスライブラリが指定されていません。' });
      return;
    }

    const rawParams =
      body.params && typeof body.params === 'object'
        ? (body.params as Record<string, unknown>)
        : {};
    const speed = clampNum(rawParams.speed, 0.5, 2.0, 1.0);
    const pitch = clampNum(rawParams.pitch, -12.0, 12.0, 0.0);
    const intonation = clampNum(rawParams.intonation, 0.0, 2.0, 1.0);
    const alp = clampNum(rawParams.alp, -1.0, 1.0, 0.0);
    const huskiness = clampNum(rawParams.huskiness, -20.0, 20.0, 0.0);
    const volume = clampNum(rawParams.volume, -8.0, 8.0, 0.0);
    const styleValue = clampNum(rawParams.styleValue, 0.0, 1.0, 1.0);

    const styleIndex =
      typeof body.styleIndex === 'number' && Number.isInteger(body.styleIndex) && body.styleIndex >= 0
        ? body.styleIndex
        : null;
    const styleCount =
      typeof body.styleCount === 'number' && Number.isInteger(body.styleCount) && body.styleCount > 0
        ? Math.min(32, body.styleCount)
        : 0;

    const globalParameters: Record<string, unknown> = {};
    if (Math.abs(speed - 1.0) > 1e-4) globalParameters.speed = Number(speed.toFixed(2));
    if (Math.abs(pitch) > 1e-4) globalParameters.pitch = Number(pitch.toFixed(2));
    if (Math.abs(intonation - 1.0) > 1e-4) globalParameters.intonation = Number(intonation.toFixed(2));
    if (Math.abs(alp) > 1e-4) globalParameters.alp = Number(alp.toFixed(2));
    if (Math.abs(huskiness) > 1e-4) globalParameters.huskiness = Number(huskiness.toFixed(1));
    if (Math.abs(volume) > 1e-4) globalParameters.volume = Number(volume.toFixed(1));

    if (styleIndex !== null && styleCount > 0 && styleIndex < styleCount) {
      const weights = Array.from({ length: styleCount }, (_, idx) =>
        idx === styleIndex ? Math.max(0.01, Number(styleValue.toFixed(2))) : 0.0
      );
      globalParameters.style_weights = weights;
    }

    const headers = buildVoiSonaHeaders(
      body.username,
      body.password,
      'application/json, audio/wav'
    );
    const chunks = splitTextForCevioServer(text, 180);

    req.setTimeout(0);
    res.setTimeout(0);
    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    res.on('close', onClientClose);

    const outDir = target.isLocal
      ? await fs.mkdtemp(path.join(os.tmpdir(), 'vv-voisona-wav-'))
      : null;

    const sleepAbortable = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (abortController.signal.aborted) {
          reject(new Error('処理がキャンセルされました。'));
          return;
        }
        const t = setTimeout(() => {
          abortController.signal.removeEventListener('abort', onAb);
          resolve();
        }, ms);
        const onAb = () => {
          clearTimeout(t);
          reject(new Error('処理がキャンセルされました。'));
        };
        abortController.signal.addEventListener('abort', onAb, { once: true });
      });

    const synthesizeSingleChunk = async (
      chunkText: string,
      chunkIdx: number
    ): Promise<Buffer> => {
      const synthEndpoint = `${target.origin}/api/talk/v1/speech-syntheses`;
      const chunkFilePath = outDir ? path.join(outDir, `chunk_${chunkIdx}.wav`) : null;

      const payload: Record<string, unknown> = {
        text: chunkText,
        language,
        voice_name: voiceName,
        force_enqueue: true,
      };
      if (voiceVersion) {
        payload.voice_version = voiceVersion;
      }
      if (Object.keys(globalParameters).length > 0) {
        payload.global_parameters = globalParameters;
      }
      if (target.isLocal && chunkFilePath) {
        payload.destination = 'file';
        payload.output_file_path = chunkFilePath;
        payload.can_overwrite_file = true;
      } else {
        payload.destination = 'memory';
      }

      const postRes = await fetch(synthEndpoint, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: abortController.signal,
      });

      if (!postRes.ok) {
        const errText = await postRes.text().catch(() => '');
        if (!target.isLocal && (postRes.status === 400 || postRes.status === 422)) {
          throw new Error(
            `リモート接続先の VoiSona Talk が直接 WAV 取得に対応していない可能性があります（ローカル実行または VoiSona Talk v1.3.7 以降をご利用ください）。詳細: ${errText.slice(0, 200)}`
          );
        }
        throw new Error(formatVoiSonaHttpError(postRes.status, errText, target.origin));
      }

      const postContentType = (postRes.headers.get('content-type') || '').toLowerCase();
      if (postContentType.includes('audio/')) {
        return Buffer.from(await postRes.arrayBuffer());
      }

      const postData = (await postRes.json().catch(() => ({}))) as Record<string, unknown>;
      const uuid = typeof postData.uuid === 'string' ? postData.uuid : '';
      if (!uuid) {
        if (chunkFilePath && existsSync(chunkFilePath)) {
          return await fs.readFile(chunkFilePath);
        }
        throw new Error('VoiSona Talk API から合成タスク ID（uuid）を取得できませんでした。');
      }

      const statusUrl = `${synthEndpoint}/${encodeURIComponent(uuid)}`;
      let finalTaskData: Record<string, unknown> = postData;

      try {
        while (true) {
          if (abortController.signal.aborted) {
            throw new Error('処理がキャンセルされました。');
          }

          const stateRaw = String(finalTaskData.state ?? '').toLowerCase();
          if (stateRaw === 'succeeded' || stateRaw === 'completed' || stateRaw === 'done') {
            break;
          }
          if (stateRaw === 'failed' || stateRaw === 'error') {
            const errDetail =
              typeof finalTaskData.error === 'string'
                ? finalTaskData.error
                : typeof finalTaskData.message === 'string'
                  ? finalTaskData.message
                  : JSON.stringify(finalTaskData).slice(0, 200);
            throw new Error(`VoiSona Talk の音声合成タスクが失敗しました: ${errDetail}`);
          }
          if (stateRaw === 'canceled' || stateRaw === 'cancelled') {
            throw new Error('VoiSona Talk 側で音声合成タスクがキャンセルされました。');
          }

          await sleepAbortable(60);

          const pollRes = await fetch(statusUrl, {
            method: 'GET',
            headers,
            redirect: 'error',
            signal: abortController.signal,
          });
          if (!pollRes.ok) {
            const errText = await pollRes.text().catch(() => '');
            throw new Error(formatVoiSonaHttpError(pollRes.status, errText, target.origin));
          }
          const pollCt = (pollRes.headers.get('content-type') || '').toLowerCase();
          if (pollCt.includes('audio/')) {
            return Buffer.from(await pollRes.arrayBuffer());
          }
          finalTaskData = (await pollRes.json().catch(() => ({}))) as Record<string, unknown>;
        }

        if (target.isLocal && chunkFilePath) {
          // Wait briefly if OS filesystem flush lags slightly behind task completion
          for (let attempt = 0; attempt < 20; attempt++) {
            if (existsSync(chunkFilePath)) {
              const buf = await fs.readFile(chunkFilePath);
              if (buf.length >= 44) return buf;
            }
            await sleepAbortable(80);
          }
          throw new Error(
            `VoiSona Talk の WAV 出力ファイルが見つかりませんでした (${chunkFilePath})。`
          );
        }

        // Remote WAV retrieval: check base64 fields or dedicated /wav endpoint
        const base64Audio =
          typeof finalTaskData.wav === 'string'
            ? finalTaskData.wav
            : typeof finalTaskData.audio_data === 'string'
              ? finalTaskData.audio_data
              : typeof finalTaskData.audio === 'string'
                ? finalTaskData.audio
                : null;
        if (base64Audio) {
          return Buffer.from(base64Audio, 'base64');
        }

        for (const suffix of ['/wav', '/audio']) {
          const wavRes = await fetch(`${statusUrl}${suffix}`, {
            method: 'GET',
            headers: buildVoiSonaHeaders(body.username, body.password, 'audio/wav, application/octet-stream'),
            redirect: 'error',
            signal: abortController.signal,
          });
          if (wavRes.ok) {
            return Buffer.from(await wavRes.arrayBuffer());
          }
        }

        throw new Error(
          'リモート接続先から WAV データを取得できませんでした。ローカル PC 上で VV Studio を起動して接続してください。'
        );
      } finally {
        void fetch(statusUrl, {
          method: 'DELETE',
          headers,
          redirect: 'error',
        }).catch(() => {});
      }
    };

    try {
      const wavBuffers = await enqueueVoiSonaTask(async () => {
        const bufs: Buffer[] = [];
        for (let i = 0; i < chunks.length; i++) {
          bufs.push(await synthesizeSingleChunk(chunks[i], i));
        }
        return bufs;
      }, abortController.signal);

      const merged = concatPcmWavBuffers(wavBuffers);
      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Length', String(merged.length));
      res.send(merged);
    } catch (err) {
      if (!res.headersSent && !abortController.signal.aborted) {
        const message =
          err instanceof Error
            ? err.message
            : 'VoiSona Talk での音声合成に失敗しました。';
        res.status(502).json({ error: message });
      }
    } finally {
      res.off('close', onClientClose);
      if (outDir) {
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  // High-speed VoiSona Talk batch synthesis: pipelines chunks into VoiSona's async queue
  // with a sliding window while measuring exact per-line WAV duration for SRT accuracy.
  app.post('/api/voisona/synthesize-batch', async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawLines = Array.isArray(body.lines) ? body.lines : [];
    const lines = rawLines
      .filter((item): item is string => typeof item === 'string')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const voiceName = typeof body.voiceName === 'string' ? body.voiceName.trim() : '';
    const voiceVersion = typeof body.voiceVersion === 'string' ? body.voiceVersion.trim() : '';
    const language =
      typeof body.language === 'string' && body.language.trim()
        ? body.language.trim()
        : 'ja_JP';

    if (lines.length === 0) {
      res.status(400).json({ error: '読み上げるテキスト行が指定されていません。' });
      return;
    }
    if (!voiceName) {
      res.status(400).json({ error: 'ボイスが指定されていません。' });
      return;
    }

    let target: { origin: string; isLocal: boolean };
    try {
      target = await resolveVoiSonaBaseUrl(body.baseUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : '接続先 URL が不正です。';
      res.status(400).json({ error: message });
      return;
    }

    const params =
      body.params && typeof body.params === 'object'
        ? (body.params as Record<string, unknown>)
        : {};
    const speed = clampNum(params.speed, 0.5, 2.0, 1.0);
    const pitch = clampNum(params.pitch, -12, 12, 0.0);
    const intonation = clampNum(params.intonation, 0.0, 2.0, 1.0);
    const alp = clampNum(params.alp, -1.0, 1.0, 0.0);
    const huskiness = clampNum(params.huskiness, -20.0, 20.0, 0.0);
    const volume = clampNum(params.volume, -8.0, 8.0, 0.0);
    const styleValue = clampNum(params.styleValue, 0.0, 1.0, 1.0);

    const styleIndexRaw = body.styleIndex;
    const styleIndex =
      typeof styleIndexRaw === 'number' && Number.isInteger(styleIndexRaw) && styleIndexRaw >= 0
        ? styleIndexRaw
        : null;
    const styleCountRaw = body.styleCount;
    const styleCount =
      typeof styleCountRaw === 'number' && Number.isInteger(styleCountRaw) && styleCountRaw > 0
        ? styleCountRaw
        : 0;

    const globalParameters: Record<string, unknown> = {};
    if (Math.abs(speed - 1.0) > 1e-4) globalParameters.speed = Number(speed.toFixed(2));
    if (Math.abs(pitch) > 1e-4) globalParameters.pitch = Number(pitch.toFixed(2));
    if (Math.abs(intonation - 1.0) > 1e-4) globalParameters.intonation = Number(intonation.toFixed(2));
    if (Math.abs(alp) > 1e-4) globalParameters.alp = Number(alp.toFixed(2));
    if (Math.abs(huskiness) > 1e-4) globalParameters.huskiness = Number(huskiness.toFixed(1));
    if (Math.abs(volume) > 1e-4) globalParameters.volume = Number(volume.toFixed(1));

    if (styleIndex !== null && styleCount > 0 && styleIndex < styleCount) {
      const weights = Array.from({ length: styleCount }, (_, idx) =>
        idx === styleIndex ? Math.max(0.01, Number(styleValue.toFixed(2))) : 0.0
      );
      globalParameters.style_weights = weights;
    }

    const headers = buildVoiSonaHeaders(
      body.username,
      body.password,
      'application/json, audio/wav'
    );

    interface VoiSonaBatchChunkTask {
      taskIdx: number;
      lineIdx: number;
      chunkIdx: number;
      text: string;
    }

    const lineChunkCounts: number[] = [];
    const chunkTasks: VoiSonaBatchChunkTask[] = [];
    lines.forEach((lineText, lineIdx) => {
      const chunks = splitTextForCevioServer(lineText, 180);
      lineChunkCounts.push(chunks.length);
      chunks.forEach((chunkText, chunkIdx) => {
        chunkTasks.push({
          taskIdx: chunkTasks.length,
          lineIdx,
          chunkIdx,
          text: chunkText,
        });
      });
    });

    req.setTimeout(0);
    res.setTimeout(0);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const writeEvent = (payload: Record<string, unknown>) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify(payload)}\n`);
      }
    };

    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    };
    res.on('close', onClientClose);

    const outDir = target.isLocal
      ? await fs.mkdtemp(path.join(os.tmpdir(), 'vv-voisona-batch-'))
      : null;

    const sleepAbortable = (ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error('処理がキャンセルされました。'));
          return;
        }
        const t = setTimeout(() => {
          signal.removeEventListener('abort', onAb);
          resolve();
        }, ms);
        const onAb = () => {
          clearTimeout(t);
          reject(new Error('処理がキャンセルされました。'));
        };
        signal.addEventListener('abort', onAb, { once: true });
      });

    const synthesizeChunkTask = async (
      task: VoiSonaBatchChunkTask,
      signal: AbortSignal
    ): Promise<Buffer> => {
      const synthEndpoint = `${target.origin}/api/talk/v1/speech-syntheses`;
      const chunkFilePath = outDir
        ? path.join(outDir, `line_${task.lineIdx}_chunk_${task.chunkIdx}.wav`)
        : null;

      const payload: Record<string, unknown> = {
        text: task.text,
        language,
        voice_name: voiceName,
        force_enqueue: true,
      };
      if (voiceVersion) {
        payload.voice_version = voiceVersion;
      }
      if (Object.keys(globalParameters).length > 0) {
        payload.global_parameters = globalParameters;
      }
      if (target.isLocal && chunkFilePath) {
        payload.destination = 'file';
        payload.output_file_path = chunkFilePath;
        payload.can_overwrite_file = true;
      } else {
        payload.destination = 'memory';
      }

      const postRes = await fetch(synthEndpoint, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal,
      });

      if (!postRes.ok) {
        const errText = await postRes.text().catch(() => '');
        if (!target.isLocal && (postRes.status === 400 || postRes.status === 422)) {
          throw new Error(
            `リモート接続先の VoiSona Talk が直接 WAV 取得に対応していない可能性があります（ローカル実行または VoiSona Talk v1.3.7 以降をご利用ください）。詳細: ${errText.slice(0, 200)}`
          );
        }
        throw new Error(formatVoiSonaHttpError(postRes.status, errText, target.origin));
      }

      const postContentType = (postRes.headers.get('content-type') || '').toLowerCase();
      if (postContentType.includes('audio/')) {
        return Buffer.from(await postRes.arrayBuffer());
      }

      const postData = (await postRes.json().catch(() => ({}))) as Record<string, unknown>;
      const uuid = typeof postData.uuid === 'string' ? postData.uuid : '';
      if (!uuid) {
        if (chunkFilePath && existsSync(chunkFilePath)) {
          return await fs.readFile(chunkFilePath);
        }
        throw new Error('VoiSona Talk API から合成タスク ID（uuid）を取得できませんでした。');
      }

      const statusUrl = `${synthEndpoint}/${encodeURIComponent(uuid)}`;
      let finalTaskData: Record<string, unknown> = postData;
      let pollCount = 0;

      try {
        while (true) {
          if (signal.aborted) {
            throw new Error('処理がキャンセルされました。');
          }

          const stateRaw = String(finalTaskData.state ?? '').toLowerCase();
          if (stateRaw === 'succeeded' || stateRaw === 'completed' || stateRaw === 'done') {
            break;
          }
          if (stateRaw === 'failed' || stateRaw === 'error') {
            const errDetail =
              typeof finalTaskData.error === 'string'
                ? finalTaskData.error
                : typeof finalTaskData.message === 'string'
                  ? finalTaskData.message
                  : JSON.stringify(finalTaskData).slice(0, 200);
            throw new Error(`VoiSona Talk の音声合成タスクが失敗しました: ${errDetail}`);
          }
          if (stateRaw === 'canceled' || stateRaw === 'cancelled') {
            throw new Error('VoiSona Talk 側で音声合成タスクがキャンセルされました。');
          }

          pollCount += 1;
          await sleepAbortable(pollCount <= 10 ? 50 : 90, signal);

          const pollRes = await fetch(statusUrl, {
            method: 'GET',
            headers,
            redirect: 'error',
            signal,
          });
          if (!pollRes.ok) {
            const errText = await pollRes.text().catch(() => '');
            throw new Error(formatVoiSonaHttpError(pollRes.status, errText, target.origin));
          }
          const pollCt = (pollRes.headers.get('content-type') || '').toLowerCase();
          if (pollCt.includes('audio/')) {
            return Buffer.from(await pollRes.arrayBuffer());
          }
          finalTaskData = (await pollRes.json().catch(() => ({}))) as Record<string, unknown>;
        }

        if (target.isLocal && chunkFilePath) {
          for (let attempt = 0; attempt < 20; attempt++) {
            if (existsSync(chunkFilePath)) {
              const buf = await fs.readFile(chunkFilePath);
              if (buf.length >= 44) return buf;
            }
            await sleepAbortable(40, signal);
          }
          throw new Error(
            `VoiSona Talk の WAV 出力ファイルが見つかりませんでした (${chunkFilePath})。`
          );
        }

        const base64Audio =
          typeof finalTaskData.wav === 'string'
            ? finalTaskData.wav
            : typeof finalTaskData.audio_data === 'string'
              ? finalTaskData.audio_data
              : typeof finalTaskData.audio === 'string'
                ? finalTaskData.audio
                : null;
        if (base64Audio) {
          return Buffer.from(base64Audio, 'base64');
        }

        for (const suffix of ['/wav', '/audio']) {
          const wavRes = await fetch(`${statusUrl}${suffix}`, {
            method: 'GET',
            headers: buildVoiSonaHeaders(
              body.username,
              body.password,
              'audio/wav, application/octet-stream'
            ),
            redirect: 'error',
            signal,
          });
          if (wavRes.ok) {
            return Buffer.from(await wavRes.arrayBuffer());
          }
        }

        throw new Error(
          'リモート接続先から WAV データを取得できませんでした。ローカル PC 上で VV Studio を起動して接続してください。'
        );
      } finally {
        void fetch(statusUrl, {
          method: 'DELETE',
          headers,
          redirect: 'error',
        }).catch(() => {});
      }
    };

    try {
      writeEvent({ type: 'progress', current: 0, total: lines.length });

      const chunkBuffers = await enqueueVoiSonaTask(async () => {
        const results = new Array<Buffer>(chunkTasks.length);
        const completedChunksPerLine = new Array<number>(lines.length).fill(0);
        let completedLines = 0;
        let nextTaskIdx = 0;
        let firstError: unknown = null;

        const batchAbort = new AbortController();
        const onParentAbort = () => batchAbort.abort();
        abortController.signal.addEventListener('abort', onParentAbort, { once: true });

        const concurrency = Math.min(4, chunkTasks.length);
        const runWorker = async () => {
          while (true) {
            if (batchAbort.signal.aborted) return;
            const idx = nextTaskIdx++;
            if (idx >= chunkTasks.length) return;
            const task = chunkTasks[idx];
            try {
              const buf = await synthesizeChunkTask(task, batchAbort.signal);
              results[task.taskIdx] = buf;
              completedChunksPerLine[task.lineIdx] += 1;
              if (completedChunksPerLine[task.lineIdx] === lineChunkCounts[task.lineIdx]) {
                completedLines += 1;
                if (!batchAbort.signal.aborted) {
                  writeEvent({
                    type: 'progress',
                    current: completedLines,
                    total: lines.length,
                  });
                }
              }
            } catch (err) {
              if (!firstError && !abortController.signal.aborted) {
                firstError = err;
              }
              batchAbort.abort();
              return;
            }
          }
        };

        try {
          await Promise.all(
            Array.from({ length: concurrency }, () => runWorker())
          );
        } finally {
          abortController.signal.removeEventListener('abort', onParentAbort);
        }

        if (abortController.signal.aborted) {
          throw new Error('処理がキャンセルされました。');
        }
        if (firstError) {
          throw firstError;
        }
        return results;
      }, abortController.signal);

      const lineWavBuffers: Buffer[] = [];
      const lineDurations: { text: string; durationSec: number }[] = [];
      let cursor = 0;
      for (let li = 0; li < lines.length; li++) {
        const count = lineChunkCounts[li];
        const slice = chunkBuffers.slice(cursor, cursor + count);
        cursor += count;
        const lineWav = concatPcmWavBuffers(slice);
        const exactDur =
          getPcmWavDurationSeconds(lineWav) ?? Math.max(0.5, lines[li].length * 0.16);
        lineWavBuffers.push(lineWav);
        lineDurations.push({ text: lines[li], durationSec: exactDur });
      }

      const mergedWav = concatPcmWavBuffers(lineWavBuffers);
      const totalDurationSec =
        getPcmWavDurationSeconds(mergedWav) ??
        lineDurations.reduce((sum, item) => sum + item.durationSec, 0);
      const resultId = await registerBatchAudioResult(mergedWav);

      writeEvent({
        type: 'done',
        resultId,
        lineDurations,
        totalDurationSec,
      });
      res.end();
    } catch (err) {
      if (!abortController.signal.aborted && !res.writableEnded) {
        const message =
          err instanceof Error
            ? err.message
            : 'VoiSona Talk での一括音声合成に失敗しました。';
        writeEvent({ type: 'error', error: message });
        res.end();
      }
    } finally {
      res.off('close', onClientClose);
      if (outDir) {
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });

    // Serve a zero-WebSocket @vite/client shim since HMR/WebSocket is disabled
    // while preserving dev CSS style injection (updateStyle/removeStyle) and createHotContext.
    app.get('/@vite/client', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    decline() {},
    invalidate() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== '.' && url[0] !== '/') return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (search ? '&' + search.slice(1) : '') + (hash || '');
}
export class ErrorOverlay extends HTMLElement {}
`);
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  const httpServer = app.listen(port, bindHost, () => {
    const scopeNote = enforceLocalLoopbackOnly ? ' (127.0.0.1 only)' : '';
    console.log(`VV Studio server listening on http://${bindHost}:${port}${scopeNote}`);
  });
  httpServer.requestTimeout = 0;
  httpServer.timeout = 0;
}

void startServer();

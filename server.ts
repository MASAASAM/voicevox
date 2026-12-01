import 'dotenv/config';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import multer from 'multer';
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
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

function runProcess(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`${command} の処理がタイムアウトしました。`));
      }
    }, options.timeoutMs);

    const onAbort = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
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
      stdout += chunk.toString('utf-8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16384) {
        stderr += chunk.toString('utf-8');
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new Error(
            `${command} が終了コード ${code ?? 'unknown'} で失敗しました: ${stderr.slice(-400)}`
          )
        );
      }
    });
  });
}

async function probeAudioDuration(
  workDir: string,
  audioFilename: string,
  signal?: AbortSignal
): Promise<number | null> {
  try {
    const { stdout } = await runProcess(
      'ffprobe',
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
      'ffprobe',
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

  // Server-side audio transcription via Gemini (WAV / MP3 up to 20MB)
  const rawAudioParser = express.raw({
    type: [
      'audio/wav',
      'audio/x-wav',
      'audio/wave',
      'audio/mpeg',
      'audio/mp3',
      'application/octet-stream',
    ],
    limit: '20mb',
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
                '音声ファイルサイズが上限（20MB）を超えています。MP3形式に変換するか、短い音声ファイルをお試しください。',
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

      const rawFormat = String(req.query.format ?? 'plain');
      const format: TranscribeFormat =
        rawFormat === 'lines' ||
        rawFormat === 'timestamps' ||
        rawFormat === 'srt'
          ? rawFormat
          : 'plain';
      const diarize = String(req.query.diarize ?? 'false') === 'true';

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

  // Server-side FFmpeg video creation: audio (WAV/MP3) + background image (JPEG/PNG/GIF) + SRT subtitles
  const videoUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
      files: 3,
      fileSize: 35 * 1024 * 1024, // 35MB per file ceiling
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
              error: 'ファイルサイズが上限（35MB）を超えています。より小さいファイルを選択してください。',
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

      if (audioFile.buffer.length > 30 * 1024 * 1024) {
        res.status(413).json({ error: '音声ファイルは 30MB 以下にしてください。' });
        return;
      }
      if (imageFile.buffer.length > 15 * 1024 * 1024) {
        res.status(413).json({ error: '背景画像は 15MB 以下にしてください。' });
        return;
      }
      if (subtitleFile.buffer.length > 2 * 1024 * 1024) {
        res.status(413).json({ error: 'SRT ファイルは 2MB 以下にしてください。' });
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

      const rawAlignment = String(req.body?.alignment ?? 'bottom');
      const alignment: SubtitleAlignment =
        rawAlignment === 'top' || rawAlignment === 'middle' ? rawAlignment : 'bottom';
      const assAlignment = alignment === 'top' ? 6 : alignment === 'middle' ? 10 : 2;

      const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'voicevox-video-'));
      const abortController = new AbortController();
      const onClientClose = () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      };
      req.on('close', onClientClose);

      try {
        // Fixed safe filenames inside isolated temp directory (never trust user filenames)
        const audioExt = audioMime === 'audio/wav' ? 'wav' : 'mp3';
        const audioFilename = `audio.${audioExt}`;
        const bgFilename = `background.${imageKind}`;
        const srtFilename = 'subtitles.srt';
        const outputFilename = 'output.mp4';

        await Promise.all([
          fs.writeFile(path.join(workDir, audioFilename), audioFile.buffer),
          fs.writeFile(path.join(workDir, bgFilename), imageFile.buffer),
          fs.writeFile(path.join(workDir, srtFilename), `${srtText}\n`, 'utf-8'),
        ]);

        const [audioDuration, animatedGif] = await Promise.all([
          probeAudioDuration(workDir, audioFilename, abortController.signal),
          imageKind === 'gif'
            ? isAnimatedGif(workDir, bgFilename, abortController.signal)
            : Promise.resolve(false),
        ]);

        const scaleFilter =
          resolution === 'source'
            ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1'
            : (() => {
                const [w, h] = resolution.split('x');
                return `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`;
              })();

        const forceStyle = `FontName=Unifont-JP,FontSize=${fontSize},Alignment=${assAlignment},MarginV=${marginV},Outline=2,Shadow=1,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000`;
        const vfFilter = `${scaleFilter},subtitles=${srtFilename}:force_style='${forceStyle}'`;

        const ffmpegArgs: string[] = ['-hide_banner', '-loglevel', 'error'];

        if (animatedGif) {
          ffmpegArgs.push('-stream_loop', '-1', '-i', bgFilename);
        } else {
          ffmpegArgs.push('-loop', '1', '-framerate', '30', '-i', bgFilename);
        }

        ffmpegArgs.push('-i', audioFilename);
        ffmpegArgs.push('-vf', vfFilter);
        ffmpegArgs.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23');
        if (!animatedGif) {
          ffmpegArgs.push('-tune', 'stillimage');
        }
        ffmpegArgs.push(
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          '-movflags',
          '+faststart'
        );

        if (audioDuration !== null) {
          ffmpegArgs.push('-t', audioDuration.toFixed(3));
        }
        ffmpegArgs.push('-shortest', '-y', outputFilename);

        await runProcess('ffmpeg', ffmpegArgs, {
          cwd: workDir,
          timeoutMs: 180000,
          signal: abortController.signal,
        });

        const outputPath = path.join(workDir, outputFilename);
        const videoBuffer = await fs.readFile(outputPath);

        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Content-Length', String(videoBuffer.length));
        res.setHeader('Content-Disposition', 'attachment; filename="video.mp4"');
        if (audioDuration !== null) {
          res.setHeader('X-Video-Duration', audioDuration.toFixed(3));
        }
        res.send(videoBuffer);
      } catch (err) {
        if (!res.headersSent) {
          const message =
            err instanceof Error
              ? err.message
              : 'FFmpeg による動画作成に失敗しました。';
          res.status(500).json({ error: message });
        }
      } finally {
        req.off('close', onClientClose);
        await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  );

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
  app.listen(port, '0.0.0.0', () => {
    console.log(`VOICEVOX Studio server listening on http://0.0.0.0:${port}`);
  });
}

void startServer();

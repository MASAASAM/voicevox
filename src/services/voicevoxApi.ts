import { Mp3Encoder } from '@breezystack/lamejs';
import type {
  ApiEndpoint,
  AudioFormat,
  AudioQuery,
  FilenameSeparator,
  ResolvedEndpoints,
  Speaker,
  VoiceParams,
} from '../types/voicevox';

export const DEFAULT_VOICEVOX_URL = 'http://127.0.0.1:50021';

const HTTP_METHODS = ['get', 'post', 'put', 'delete', 'patch'] as const;

export function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return DEFAULT_VOICEVOX_URL;
  return trimmed
    .replace(/\/docs#?\/?$/i, '')
    .replace(/\/openapi\.json$/i, '')
    .replace(/\/+$/, '');
}

export function getDocsUrl(baseUrl: string): string {
  return `${normalizeBaseUrl(baseUrl)}/docs#/`;
}

export function shouldUseServerProxy(baseUrl: string): boolean {
  try {
    const parsed = new URL(normalizeBaseUrl(baseUrl));
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]';
  } catch {
    return false;
  }
}

async function voicevoxFetch(
  baseUrl: string,
  endpointPath: string,
  options: {
    method: 'GET' | 'POST';
    queryParams?: Record<string, string | number>;
    payload?: unknown;
    accept?: string;
    signal?: AbortSignal;
  }
): Promise<Response> {
  const cleanBase = normalizeBaseUrl(baseUrl);

  if (shouldUseServerProxy(cleanBase)) {
    const proxyRes = await fetch('/api/voicevox-proxy', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetBaseUrl: cleanBase,
        endpointPath,
        method: options.method,
        queryParams: options.queryParams,
        payload: options.payload,
      }),
      signal: options.signal,
    });

    if (!proxyRes.ok) {
      const ct = proxyRes.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const errData = (await proxyRes.json().catch(() => null)) as {
          error?: string;
        } | null;
        if (errData?.error) {
          throw new Error(errData.error);
        }
      }
    }
    return proxyRes;
  }

  const url = new URL(endpointPath, cleanBase);
  if (options.queryParams) {
    for (const [key, val] of Object.entries(options.queryParams)) {
      url.searchParams.set(key, String(val));
    }
  }

  const headers: Record<string, string> = {};
  if (options.accept) {
    headers.Accept = options.accept;
  }
  let body: string | undefined;
  if (options.payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.payload);
  }

  return fetch(url.toString(), {
    method: options.method,
    headers,
    body,
    signal: options.signal,
  });
}

function classifyFetchError(error: unknown, targetUrl: string): Error {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new Error('処理がキャンセルされました。');
  }
  if (error instanceof TypeError) {
    return new Error(
      `${targetUrl} に接続できませんでした。VOICEVOX Engine の起動状態、またはブラウザのセキュリティ制限（Private Network Access / CORS）を確認してください。`
    );
  }
  if (error instanceof Error) {
    return error;
  }
  return new Error(`通信エラーが発生しました (${targetUrl})`);
}

export interface ApiDiscoveryResult {
  endpoints: ApiEndpoint[];
  resolved: ResolvedEndpoints;
  engineTitle: string;
  engineVersion: string;
  docsReachable: boolean;
  viaProxy: boolean;
}

export async function fetchAvailableApis(
  baseUrl: string,
  signal?: AbortSignal
): Promise<ApiDiscoveryResult> {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const viaProxy = shouldUseServerProxy(cleanBase);
  let openApiPath = '/openapi.json';
  let docsReachable = false;

  // 1. Access /docs#/ (HTTP request targets /docs)
  try {
    const docsRes = await voicevoxFetch(cleanBase, '/docs', {
      method: 'GET',
      signal,
    });
    if (docsRes.ok) {
      docsReachable = true;
      const html = await docsRes.text();
      const match = html.match(/url:\s*['"]([^'"]+\.json)['"]/i);
      if (match && match[1]) {
        const candidate = match[1].startsWith('/') ? match[1] : `/${match[1]}`;
        if (candidate === '/openapi.json') {
          openApiPath = candidate;
        }
      }
    }
  } catch (err) {
    throw classifyFetchError(err, `${cleanBase}/docs#/`);
  }

  // 2. Fetch OpenAPI specification referenced by /docs#/ to enumerate all available APIs
  let openApiJson: {
    info?: { title?: string; version?: string };
    paths?: Record<
      string,
      Record<
        string,
        {
          summary?: string;
          description?: string;
          tags?: string[];
        }
      >
    >;
  };

  try {
    const specRes = await voicevoxFetch(cleanBase, openApiPath, {
      method: 'GET',
      accept: 'application/json',
      signal,
    });
    if (!specRes.ok) {
      throw new Error(`OpenAPI 定義の取得に失敗しました (HTTP ${specRes.status})`);
    }
    openApiJson = await specRes.json();
  } catch (err) {
    throw classifyFetchError(err, `${cleanBase}${openApiPath}`);
  }

  const pathsObj = openApiJson.paths ?? {};
  const endpoints: ApiEndpoint[] = [];

  for (const [pathKey, methodsObj] of Object.entries(pathsObj)) {
    if (!methodsObj || typeof methodsObj !== 'object') continue;
    for (const methodKey of HTTP_METHODS) {
      const op = methodsObj[methodKey];
      if (!op) continue;
      endpoints.push({
        method: methodKey.toUpperCase(),
        path: pathKey,
        summary: op.summary ?? '',
        description: op.description ?? '',
        tags: Array.isArray(op.tags) ? op.tags : [],
      });
    }
  }

  endpoints.sort((a, b) => {
    const pathCmp = a.path.localeCompare(b.path);
    return pathCmp !== 0 ? pathCmp : a.method.localeCompare(b.method);
  });

  const pathSet = new Set(Object.keys(pathsObj));
  const resolved: ResolvedEndpoints = {
    speakersPath: pathSet.has('/speakers') ? '/speakers' : '/speakers',
    audioQueryPath: pathSet.has('/audio_query')
      ? '/audio_query'
      : pathSet.has('/audio/query')
        ? '/audio/query'
        : '/audio_query',
    synthesisPath: pathSet.has('/synthesis') ? '/synthesis' : '/synthesis',
  };

  return {
    endpoints,
    resolved,
    engineTitle: openApiJson.info?.title ?? 'VOICEVOX Engine',
    engineVersion: openApiJson.info?.version ?? '',
    docsReachable,
    viaProxy,
  };
}

export async function fetchSpeakers(
  baseUrl: string,
  speakersPath = '/speakers',
  signal?: AbortSignal
): Promise<Speaker[]> {
  const cleanBase = normalizeBaseUrl(baseUrl);

  try {
    const res = await voicevoxFetch(cleanBase, speakersPath, {
      method: 'GET',
      accept: 'application/json',
      signal,
    });
    if (!res.ok) {
      throw new Error(`話者一覧の取得に失敗しました (HTTP ${res.status})`);
    }
    const data = await res.json();
    if (!Array.isArray(data)) {
      throw new Error('話者一覧のレスポンス形式が不正です。');
    }
    return data as Speaker[];
  } catch (err) {
    throw classifyFetchError(err, `${cleanBase}${speakersPath}`);
  }
}

export const VOICEVOX_NATIVE_DEFAULTS: VoiceParams = {
  speedScale: 1.0,
  pitchScale: 0.0,
  intonationScale: 1.0,
  volumeScale: 1.0,
  prePhonemeLength: 0.1,
  postPhonemeLength: 0.1,
};

export const DEFAULT_VOICEVOX_PARAMS: VoiceParams = {
  speedScale: 1.0,
  pitchScale: 0.0,
  intonationScale: 1.0,
  volumeScale: 1.0,
  prePhonemeLength: 0.1,
  postPhonemeLength: 1.0,
};

export interface PrioritySpeakerRule {
  name: string;
  style?: string;
}

export interface VoicevoxPriorityConfig {
  prioritySpeakers: PrioritySpeakerRule[];
  defaultParams?: Partial<VoiceParams>;
}

function clampVoicevoxFloat(
  raw: unknown,
  min: number,
  max: number
): number | undefined {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(num)) return undefined;
  const clamped = Math.min(max, Math.max(min, num));
  return Math.round(clamped * 1000) / 1000;
}

function parsePartialVoicevoxParams(
  raw: unknown
): Partial<VoiceParams> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const parsed: Partial<VoiceParams> = {};

  const speedScale = clampVoicevoxFloat(
    obj.speedScale ?? obj.speed_scale ?? obj.speed,
    0.5,
    2.0
  );
  if (speedScale !== undefined) parsed.speedScale = speedScale;

  const pitchScale = clampVoicevoxFloat(
    obj.pitchScale ?? obj.pitch_scale ?? obj.pitch,
    -0.15,
    0.15
  );
  if (pitchScale !== undefined) parsed.pitchScale = pitchScale;

  const intonationScale = clampVoicevoxFloat(
    obj.intonationScale ?? obj.intonation_scale ?? obj.intonation,
    0.0,
    2.0
  );
  if (intonationScale !== undefined) parsed.intonationScale = intonationScale;

  const volumeScale = clampVoicevoxFloat(
    obj.volumeScale ?? obj.volume_scale ?? obj.volume,
    0.0,
    2.0
  );
  if (volumeScale !== undefined) parsed.volumeScale = volumeScale;

  const prePhonemeLength = clampVoicevoxFloat(
    obj.prePhonemeLength ?? obj.pre_phoneme_length ?? obj.preSilence,
    0.0,
    10.0
  );
  if (prePhonemeLength !== undefined) {
    parsed.prePhonemeLength = prePhonemeLength;
  }

  const postPhonemeLength = clampVoicevoxFloat(
    obj.postPhonemeLength ?? obj.post_phoneme_length ?? obj.postSilence,
    0.0,
    10.0
  );
  if (postPhonemeLength !== undefined) {
    parsed.postPhonemeLength = postPhonemeLength;
  }

  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

export function mergeVoicevoxParams(
  partial?: Partial<VoiceParams>,
  base: VoiceParams = DEFAULT_VOICEVOX_PARAMS
): VoiceParams {
  if (!partial) return { ...base };
  return {
    speedScale:
      typeof partial.speedScale === 'number'
        ? partial.speedScale
        : base.speedScale,
    pitchScale:
      typeof partial.pitchScale === 'number'
        ? partial.pitchScale
        : base.pitchScale,
    intonationScale:
      typeof partial.intonationScale === 'number'
        ? partial.intonationScale
        : base.intonationScale,
    volumeScale:
      typeof partial.volumeScale === 'number'
        ? partial.volumeScale
        : base.volumeScale,
    prePhonemeLength:
      typeof partial.prePhonemeLength === 'number'
        ? partial.prePhonemeLength
        : base.prePhonemeLength,
    postPhonemeLength:
      typeof partial.postPhonemeLength === 'number'
        ? partial.postPhonemeLength
        : base.postPhonemeLength,
  };
}

export function areVoicevoxParamsEqual(
  a: VoiceParams,
  b: VoiceParams
): boolean {
  const eps = 1e-6;
  return (
    Math.abs(a.speedScale - b.speedScale) < eps &&
    Math.abs(a.pitchScale - b.pitchScale) < eps &&
    Math.abs(a.intonationScale - b.intonationScale) < eps &&
    Math.abs(a.volumeScale - b.volumeScale) < eps &&
    Math.abs(a.prePhonemeLength - b.prePhonemeLength) < eps &&
    Math.abs(a.postPhonemeLength - b.postPhonemeLength) < eps
  );
}

function normalizeSpeakerName(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase();
}

export async function fetchVoicevoxPriorityConfig(
  signal?: AbortSignal
): Promise<VoicevoxPriorityConfig> {
  try {
    const res = await fetch('/priority-speakers.json', {
      cache: 'no-store',
      signal,
    });
    if (!res.ok) return { prioritySpeakers: [] };
    const data: unknown = await res.json();

    const rawList = Array.isArray(data)
      ? data
      : data &&
          typeof data === 'object' &&
          Array.isArray((data as { prioritySpeakers?: unknown }).prioritySpeakers)
        ? (data as { prioritySpeakers: unknown[] }).prioritySpeakers
        : [];

    const prioritySpeakers: PrioritySpeakerRule[] = [];
    for (const item of rawList) {
      if (typeof item === 'string' && item.trim()) {
        prioritySpeakers.push({ name: item.trim() });
      } else if (
        item &&
        typeof item === 'object' &&
        typeof (item as { name?: unknown }).name === 'string' &&
        (item as { name: string }).name.trim()
      ) {
        const obj = item as { name: string; style?: unknown };
        prioritySpeakers.push({
          name: obj.name.trim(),
          style:
            typeof obj.style === 'string' && obj.style.trim()
              ? obj.style.trim()
              : undefined,
        });
      }
    }

    const defaultParams =
      data && typeof data === 'object' && !Array.isArray(data)
        ? parsePartialVoicevoxParams(
            (data as Record<string, unknown>).defaultParams ??
              (data as Record<string, unknown>).voiceParams ??
              (data as Record<string, unknown>).params
          )
        : undefined;

    return { prioritySpeakers, defaultParams };
  } catch {
    return { prioritySpeakers: [] };
  }
}

export async function fetchPrioritySpeakers(
  signal?: AbortSignal
): Promise<PrioritySpeakerRule[]> {
  const cfg = await fetchVoicevoxPriorityConfig(signal);
  return cfg.prioritySpeakers;
}

export function applySpeakerPriority(
  speakers: Speaker[],
  priorityRules: PrioritySpeakerRule[]
): {
  orderedSpeakers: Speaker[];
  prioritySpeakers: Speaker[];
  preferredStyleByUuid: Map<string, number>;
} {
  if (priorityRules.length === 0) {
    return {
      orderedSpeakers: speakers,
      prioritySpeakers: [],
      preferredStyleByUuid: new Map(),
    };
  }

  const remaining = [...speakers];
  const prioritized: Speaker[] = [];
  const preferredStyleByUuid = new Map<string, number>();

  for (const rule of priorityRules) {
    const targetNorm = normalizeSpeakerName(rule.name);
    let matchIndex = remaining.findIndex((s) => s.name.trim() === rule.name);
    if (matchIndex === -1) {
      matchIndex = remaining.findIndex(
        (s) => normalizeSpeakerName(s.name) === targetNorm
      );
    }
    if (matchIndex !== -1) {
      const [matched] = remaining.splice(matchIndex, 1);
      prioritized.push(matched);

      if (rule.style) {
        const styleNorm = normalizeSpeakerName(rule.style);
        const matchedStyle = matched.styles.find(
          (st) =>
            st.name.trim() === rule.style ||
            normalizeSpeakerName(st.name) === styleNorm
        );
        if (matchedStyle) {
          preferredStyleByUuid.set(matched.speaker_uuid, matchedStyle.id);
        }
      }
    }
  }

  return {
    orderedSpeakers: [...prioritized, ...remaining],
    prioritySpeakers: prioritized,
    preferredStyleByUuid,
  };
}

/**
 * Picks up to `count` unique speakers randomly from `prioritySpeakers` first,
 * falling back to `allSpeakers` if fewer unique priority speakers are available.
 */
export function pickRandomSpeakersWithoutDuplicates(
  prioritySpeakers: Speaker[],
  allSpeakers: Speaker[],
  count: number,
  excludeUuids: Set<string> = new Set()
): Speaker[] {
  const picked: Speaker[] = [];
  const used = new Set(excludeUuids);

  const drawRandomUnique = (source: Speaker[]) => {
    const pool = source.filter((s) => !used.has(s.speaker_uuid));
    while (picked.length < count && pool.length > 0) {
      const randomIndex = Math.floor(Math.random() * pool.length);
      const [chosen] = pool.splice(randomIndex, 1);
      used.add(chosen.speaker_uuid);
      picked.push(chosen);
    }
  };

  drawRandomUnique(prioritySpeakers);
  if (picked.length < count) {
    drawRandomUnique(allSpeakers);
  }

  return picked;
}

export async function createAudioQuery(
  baseUrl: string,
  audioQueryPath: string,
  text: string,
  styleId: number,
  signal?: AbortSignal
): Promise<AudioQuery> {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const attemptPaths = [
    audioQueryPath,
    audioQueryPath === '/audio_query' ? '/audio/query' : '/audio_query',
  ];

  let lastError: Error | null = null;

  for (let i = 0; i < attemptPaths.length; i++) {
    const path = attemptPaths[i];
    try {
      const res = await voicevoxFetch(cleanBase, path, {
        method: 'POST',
        queryParams: { text, speaker: styleId },
        accept: 'application/json',
        signal,
      });

      if (res.status === 404 && i < attemptPaths.length - 1) {
        continue;
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(
          `音声クエリ作成に失敗しました (HTTP ${res.status})${detail ? `: ${detail.slice(0, 120)}` : ''}`
        );
      }

      return (await res.json()) as AudioQuery;
    } catch (err) {
      lastError = classifyFetchError(err, `${cleanBase}${path}`);
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw lastError;
      }
      if (i === attemptPaths.length - 1) {
        throw lastError;
      }
    }
  }

  throw lastError ?? new Error('音声クエリ作成に失敗しました。');
}

export async function synthesizeAudio(
  baseUrl: string,
  synthesisPath: string,
  query: AudioQuery,
  styleId: number,
  signal?: AbortSignal
): Promise<{ blob: Blob; receivedAt: Date }> {
  const cleanBase = normalizeBaseUrl(baseUrl);

  try {
    const res = await voicevoxFetch(cleanBase, synthesisPath, {
      method: 'POST',
      queryParams: { speaker: styleId },
      payload: query,
      accept: 'audio/wav',
      signal,
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(
        `音声合成に失敗しました (HTTP ${res.status})${detail ? `: ${detail.slice(0, 120)}` : ''}`
      );
    }

    const blob = await res.blob();
    const receivedAt = new Date();
    return { blob, receivedAt };
  } catch (err) {
    throw classifyFetchError(err, `${cleanBase}${synthesisPath}`);
  }
}

export function formatDateYYYYMMDD(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = String(date.getFullYear());
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  return `${year}${month}${day}`;
}

export function sanitizeFilenameSegment(value: string, maxLength = 60): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const sliced = cleaned.length > maxLength ? cleaned.slice(0, maxLength).trim() : cleaned;
  return sliced || 'untitled';
}

export function buildAudioFilename(
  text: string,
  speakerName: string,
  receivedAt: Date,
  separator: FilenameSeparator = '',
  format: AudioFormat = 'wav'
): string {
  const safeText = sanitizeFilenameSegment(text, 60);
  const safeSpeaker = sanitizeFilenameSegment(speakerName, 40);
  const dateStamp = formatDateYYYYMMDD(receivedAt);
  return `${dateStamp}${separator}${safeText}${separator}${safeSpeaker}.${format}`;
}

export function triggerBrowserDownload(blobUrl: string, filename: string): void {
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
}

interface ParsedWav {
  audioFormat: number;
  numChannels: number;
  sampleRate: number;
  bitsPerSample: number;
  pcmBytes: Uint8Array;
}

function parseWavBuffer(buffer: ArrayBuffer): ParsedWav | null {
  if (buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const readFourCC = (offset: number) =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );

  if (readFourCC(0) !== 'RIFF' || readFourCC(8) !== 'WAVE') {
    return null;
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let pcmBytes: Uint8Array | null = null;

  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const chunkId = readFourCC(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = Math.min(dataStart + chunkSize, buffer.byteLength);

    if (chunkId === 'fmt ' && dataEnd - dataStart >= 16) {
      audioFormat = view.getUint16(dataStart, true);
      numChannels = view.getUint16(dataStart + 2, true);
      sampleRate = view.getUint32(dataStart + 4, true);
      bitsPerSample = view.getUint16(dataStart + 14, true);
    } else if (chunkId === 'data') {
      pcmBytes = new Uint8Array(buffer, dataStart, dataEnd - dataStart);
    }

    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  if (
    audioFormat !== 1 ||
    numChannels <= 0 ||
    sampleRate <= 0 ||
    bitsPerSample <= 0 ||
    !pcmBytes
  ) {
    return null;
  }

  return { audioFormat, numChannels, sampleRate, bitsPerSample, pcmBytes };
}

function encodeWavFromPcm(
  pcmChunks: Uint8Array[],
  numChannels: number,
  sampleRate: number,
  bitsPerSample: number
): Blob {
  const totalDataBytes = pcmChunks.reduce((sum, c) => sum + c.byteLength, 0);
  const output = new ArrayBuffer(44 + totalDataBytes);
  const view = new DataView(output);
  const bytes = new Uint8Array(output);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalDataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, totalDataBytes, true);

  let writeOffset = 44;
  for (const chunk of pcmChunks) {
    bytes.set(chunk, writeOffset);
    writeOffset += chunk.byteLength;
  }

  return new Blob([output], { type: 'audio/wav' });
}

export async function getWavBlobDurationSeconds(blob: Blob): Promise<number> {
  const buffer = await blob.arrayBuffer();
  const parsed = parseWavBuffer(buffer);
  if (parsed) {
    const bytesPerFrame = (parsed.numChannels * parsed.bitsPerSample) / 8;
    if (bytesPerFrame > 0 && parsed.sampleRate > 0) {
      return parsed.pcmBytes.byteLength / (bytesPerFrame * parsed.sampleRate);
    }
  }

  // Fallback via Web Audio API if WAV uses a non-PCM encoding
  const audioCtx = new AudioContext();
  try {
    const decoded = await audioCtx.decodeAudioData(buffer.slice(0));
    return decoded.duration;
  } finally {
    await audioCtx.close();
  }
}

function formatSrtTimeMs(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3600000);
  const minutes = Math.floor((clamped % 3600000) / 60000);
  const seconds = Math.floor((clamped % 60000) / 1000);
  const millis = clamped % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(
    2,
    '0'
  )}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

export function buildSrtFromLineDurations(
  items: { text: string; durationSec: number }[]
): string {
  const blocks: string[] = [];
  let cursorSec = 0;

  for (let i = 0; i < items.length; i++) {
    const text = items[i].text.trim();
    const safeDuration =
      Number.isFinite(items[i].durationSec) && items[i].durationSec > 0
        ? items[i].durationSec
        : 0;
    const startMs = Math.round(cursorSec * 1000);
    cursorSec += safeDuration;
    const endMs = Math.max(startMs, Math.round(cursorSec * 1000));

    if (!text) continue;
    blocks.push(
      `${blocks.length + 1}\n${formatSrtTimeMs(startMs)} --> ${formatSrtTimeMs(endMs)}\n${text}`
    );
  }

  return blocks.join('\n\n');
}

export async function mergeWavBlobs(blobs: Blob[]): Promise<Blob> {
  if (blobs.length === 0) {
    throw new Error('結合する音声データがありません。');
  }
  if (blobs.length === 1) {
    return blobs[0];
  }

  const buffers = await Promise.all(blobs.map((b) => b.arrayBuffer()));
  const parsedList = buffers.map((buf) => parseWavBuffer(buf));

  const first = parsedList[0];
  const allCompatiblePcm =
    first !== null &&
    parsedList.every(
      (p) =>
        p !== null &&
        p.numChannels === first.numChannels &&
        p.sampleRate === first.sampleRate &&
        p.bitsPerSample === first.bitsPerSample
    );

  if (allCompatiblePcm && first) {
    const pcmChunks = parsedList.map((p) => p!.pcmBytes);
    return encodeWavFromPcm(
      pcmChunks,
      first.numChannels,
      first.sampleRate,
      first.bitsPerSample
    );
  }

  // Fallback via Web Audio API if sample rates or channel counts differ
  const audioCtx = new AudioContext();
  try {
    const decodedBuffers: AudioBuffer[] = [];
    for (const buf of buffers) {
      decodedBuffers.push(await audioCtx.decodeAudioData(buf.slice(0)));
    }
    const sampleRate = decodedBuffers[0].sampleRate;
    const numChannels = Math.max(...decodedBuffers.map((b) => b.numberOfChannels));
    const totalFrames = decodedBuffers.reduce((sum, b) => sum + b.length, 0);
    const pcm16 = new Int16Array(totalFrames * numChannels);

    let frameCursor = 0;
    for (const decoded of decodedBuffers) {
      for (let i = 0; i < decoded.length; i++) {
        for (let ch = 0; ch < numChannels; ch++) {
          const srcChannel = Math.min(ch, decoded.numberOfChannels - 1);
          const sample = Math.max(-1, Math.min(1, decoded.getChannelData(srcChannel)[i]));
          pcm16[(frameCursor + i) * numChannels + ch] =
            sample < 0 ? sample * 0x8000 : sample * 0x7fff;
        }
      }
      frameCursor += decoded.length;
    }

    return encodeWavFromPcm(
      [new Uint8Array(pcm16.buffer)],
      numChannels,
      sampleRate,
      16
    );
  } finally {
    await audioCtx.close();
  }
}

function float32ToInt16(channel: Float32Array): Int16Array {
  const out = new Int16Array(channel.length);
  for (let i = 0; i < channel.length; i++) {
    const s = Math.max(-1, Math.min(1, channel[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function linearResampleInt16(
  input: Int16Array,
  fromRate: number,
  toRate: number
): Int16Array {
  if (input.length === 0 || fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const targetLength = Math.max(1, Math.round(input.length * (toRate / fromRate)));
  const out = new Int16Array(targetLength);
  const maxIndex = input.length - 1;
  for (let i = 0; i < targetLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx];
    const s1 = idx < maxIndex ? input[idx + 1] : s0;
    out[i] = Math.round(s0 + (s1 - s0) * frac);
  }
  return out;
}

async function resamplePcmForMpeg1(
  leftSamples: Int16Array,
  rightSamples: Int16Array | undefined,
  fromRate: number,
  toRate: number
): Promise<{ left: Int16Array; right?: Int16Array; sampleRate: number }> {
  const numChannels = rightSamples ? 2 : 1;
  const targetLength = Math.max(
    1,
    Math.round(leftSamples.length * (toRate / fromRate))
  );

  if (typeof OfflineAudioContext !== 'undefined') {
    try {
      const offlineCtx = new OfflineAudioContext(
        numChannels,
        targetLength,
        toRate
      );
      const srcBuffer = offlineCtx.createBuffer(
        numChannels,
        leftSamples.length,
        fromRate
      );
      const leftFloat = srcBuffer.getChannelData(0);
      for (let i = 0; i < leftSamples.length; i++) {
        leftFloat[i] = leftSamples[i] / 0x8000;
      }
      if (rightSamples) {
        const rightFloat = srcBuffer.getChannelData(1);
        for (let i = 0; i < rightSamples.length; i++) {
          rightFloat[i] = rightSamples[i] / 0x8000;
        }
      }
      const source = offlineCtx.createBufferSource();
      source.buffer = srcBuffer;
      source.connect(offlineCtx.destination);
      source.start(0);
      const rendered = await offlineCtx.startRendering();
      return {
        left: float32ToInt16(rendered.getChannelData(0)),
        right:
          numChannels === 2
            ? float32ToInt16(rendered.getChannelData(1))
            : undefined,
        sampleRate: rendered.sampleRate,
      };
    } catch {
      // Fall back to linear interpolation if OfflineAudioContext fails
    }
  }

  return {
    left: linearResampleInt16(leftSamples, fromRate, toRate),
    right: rightSamples
      ? linearResampleInt16(rightSamples, fromRate, toRate)
      : undefined,
    sampleRate: toRate,
  };
}

export async function convertWavBlobToMp3(
  wavBlob: Blob,
  kbps = 160,
  onProgress?: (ratio: number) => void
): Promise<Blob> {
  const arrayBuffer = await wavBlob.arrayBuffer();
  const parsed = parseWavBuffer(arrayBuffer);

  let sampleRate: number;
  let numChannels: 1 | 2;
  let leftSamples: Int16Array;
  let rightSamples: Int16Array | undefined;

  if (parsed && parsed.bitsPerSample === 16) {
    sampleRate = parsed.sampleRate;
    numChannels = parsed.numChannels >= 2 ? 2 : 1;
    const view = new DataView(
      parsed.pcmBytes.buffer,
      parsed.pcmBytes.byteOffset,
      parsed.pcmBytes.byteLength
    );
    const bytesPerFrame = parsed.numChannels * 2;
    const frameCount = Math.floor(parsed.pcmBytes.byteLength / bytesPerFrame);
    leftSamples = new Int16Array(frameCount);
    if (numChannels === 2) {
      rightSamples = new Int16Array(frameCount);
    }

    for (let i = 0; i < frameCount; i++) {
      const base = i * bytesPerFrame;
      leftSamples[i] = view.getInt16(base, true);
      if (rightSamples) {
        rightSamples[i] = view.getInt16(base + 2, true);
      }
    }
  } else {
    const audioCtx = new AudioContext();
    try {
      const decoded = await audioCtx.decodeAudioData(arrayBuffer.slice(0));
      sampleRate = decoded.sampleRate;
      numChannels = decoded.numberOfChannels >= 2 ? 2 : 1;
      leftSamples = float32ToInt16(decoded.getChannelData(0));
      if (numChannels === 2) {
        rightSamples = float32ToInt16(decoded.getChannelData(1));
      }
    } finally {
      await audioCtx.close();
    }
  }

  // MP3 MPEG-2 (< 32 kHz, e.g. VOICEVOX 24 kHz) caps bitrate at 160 kbps.
  // Upsample to MPEG-1 (48 kHz / 44.1 kHz) when targeting > 160 kbps (e.g. 192 kbps).
  if (kbps > 160 && sampleRate < 32000 && leftSamples.length > 0) {
    const targetRate =
      sampleRate === 22050 || sampleRate === 11025 ? 44100 : 48000;
    const resampled = await resamplePcmForMpeg1(
      leftSamples,
      rightSamples,
      sampleRate,
      targetRate
    );
    leftSamples = resampled.left;
    rightSamples = resampled.right;
    sampleRate = resampled.sampleRate;
  }

  const encoder = new Mp3Encoder(numChannels, sampleRate, kbps);
  const blockSize = 1152;
  const mp3Chunks: BlobPart[] = [];
  const totalSamples = Math.max(1, leftSamples.length);
  let blockCount = 0;

  for (let i = 0; i < leftSamples.length; i += blockSize) {
    const leftChunk = leftSamples.subarray(i, i + blockSize);
    const encoded =
      numChannels === 2 && rightSamples
        ? encoder.encodeBuffer(leftChunk, rightSamples.subarray(i, i + blockSize))
        : encoder.encodeBuffer(leftChunk);
    if (encoded.length > 0) {
      mp3Chunks.push(new Uint8Array(encoded));
    }
    blockCount++;
    if (onProgress && blockCount % 160 === 0) {
      onProgress(Math.min(1, i / totalSamples));
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  const flushed = encoder.flush();
  if (flushed.length > 0) {
    mp3Chunks.push(new Uint8Array(flushed));
  }
  onProgress?.(1);

  return new Blob(mp3Chunks, { type: 'audio/mpeg' });
}

export function downloadLocalBridgeScript(allowedOrigin: string): void {
  const safeOrigin = allowedOrigin.replace(/['"\\]/g, '');
  const scriptContent = `// VOICEVOX Local CORS & Private Network Access Bridge
// 使い方: node voicevox-bridge.mjs
// VOICEVOX Engine (http://127.0.0.1:50021) へのリクエストを http://127.0.0.1:50022 で中継します。

import http from 'node:http';

const LISTEN_HOST = '127.0.0.1';
const LISTEN_PORT = 50022;
const TARGET_BASE = 'http://127.0.0.1:50021';
const ALLOWED_ORIGINS = new Set([
  '${safeOrigin}',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]);

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const upstreamUrl = new URL(req.url || '/', TARGET_BASE);
    const headers = {};
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    if (req.headers['accept']) headers['Accept'] = req.headers['accept'];

    const upstream = await fetch(upstreamUrl, {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
    });

    const buf = Buffer.from(await upstream.arrayBuffer());
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream',
    });
    res.end(buf);
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(err) }));
  }
});

server.listen(LISTEN_PORT, LISTEN_HOST, () => {
  console.log(\`VOICEVOX Bridge running at http://\${LISTEN_HOST}:\${LISTEN_PORT} -> \${TARGET_BASE}\`);
  console.log('Allowed origin:', '${safeOrigin}');
});
`;

  const blob = new Blob([scriptContent], { type: 'text/javascript;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  triggerBrowserDownload(url, 'voicevox-bridge.mjs');
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

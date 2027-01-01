import {
  mergeWavBlobs,
  normalizeBaseUrl,
  shouldUseServerProxy,
  triggerBrowserDownload,
} from './voicevoxApi';

export type ExternalTtsConnectionMode = 'local-win32' | 'bridge';

export interface ExternalTtsCapabilities {
  platform: string;
  isWindows: boolean;
  defaultCevioBridgeUrl: string;
}

export interface ExternalSpeakerStyle {
  id: string;
  name: string;
  defaultValue?: number;
}

export interface ExternalSpeaker {
  id: string;
  name: string;
  styles: ExternalSpeakerStyle[];
}

export interface ExternalSpeakersResponse {
  engine: 'cevio';
  version?: string;
  speakers: ExternalSpeaker[];
  viaProxy: boolean;
}

export interface CevioVoiceParams {
  speed: number; // 0..100 (default 50)
  tone: number; // 0..100 (default 50)
  toneScale: number; // 0..100 (default 50)
  alpha: number; // 0..100 (default 50)
  volume: number; // 0..100 (default 50)
  styleValue: number; // 0..100 (default 100)
}

export const CEVIO_NATIVE_DEFAULTS: CevioVoiceParams = {
  speed: 50,
  tone: 50,
  toneScale: 50,
  alpha: 50,
  volume: 50,
  styleValue: 100,
};

export const DEFAULT_CEVIO_PARAMS: CevioVoiceParams = {
  ...CEVIO_NATIVE_DEFAULTS,
};

export const DEFAULT_CEVIO_BRIDGE_URL = 'http://127.0.0.1:50031';
export const DEFAULT_CEVIO_STYLE_ID = '__default__';

export interface ExternalTtsConnectionConfig {
  mode: ExternalTtsConnectionMode;
  bridgeUrl: string;
}

export interface CevioPriorityCastRule {
  cast: string;
  styles?: string[];
  params?: Partial<CevioVoiceParams>;
}

export interface CevioPriorityConfig {
  priorityCasts: CevioPriorityCastRule[];
  priorityStyles: string[];
  defaultParams?: Partial<CevioVoiceParams>;
}

function clampCevioParamValue(raw: unknown): number | undefined {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(num)) return undefined;
  return Math.round(Math.min(100, Math.max(0, num)));
}

function parsePartialCevioParams(
  raw: unknown
): Partial<CevioVoiceParams> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const parsed: Partial<CevioVoiceParams> = {};

  const speed = clampCevioParamValue(obj.speed ?? obj.Speed);
  if (speed !== undefined) parsed.speed = speed;

  const tone = clampCevioParamValue(obj.tone ?? obj.Tone);
  if (tone !== undefined) parsed.tone = tone;

  const toneScale = clampCevioParamValue(
    obj.toneScale ?? obj.ToneScale ?? obj.tone_scale
  );
  if (toneScale !== undefined) parsed.toneScale = toneScale;

  const alpha = clampCevioParamValue(obj.alpha ?? obj.Alpha);
  if (alpha !== undefined) parsed.alpha = alpha;

  const volume = clampCevioParamValue(obj.volume ?? obj.Volume);
  if (volume !== undefined) parsed.volume = volume;

  const styleValue = clampCevioParamValue(
    obj.styleValue ?? obj.StyleValue ?? obj.style_value
  );
  if (styleValue !== undefined) parsed.styleValue = styleValue;

  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

export function mergeCevioParams(
  ...partials: Array<Partial<CevioVoiceParams> | undefined>
): CevioVoiceParams {
  const merged: CevioVoiceParams = { ...CEVIO_NATIVE_DEFAULTS };
  for (const part of partials) {
    if (!part) continue;
    if (typeof part.speed === 'number') merged.speed = part.speed;
    if (typeof part.tone === 'number') merged.tone = part.tone;
    if (typeof part.toneScale === 'number') merged.toneScale = part.toneScale;
    if (typeof part.alpha === 'number') merged.alpha = part.alpha;
    if (typeof part.volume === 'number') merged.volume = part.volume;
    if (typeof part.styleValue === 'number') merged.styleValue = part.styleValue;
  }
  return merged;
}

export function areCevioParamsEqual(
  a: CevioVoiceParams,
  b: CevioVoiceParams
): boolean {
  return (
    a.speed === b.speed &&
    a.tone === b.tone &&
    a.toneScale === b.toneScale &&
    a.alpha === b.alpha &&
    a.volume === b.volume &&
    a.styleValue === b.styleValue
  );
}

function normalizeCevioName(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function isExplicitDefaultStyleName(value: string): boolean {
  const norm = normalizeCevioName(value);
  return (
    norm === DEFAULT_CEVIO_STYLE_ID ||
    norm === '標準(既定)' ||
    norm === '既定' ||
    norm === 'default'
  );
}

function parseStyleRuleList(item: Record<string, unknown>): string[] | undefined {
  const styles: string[] = [];
  if (typeof item.style === 'string' && item.style.trim()) {
    styles.push(item.style.trim());
  }
  if (Array.isArray(item.styles)) {
    for (const s of item.styles) {
      if (typeof s === 'string' && s.trim()) {
        styles.push(s.trim());
      }
    }
  }
  return styles.length > 0 ? styles : undefined;
}

export async function fetchCevioPriorityConfig(
  signal?: AbortSignal
): Promise<CevioPriorityConfig> {
  try {
    const res = await fetch('/priority-cevio-casts.json', {
      cache: 'no-store',
      signal,
    });
    if (!res.ok) {
      return { priorityCasts: [], priorityStyles: [] };
    }
    const data: unknown = await res.json();

    const rawCasts = Array.isArray(data)
      ? data
      : data && typeof data === 'object'
        ? Array.isArray((data as { priorityCasts?: unknown }).priorityCasts)
          ? (data as { priorityCasts: unknown[] }).priorityCasts
          : Array.isArray((data as { casts?: unknown }).casts)
            ? (data as { casts: unknown[] }).casts
            : Array.isArray((data as { prioritySpeakers?: unknown }).prioritySpeakers)
              ? (data as { prioritySpeakers: unknown[] }).prioritySpeakers
              : []
        : [];

    const priorityCasts: CevioPriorityCastRule[] = [];
    for (const item of rawCasts) {
      if (typeof item === 'string' && item.trim()) {
        priorityCasts.push({ cast: item.trim() });
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const rawName =
          typeof obj.cast === 'string'
            ? obj.cast
            : typeof obj.name === 'string'
              ? obj.name
              : '';
        if (rawName.trim()) {
          priorityCasts.push({
            cast: rawName.trim(),
            styles: parseStyleRuleList(obj),
            params: parsePartialCevioParams(obj.params ?? obj.voiceParams),
          });
        }
      }
    }

    const rawStyles =
      data && typeof data === 'object'
        ? Array.isArray((data as { priorityStyles?: unknown }).priorityStyles)
          ? (data as { priorityStyles: unknown[] }).priorityStyles
          : Array.isArray((data as { styles?: unknown }).styles)
            ? (data as { styles: unknown[] }).styles
            : []
        : [];

    const priorityStyles = rawStyles
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim());

    const defaultParams =
      data && typeof data === 'object' && !Array.isArray(data)
        ? parsePartialCevioParams(
            (data as Record<string, unknown>).defaultParams ??
              (data as Record<string, unknown>).voiceParams ??
              (data as Record<string, unknown>).params
          )
        : undefined;

    return { priorityCasts, priorityStyles, defaultParams };
  } catch {
    return { priorityCasts: [], priorityStyles: [] };
  }
}

function orderSpeakerStyles(
  styles: ExternalSpeakerStyle[],
  ruleStyles: string[] | undefined,
  globalPriorityStyles: string[]
): {
  orderedStyles: ExternalSpeakerStyle[];
  preferredStyleId: string | null;
} {
  const combinedRules = [...(ruleStyles ?? []), ...globalPriorityStyles];
  if (combinedRules.length === 0) {
    return { orderedStyles: styles, preferredStyleId: null };
  }

  let preferredStyleId: string | null = null;
  if (ruleStyles && ruleStyles.length > 0 && isExplicitDefaultStyleName(ruleStyles[0])) {
    preferredStyleId = DEFAULT_CEVIO_STYLE_ID;
  }

  const remaining = [...styles];
  const prioritized: ExternalSpeakerStyle[] = [];

  for (const styleRule of combinedRules) {
    if (isExplicitDefaultStyleName(styleRule)) {
      if (preferredStyleId === null) {
        preferredStyleId = DEFAULT_CEVIO_STYLE_ID;
      }
      continue;
    }
    const targetNorm = normalizeCevioName(styleRule);
    let idx = remaining.findIndex((st) => st.name.trim() === styleRule);
    if (idx === -1) {
      idx = remaining.findIndex((st) => normalizeCevioName(st.name) === targetNorm);
    }
    if (idx !== -1) {
      const [matched] = remaining.splice(idx, 1);
      prioritized.push(matched);
      if (preferredStyleId === null) {
        preferredStyleId = matched.id;
      }
    }
  }

  return {
    orderedStyles: [...prioritized, ...remaining],
    preferredStyleId,
  };
}

export function applyCevioCastPriority(
  speakers: ExternalSpeaker[],
  config: CevioPriorityConfig
): {
  orderedSpeakers: ExternalSpeaker[];
  prioritySpeakers: ExternalSpeaker[];
  preferredStyleBySpeakerId: Map<string, string>;
  preferredParamsBySpeakerId: Map<string, CevioVoiceParams>;
  resolvedDefaultParams: CevioVoiceParams;
} {
  const preferredStyleBySpeakerId = new Map<string, string>();
  const preferredParamsBySpeakerId = new Map<string, CevioVoiceParams>();
  const resolvedDefaultParams = mergeCevioParams(config.defaultParams);
  const remaining = [...speakers];
  const prioritized: ExternalSpeaker[] = [];

  for (const rule of config.priorityCasts) {
    const targetNorm = normalizeCevioName(rule.cast);
    let matchIndex = remaining.findIndex((s) => s.name.trim() === rule.cast);
    if (matchIndex === -1) {
      matchIndex = remaining.findIndex(
        (s) => normalizeCevioName(s.name) === targetNorm
      );
    }
    if (matchIndex !== -1) {
      const [matched] = remaining.splice(matchIndex, 1);
      const { orderedStyles, preferredStyleId } = orderSpeakerStyles(
        matched.styles,
        rule.styles,
        config.priorityStyles
      );
      const updatedSpeaker: ExternalSpeaker = {
        ...matched,
        styles: orderedStyles,
      };
      prioritized.push(updatedSpeaker);
      if (preferredStyleId !== null) {
        preferredStyleBySpeakerId.set(updatedSpeaker.id, preferredStyleId);
      }
      preferredParamsBySpeakerId.set(
        updatedSpeaker.id,
        mergeCevioParams(config.defaultParams, rule.params)
      );
    }
  }

  const orderedRemaining = remaining.map((sp) => {
    const { orderedStyles, preferredStyleId } = orderSpeakerStyles(
      sp.styles,
      undefined,
      config.priorityStyles
    );
    if (preferredStyleId !== null) {
      preferredStyleBySpeakerId.set(sp.id, preferredStyleId);
    }
    preferredParamsBySpeakerId.set(sp.id, resolvedDefaultParams);
    return {
      ...sp,
      styles: orderedStyles,
    };
  });

  return {
    orderedSpeakers: [...prioritized, ...orderedRemaining],
    prioritySpeakers: prioritized,
    preferredStyleBySpeakerId,
    preferredParamsBySpeakerId,
    resolvedDefaultParams,
  };
}

export async function fetchExternalTtsCapabilities(
  signal?: AbortSignal
): Promise<ExternalTtsCapabilities> {
  const res = await fetch('/api/external-tts/capabilities', {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) {
    throw new Error('サーバー環境の取得に失敗しました。');
  }
  return (await res.json()) as ExternalTtsCapabilities;
}

async function bridgeFetch(
  bridgeUrl: string,
  endpointPath:
    | '/health'
    | '/speakers'
    | '/synthesize'
    | '/speech/start'
    | '/speech/poll'
    | '/speech/stop',
  options: {
    method: 'GET' | 'POST';
    payload?: unknown;
    accept?: string;
    signal?: AbortSignal;
  }
): Promise<{ response: Response; viaProxy: boolean }> {
  const cleanBase = normalizeBaseUrl(bridgeUrl);
  const viaProxy = shouldUseServerProxy(cleanBase);

  if (viaProxy) {
    const proxyRes = await fetch('/api/external-tts-proxy', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetBaseUrl: cleanBase,
        endpointPath,
        method: options.method,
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
    return { response: proxyRes, viaProxy: true };
  }

  const targetUrl = new URL(endpointPath, cleanBase).toString();
  const headers: Record<string, string> = {};
  if (options.accept) headers.Accept = options.accept;
  let body: string | undefined;
  if (options.payload !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.payload);
  }

  try {
    const res = await fetch(targetUrl, {
      method: options.method,
      headers,
      body,
      signal: options.signal,
    });
    return { response: res, viaProxy: false };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error('処理がキャンセルされました。');
    }
    throw new Error(
      `${cleanBase} に接続できませんでした。Windows 側で cevio-bridge.ps1 が起動しているか確認してください。`
    );
  }
}

async function extractJsonError(res: Response, fallback: string): Promise<string> {
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    if (data?.error) return data.error;
  } else {
    const text = await res.text().catch(() => '');
    if (text.trim()) return `${fallback}: ${text.trim().slice(0, 240)}`;
  }
  return `${fallback} (HTTP ${res.status})`;
}

export async function fetchCevioSpeakers(
  config: ExternalTtsConnectionConfig,
  signal?: AbortSignal
): Promise<ExternalSpeakersResponse> {
  if (config.mode === 'local-win32') {
    const res = await fetch('/api/cevio/local/speakers', {
      cache: 'no-store',
      signal,
    });
    if (!res.ok) {
      throw new Error(
        await extractJsonError(res, 'CeVIO AI の話者一覧取得に失敗しました')
      );
    }
    const data = (await res.json()) as {
      version?: string;
      speakers?: ExternalSpeaker[];
    };
    return {
      engine: 'cevio',
      version: data.version ?? '',
      speakers: Array.isArray(data.speakers) ? data.speakers : [],
      viaProxy: false,
    };
  }

  const { response, viaProxy } = await bridgeFetch(
    config.bridgeUrl,
    '/speakers',
    {
      method: 'GET',
      accept: 'application/json',
      signal,
    }
  );
  if (!response.ok) {
    throw new Error(
      await extractJsonError(response, 'CeVIO AI の話者一覧取得に失敗しました')
    );
  }
  const data = (await response.json()) as {
    version?: string;
    speakers?: ExternalSpeaker[];
  };
  return {
    engine: 'cevio',
    version: data.version ?? '',
    speakers: Array.isArray(data.speakers) ? data.speakers : [],
    viaProxy,
  };
}

export function splitTextForCevio(text: string, maxChars = 180): string[] {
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

export interface SynthesizeCevioPayload {
  text: string;
  cast: string;
  styleName: string;
  params: CevioVoiceParams;
}

export async function synthesizeCevioSpeech(
  config: ExternalTtsConnectionConfig,
  payload: SynthesizeCevioPayload,
  signal?: AbortSignal
): Promise<Blob> {
  const body = {
    text: payload.text,
    cast: payload.cast,
    styleName: payload.styleName,
    styleValue: payload.params.styleValue,
    speed: payload.params.speed,
    tone: payload.params.tone,
    toneScale: payload.params.toneScale,
    alpha: payload.params.alpha,
    volume: payload.params.volume,
  };

  if (config.mode === 'local-win32') {
    const res = await fetch('/api/cevio/local/synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      throw new Error(await extractJsonError(res, 'CeVIO AI 音声合成に失敗しました'));
    }
    return await res.blob();
  }

  // Split long text on client for bridge mode as well so CeVIO AI's ~200 char limit never fails
  const chunks = splitTextForCevio(payload.text, 180);
  const blobs: Blob[] = [];
  for (const chunk of chunks) {
    const { response } = await bridgeFetch(config.bridgeUrl, '/synthesize', {
      method: 'POST',
      payload: { ...body, text: chunk },
      accept: 'audio/wav',
      signal,
    });
    if (!response.ok) {
      throw new Error(
        await extractJsonError(response, 'CeVIO AI 音声合成に失敗しました')
      );
    }
    blobs.push(await response.blob());
  }
  return blobs.length === 1 ? blobs[0] : await mergeWavBlobs(blobs);
}

export interface SynthesizeCevioBatchResult {
  wavBlob: Blob;
  lineDurations: { text: string; durationSec: number }[];
  totalDurationSec: number;
}

export async function synthesizeCevioBatchLocal(
  payload: {
    lines: string[];
    cast: string;
    styleName: string;
    params: CevioVoiceParams;
  },
  onProgress?: (current: number, total: number) => void,
  signal?: AbortSignal
): Promise<SynthesizeCevioBatchResult> {
  const res = await fetch('/api/cevio/local/synthesize-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      lines: payload.lines,
      cast: payload.cast,
      styleName: payload.styleName,
      styleValue: payload.params.styleValue,
      speed: payload.params.speed,
      tone: payload.params.tone,
      toneScale: payload.params.toneScale,
      alpha: payload.params.alpha,
      volume: payload.params.volume,
    }),
    signal,
  });

  if (!res.ok) {
    throw new Error(
      await extractJsonError(res, 'CeVIO AI 一括音声合成に失敗しました')
    );
  }

  const reader = res.body?.getReader();
  if (!reader) {
    throw new Error('サーバーからの一括音声合成ストリームを読み込めませんでした。');
  }

  type BatchDonePayload = {
    resultId: string;
    lineDurations: { text: string; durationSec: number }[];
    totalDurationSec: number;
  };

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let donePayload: BatchDonePayload | null = null;

  const processLine = (rawLine: string): BatchDonePayload | null => {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (ev.type === 'progress') {
      const current = Number(ev.current ?? 0);
      const total = Number(ev.total ?? payload.lines.length);
      if (Number.isFinite(current) && Number.isFinite(total)) {
        onProgress?.(current, total);
      }
      return null;
    }
    if (ev.type === 'error') {
      throw new Error(
        typeof ev.error === 'string' && ev.error
          ? ev.error
          : 'CeVIO AI 一括音声合成に失敗しました。'
      );
    }
    if (ev.type === 'done' && typeof ev.resultId === 'string') {
      return {
        resultId: ev.resultId,
        lineDurations: Array.isArray(ev.lineDurations)
          ? (ev.lineDurations as { text: string; durationSec: number }[])
          : [],
        totalDurationSec:
          typeof ev.totalDurationSec === 'number' ? ev.totalDurationSec : 0,
      };
    }
    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: !done });
        const parts = buffer.split('\n');
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          const parsedDone = processLine(part);
          if (parsedDone) donePayload = parsedDone;
        }
      }
      if (done) break;
    }
    if (buffer.trim()) {
      const parsedDone = processLine(buffer);
      if (parsedDone) donePayload = parsedDone;
    }
  } finally {
    reader.releaseLock();
  }

  if (!donePayload) {
    throw new Error('CeVIO AI 一括音声合成の結果を受け取れませんでした。');
  }

  const audioRes = await fetch(
    `/api/tts/batch-result/${encodeURIComponent(donePayload.resultId)}`,
    { cache: 'no-store', signal }
  );
  if (!audioRes.ok) {
    throw new Error(
      await extractJsonError(audioRes, '生成済み結合音声の取得に失敗しました')
    );
  }
  const wavBlob = await audioRes.blob();
  return {
    wavBlob,
    lineDurations: donePayload.lineDurations,
    totalDurationSec: donePayload.totalDurationSec,
  };
}

export interface WinSpeechEventItem {
  seq: number;
  text: string;
  confidence?: number;
}

export interface WinSpeechStartResponse {
  ok: boolean;
  engine: string;
  recognizerName: string;
}

export interface WinSpeechPollResponse {
  active: boolean;
  engine: string;
  recognizerName: string;
  interim: string;
  error: string | null;
  nextCursor: number;
  events: WinSpeechEventItem[];
}

export async function startWindowsSpeechRecognition(
  config: ExternalTtsConnectionConfig,
  options?: { lang?: string; endSilenceMs?: number },
  signal?: AbortSignal
): Promise<WinSpeechStartResponse> {
  const payload = {
    lang: options?.lang ?? 'ja-JP',
    endSilenceMs: options?.endSilenceMs ?? 700,
  };

  if (config.mode === 'local-win32') {
    const res = await fetch('/api/cevio/local/speech/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    if (!res.ok) {
      throw new Error(
        await extractJsonError(res, 'Windows 標準音声認識の開始に失敗しました')
      );
    }
    const data = (await res.json()) as Partial<WinSpeechStartResponse>;
    return {
      ok: Boolean(data.ok ?? true),
      engine: typeof data.engine === 'string' ? data.engine : 'system-speech',
      recognizerName:
        typeof data.recognizerName === 'string' ? data.recognizerName : '',
    };
  }

  const { response } = await bridgeFetch(config.bridgeUrl, '/speech/start', {
    method: 'POST',
    payload,
    accept: 'application/json',
    signal,
  });
  if (response.status === 404) {
    throw new Error(
      'お使いの cevio-bridge.ps1 が旧バージョンのため、Windows 標準音声認識（バックグラウンド）に対応していません。接続設定パネルから最新の cevio-bridge.ps1 を再ダウンロードして再起動してください。'
    );
  }
  if (!response.ok) {
    throw new Error(
      await extractJsonError(response, 'Windows 標準音声認識の開始に失敗しました')
    );
  }
  const data = (await response.json()) as Partial<WinSpeechStartResponse>;
  return {
    ok: Boolean(data.ok ?? true),
    engine: typeof data.engine === 'string' ? data.engine : 'system-speech',
    recognizerName:
      typeof data.recognizerName === 'string' ? data.recognizerName : '',
  };
}

export async function pollWindowsSpeechRecognition(
  config: ExternalTtsConnectionConfig,
  cursor: number,
  signal?: AbortSignal
): Promise<WinSpeechPollResponse> {
  const payload = { cursor };

  let res: Response;
  if (config.mode === 'local-win32') {
    res = await fetch('/api/cevio/local/speech/poll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
  } else {
    const fetched = await bridgeFetch(config.bridgeUrl, '/speech/poll', {
      method: 'POST',
      payload,
      accept: 'application/json',
      signal,
    });
    res = fetched.response;
  }

  if (!res.ok) {
    throw new Error(
      await extractJsonError(res, 'Windows 標準音声認識の取得に失敗しました')
    );
  }
  const data = (await res.json()) as Partial<WinSpeechPollResponse>;
  const rawEvents = Array.isArray(data.events) ? data.events : [];
  const events: WinSpeechEventItem[] = rawEvents
    .filter(
      (ev): ev is WinSpeechEventItem =>
        Boolean(ev) &&
        typeof ev === 'object' &&
        typeof (ev as WinSpeechEventItem).seq === 'number' &&
        typeof (ev as WinSpeechEventItem).text === 'string'
    )
    .map((ev) => ({
      seq: ev.seq,
      text: ev.text,
      confidence: typeof ev.confidence === 'number' ? ev.confidence : undefined,
    }));

  return {
    active: Boolean(data.active),
    engine: typeof data.engine === 'string' ? data.engine : 'system-speech',
    recognizerName:
      typeof data.recognizerName === 'string' ? data.recognizerName : '',
    interim: typeof data.interim === 'string' ? data.interim : '',
    error: typeof data.error === 'string' && data.error ? data.error : null,
    nextCursor:
      typeof data.nextCursor === 'number' && Number.isFinite(data.nextCursor)
        ? data.nextCursor
        : cursor,
    events,
  };
}

export async function stopWindowsSpeechRecognition(
  config: ExternalTtsConnectionConfig
): Promise<void> {
  try {
    if (config.mode === 'local-win32') {
      await fetch('/api/cevio/local/speech/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      return;
    }
    await bridgeFetch(config.bridgeUrl, '/speech/stop', {
      method: 'POST',
      payload: {},
      accept: 'application/json',
    });
  } catch {
    // Ignore teardown network errors
  }
}

export function downloadCevioBridgeScript(allowedOrigin: string): void {
  const safeOrigin = allowedOrigin.replace(/['"`\\]/g, '');

  const psContent = `# CeVIO AI Local HTTP Bridge for VV Studio
# 実行方法 (PowerShell):
#   powershell -NoProfile -ExecutionPolicy Bypass -STA -File .\\cevio-bridge.ps1
# 公開先: http://127.0.0.1:50031/
# 外部トンネル例: cloudflared tunnel --url http://127.0.0.1:50031

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

$ListenPrefix = "http://127.0.0.1:50031/"
$AllowedOrigins = @("${safeOrigin}", "http://localhost:3000", "http://127.0.0.1:3000")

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

function Open-CevioContext {
  $service = $null
  $talker = $null
  $isDotNet = $false
  $hostNotStarted = $false

  $comError = $null
  try {
    try {
      $service = New-Object -ComObject "CeVIO.Talk.RemoteService2.ServiceControl2V40"
    } catch {
      $service = New-Object -ComObject "CeVIO.Talk.RemoteService2.ServiceControl2"
    }
    $alreadyStarted = $false
    try { $alreadyStarted = [bool]$service.IsHostStarted } catch {}
    if (-not $alreadyStarted) {
      $hostNotStarted = $true
      throw $CevioHostNotStartedMessage
    }
    try {
      $talker = New-Object -ComObject "CeVIO.Talk.RemoteService2.Talker2V40"
    } catch {
      $talker = New-Object -ComObject "CeVIO.Talk.RemoteService2.Talker2"
    }
  } catch {
    $comError = $_.Exception.Message
    if ($null -ne $talker -and [System.Runtime.InteropServices.Marshal]::IsComObject($talker)) {
      [System.Runtime.InteropServices.Marshal]::ReleaseComObject($talker) | Out-Null
    }
    if ($null -ne $service -and [System.Runtime.InteropServices.Marshal]::IsComObject($service)) {
      [System.Runtime.InteropServices.Marshal]::ReleaseComObject($service) | Out-Null
    }
    $service = $null
    $talker = $null
  }

  if ($hostNotStarted) {
    throw $CevioHostNotStartedMessage
  }

  if ($null -eq $talker) {
    $loaded = Load-CevioDotNetAssembly
    if (-not $loaded) {
      throw "CeVIO AI の COM / .NET インターフェイスを開けませんでした。CeVIO AI がインストールされているか確認してください。(詳細: $comError)"
    }
    $isDotNet = $true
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
    try {
      $talker = New-Object CeVIO.Talk.RemoteService2.Talker2V40
    } catch {
      $talker = New-Object CeVIO.Talk.RemoteService2.Talker2
    }
  }

  $version = ""
  try {
    if ($isDotNet) {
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

function Write-JsonResponse($Context, [int]$StatusCode, $Object) {
  $json = $Object | ConvertTo-Json -Depth 8 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
  $Context.Response.StatusCode = $StatusCode
  $Context.Response.ContentType = "application/json; charset=utf-8"
  $Context.Response.ContentLength64 = $bytes.Length
  $Context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
  $Context.Response.OutputStream.Close()
}

function Ensure-WinSpeechType {
  if ("VvWinSpeechRunner" -as [type]) { return }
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
  Add-Type -TypeDefinition $csCode -ReferencedAssemblies "System.Speech"
}

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($ListenPrefix)
$listener.Start()
Write-Host "CeVIO AI Bridge listening at $ListenPrefix" -ForegroundColor Green
Write-Host "Press Ctrl+C to stop."

try {
  while ($listener.IsListening) {
    $ctx = $listener.GetContext()
    $req = $ctx.Request
    $res = $ctx.Response

    $origin = $req.Headers["Origin"]
    if ($origin -and ($AllowedOrigins -contains $origin)) {
      $res.AddHeader("Access-Control-Allow-Origin", $origin)
      $res.AddHeader("Vary", "Origin")
    }
    $res.AddHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
    $res.AddHeader("Access-Control-Allow-Headers", "Content-Type, Accept")
    $res.AddHeader("Access-Control-Allow-Private-Network", "true")

    if ($req.HttpMethod -eq "OPTIONS") {
      $res.StatusCode = 204
      $res.OutputStream.Close()
      continue
    }

    $path = $req.Url.AbsolutePath.TrimEnd('/')
    if ([string]::IsNullOrEmpty($path)) { $path = "/" }

    try {
      if ($req.HttpMethod -eq "GET" -and $path -eq "/health") {
        Write-JsonResponse $ctx 200 @{ ok = $true; engine = "cevio" }
        continue
      }

      if ($req.HttpMethod -eq "GET" -and $path -eq "/speakers") {
        $objs = Open-CevioContext
        try {
          $talker = $objs.Talker
          $speakers = New-Object System.Collections.Generic.List[object]
          $castErrors = New-Object System.Collections.Generic.List[string]
          $availableNames = New-Object System.Collections.Generic.List[string]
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
              $castErrors.Add("$castStr => $($_.Exception.Message)")
            }
          }
          if ($speakers.Count -eq 0 -and $castErrors.Count -gt 0) {
            throw ([string]::Join(" / ", $castErrors))
          }
          Write-JsonResponse $ctx 200 @{
            engine = "cevio"
            version = $objs.Version
            speakers = [object[]]$speakers.ToArray()
          }
        } finally {
          Close-CevioContext $objs
        }
        continue
      }

      if ($req.HttpMethod -eq "POST" -and $path -eq "/synthesize") {
        $reader = New-Object System.IO.StreamReader($req.InputStream, [System.Text.Encoding]::UTF8)
        $rawBody = $reader.ReadToEnd()
        $reader.Close()
        $cfg = $rawBody | ConvertFrom-Json

        $text = [string]$cfg.text
        $cast = [string]$cfg.cast
        if ([string]::IsNullOrWhiteSpace($text) -or [string]::IsNullOrWhiteSpace($cast)) {
          Write-JsonResponse $ctx 400 @{ error = "text と cast は必須です。" }
          continue
        }

        $tempWav = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "vv_cevio_" + [System.Guid]::NewGuid().ToString("N") + ".wav")
        $objs = Open-CevioContext
        try {
          $talker = $objs.Talker
          $talker.Cast = $cast
          if ($null -ne $cfg.speed) { $talker.Speed = [uint32][Math]::Max(0, [Math]::Min(100, [int]$cfg.speed)) }
          if ($null -ne $cfg.tone) { $talker.Tone = [uint32][Math]::Max(0, [Math]::Min(100, [int]$cfg.tone)) }
          if ($null -ne $cfg.toneScale) { $talker.ToneScale = [uint32][Math]::Max(0, [Math]::Min(100, [int]$cfg.toneScale)) }
          if ($null -ne $cfg.alpha) { $talker.Alpha = [uint32][Math]::Max(0, [Math]::Min(100, [int]$cfg.alpha)) }
          if ($null -ne $cfg.volume) { $talker.Volume = [uint32][Math]::Max(0, [Math]::Min(100, [int]$cfg.volume)) }

          $styleName = [string]$cfg.styleName
          if (-not [string]::IsNullOrWhiteSpace($styleName) -and $styleName -ne "__default__") {
            $styleVal = if ($null -ne $cfg.styleValue) { [uint32][Math]::Max(0, [Math]::Min(100, [int]$cfg.styleValue)) } else { [uint32]100 }
            $components = $talker.Components
            if ($null -ne $components) {
              if ($components -is [System.Array]) {
                foreach ($comp in $components) {
                  if ([string]$comp.Name -eq $styleName) {
                    $comp.Value = $styleVal
                  } else {
                    $comp.Value = [uint32]0
                  }
                }
              } else {
                $compCount = [int]$components.Length
                for ($j = 0; $j -lt $compCount; $j++) {
                  $comp = $components.At($j)
                  if ([string]$comp.Name -eq $styleName) {
                    $comp.Value = $styleVal
                  } else {
                    $comp.Value = [uint32]0
                  }
                }
              }
            }
          }

          $ok = $talker.OutputWaveToFile($text, $tempWav)
          if (-not $ok) {
            throw "CeVIO AI OutputWaveToFile returned false."
          }

          $wavBytes = [System.IO.File]::ReadAllBytes($tempWav)
          $res.StatusCode = 200
          $res.ContentType = "audio/wav"
          $res.ContentLength64 = $wavBytes.Length
          $res.OutputStream.Write($wavBytes, 0, $wavBytes.Length)
          $res.OutputStream.Close()
        } finally {
          if (Test-Path -LiteralPath $tempWav) { Remove-Item -LiteralPath $tempWav -Force -ErrorAction SilentlyContinue }
          Close-CevioContext $objs
        }
        continue
      }

      if ($req.HttpMethod -eq "POST" -and $path -eq "/speech/start") {
        $reader = New-Object System.IO.StreamReader($req.InputStream, [System.Text.Encoding]::UTF8)
        $rawBody = $reader.ReadToEnd()
        $reader.Close()
        $cfg = if ([string]::IsNullOrWhiteSpace($rawBody)) { @{} } else { $rawBody | ConvertFrom-Json }
        $lang = if ($cfg.lang) { [string]$cfg.lang } else { "ja-JP" }
        $endSilenceMs = if ($null -ne $cfg.endSilenceMs) { [int]$cfg.endSilenceMs } else { 700 }
        Ensure-WinSpeechType
        $recName = [VvWinSpeechRunner]::Start($lang, $endSilenceMs)
        Write-JsonResponse $ctx 200 @{
          ok = $true
          engine = "system-speech"
          recognizerName = $recName
        }
        continue
      }

      if ($req.HttpMethod -eq "POST" -and $path -eq "/speech/poll") {
        $reader = New-Object System.IO.StreamReader($req.InputStream, [System.Text.Encoding]::UTF8)
        $rawBody = $reader.ReadToEnd()
        $reader.Close()
        $cfg = if ([string]::IsNullOrWhiteSpace($rawBody)) { @{} } else { $rawBody | ConvertFrom-Json }
        $cursor = if ($null -ne $cfg.cursor) { [int]$cfg.cursor } else { 0 }
        if ("VvWinSpeechRunner" -as [type]) {
          $snap = [VvWinSpeechRunner]::Poll($cursor)
          $evList = New-Object System.Collections.Generic.List[object]
          foreach ($ev in $snap.Events) {
            $evList.Add(@{
              seq = $ev.Seq
              text = $ev.Text
              confidence = [Math]::Round([double]$ev.Confidence, 3)
            })
          }
          Write-JsonResponse $ctx 200 @{
            active = $snap.Active
            engine = $snap.Engine
            recognizerName = $snap.RecognizerName
            interim = $snap.Interim
            error = if ([string]::IsNullOrWhiteSpace($snap.Error)) { $null } else { $snap.Error }
            nextCursor = $snap.NextCursor
            events = [object[]]$evList.ToArray()
          }
        } else {
          Write-JsonResponse $ctx 200 @{
            active = $false
            engine = "system-speech"
            recognizerName = ""
            interim = ""
            error = $null
            nextCursor = $cursor
            events = @()
          }
        }
        continue
      }

      if ($req.HttpMethod -eq "POST" -and $path -eq "/speech/stop") {
        if ("VvWinSpeechRunner" -as [type]) {
          [VvWinSpeechRunner]::Stop()
        }
        Write-JsonResponse $ctx 200 @{ ok = $true }
        continue
      }

      Write-JsonResponse $ctx 404 @{ error = "Not Found" }
    } catch {
      Write-JsonResponse $ctx 500 @{ error = $_.Exception.Message }
    }
  }
} finally {
  if ("VvWinSpeechRunner" -as [type]) {
    try { [VvWinSpeechRunner]::Stop() } catch {}
  }
  $listener.Stop()
}
`;
  const blob = new Blob([`\uFEFF${psContent}`], {
    type: 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  triggerBrowserDownload(url, 'cevio-bridge.ps1');
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

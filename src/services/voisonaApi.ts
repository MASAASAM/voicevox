export const DEFAULT_VOISONA_URL = 'http://127.0.0.1:32766';
export const DEFAULT_VOISONA_STYLE_ID = '__default__';

export interface VoiSonaVoiceStyle {
  id: string;
  index: number;
  name: string;
}

export interface VoiSonaVoice {
  id: string;
  voiceName: string;
  voiceVersion: string;
  displayName: string;
  languages: string[];
  defaultLanguage: string;
  styles: VoiSonaVoiceStyle[];
}

export interface VoiSonaVoiceParams {
  speed: number; // 0.5..2.0 (default 1.0)
  pitch: number; // -12.0..12.0 (default 0.0)
  intonation: number; // 0.0..2.0 (default 1.0)
  alp: number; // -1.0..1.0 (default 0.0)
  huskiness: number; // -20..20 (default 0)
  volume: number; // -8..8 (default 0)
  styleValue: number; // 0.0..1.0 (default 1.0)
}

export const DEFAULT_VOISONA_PARAMS: VoiSonaVoiceParams = {
  speed: 1.0,
  pitch: 0.0,
  intonation: 1.0,
  alp: 0.0,
  huskiness: 0,
  volume: 0,
  styleValue: 1.0,
};

export interface VoiSonaConnectionConfig {
  baseUrl: string;
  username: string;
  password: string;
}

export interface VoiSonaServerConfig {
  defaultBaseUrl: string;
  hasEnvCredentials: boolean;
}

export interface VoiSonaVoicesResponse {
  engine: 'voisona';
  baseUrl: string;
  isLocal: boolean;
  voices: VoiSonaVoice[];
}

export interface VoiSonaPriorityVoiceRule {
  voice: string;
  styles?: string[];
}

export interface VoiSonaPriorityConfig {
  priorityVoices: VoiSonaPriorityVoiceRule[];
  priorityStyles: string[];
}

function normalizeVoiSonaName(value: string): string {
  return value.normalize('NFKC').trim().toLowerCase();
}

function isExplicitDefaultStyleName(value: string): boolean {
  const norm = normalizeVoiSonaName(value);
  return (
    norm === DEFAULT_VOISONA_STYLE_ID ||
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

export async function fetchVoiSonaPriorityConfig(
  signal?: AbortSignal
): Promise<VoiSonaPriorityConfig> {
  try {
    const res = await fetch('/priority-voisona-voices.json', {
      cache: 'no-store',
      signal,
    });
    if (!res.ok) {
      return { priorityVoices: [], priorityStyles: [] };
    }
    const data: unknown = await res.json();

    const rawVoices = Array.isArray(data)
      ? data
      : data && typeof data === 'object'
        ? Array.isArray((data as { priorityVoices?: unknown }).priorityVoices)
          ? (data as { priorityVoices: unknown[] }).priorityVoices
          : Array.isArray((data as { priorityCasts?: unknown }).priorityCasts)
            ? (data as { priorityCasts: unknown[] }).priorityCasts
            : Array.isArray((data as { voices?: unknown }).voices)
              ? (data as { voices: unknown[] }).voices
              : []
        : [];

    const priorityVoices: VoiSonaPriorityVoiceRule[] = [];
    for (const item of rawVoices) {
      if (typeof item === 'string' && item.trim()) {
        priorityVoices.push({ voice: item.trim() });
      } else if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        const rawName =
          typeof obj.voice === 'string'
            ? obj.voice
            : typeof obj.cast === 'string'
              ? obj.cast
              : typeof obj.name === 'string'
                ? obj.name
                : '';
        if (rawName.trim()) {
          priorityVoices.push({
            voice: rawName.trim(),
            styles: parseStyleRuleList(obj),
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

    return { priorityVoices, priorityStyles };
  } catch {
    return { priorityVoices: [], priorityStyles: [] };
  }
}

function orderVoiceStyles(
  styles: VoiSonaVoiceStyle[],
  ruleStyles: string[] | undefined,
  globalPriorityStyles: string[]
): {
  orderedStyles: VoiSonaVoiceStyle[];
  preferredStyleId: string | null;
} {
  const combinedRules = [...(ruleStyles ?? []), ...globalPriorityStyles];
  if (combinedRules.length === 0) {
    return { orderedStyles: styles, preferredStyleId: null };
  }

  let preferredStyleId: string | null = null;
  if (ruleStyles && ruleStyles.length > 0 && isExplicitDefaultStyleName(ruleStyles[0])) {
    preferredStyleId = DEFAULT_VOISONA_STYLE_ID;
  }

  const remaining = [...styles];
  const prioritized: VoiSonaVoiceStyle[] = [];

  for (const styleRule of combinedRules) {
    if (isExplicitDefaultStyleName(styleRule)) {
      if (preferredStyleId === null) {
        preferredStyleId = DEFAULT_VOISONA_STYLE_ID;
      }
      continue;
    }
    const targetNorm = normalizeVoiSonaName(styleRule);
    let idx = remaining.findIndex((st) => st.name.trim() === styleRule);
    if (idx === -1) {
      idx = remaining.findIndex((st) => normalizeVoiSonaName(st.name) === targetNorm);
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

export function applyVoiSonaVoicePriority(
  voices: VoiSonaVoice[],
  config: VoiSonaPriorityConfig
): {
  orderedVoices: VoiSonaVoice[];
  priorityVoices: VoiSonaVoice[];
  preferredStyleByVoiceId: Map<string, string>;
} {
  const preferredStyleByVoiceId = new Map<string, string>();
  const remaining = [...voices];
  const prioritized: VoiSonaVoice[] = [];

  for (const rule of config.priorityVoices) {
    const targetNorm = normalizeVoiSonaName(rule.voice);
    let matchIndex = remaining.findIndex(
      (v) => v.displayName.trim() === rule.voice || v.voiceName.trim() === rule.voice
    );
    if (matchIndex === -1) {
      matchIndex = remaining.findIndex(
        (v) =>
          normalizeVoiSonaName(v.displayName) === targetNorm ||
          normalizeVoiSonaName(v.voiceName) === targetNorm
      );
    }
    if (matchIndex !== -1) {
      const [matched] = remaining.splice(matchIndex, 1);
      const { orderedStyles, preferredStyleId } = orderVoiceStyles(
        matched.styles,
        rule.styles,
        config.priorityStyles
      );
      const updatedVoice: VoiSonaVoice = {
        ...matched,
        styles: orderedStyles,
      };
      prioritized.push(updatedVoice);
      if (preferredStyleId !== null) {
        preferredStyleByVoiceId.set(updatedVoice.id, preferredStyleId);
      }
    }
  }

  const orderedRemaining = remaining.map((v) => {
    const { orderedStyles, preferredStyleId } = orderVoiceStyles(
      v.styles,
      undefined,
      config.priorityStyles
    );
    if (preferredStyleId !== null) {
      preferredStyleByVoiceId.set(v.id, preferredStyleId);
    }
    return {
      ...v,
      styles: orderedStyles,
    };
  });

  return {
    orderedVoices: [...prioritized, ...orderedRemaining],
    priorityVoices: prioritized,
    preferredStyleByVoiceId,
  };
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

export async function fetchVoiSonaServerConfig(
  signal?: AbortSignal
): Promise<VoiSonaServerConfig> {
  const res = await fetch('/api/voisona/config', {
    cache: 'no-store',
    signal,
  });
  if (!res.ok) {
    return {
      defaultBaseUrl: DEFAULT_VOISONA_URL,
      hasEnvCredentials: false,
    };
  }
  return (await res.json()) as VoiSonaServerConfig;
}

export async function fetchVoiSonaVoices(
  config: VoiSonaConnectionConfig,
  signal?: AbortSignal
): Promise<VoiSonaVoicesResponse> {
  const res = await fetch('/api/voisona/voices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: config.baseUrl,
      username: config.username,
      password: config.password,
    }),
    signal,
  });
  if (!res.ok) {
    throw new Error(
      await extractJsonError(res, 'VoiSona Talk のボイス一覧取得に失敗しました')
    );
  }
  const data = (await res.json()) as VoiSonaVoicesResponse;
  return {
    engine: 'voisona',
    baseUrl: data.baseUrl || config.baseUrl,
    isLocal: Boolean(data.isLocal),
    voices: Array.isArray(data.voices) ? data.voices : [],
  };
}

export interface SynthesizeVoiSonaPayload {
  text: string;
  voiceName: string;
  voiceVersion?: string;
  language: string;
  styleIndex: number | null;
  styleCount: number;
  params: VoiSonaVoiceParams;
}

export async function synthesizeVoiSonaSpeech(
  config: VoiSonaConnectionConfig,
  payload: SynthesizeVoiSonaPayload,
  signal?: AbortSignal
): Promise<Blob> {
  const res = await fetch('/api/voisona/synthesize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: config.baseUrl,
      username: config.username,
      password: config.password,
      text: payload.text,
      voiceName: payload.voiceName,
      voiceVersion: payload.voiceVersion ?? '',
      language: payload.language,
      styleIndex: payload.styleIndex,
      styleCount: payload.styleCount,
      params: payload.params,
    }),
    signal,
  });
  if (!res.ok) {
    throw new Error(
      await extractJsonError(res, 'VoiSona Talk での音声合成に失敗しました')
    );
  }
  return await res.blob();
}

export interface SynthesizeVoiSonaBatchResult {
  wavBlob: Blob;
  lineDurations: { text: string; durationSec: number }[];
  totalDurationSec: number;
}

export async function synthesizeVoiSonaBatch(
  config: VoiSonaConnectionConfig,
  payload: Omit<SynthesizeVoiSonaPayload, 'text'> & { lines: string[] },
  onProgress?: (current: number, total: number) => void,
  signal?: AbortSignal
): Promise<SynthesizeVoiSonaBatchResult> {
  const res = await fetch('/api/voisona/synthesize-batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      baseUrl: config.baseUrl,
      username: config.username,
      password: config.password,
      lines: payload.lines,
      voiceName: payload.voiceName,
      voiceVersion: payload.voiceVersion ?? '',
      language: payload.language,
      styleIndex: payload.styleIndex,
      styleCount: payload.styleCount,
      params: payload.params,
    }),
    signal,
  });

  if (!res.ok) {
    throw new Error(
      await extractJsonError(res, 'VoiSona Talk での一括音声合成に失敗しました')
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
          : 'VoiSona Talk での一括音声合成に失敗しました。'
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
    throw new Error('VoiSona Talk 一括音声合成の結果を受け取れませんでした。');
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

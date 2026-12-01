import type {
  ApiEndpoint,
  AudioQuery,
  FilenameSeparator,
  ResolvedEndpoints,
  Speaker,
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

function classifyFetchError(error: unknown, targetUrl: string): Error {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new Error('処理がキャンセルされました。');
  }
  if (error instanceof TypeError) {
    return new Error(
      `${targetUrl} に接続できませんでした。VOICEVOX Engine が起動しているか、および CORS 設定・ブラウザのローカルネットワークアクセス許可を確認してください。`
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
}

export async function fetchAvailableApis(
  baseUrl: string,
  signal?: AbortSignal
): Promise<ApiDiscoveryResult> {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const docsEndpoint = `${cleanBase}/docs`;
  let openApiPath = '/openapi.json';
  let docsReachable = false;

  // 1. Access http://127.0.0.1:50021/docs#/ (HTTP request targets /docs)
  try {
    const docsRes = await fetch(docsEndpoint, {
      method: 'GET',
      signal,
    });
    if (docsRes.ok) {
      docsReachable = true;
      const html = await docsRes.text();
      const match = html.match(/url:\s*['"]([^'"]+\.json)['"]/i);
      if (match && match[1]) {
        openApiPath = match[1].startsWith('/') ? match[1] : `/${match[1]}`;
      }
    }
  } catch (err) {
    throw classifyFetchError(err, `${cleanBase}/docs#/`);
  }

  // 2. Fetch OpenAPI specification referenced by /docs#/ to enumerate all available APIs
  const openApiUrl = `${cleanBase}${openApiPath}`;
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
    const specRes = await fetch(openApiUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (!specRes.ok) {
      throw new Error(`OpenAPI 定義の取得に失敗しました (HTTP ${specRes.status})`);
    }
    openApiJson = await specRes.json();
  } catch (err) {
    throw classifyFetchError(err, openApiUrl);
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
  };
}

export async function fetchSpeakers(
  baseUrl: string,
  speakersPath = '/speakers',
  signal?: AbortSignal
): Promise<Speaker[]> {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const url = `${cleanBase}${speakersPath}`;

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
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
    throw classifyFetchError(err, url);
  }
}

export async function createAudioQuery(
  baseUrl: string,
  audioQueryPath: string,
  text: string,
  styleId: number,
  signal?: AbortSignal
): Promise<AudioQuery> {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const params = new URLSearchParams({
    text,
    speaker: String(styleId),
  });

  const attemptPaths = [
    audioQueryPath,
    audioQueryPath === '/audio_query' ? '/audio/query' : '/audio_query',
  ];

  let lastError: Error | null = null;

  for (let i = 0; i < attemptPaths.length; i++) {
    const path = attemptPaths[i];
    const url = `${cleanBase}${path}?${params.toString()}`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { Accept: 'application/json' },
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
      lastError = classifyFetchError(err, url);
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
  const params = new URLSearchParams({
    speaker: String(styleId),
  });
  const url = `${cleanBase}${synthesisPath}?${params.toString()}`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'audio/wav',
      },
      body: JSON.stringify(query),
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
    throw classifyFetchError(err, url);
  }
}

export function formatTimestampYYYYMMDDHHmmss(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = String(date.getFullYear());
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());
  const seconds = pad(date.getSeconds());
  return `${year}${month}${day}${hours}${minutes}${seconds}`;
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
  separator: FilenameSeparator = ''
): string {
  const safeText = sanitizeFilenameSegment(text, 60);
  const safeSpeaker = sanitizeFilenameSegment(speakerName, 40);
  const timestamp = formatTimestampYYYYMMDDHHmmss(receivedAt);
  return `${safeText}${separator}${safeSpeaker}${separator}${timestamp}.wav`;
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

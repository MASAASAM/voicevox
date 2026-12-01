import type {
  ApiEndpoint,
  AudioQuery,
  FilenameSeparator,
  ResolvedEndpoints,
  Speaker,
} from '../types/voicevox';

export const DEFAULT_VOICEVOX_URL = 'https://nato-affordable-set-foster.trycloudflare.com';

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
  return `${timestamp}${separator}${safeText}${separator}${safeSpeaker}.wav`;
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

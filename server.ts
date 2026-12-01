import express from 'express';
import type { Request, Response } from 'express';
import dns from 'node:dns/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

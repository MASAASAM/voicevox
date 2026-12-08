import {
  mergeWavBlobs,
  normalizeBaseUrl,
  shouldUseServerProxy,
  triggerBrowserDownload,
} from './voicevoxApi';

export type ExternalTtsEngine = 'cevio' | 'aivoice';

export type ExternalTtsConnectionMode = 'local-win32' | 'bridge';

export interface ExternalTtsCapabilities {
  platform: string;
  isWindows: boolean;
  defaultCevioBridgeUrl: string;
  defaultAiVoiceBridgeUrl: string;
}

export interface ExternalSpeakerStyle {
  id: string;
  name: string;
  defaultValue?: number;
}

export interface AiVoicePresetDefaults {
  volume?: number;
  speed?: number;
  pitch?: number;
  pitchRange?: number;
  middlePause?: number;
  longPause?: number;
}

export interface ExternalSpeaker {
  id: string;
  name: string;
  styles: ExternalSpeakerStyle[];
  presetDefaults?: AiVoicePresetDefaults | null;
}

export interface ExternalSpeakersResponse {
  engine: ExternalTtsEngine;
  version?: string;
  hostName?: string;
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

export interface AiVoiceParams {
  speed: number; // 0.50..4.00 (default 1.00)
  pitch: number; // 0.50..2.00 (default 1.00)
  pitchRange: number; // 0.00..2.00 (default 1.00)
  volume: number; // 0.00..5.00 (default 1.00)
  middlePause: number; // 80..500 ms (default 150)
  longPause: number; // 100..2000 ms (default 370)
  styleValue: number; // 0.00..1.00 (default 1.00)
}

export const DEFAULT_CEVIO_PARAMS: CevioVoiceParams = {
  speed: 50,
  tone: 50,
  toneScale: 50,
  alpha: 50,
  volume: 50,
  styleValue: 100,
};

export const DEFAULT_AIVOICE_PARAMS: AiVoiceParams = {
  speed: 1.0,
  pitch: 1.0,
  pitchRange: 1.0,
  volume: 1.0,
  middlePause: 150,
  longPause: 370,
  styleValue: 1.0,
};

export const DEFAULT_CEVIO_BRIDGE_URL = 'http://127.0.0.1:50031';
export const DEFAULT_AIVOICE_BRIDGE_URL = 'http://127.0.0.1:50041';
export const DEFAULT_AIVOICE_DLL_PATH =
  'C:\\Program Files\\AI\\AIVoice\\AIVoiceEditor\\AI.Talk.Editor.Api.dll';

export interface ExternalTtsConnectionConfig {
  mode: ExternalTtsConnectionMode;
  bridgeUrl: string;
  dllPath?: string;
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
  endpointPath: '/health' | '/speakers' | '/synthesize',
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
      `${cleanBase} に接続できませんでした。Windows 側でブリッジスクリプトが起動しているか確認してください。`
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
    if (text.trim()) return `${fallback}: ${text.trim().slice(0, 200)}`;
  }
  return `${fallback} (HTTP ${res.status})`;
}

export async function fetchExternalSpeakers(
  engine: ExternalTtsEngine,
  config: ExternalTtsConnectionConfig,
  signal?: AbortSignal
): Promise<ExternalSpeakersResponse> {
  if (config.mode === 'local-win32') {
    const qs =
      engine === 'aivoice' && config.dllPath?.trim()
        ? `?dllPath=${encodeURIComponent(config.dllPath.trim())}`
        : '';
    const res = await fetch(`/api/${engine}/local/speakers${qs}`, {
      cache: 'no-store',
      signal,
    });
    if (!res.ok) {
      throw new Error(
        await extractJsonError(res, '話者一覧の取得に失敗しました')
      );
    }
    const data = (await res.json()) as {
      engine?: ExternalTtsEngine;
      version?: string;
      hostName?: string;
      speakers?: ExternalSpeaker[];
    };
    return {
      engine,
      version: data.version ?? '',
      hostName: data.hostName,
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
      await extractJsonError(response, '話者一覧の取得に失敗しました')
    );
  }
  const data = (await response.json()) as {
    engine?: ExternalTtsEngine;
    version?: string;
    hostName?: string;
    speakers?: ExternalSpeaker[];
  };
  return {
    engine,
    version: data.version ?? '',
    hostName: data.hostName,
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

export interface SynthesizeAiVoicePayload {
  text: string;
  presetName: string;
  styleName: string;
  params: AiVoiceParams;
  applyParams: boolean;
  dllPath?: string;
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

export async function synthesizeAiVoiceSpeech(
  config: ExternalTtsConnectionConfig,
  payload: SynthesizeAiVoicePayload,
  signal?: AbortSignal
): Promise<Blob> {
  const body = {
    text: payload.text,
    presetName: payload.presetName,
    styleName: payload.styleName,
    styleValue: payload.params.styleValue,
    speed: payload.params.speed,
    pitch: payload.params.pitch,
    pitchRange: payload.params.pitchRange,
    volume: payload.params.volume,
    middlePause: payload.params.middlePause,
    longPause: payload.params.longPause,
    applyParams: payload.applyParams,
    dllPath: payload.dllPath ?? config.dllPath ?? '',
  };

  if (config.mode === 'local-win32') {
    const res = await fetch('/api/aivoice/local/synthesize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      throw new Error(await extractJsonError(res, 'A.I.VOICE 音声合成に失敗しました'));
    }
    return await res.blob();
  }

  const { response } = await bridgeFetch(config.bridgeUrl, '/synthesize', {
    method: 'POST',
    payload: body,
    accept: 'audio/wav',
    signal,
  });
  if (!response.ok) {
    throw new Error(
      await extractJsonError(response, 'A.I.VOICE 音声合成に失敗しました')
    );
  }
  return await response.blob();
}

export function downloadExternalBridgeScript(
  engine: ExternalTtsEngine,
  allowedOrigin: string,
  customDllPath?: string
): void {
  const safeOrigin = allowedOrigin.replace(/['"`\\]/g, '');

  if (engine === 'cevio') {
    const psContent = `# CeVIO AI Local HTTP Bridge for VV Studio
# 実行方法 (PowerShell):
#   powershell -NoProfile -ExecutionPolicy Bypass -STA -File .\\cevio-bridge.ps1
# 公開先: http://127.0.0.1:50031/
# 外部トンネル例: cloudflared tunnel --url http://127.0.0.1:50031

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

$ListenPrefix = "http://127.0.0.1:50031/"
$AllowedOrigins = @("${safeOrigin}", "http://localhost:3000", "http://127.0.0.1:3000")

function Get-CevioObjects {
  try {
    $svc = New-Object -ComObject "CeVIO.Talk.RemoteService2.ServiceControl2V40"
  } catch {
    $svc = New-Object -ComObject "CeVIO.Talk.RemoteService2.ServiceControl2"
  }
  $svc.StartHost($false) | Out-Null
  try {
    $tlk = New-Object -ComObject "CeVIO.Talk.RemoteService2.Talker2V40"
  } catch {
    $tlk = New-Object -ComObject "CeVIO.Talk.RemoteService2.Talker2"
  }
  return @{ Service = $svc; Talker = $tlk }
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
        $objs = Get-CevioObjects
        try {
          $talker = $objs.Talker
          $service = $objs.Service
          $version = ""
          try { $version = [string]$service.HostVersion } catch {}
          $speakers = @()
          foreach ($castName in $talker.AvailableCasts) {
            $castStr = [string]$castName
            $talker.Cast = $castStr
            $styles = @()
            foreach ($comp in $talker.Components) {
              $styles += @{
                id = [string]$comp.Name
                name = [string]$comp.Name
                defaultValue = [int]$comp.Value
              }
            }
            $speakers += @{
              id = $castStr
              name = $castStr
              styles = $styles
            }
          }
          Write-JsonResponse $ctx 200 @{
            engine = "cevio"
            version = $version
            speakers = $speakers
          }
        } finally {
          if ($objs.Talker -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($objs.Talker) | Out-Null }
          if ($objs.Service -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($objs.Service) | Out-Null }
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
        $objs = Get-CevioObjects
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
            foreach ($comp in $talker.Components) {
              if ([string]$comp.Name -eq $styleName) {
                $comp.Value = $styleVal
              } else {
                $comp.Value = [uint32]0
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
          if ($objs.Talker -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($objs.Talker) | Out-Null }
          if ($objs.Service -ne $null) { [System.Runtime.InteropServices.Marshal]::ReleaseComObject($objs.Service) | Out-Null }
        }
        continue
      }

      Write-JsonResponse $ctx 404 @{ error = "Not Found" }
    } catch {
      Write-JsonResponse $ctx 500 @{ error = $_.Exception.Message }
    }
  }
} finally {
  $listener.Stop()
}
`;
    const blob = new Blob([`\uFEFF${psContent}`], {
      type: 'text/plain;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload(url, 'cevio-bridge.ps1');
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }

  const safeDll = (customDllPath?.trim() || DEFAULT_AIVOICE_DLL_PATH).replace(
    /"/g,
    ''
  );
  const psContent = `# A.I.VOICE Local HTTP Bridge for VV Studio
# 実行方法 (PowerShell):
#   powershell -NoProfile -ExecutionPolicy Bypass -STA -File .\\aivoice-bridge.ps1
# 公開先: http://127.0.0.1:50041/
# 外部トンネル例: cloudflared tunnel --url http://127.0.0.1:50041

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

$ListenPrefix = "http://127.0.0.1:50041/"
$AllowedOrigins = @("${safeOrigin}", "http://localhost:3000", "http://127.0.0.1:3000")
$CustomDllPath = "${safeDll}"

function Resolve-AiVoiceDllPath {
  $candidates = @($CustomDllPath)
  if ($env:ProgramW6432) { $candidates += (Join-Path $env:ProgramW6432 "AI\\AIVoice\\AIVoiceEditor\\AI.Talk.Editor.Api.dll") }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "AI\\AIVoice\\AIVoiceEditor\\AI.Talk.Editor.Api.dll") }
  $candidates += "C:\\Program Files\\AI\\AIVoice\\AIVoiceEditor\\AI.Talk.Editor.Api.dll"

  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c)) { return $c }
  }
  throw "AI.Talk.Editor.Api.dll が見つかりません。スクリプト内の $CustomDllPath を確認してください。"
}

$dllPath = Resolve-AiVoiceDllPath
Add-Type -Path $dllPath

function Connect-AiVoice {
  $tts = [AI.Talk.Editor.Api.TtsControl]::new()
  $hosts = $tts.GetAvailableHostNames()
  if ($hosts.Length -eq 0) {
    throw "利用可能な A.I.VOICE ホストが見つかりません。"
  }
  $tts.Initialize($hosts[0])
  if ($tts.Status -eq [AI.Talk.Editor.Api.HostStatus]::NotRunning) {
    $tts.StartHost()
  }
  $tts.Connect()
  return @{ Tts = $tts; HostName = [string]$hosts[0] }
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

$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add($ListenPrefix)
$listener.Start()
Write-Host "A.I.VOICE Bridge listening at $ListenPrefix" -ForegroundColor Green
Write-Host "Loaded DLL: $dllPath"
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
        Write-JsonResponse $ctx 200 @{ ok = $true; engine = "aivoice" }
        continue
      }

      if ($req.HttpMethod -eq "GET" -and $path -eq "/speakers") {
        $conn = Connect-AiVoice
        $tts = $conn.Tts
        try {
          $speakers = @()
          foreach ($presetName in $tts.VoicePresetNames) {
            $presetStr = [string]$presetName
            $styles = @()
            $presetDefaults = $null
            try {
              $presetRaw = $tts.GetVoicePreset($presetStr)
              if ($presetRaw) {
                $presetObj = $presetRaw | ConvertFrom-Json
                if ($presetObj.Styles) {
                  foreach ($st in $presetObj.Styles) {
                    $styles += @{
                      id = [string]$st.Name
                      name = [string]$st.Name
                      defaultValue = [double]$st.Value
                    }
                  }
                }
                $presetDefaults = @{
                  volume = [double]$presetObj.Volume
                  speed = [double]$presetObj.Speed
                  pitch = [double]$presetObj.Pitch
                  pitchRange = [double]$presetObj.PitchRange
                  middlePause = [int]$presetObj.MiddlePause
                  longPause = [int]$presetObj.LongPause
                }
              }
            } catch {}
            $speakers += @{
              id = $presetStr
              name = $presetStr
              styles = $styles
              presetDefaults = $presetDefaults
            }
          }
          Write-JsonResponse $ctx 200 @{
            engine = "aivoice"
            version = [string]$tts.Version
            hostName = $conn.HostName
            speakers = $speakers
          }
        } finally {
          $tts.Disconnect()
        }
        continue
      }

      if ($req.HttpMethod -eq "POST" -and $path -eq "/synthesize") {
        $reader = New-Object System.IO.StreamReader($req.InputStream, [System.Text.Encoding]::UTF8)
        $rawBody = $reader.ReadToEnd()
        $reader.Close()
        $cfg = $rawBody | ConvertFrom-Json

        $text = [string]$cfg.text
        $presetName = [string]$cfg.presetName
        if ([string]::IsNullOrWhiteSpace($text) -or [string]::IsNullOrWhiteSpace($presetName)) {
          Write-JsonResponse $ctx 400 @{ error = "text と presetName は必須です。" }
          continue
        }

        $tempWav = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), "vv_aivoice_" + [System.Guid]::NewGuid().ToString("N") + ".wav")
        $conn = Connect-AiVoice
        $tts = $conn.Tts
        try {
          $tts.CurrentVoicePresetName = $presetName

          if ($cfg.applyParams) {
            $presetRaw = $tts.GetVoicePreset($presetName)
            if ($presetRaw) {
              $presetObj = $presetRaw | ConvertFrom-Json
              if ($null -ne $cfg.speed) { $presetObj.Speed = [double]$cfg.speed }
              if ($null -ne $cfg.pitch) { $presetObj.Pitch = [double]$cfg.pitch }
              if ($null -ne $cfg.pitchRange) { $presetObj.PitchRange = [double]$cfg.pitchRange }
              if ($null -ne $cfg.volume) { $presetObj.Volume = [double]$cfg.volume }
              if ($null -ne $cfg.middlePause) { $presetObj.MiddlePause = [int]$cfg.middlePause }
              if ($null -ne $cfg.longPause) { $presetObj.LongPause = [int]$cfg.longPause }

              $styleName = [string]$cfg.styleName
              if (-not [string]::IsNullOrWhiteSpace($styleName) -and $styleName -ne "__default__" -and $presetObj.Styles) {
                $styleVal = if ($null -ne $cfg.styleValue) { [double]$cfg.styleValue } else { 1.0 }
                foreach ($st in $presetObj.Styles) {
                  if ([string]$st.Name -eq $styleName) {
                    $st.Value = $styleVal
                  } else {
                    $st.Value = [double]0.0
                  }
                }
              }
              $updatedJson = $presetObj | ConvertTo-Json -Depth 8 -Compress
              $tts.SetVoicePreset($updatedJson)
            }
          }

          $tts.Text = $text
          $tts.SaveAudioToFile($tempWav)

          $wavBytes = [System.IO.File]::ReadAllBytes($tempWav)
          $res.StatusCode = 200
          $res.ContentType = "audio/wav"
          $res.ContentLength64 = $wavBytes.Length
          $res.OutputStream.Write($wavBytes, 0, $wavBytes.Length)
          $res.OutputStream.Close()
        } finally {
          if (Test-Path -LiteralPath $tempWav) { Remove-Item -LiteralPath $tempWav -Force -ErrorAction SilentlyContinue }
          $tts.Disconnect()
        }
        continue
      }

      Write-JsonResponse $ctx 404 @{ error = "Not Found" }
    } catch {
      Write-JsonResponse $ctx 500 @{ error = $_.Exception.Message }
    }
  }
} finally {
  $listener.Stop()
}
`;
  const blob = new Blob([`\uFEFF${psContent}`], {
    type: 'text/plain;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  triggerBrowserDownload(url, 'aivoice-bridge.ps1');
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

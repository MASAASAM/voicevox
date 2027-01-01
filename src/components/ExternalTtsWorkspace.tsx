import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Download,
  FileText,
  FileUp,
  Film,
  Keyboard,
  Layers,
  Link2,
  Loader2,
  Mic,
  MicOff,
  Play,
  Radio,
  RefreshCw,
  RotateCcw,
  Send,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
  Volume2,
  XCircle,
} from 'lucide-react';
import type {
  AudioFormat,
  ConnectionState,
  FilenameSeparator,
  JobStatus,
} from '../types/voicevox';
import {
  buildAudioFilename,
  buildSrtFromLineDurations,
  convertWavBlobToMp3,
  getWavBlobDurationSeconds,
  mergeWavBlobs,
  triggerBrowserDownload,
} from '../services/voicevoxApi';
import {
  applyCevioCastPriority,
  areCevioParamsEqual,
  CEVIO_NATIVE_DEFAULTS,
  DEFAULT_CEVIO_BRIDGE_URL,
  DEFAULT_CEVIO_PARAMS,
  DEFAULT_CEVIO_STYLE_ID,
  downloadCevioBridgeScript,
  fetchCevioPriorityConfig,
  fetchCevioSpeakers,
  fetchExternalTtsCapabilities,
  mergeCevioParams,
  pollWindowsSpeechRecognition,
  startWindowsSpeechRecognition,
  stopWindowsSpeechRecognition,
  synthesizeCevioBatchLocal,
  synthesizeCevioSpeech,
  type CevioVoiceParams,
  type ExternalSpeaker,
  type ExternalTtsConnectionConfig,
  type ExternalTtsConnectionMode,
} from '../services/externalTtsApi';
import { ProgressPanel } from './ProgressPanel';

interface ExternalTtsWorkspaceProps {
  onSendToVideo?: (payload: { audioFile: File | null; srtFile: File }) => void;
}

interface ExternalSynthesisJob {
  id: string;
  lineNumber: number;
  isMerged?: boolean;
  mergedLineCount?: number;
  text: string;
  speakerName: string;
  styleName: string;
  status: JobStatus;
  filename?: string;
  audioUrl?: string;
  audioBlob?: Blob;
  durationSec?: number;
  srtUrl?: string;
  srtFilename?: string;
  srtContent?: string;
  errorMessage?: string;
}

const DEFAULT_STYLE_VALUE = DEFAULT_CEVIO_STYLE_ID;

interface BrowserSpeechRecognitionAlternative {
  transcript: string;
  confidence: number;
}

interface BrowserSpeechRecognitionResult {
  isFinal: boolean;
  length: number;
  [index: number]: BrowserSpeechRecognitionAlternative;
}

interface BrowserSpeechRecognitionResultList {
  length: number;
  [index: number]: BrowserSpeechRecognitionResult;
}

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: BrowserSpeechRecognitionResultList;
}

interface BrowserSpeechRecognitionErrorEvent {
  error: string;
  message?: string;
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionConstructor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function appendVoiceSegment(
  base: string,
  chunk: string,
  useNewline: boolean
): string {
  const trimmed = chunk.trim();
  if (!trimmed) return base;
  if (!base) return trimmed;
  if (useNewline) {
    return base.endsWith('\n') ? `${base}${trimmed}` : `${base}\n${trimmed}`;
  }
  return `${base}${trimmed}`;
}

interface AudioOutputDeviceOption {
  deviceId: string;
  label: string;
}

type StreamUtteranceStatus =
  | 'queued'
  | 'synthesizing'
  | 'playing'
  | 'done'
  | 'error';

interface StreamUtteranceItem {
  id: string;
  text: string;
  status: StreamUtteranceStatus;
  errorMessage?: string;
  createdAt: string;
  wavBlob?: Blob;
  wavFilename?: string;
  savedWav?: boolean;
}

type VoiceInputMethod = 'win-h' | 'win-speech' | 'web-speech';

const CEVIO_OUTPUT_DEVICE_STORAGE_KEY = 'vv-studio-cevio-output-device-id';
const CEVIO_VOICE_METHOD_STORAGE_KEY = 'vv-studio-cevio-voice-method';
const CEVIO_STREAM_AUTOSAVE_WAV_STORAGE_KEY =
  'vv-studio-cevio-stream-autosave-wav';
const WIN_H_SENTENCE_END_REGEX = /[。！？!?\n]/;

function parseStoredVoiceInputMethod(): VoiceInputMethod {
  if (typeof window === 'undefined') return 'win-h';
  try {
    const raw = window.localStorage.getItem(CEVIO_VOICE_METHOD_STORAGE_KEY);
    if (raw === 'win-h' || raw === 'win-speech' || raw === 'web-speech') {
      return raw;
    }
  } catch {
    // Ignore storage access errors
  }
  return 'win-h';
}

function isSpeakableText(text: string): boolean {
  const stripped = text
    .replace(/[\s\u3000、。,.!?！？「」『』（）()・…―ー\-]/g, '')
    .trim();
  return stripped.length > 0;
}

function extractCompletedWinHSentences(raw: string): {
  completed: string[];
  remainder: string;
} {
  if (!raw) return { completed: [], remainder: '' };
  const matches = Array.from(raw.matchAll(/[。！？!?\n]+/g));
  if (matches.length === 0) {
    return { completed: [], remainder: raw };
  }
  const last = matches[matches.length - 1];
  const splitIdx = (last.index ?? 0) + last[0].length;
  const head = raw.slice(0, splitIdx);
  const remainder = raw.slice(splitIdx);
  const completed = head
    .split(/(?<=[。！？!?\n])/)
    .map((part) => part.replace(/\r?\n/g, ' ').trim())
    .filter((part) => part.length > 0 && isSpeakableText(part));
  return { completed, remainder };
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isSetSinkIdSupported(): boolean {
  return (
    typeof HTMLMediaElement !== 'undefined' &&
    'setSinkId' in HTMLMediaElement.prototype
  );
}

function createTestToneWavBlob(): Blob {
  const sampleRate = 44100;
  const durationSec = 0.28;
  const numSamples = Math.floor(sampleRate * durationSec);
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  const half = Math.floor(numSamples / 2);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const freq = i < half ? 523.25 : 659.25; // C5 -> E5 gentle chime
    const localPos = i < half ? i / half : (i - half) / (numSamples - half);
    const env = Math.sin(Math.PI * localPos);
    const sample = Math.sin(2 * Math.PI * freq * t) * env * 0.22;
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function formatTimeHHMMSS(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function ExternalTtsWorkspace({
  onSendToVideo,
}: ExternalTtsWorkspaceProps) {
  const bridgePort = '50031';
  const bridgeFilename = 'cevio-bridge.ps1';
  const bridgeRunCmd = `powershell -NoProfile -ExecutionPolicy Bypass -STA -File .\\${bridgeFilename}`;
  const cloudflaredCmd = `cloudflared tunnel --url http://127.0.0.1:${bridgePort}`;
  const ngrokCmd = `ngrok http ${bridgePort}`;

  const [isWindowsHost, setIsWindowsHost] = useState<boolean>(false);
  const [connectionMode, setConnectionMode] =
    useState<ExternalTtsConnectionMode>('bridge');
  const [bridgeUrl, setBridgeUrl] = useState<string>(DEFAULT_CEVIO_BRIDGE_URL);
  const [tunnelUrlInput, setTunnelUrlInput] = useState<string>('');
  const [connectMethod, setConnectMethod] = useState<'tunnel' | 'bridge'>('tunnel');
  const [showConnectionPanel, setShowConnectionPanel] = useState<boolean>(true);

  const [connectionState, setConnectionState] = useState<ConnectionState>('idle');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [engineVersion, setEngineVersion] = useState<string>('');
  const [viaProxy, setViaProxy] = useState<boolean>(false);

  // Single speaker + style selection (1 speaker only)
  const [speakers, setSpeakers] = useState<ExternalSpeaker[]>([]);
  const [selectedSpeakerId, setSelectedSpeakerId] = useState<string>('');
  const [selectedStyleId, setSelectedStyleId] =
    useState<string>(DEFAULT_STYLE_VALUE);
  const [showSpeakers, setShowSpeakers] = useState<boolean>(true);

  // Text & output format settings (same defaults as VOICEVOX workspace)
  const [textInput, setTextInput] = useState<string>('');
  const [audioFormat, setAudioFormat] = useState<AudioFormat>('wav');
  const [filenameSeparator, setFilenameSeparator] =
    useState<FilenameSeparator>('_');
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [fileLoadError, setFileLoadError] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Voice input method ('win-h' | 'win-speech' | 'web-speech') & states
  const [voiceInputMethod, setVoiceInputMethod] = useState<VoiceInputMethod>(
    () => parseStoredVoiceInputMethod()
  );
  const voiceInputMethodRef = useRef<VoiceInputMethod>(voiceInputMethod);
  const [isWinHTextBoxReady, setIsWinHTextBoxReady] = useState<boolean>(false);
  const mainTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const [isVoiceInputActive, setIsVoiceInputActive] = useState<boolean>(false);
  const [voiceInputError, setVoiceInputError] = useState<string | null>(null);
  const [voiceNewlinePerUtterance, setVoiceNewlinePerUtterance] =
    useState<boolean>(true);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const shouldContinueVoiceRef = useRef<boolean>(false);
  const voiceConfirmedTextRef = useRef<string>('');
  const latestTextInputRef = useRef<string>('');
  const voiceNewlineRef = useRef<boolean>(true);
  const voiceRestartTimerRef = useRef<number | null>(null);
  const isVoiceInputSupported = useMemo(
    () => getSpeechRecognitionConstructor() !== null,
    []
  );

  // Win + H live streaming capture states & refs
  const [winHStreamBuffer, setWinHStreamBuffer] = useState<string>('');
  const winHStreamBufferRef = useRef<string>('');
  const winHStreamInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [isWinHInputFocused, setIsWinHInputFocused] = useState<boolean>(false);
  const [winHPauseMs, setWinHPauseMs] = useState<number>(800);
  const winHPauseMsRef = useRef<number>(800);
  const isWinHComposingRef = useRef<boolean>(false);
  const winHFlushTimerRef = useRef<number | null>(null);

  // Windows OS built-in background speech recognition (System.Speech) states & refs
  const [winSpeechRecognizerName, setWinSpeechRecognizerName] =
    useState<string>('');
  const [isStartingWinSpeech, setIsStartingWinSpeech] =
    useState<boolean>(false);
  const winSpeechVoiceAbortRef = useRef<AbortController | null>(null);
  const winSpeechStreamAbortRef = useRef<AbortController | null>(null);
  const winSpeechActiveSessionRef = useRef<'none' | 'voice' | 'stream'>('none');

  // External audio output device selection & live streaming ('配信') states
  const supportsSinkId = useMemo(() => isSetSinkIdSupported(), []);
  const [audioOutputDevices, setAudioOutputDevices] = useState<
    AudioOutputDeviceOption[]
  >([]);
  const [hasNamedOutputDevices, setHasNamedOutputDevices] =
    useState<boolean>(false);
  const [isRefreshingOutputDevices, setIsRefreshingOutputDevices] =
    useState<boolean>(false);
  const [outputDeviceError, setOutputDeviceError] = useState<string | null>(
    null
  );
  const [isTestingOutputDevice, setIsTestingOutputDevice] =
    useState<boolean>(false);
  const [selectedOutputDeviceId, setSelectedOutputDeviceId] = useState<string>(
    () => {
      if (typeof window === 'undefined') return 'default';
      try {
        return (
          window.localStorage.getItem(CEVIO_OUTPUT_DEVICE_STORAGE_KEY) ||
          'default'
        );
      } catch {
        return 'default';
      }
    }
  );

  const [isStreaming, setIsStreaming] = useState<boolean>(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamInterimText, setStreamInterimText] = useState<string>('');
  const [streamLogs, setStreamLogs] = useState<StreamUtteranceItem[]>([]);
  const [streamPauseMicOnPlay, setStreamPauseMicOnPlay] =
    useState<boolean>(false);
  const [streamAppendToTextBox, setStreamAppendToTextBox] =
    useState<boolean>(false);
  const [streamAutoSaveWav, setStreamAutoSaveWav] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return (
        window.localStorage.getItem(CEVIO_STREAM_AUTOSAVE_WAV_STORAGE_KEY) ===
        'true'
      );
    } catch {
      return false;
    }
  });
  const [isExportingMergedStreamWav, setIsExportingMergedStreamWav] =
    useState<boolean>(false);

  const isStreamingRef = useRef<boolean>(false);
  const isMicPausedForPlaybackRef = useRef<boolean>(false);
  const streamRecognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const streamRestartTimerRef = useRef<number | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const streamAudioRef = useRef<HTMLAudioElement | null>(null);
  const [playingStreamLogId, setPlayingStreamLogId] = useState<string | null>(
    null
  );
  const streamLogPreviewAudioRef = useRef<HTMLAudioElement | null>(null);
  const streamLogPreviewUrlRef = useRef<string | null>(null);
  const streamSynthQueueRef = useRef<Array<{ id: string; text: string }>>([]);
  const streamPlayQueueRef = useRef<
    Array<{ id: string; text: string; audioUrl: string }>
  >([]);
  const isSynthWorkerRunningRef = useRef<boolean>(false);
  const isPlayWorkerRunningRef = useRef<boolean>(false);
  const selectedStyleIdRef = useRef<string>(DEFAULT_STYLE_VALUE);
  const cevioParamsRef = useRef<CevioVoiceParams>(DEFAULT_CEVIO_PARAMS);
  const currentConfigRef = useRef<ExternalTtsConnectionConfig>({
    mode: 'bridge',
    bridgeUrl: DEFAULT_CEVIO_BRIDGE_URL,
  });
  const selectedOutputDeviceIdRef = useRef<string>('default');
  const streamPauseMicOnPlayRef = useRef<boolean>(false);
  const streamAppendToTextBoxRef = useRef<boolean>(false);
  const streamAutoSaveWavRef = useRef<boolean>(streamAutoSaveWav);
  const filenameSeparatorRef = useRef<FilenameSeparator>(filenameSeparator);

  // CeVIO AI voice parameters
  const [showParams, setShowParams] = useState<boolean>(false);
  const [cevioParams, setCevioParams] =
    useState<CevioVoiceParams>(DEFAULT_CEVIO_PARAMS);
  const [configDefaultParams, setConfigDefaultParams] =
    useState<CevioVoiceParams>(DEFAULT_CEVIO_PARAMS);
  const [activePresetParams, setActivePresetParams] =
    useState<CevioVoiceParams>(DEFAULT_CEVIO_PARAMS);
  const [isReloadingParamsConfig, setIsReloadingParamsConfig] =
    useState<boolean>(false);

  // Generation & test playback states
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [generationMode, setGenerationMode] = useState<
    'single' | 'merged' | null
  >(null);
  const [generationProgress, setGenerationProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);

  const [isTesting, setIsTesting] = useState<boolean>(false);
  const [testProgress, setTestProgress] = useState<{
    current: number;
    total: number;
    lineText: string;
    speakerLabel: string;
    phase: 'loading' | 'playing';
  } | null>(null);
  const [testError, setTestError] = useState<string | null>(null);

  const [jobs, setJobs] = useState<ExternalSynthesisJob[]>([]);
  const [playingJobId, setPlayingJobId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const connectAbortRef = useRef<AbortController | null>(null);
  const synthesisAbortRef = useRef<AbortController | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const createdUrlsRef = useRef<Set<string>>(new Set());
  const selectedSpeakerIdRef = useRef<string>('');
  const preferredStyleBySpeakerIdRef = useRef<Map<string, string>>(new Map());
  const preferredParamsBySpeakerIdRef = useRef<Map<string, CevioVoiceParams>>(
    new Map()
  );

  useEffect(() => {
    selectedSpeakerIdRef.current = selectedSpeakerId;
  }, [selectedSpeakerId]);

  useEffect(() => {
    selectedStyleIdRef.current = selectedStyleId;
  }, [selectedStyleId]);

  useEffect(() => {
    cevioParamsRef.current = cevioParams;
  }, [cevioParams]);

  useEffect(() => {
    currentConfigRef.current = {
      mode: connectionMode,
      bridgeUrl: bridgeUrl.trim() || DEFAULT_CEVIO_BRIDGE_URL,
    };
  }, [bridgeUrl, connectionMode]);

  useEffect(() => {
    selectedOutputDeviceIdRef.current = selectedOutputDeviceId;
    try {
      window.localStorage.setItem(
        CEVIO_OUTPUT_DEVICE_STORAGE_KEY,
        selectedOutputDeviceId
      );
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }, [selectedOutputDeviceId]);

  useEffect(() => {
    streamPauseMicOnPlayRef.current = streamPauseMicOnPlay;
  }, [streamPauseMicOnPlay]);

  useEffect(() => {
    streamAppendToTextBoxRef.current = streamAppendToTextBox;
  }, [streamAppendToTextBox]);

  useEffect(() => {
    streamAutoSaveWavRef.current = streamAutoSaveWav;
    try {
      window.localStorage.setItem(
        CEVIO_STREAM_AUTOSAVE_WAV_STORAGE_KEY,
        streamAutoSaveWav ? 'true' : 'false'
      );
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }, [streamAutoSaveWav]);

  useEffect(() => {
    filenameSeparatorRef.current = filenameSeparator;
  }, [filenameSeparator]);

  useEffect(() => {
    latestTextInputRef.current = textInput;
  }, [textInput]);

  useEffect(() => {
    voiceNewlineRef.current = voiceNewlinePerUtterance;
  }, [voiceNewlinePerUtterance]);

  useEffect(() => {
    voiceInputMethodRef.current = voiceInputMethod;
    try {
      window.localStorage.setItem(
        CEVIO_VOICE_METHOD_STORAGE_KEY,
        voiceInputMethod
      );
    } catch {
      // Ignore storage quota / privacy mode errors
    }
    if (voiceInputMethod !== 'win-h') {
      setIsWinHTextBoxReady(false);
    }
    setVoiceInputError(null);
    setStreamError(null);
  }, [voiceInputMethod]);

  useEffect(() => {
    winHPauseMsRef.current = winHPauseMs;
  }, [winHPauseMs]);

  const refreshAudioOutputDevices = useCallback(
    async (requestMicPermission = false): Promise<boolean> => {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices?.enumerateDevices
      ) {
        setAudioOutputDevices([
          { deviceId: 'default', label: 'システム既定の出力デバイス' },
        ]);
        return false;
      }

      setIsRefreshingOutputDevices(true);
      setOutputDeviceError(null);
      try {
        if (requestMicPermission && navigator.mediaDevices.getUserMedia) {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: true,
          });
          stream.getTracks().forEach((track) => track.stop());
        }

        const allDevices = await navigator.mediaDevices.enumerateDevices();
        const outputs = allDevices.filter((d) => d.kind === 'audiooutput');
        const hasAnyLabel = outputs.some((d) => d.label.trim().length > 0);
        setHasNamedOutputDevices(hasAnyLabel);

        const mapped: AudioOutputDeviceOption[] = [];
        const seenIds = new Set<string>();
        let unnamedCount = 0;

        for (const d of outputs) {
          const id = d.deviceId || 'default';
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          let label = d.label.trim();
          if (!label) {
            if (id === 'default') {
              label = 'システム既定の出力デバイス';
            } else if (id === 'communications') {
              label = '通信用既定の出力デバイス';
            } else {
              unnamedCount += 1;
              label = `オーディオ出力デバイス ${unnamedCount}`;
            }
          }
          mapped.push({ deviceId: id, label });
        }

        if (mapped.length === 0) {
          mapped.push({
            deviceId: 'default',
            label: 'システム既定の出力デバイス',
          });
        }

        setAudioOutputDevices(mapped);
        setSelectedOutputDeviceId((prev) =>
          mapped.some((opt) => opt.deviceId === prev)
            ? prev
            : mapped[0].deviceId
        );
        return true;
      } catch (err) {
        if (requestMicPermission) {
          setOutputDeviceError(
            'マイク権限が拒否されたため出力デバイス名を取得できませんでした。ブラウザの権限設定を確認してください。'
          );
        } else if (err instanceof Error && err.message) {
          setOutputDeviceError(
            `出力デバイスの取得に失敗しました: ${err.message}`
          );
        }
        return false;
      } finally {
        setIsRefreshingOutputDevices(false);
      }
    },
    []
  );

  const handleTestOutputDevice = useCallback(async () => {
    setOutputDeviceError(null);
    setIsTestingOutputDevice(true);
    const wavBlob = createTestToneWavBlob();
    const url = URL.createObjectURL(wavBlob);
    try {
      const audio = new Audio(url);
      const sinkId = selectedOutputDeviceIdRef.current;
      if (
        sinkId &&
        sinkId !== 'default' &&
        typeof audio.setSinkId === 'function'
      ) {
        await audio.setSinkId(sinkId);
      }
      await new Promise<void>((resolve, reject) => {
        audio.onended = () => resolve();
        audio.onerror = () =>
          reject(new Error('選択した出力デバイスでテスト音を再生できませんでした。'));
        audio.play().catch(reject);
      });
    } catch (err) {
      setOutputDeviceError(
        err instanceof Error
          ? err.message
          : 'テスト音の出力に失敗しました。'
      );
    } finally {
      URL.revokeObjectURL(url);
      setIsTestingOutputDevice(false);
    }
  }, []);

  const stopVoiceInput = useCallback(() => {
    shouldContinueVoiceRef.current = false;
    if (voiceRestartTimerRef.current !== null) {
      window.clearTimeout(voiceRestartTimerRef.current);
      voiceRestartTimerRef.current = null;
    }
    voiceConfirmedTextRef.current = latestTextInputRef.current;
    const rec = recognitionRef.current;
    recognitionRef.current = null;
    if (rec) {
      rec.onend = null;
      rec.onerror = null;
      rec.onresult = null;
      try {
        rec.stop();
      } catch {
        try {
          rec.abort();
        } catch {
          // Ignore stop/abort errors when already ended
        }
      }
    }

    if (winSpeechVoiceAbortRef.current) {
      winSpeechVoiceAbortRef.current.abort();
      winSpeechVoiceAbortRef.current = null;
    }
    if (winSpeechActiveSessionRef.current === 'voice') {
      winSpeechActiveSessionRef.current = 'none';
      void stopWindowsSpeechRecognition(currentConfigRef.current);
    }

    setIsStartingWinSpeech(false);
    setIsWinHTextBoxReady(false);
    setIsVoiceInputActive(false);
  }, []);

  const spawnVoiceRecognition = useCallback(
    (Ctor: BrowserSpeechRecognitionCtor) => {
      if (!shouldContinueVoiceRef.current) return;

      const recognition = new Ctor();
      recognition.lang = 'ja-JP';
      recognition.continuous = true;
      recognition.interimResults = true;
      recognitionRef.current = recognition;

      let lastFinalIndex = -1;

      recognition.onstart = () => {
        setIsVoiceInputActive(true);
        setVoiceInputError(null);
      };

      recognition.onresult = (event: BrowserSpeechRecognitionEvent) => {
        const interimParts: string[] = [];
        const startIdx = Math.max(event.resultIndex, 0);

        for (let i = startIdx; i < event.results.length; i++) {
          const result = event.results[i];
          if (!result || result.length === 0) continue;
          const transcript = result[0]?.transcript ?? '';
          if (result.isFinal) {
            if (i > lastFinalIndex) {
              const trimmed = transcript.trim();
              if (trimmed) {
                voiceConfirmedTextRef.current = appendVoiceSegment(
                  voiceConfirmedTextRef.current,
                  trimmed,
                  voiceNewlineRef.current
                );
              }
              lastFinalIndex = i;
            }
          } else if (transcript) {
            interimParts.push(transcript);
          }
        }

        const interimText = interimParts.join('').trim();
        const nextDisplay = interimText
          ? appendVoiceSegment(
              voiceConfirmedTextRef.current,
              interimText,
              voiceNewlineRef.current
            )
          : voiceConfirmedTextRef.current;

        latestTextInputRef.current = nextDisplay;
        setTextInput(nextDisplay);
        setLoadedFileName(null);
      };

      recognition.onerror = (event: BrowserSpeechRecognitionErrorEvent) => {
        const code = event.error;
        if (code === 'no-speech') {
          return;
        }
        if (code === 'aborted' && !shouldContinueVoiceRef.current) {
          return;
        }

        shouldContinueVoiceRef.current = false;
        if (voiceRestartTimerRef.current !== null) {
          window.clearTimeout(voiceRestartTimerRef.current);
          voiceRestartTimerRef.current = null;
        }
        setIsVoiceInputActive(false);

        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setVoiceInputError(
            'マイクの使用が許可されていません。ブラウザの権限設定からマイクを許可して再度お試しください。'
          );
        } else if (code === 'audio-capture') {
          setVoiceInputError(
            'マイクが検出できませんでした。マイクの接続状態を確認してください。'
          );
        } else if (code === 'network') {
          setVoiceInputError(
            '音声認識サービスへの接続に失敗しました。ネットワーク環境を確認してください。'
          );
        } else if (code === 'language-not-supported') {
          setVoiceInputError('お使いのブラウザは日本語の音声認識に対応していません。');
        } else {
          setVoiceInputError(`音声入力エラーが発生しました (${code})。`);
        }
      };

      recognition.onend = () => {
        voiceConfirmedTextRef.current = latestTextInputRef.current;
        if (recognitionRef.current === recognition) {
          recognitionRef.current = null;
        }
        if (shouldContinueVoiceRef.current) {
          voiceRestartTimerRef.current = window.setTimeout(() => {
            voiceRestartTimerRef.current = null;
            if (shouldContinueVoiceRef.current) {
              spawnVoiceRecognition(Ctor);
            }
          }, 150);
        } else {
          setIsVoiceInputActive(false);
        }
      };

      try {
        recognition.start();
      } catch {
        shouldContinueVoiceRef.current = false;
        recognitionRef.current = null;
        setIsVoiceInputActive(false);
        setVoiceInputError('音声入力を開始できませんでした。少し待ってから再度お試しください。');
      }
    },
    []
  );

  const startWinSpeechVoiceInputLoop = useCallback(
    async (abortController: AbortController) => {
      let cursor = 0;
      let consecutiveErrors = 0;
      while (!abortController.signal.aborted && shouldContinueVoiceRef.current) {
        try {
          const poll = await pollWindowsSpeechRecognition(
            currentConfigRef.current,
            cursor,
            abortController.signal
          );
          if (abortController.signal.aborted || !shouldContinueVoiceRef.current) {
            break;
          }
          consecutiveErrors = 0;
          cursor = poll.nextCursor;

          let updated = false;
          for (const ev of poll.events) {
            const trimmed = ev.text.trim();
            if (trimmed) {
              voiceConfirmedTextRef.current = appendVoiceSegment(
                voiceConfirmedTextRef.current,
                trimmed,
                voiceNewlineRef.current
              );
              updated = true;
            }
          }

          const interimText = poll.interim.trim();
          const nextDisplay = interimText
            ? appendVoiceSegment(
                voiceConfirmedTextRef.current,
                interimText,
                voiceNewlineRef.current
              )
            : voiceConfirmedTextRef.current;

          if (updated || nextDisplay !== latestTextInputRef.current) {
            latestTextInputRef.current = nextDisplay;
            setTextInput(nextDisplay);
            setLoadedFileName(null);
          }

          if (!poll.active) {
            if (poll.error) {
              setVoiceInputError(poll.error);
            }
            stopVoiceInput();
            break;
          }
        } catch (err) {
          if (abortController.signal.aborted || !shouldContinueVoiceRef.current) {
            break;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            setVoiceInputError(
              err instanceof Error
                ? err.message
                : 'Windows 標準音声認識との通信が切断されました。'
            );
            stopVoiceInput();
            break;
          }
        }
        await delayMs(200, abortController.signal);
      }
    },
    [stopVoiceInput]
  );

  const handleToggleVoiceInput = useCallback(async () => {
    const method = voiceInputMethodRef.current;

    if (method === 'win-h') {
      if (isWinHTextBoxReady) {
        setIsWinHTextBoxReady(false);
        return;
      }
      setVoiceInputError(null);
      setIsWinHTextBoxReady(true);

      const current = latestTextInputRef.current;
      if (current && !current.endsWith('\n') && voiceNewlineRef.current) {
        const nextVal = `${current}\n`;
        latestTextInputRef.current = nextVal;
        voiceConfirmedTextRef.current = nextVal;
        setTextInput(nextVal);
      }

      window.requestAnimationFrame(() => {
        const el = mainTextareaRef.current;
        if (el) {
          el.focus();
          const len = el.value.length;
          try {
            el.setSelectionRange(len, len);
          } catch {
            // Ignore selection errors
          }
        }
      });
      return;
    }

    if (isVoiceInputActive || shouldContinueVoiceRef.current || isStartingWinSpeech) {
      stopVoiceInput();
      return;
    }

    if (method === 'win-speech') {
      setVoiceInputError(null);
      setIsStartingWinSpeech(true);
      const abortController = new AbortController();
      winSpeechVoiceAbortRef.current = abortController;
      try {
        const started = await startWindowsSpeechRecognition(
          currentConfigRef.current,
          { lang: 'ja-JP', endSilenceMs: 700 },
          abortController.signal
        );
        if (abortController.signal.aborted) {
          void stopWindowsSpeechRecognition(currentConfigRef.current);
          return;
        }
        winSpeechActiveSessionRef.current = 'voice';
        setWinSpeechRecognizerName(started.recognizerName);
        voiceConfirmedTextRef.current = latestTextInputRef.current;
        shouldContinueVoiceRef.current = true;
        setIsVoiceInputActive(true);
        void startWinSpeechVoiceInputLoop(abortController);
      } catch (err) {
        if (!abortController.signal.aborted) {
          setVoiceInputError(
            err instanceof Error
              ? err.message
              : 'Windows 標準音声認識を開始できませんでした。'
          );
        }
        winSpeechActiveSessionRef.current = 'none';
      } finally {
        setIsStartingWinSpeech(false);
      }
      return;
    }

    const Ctor = getSpeechRecognitionConstructor();
    if (!Ctor) {
      setVoiceInputError(
        'お使いのブラウザは音声入力（Web Speech API）に対応していません。Chrome / Edge をご利用いただくか、音声入力方式を「Win + H」または「Windows 標準認識」に切り替えてください。'
      );
      return;
    }

    setVoiceInputError(null);
    voiceConfirmedTextRef.current = latestTextInputRef.current;
    shouldContinueVoiceRef.current = true;
    spawnVoiceRecognition(Ctor);
  }, [
    isStartingWinSpeech,
    isVoiceInputActive,
    isWinHTextBoxReady,
    spawnVoiceRecognition,
    startWinSpeechVoiceInputLoop,
    stopVoiceInput,
  ]);

  useEffect(() => {
    if (isGenerating || isTesting || isStreaming) {
      stopVoiceInput();
    }
  }, [isGenerating, isStreaming, isTesting, stopVoiceInput]);

  const stopStreamRecognitionOnly = useCallback(() => {
    if (streamRestartTimerRef.current !== null) {
      window.clearTimeout(streamRestartTimerRef.current);
      streamRestartTimerRef.current = null;
    }
    const rec = streamRecognitionRef.current;
    streamRecognitionRef.current = null;
    if (rec) {
      rec.onend = null;
      rec.onerror = null;
      rec.onresult = null;
      try {
        rec.stop();
      } catch {
        try {
          rec.abort();
        } catch {
          // Ignore stop/abort errors
        }
      }
    }
  }, []);

  const updateStreamLogItem = useCallback(
    (id: string, patch: Partial<StreamUtteranceItem>) => {
      setStreamLogs((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
      );
    },
    []
  );

  const spawnStreamRecognitionRef = useRef<
    ((Ctor: BrowserSpeechRecognitionCtor) => void) | null
  >(null);

  const drainStreamPlayQueue = useCallback(async () => {
    if (isPlayWorkerRunningRef.current) return;
    isPlayWorkerRunningRef.current = true;

    try {
      while (isStreamingRef.current && streamPlayQueueRef.current.length > 0) {
        const next = streamPlayQueueRef.current.shift()!;
        const signal = streamAbortRef.current?.signal;
        if (!isStreamingRef.current || signal?.aborted) {
          URL.revokeObjectURL(next.audioUrl);
          continue;
        }

        if (
          streamPauseMicOnPlayRef.current &&
          voiceInputMethodRef.current === 'web-speech'
        ) {
          isMicPausedForPlaybackRef.current = true;
          stopStreamRecognitionOnly();
          setStreamInterimText('');
        }

        updateStreamLogItem(next.id, { status: 'playing' });

        try {
          const audio = new Audio(next.audioUrl);
          streamAudioRef.current = audio;
          const sinkId = selectedOutputDeviceIdRef.current;
          if (
            sinkId &&
            sinkId !== 'default' &&
            typeof audio.setSinkId === 'function'
          ) {
            await audio.setSinkId(sinkId);
          }

          await new Promise<void>((resolve, reject) => {
            if (!isStreamingRef.current || signal?.aborted) {
              resolve();
              return;
            }
            const onAbort = () => {
              audio.pause();
              audio.currentTime = 0;
              cleanup();
              resolve();
            };
            const cleanup = () => {
              signal?.removeEventListener('abort', onAbort);
              audio.onended = null;
              audio.onerror = null;
              if (streamAudioRef.current === audio) {
                streamAudioRef.current = null;
              }
            };
            signal?.addEventListener('abort', onAbort, { once: true });
            audio.onended = () => {
              cleanup();
              resolve();
            };
            audio.onerror = () => {
              cleanup();
              reject(new Error('外部オーディオ出力への再生に失敗しました。'));
            };
            audio.play().catch((err) => {
              cleanup();
              reject(
                err instanceof Error
                  ? err
                  : new Error('音声再生を開始できませんでした。')
              );
            });
          });

          if (isStreamingRef.current && !signal?.aborted) {
            updateStreamLogItem(next.id, { status: 'done' });
          }
        } catch (err) {
          if (isStreamingRef.current && !signal?.aborted) {
            updateStreamLogItem(next.id, {
              status: 'error',
              errorMessage:
                err instanceof Error ? err.message : '出力に失敗しました。',
            });
          }
        } finally {
          URL.revokeObjectURL(next.audioUrl);
        }
      }
    } finally {
      isPlayWorkerRunningRef.current = false;
      if (
        isStreamingRef.current &&
        isMicPausedForPlaybackRef.current &&
        streamPlayQueueRef.current.length === 0
      ) {
        isMicPausedForPlaybackRef.current = false;
        if (voiceInputMethodRef.current === 'web-speech') {
          const Ctor = getSpeechRecognitionConstructor();
          if (Ctor && spawnStreamRecognitionRef.current) {
            spawnStreamRecognitionRef.current(Ctor);
          }
        }
      }
    }
  }, [stopStreamRecognitionOnly, updateStreamLogItem]);

  const stopStreamLogPreview = useCallback(() => {
    if (streamLogPreviewAudioRef.current) {
      streamLogPreviewAudioRef.current.onended = null;
      streamLogPreviewAudioRef.current.onerror = null;
      streamLogPreviewAudioRef.current.pause();
      streamLogPreviewAudioRef.current.currentTime = 0;
      streamLogPreviewAudioRef.current = null;
    }
    if (streamLogPreviewUrlRef.current) {
      URL.revokeObjectURL(streamLogPreviewUrlRef.current);
      streamLogPreviewUrlRef.current = null;
    }
    setPlayingStreamLogId(null);
  }, []);

  useEffect(() => {
    return () => {
      stopStreamLogPreview();
    };
  }, [stopStreamLogPreview]);

  const handleTogglePlayStreamLogWav = useCallback(
    (item: StreamUtteranceItem) => {
      if (!item.wavBlob) return;
      if (playingStreamLogId === item.id) {
        stopStreamLogPreview();
        return;
      }
      stopStreamLogPreview();
      const url = URL.createObjectURL(item.wavBlob);
      const audio = new Audio(url);
      streamLogPreviewUrlRef.current = url;
      streamLogPreviewAudioRef.current = audio;
      setPlayingStreamLogId(item.id);
      audio.onended = () => {
        if (streamLogPreviewAudioRef.current === audio) {
          stopStreamLogPreview();
        }
      };
      audio.onerror = () => {
        if (streamLogPreviewAudioRef.current === audio) {
          stopStreamLogPreview();
        }
      };
      void audio.play().catch(() => {
        if (streamLogPreviewAudioRef.current === audio) {
          stopStreamLogPreview();
        }
      });
    },
    [playingStreamLogId, stopStreamLogPreview]
  );

  const downloadStreamWavBlob = useCallback((blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload(url, filename);
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }, []);

  const handleSaveStreamLogWav = useCallback(
    (item: StreamUtteranceItem) => {
      if (!item.wavBlob) return;
      const speakerLabel = selectedSpeakerIdRef.current || 'CeVIO';
      const filename =
        item.wavFilename ||
        buildAudioFilename(
          item.text,
          speakerLabel,
          new Date(),
          filenameSeparatorRef.current,
          'wav'
        );
      downloadStreamWavBlob(item.wavBlob, filename);
      updateStreamLogItem(item.id, { savedWav: true, wavFilename: filename });
    },
    [downloadStreamWavBlob, updateStreamLogItem]
  );

  const handleSaveMergedStreamWav = useCallback(async () => {
    const readyItems = [...streamLogs]
      .reverse()
      .filter((item): item is StreamUtteranceItem & { wavBlob: Blob } =>
        Boolean(item.wavBlob)
      );
    if (readyItems.length === 0) return;

    setIsExportingMergedStreamWav(true);
    try {
      const mergedBlob =
        readyItems.length === 1
          ? readyItems[0].wavBlob
          : await mergeWavBlobs(readyItems.map((i) => i.wavBlob));
      const speakerLabel = selectedSpeakerIdRef.current || 'CeVIO';
      const filename = buildAudioFilename(
        `配信まとめ_${readyItems.length}件`,
        speakerLabel,
        new Date(),
        filenameSeparatorRef.current,
        'wav'
      );
      downloadStreamWavBlob(mergedBlob, filename);
    } catch (err) {
      setStreamError(
        err instanceof Error
          ? err.message
          : '配信音声の結合 WAV 保存に失敗しました。'
      );
    } finally {
      setIsExportingMergedStreamWav(false);
    }
  }, [downloadStreamWavBlob, streamLogs]);

  const drainStreamSynthQueue = useCallback(async () => {
    if (isSynthWorkerRunningRef.current) return;
    isSynthWorkerRunningRef.current = true;

    try {
      while (isStreamingRef.current && streamSynthQueueRef.current.length > 0) {
        const next = streamSynthQueueRef.current.shift()!;
        const signal = streamAbortRef.current?.signal;
        if (!isStreamingRef.current || signal?.aborted) continue;

        const castId = selectedSpeakerIdRef.current;
        if (!castId) {
          updateStreamLogItem(next.id, {
            status: 'error',
            errorMessage: '話者が選択されていません。',
          });
          continue;
        }

        updateStreamLogItem(next.id, { status: 'synthesizing' });

        try {
          const wavBlob = await synthesizeCevioSpeech(
            currentConfigRef.current,
            {
              text: next.text,
              cast: castId,
              styleName: selectedStyleIdRef.current,
              params: cevioParamsRef.current,
            },
            signal
          );
          if (!isStreamingRef.current || signal?.aborted) {
            continue;
          }

          const audioUrl = URL.createObjectURL(wavBlob);
          streamPlayQueueRef.current.push({
            id: next.id,
            text: next.text,
            audioUrl,
          });
          void drainStreamPlayQueue();

          const wavFilename = buildAudioFilename(
            next.text,
            castId,
            new Date(),
            filenameSeparatorRef.current,
            'wav'
          );
          const shouldAutoSave = streamAutoSaveWavRef.current;
          if (shouldAutoSave) {
            window.setTimeout(() => {
              downloadStreamWavBlob(wavBlob, wavFilename);
            }, 0);
          }
          updateStreamLogItem(next.id, {
            wavBlob,
            wavFilename,
            savedWav: shouldAutoSave,
          });
        } catch (err) {
          if (isStreamingRef.current && !signal?.aborted) {
            updateStreamLogItem(next.id, {
              status: 'error',
              errorMessage:
                err instanceof Error
                  ? err.message
                  : 'CeVIO AI での音声合成に失敗しました。',
            });
          }
        }
      }
    } finally {
      isSynthWorkerRunningRef.current = false;
    }
  }, [downloadStreamWavBlob, drainStreamPlayQueue, updateStreamLogItem]);

  const enqueueStreamUtterance = useCallback(
    (rawText: string) => {
      const text = rawText.trim();
      if (!text || !isStreamingRef.current) return;

      const id = `stream-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const item: StreamUtteranceItem = {
        id,
        text,
        status: 'queued',
        createdAt: formatTimeHHMMSS(new Date()),
      };
      setStreamLogs((prev) => [item, ...prev].slice(0, 30));

      if (streamAppendToTextBoxRef.current) {
        const nextText = appendVoiceSegment(
          latestTextInputRef.current,
          text,
          true
        );
        latestTextInputRef.current = nextText;
        voiceConfirmedTextRef.current = nextText;
        setTextInput(nextText);
        setLoadedFileName(null);
      }

      streamSynthQueueRef.current.push({ id, text });
      void drainStreamSynthQueue();
    },
    [drainStreamSynthQueue]
  );

  const clearWinHFlushTimer = useCallback(() => {
    if (winHFlushTimerRef.current !== null) {
      window.clearTimeout(winHFlushTimerRef.current);
      winHFlushTimerRef.current = null;
    }
  }, []);

  const flushWinHBuffer = useCallback(
    (forceAll: boolean) => {
      clearWinHFlushTimer();
      if (!isStreamingRef.current || isWinHComposingRef.current) return;

      const current = winHStreamBufferRef.current;
      if (!current) return;

      if (forceAll) {
        const parts = current
          .split(/(?<=[。！？!?\n])/)
          .map((p) => p.replace(/\r?\n/g, ' ').trim())
          .filter((p) => p.length > 0 && isSpeakableText(p));
        winHStreamBufferRef.current = '';
        setWinHStreamBuffer('');
        for (const part of parts) {
          enqueueStreamUtterance(part);
        }
        return;
      }

      const { completed, remainder } = extractCompletedWinHSentences(current);
      if (completed.length > 0) {
        winHStreamBufferRef.current = remainder;
        setWinHStreamBuffer(remainder);
        for (const sentence of completed) {
          enqueueStreamUtterance(sentence);
        }
        if (remainder.trim() && isSpeakableText(remainder)) {
          winHFlushTimerRef.current = window.setTimeout(() => {
            winHFlushTimerRef.current = null;
            flushWinHBuffer(true);
          }, winHPauseMsRef.current);
        }
      } else if (!isSpeakableText(current)) {
        // Discard stray trailing punctuation committed by Windows 11 auto-punctuation
        winHStreamBufferRef.current = '';
        setWinHStreamBuffer('');
      }
    },
    [clearWinHFlushTimer, enqueueStreamUtterance]
  );

  const scheduleWinHFlush = useCallback(
    (nextValue: string) => {
      clearWinHFlushTimer();
      if (!isStreamingRef.current || isWinHComposingRef.current) return;
      if (!nextValue) return;

      if (WIN_H_SENTENCE_END_REGEX.test(nextValue)) {
        winHFlushTimerRef.current = window.setTimeout(() => {
          winHFlushTimerRef.current = null;
          flushWinHBuffer(false);
        }, 150);
        return;
      }

      if (isSpeakableText(nextValue)) {
        winHFlushTimerRef.current = window.setTimeout(() => {
          winHFlushTimerRef.current = null;
          flushWinHBuffer(true);
        }, winHPauseMsRef.current);
      }
    },
    [clearWinHFlushTimer, flushWinHBuffer]
  );

  const handleWinHStreamChange = useCallback(
    (e: ChangeEvent<HTMLTextAreaElement>) => {
      const nextVal = e.target.value;
      winHStreamBufferRef.current = nextVal;
      setWinHStreamBuffer(nextVal);
      if (!isWinHComposingRef.current) {
        scheduleWinHFlush(nextVal);
      }
    },
    [scheduleWinHFlush]
  );

  const handleWinHCompositionStart = useCallback(() => {
    isWinHComposingRef.current = true;
    clearWinHFlushTimer();
  }, [clearWinHFlushTimer]);

  const handleWinHCompositionEnd = useCallback(
    (e: CompositionEvent<HTMLTextAreaElement>) => {
      isWinHComposingRef.current = false;
      const latest = e.currentTarget.value;
      winHStreamBufferRef.current = latest;
      setWinHStreamBuffer(latest);
      scheduleWinHFlush(latest);
    },
    [scheduleWinHFlush]
  );

  const handleWinHKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      if (
        e.key === 'Enter' &&
        !e.shiftKey &&
        !e.nativeEvent.isComposing &&
        !isWinHComposingRef.current
      ) {
        e.preventDefault();
        flushWinHBuffer(true);
      }
    },
    [flushWinHBuffer]
  );

  const stopStreaming = useCallback(() => {
    isStreamingRef.current = false;
    isMicPausedForPlaybackRef.current = false;
    stopStreamRecognitionOnly();
    clearWinHFlushTimer();
    isWinHComposingRef.current = false;
    winHStreamBufferRef.current = '';
    setWinHStreamBuffer('');
    setIsWinHInputFocused(false);

    if (winSpeechStreamAbortRef.current) {
      winSpeechStreamAbortRef.current.abort();
      winSpeechStreamAbortRef.current = null;
    }
    if (winSpeechActiveSessionRef.current === 'stream') {
      winSpeechActiveSessionRef.current = 'none';
      void stopWindowsSpeechRecognition(currentConfigRef.current);
    }

    streamAbortRef.current?.abort();
    streamAbortRef.current = null;

    if (streamAudioRef.current) {
      streamAudioRef.current.pause();
      streamAudioRef.current.currentTime = 0;
      streamAudioRef.current = null;
    }

    streamSynthQueueRef.current = [];
    for (const queued of streamPlayQueueRef.current) {
      URL.revokeObjectURL(queued.audioUrl);
    }
    streamPlayQueueRef.current = [];

    setIsStartingWinSpeech(false);
    setStreamInterimText('');
    setIsStreaming(false);
  }, [clearWinHFlushTimer, stopStreamRecognitionOnly]);

  const startWinSpeechStreamLoop = useCallback(
    async (abortController: AbortController) => {
      let cursor = 0;
      let consecutiveErrors = 0;
      while (!abortController.signal.aborted && isStreamingRef.current) {
        try {
          const poll = await pollWindowsSpeechRecognition(
            currentConfigRef.current,
            cursor,
            abortController.signal
          );
          if (abortController.signal.aborted || !isStreamingRef.current) {
            break;
          }
          consecutiveErrors = 0;
          cursor = poll.nextCursor;

          const skipDueToPlayback =
            streamPauseMicOnPlayRef.current && isPlayWorkerRunningRef.current;

          if (!skipDueToPlayback) {
            for (const ev of poll.events) {
              const trimmed = ev.text.trim();
              if (trimmed && isSpeakableText(trimmed)) {
                enqueueStreamUtterance(trimmed);
              }
            }
            setStreamInterimText(poll.interim.trim());
          } else {
            setStreamInterimText('');
          }

          if (!poll.active) {
            if (poll.error) {
              setStreamError(poll.error);
            }
            stopStreaming();
            break;
          }
        } catch (err) {
          if (abortController.signal.aborted || !isStreamingRef.current) {
            break;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors >= 5) {
            setStreamError(
              err instanceof Error
                ? err.message
                : 'Windows 標準音声認識との通信が切断されました。'
            );
            stopStreaming();
            break;
          }
        }
        await delayMs(200, abortController.signal);
      }
    },
    [enqueueStreamUtterance, stopStreaming]
  );

  const spawnStreamRecognition = useCallback(
    (Ctor: BrowserSpeechRecognitionCtor) => {
      if (!isStreamingRef.current || isMicPausedForPlaybackRef.current) return;

      const recognition = new Ctor();
      recognition.lang = 'ja-JP';
      recognition.continuous = true;
      recognition.interimResults = true;
      streamRecognitionRef.current = recognition;

      let lastFinalIndex = -1;

      recognition.onstart = () => {
        setStreamError(null);
      };

      recognition.onresult = (event: BrowserSpeechRecognitionEvent) => {
        if (!isStreamingRef.current) return;
        const interimParts: string[] = [];
        const startIdx = Math.max(event.resultIndex, 0);

        for (let i = startIdx; i < event.results.length; i++) {
          const result = event.results[i];
          if (!result || result.length === 0) continue;
          const transcript = result[0]?.transcript ?? '';
          if (result.isFinal) {
            if (i > lastFinalIndex) {
              const trimmed = transcript.trim();
              if (trimmed) {
                enqueueStreamUtterance(trimmed);
              }
              lastFinalIndex = i;
            }
          } else if (transcript) {
            interimParts.push(transcript);
          }
        }

        setStreamInterimText(interimParts.join('').trim());
      };

      recognition.onerror = (event: BrowserSpeechRecognitionErrorEvent) => {
        const code = event.error;
        if (code === 'no-speech') return;
        if (
          code === 'aborted' &&
          (!isStreamingRef.current || isMicPausedForPlaybackRef.current)
        ) {
          return;
        }

        stopStreaming();

        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setStreamError(
            'マイクの使用が許可されていません。ブラウザの権限設定からマイクを許可して再度お試しください。'
          );
        } else if (code === 'audio-capture') {
          setStreamError(
            'マイクが検出できませんでした。マイクの接続状態を確認してください。'
          );
        } else if (code === 'network') {
          setStreamError(
            '音声認識サービスへの接続に失敗しました。ネットワーク環境を確認してください。'
          );
        } else {
          setStreamError(`配信中の音声認識でエラーが発生しました (${code})。`);
        }
      };

      recognition.onend = () => {
        if (streamRecognitionRef.current === recognition) {
          streamRecognitionRef.current = null;
        }
        setStreamInterimText('');
        if (isStreamingRef.current && !isMicPausedForPlaybackRef.current) {
          streamRestartTimerRef.current = window.setTimeout(() => {
            streamRestartTimerRef.current = null;
            if (isStreamingRef.current && !isMicPausedForPlaybackRef.current) {
              spawnStreamRecognition(Ctor);
            }
          }, 150);
        }
      };

      try {
        recognition.start();
      } catch {
        stopStreaming();
        setStreamError('配信用の音声認識を開始できませんでした。再度お試しください。');
      }
    },
    [enqueueStreamUtterance, stopStreaming]
  );

  useEffect(() => {
    spawnStreamRecognitionRef.current = spawnStreamRecognition;
  }, [spawnStreamRecognition]);

  const stopPlayback = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    setPlayingJobId(null);
  }, []);

  const handleToggleStreaming = useCallback(async () => {
    if (isStreaming || isStreamingRef.current || isStartingWinSpeech) {
      stopStreaming();
      return;
    }

    if (connectionState !== 'connected' || !selectedSpeakerIdRef.current) {
      setStreamError('配信を開始する前に CeVIO AI へ接続し、話者を選択してください。');
      return;
    }

    const method = voiceInputMethodRef.current;

    if (method === 'web-speech') {
      const Ctor = getSpeechRecognitionConstructor();
      if (!Ctor) {
        setStreamError(
          'お使いのブラウザは Web Speech API に対応していません。音声入力方式を「Win + H」または「Windows 標準認識」に切り替えてください。'
        );
        return;
      }

      stopVoiceInput();
      stopPlayback();
      setStreamError(null);
      setStreamInterimText('');

      if (!hasNamedOutputDevices) {
        await refreshAudioOutputDevices(true);
      }

      streamAbortRef.current = new AbortController();
      isStreamingRef.current = true;
      isMicPausedForPlaybackRef.current = false;
      setIsStreaming(true);
      spawnStreamRecognition(Ctor);
      return;
    }

    if (method === 'win-h') {
      stopVoiceInput();
      stopPlayback();
      setStreamError(null);
      setStreamInterimText('');
      winHStreamBufferRef.current = '';
      setWinHStreamBuffer('');

      if (!hasNamedOutputDevices) {
        await refreshAudioOutputDevices(false);
      }

      streamAbortRef.current = new AbortController();
      isStreamingRef.current = true;
      isMicPausedForPlaybackRef.current = false;
      setIsStreaming(true);

      window.requestAnimationFrame(() => {
        winHStreamInputRef.current?.focus();
      });
      return;
    }

    // method === 'win-speech' (Windows OS built-in System.Speech background recognition)
    stopVoiceInput();
    stopPlayback();
    setStreamError(null);
    setStreamInterimText('');
    setIsStartingWinSpeech(true);

    const pollAbort = new AbortController();
    winSpeechStreamAbortRef.current = pollAbort;
    try {
      const started = await startWindowsSpeechRecognition(
        currentConfigRef.current,
        { lang: 'ja-JP', endSilenceMs: 700 },
        pollAbort.signal
      );
      if (pollAbort.signal.aborted) {
        void stopWindowsSpeechRecognition(currentConfigRef.current);
        return;
      }

      if (!hasNamedOutputDevices) {
        await refreshAudioOutputDevices(false);
      }

      winSpeechActiveSessionRef.current = 'stream';
      setWinSpeechRecognizerName(started.recognizerName);
      streamAbortRef.current = new AbortController();
      isStreamingRef.current = true;
      isMicPausedForPlaybackRef.current = false;
      setIsStreaming(true);
      void startWinSpeechStreamLoop(pollAbort);
    } catch (err) {
      if (!pollAbort.signal.aborted) {
        setStreamError(
          err instanceof Error
            ? err.message
            : 'Windows 標準音声認識（バックグラウンド）を開始できませんでした。'
        );
      }
      winSpeechActiveSessionRef.current = 'none';
    } finally {
      setIsStartingWinSpeech(false);
    }
  }, [
    connectionState,
    hasNamedOutputDevices,
    isStartingWinSpeech,
    isStreaming,
    refreshAudioOutputDevices,
    spawnStreamRecognition,
    startWinSpeechStreamLoop,
    stopPlayback,
    stopStreaming,
    stopVoiceInput,
  ]);

  const handleClearStreamQueue = useCallback(() => {
    streamSynthQueueRef.current = [];
    for (const queued of streamPlayQueueRef.current) {
      URL.revokeObjectURL(queued.audioUrl);
    }
    streamPlayQueueRef.current = [];
    setStreamLogs((prev) =>
      prev.filter((item) => item.status !== 'queued')
    );
  }, []);

  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : '';

  const registerUrl = (url: string) => {
    createdUrlsRef.current.add(url);
    return url;
  };

  const connectAndLoadSpeakers = useCallback(
    async (overrideConfig?: Partial<ExternalTtsConnectionConfig>) => {
      connectAbortRef.current?.abort();
      const controller = new AbortController();
      connectAbortRef.current = controller;

      const effectiveConfig: ExternalTtsConnectionConfig = {
        mode: overrideConfig?.mode ?? connectionMode,
        bridgeUrl:
          (overrideConfig?.bridgeUrl ?? bridgeUrl).trim() ||
          DEFAULT_CEVIO_BRIDGE_URL,
      };

      setConnectionState('connecting');
      setConnectionError(null);

      try {
        const [res, priorityConfig] = await Promise.all([
          fetchCevioSpeakers(effectiveConfig, controller.signal),
          fetchCevioPriorityConfig(controller.signal),
        ]);
        if (controller.signal.aborted) return;

        const {
          orderedSpeakers,
          preferredStyleBySpeakerId,
          preferredParamsBySpeakerId,
          resolvedDefaultParams,
        } = applyCevioCastPriority(res.speakers, priorityConfig);

        setSpeakers(orderedSpeakers);
        preferredStyleBySpeakerIdRef.current = preferredStyleBySpeakerId;
        preferredParamsBySpeakerIdRef.current = preferredParamsBySpeakerId;
        setConfigDefaultParams(resolvedDefaultParams);
        setEngineVersion(res.version ?? '');
        setViaProxy(res.viaProxy);

        if (orderedSpeakers.length > 0) {
          const existing = orderedSpeakers.find(
            (s) => s.id === selectedSpeakerIdRef.current
          );
          const resolvedTarget = existing ?? orderedSpeakers[0];
          const preservedExistingSpeaker = Boolean(existing);
          const preferredStyle =
            preferredStyleBySpeakerId.get(resolvedTarget.id) ??
            DEFAULT_STYLE_VALUE;
          const targetPresetParams =
            preferredParamsBySpeakerId.get(resolvedTarget.id) ??
            resolvedDefaultParams;

          setSelectedSpeakerId(resolvedTarget.id);
          setSelectedStyleId((prevStyle) => {
            if (!preservedExistingSpeaker) {
              return preferredStyle;
            }
            if (
              prevStyle === DEFAULT_STYLE_VALUE ||
              resolvedTarget.styles.some((st) => st.id === prevStyle)
            ) {
              return prevStyle;
            }
            return preferredStyle;
          });
          setActivePresetParams(targetPresetParams);
          setCevioParams(targetPresetParams);
          setShowConnectionPanel(false);
        } else {
          setSelectedSpeakerId('');
          setSelectedStyleId(DEFAULT_STYLE_VALUE);
          setActivePresetParams(resolvedDefaultParams);
          setCevioParams(resolvedDefaultParams);
          setConnectionError(
            'CeVIO AI には接続できましたが、利用可能な話者（キャスト）が見つかりませんでした。'
          );
        }
        setConnectionState('connected');
      } catch (err) {
        if (controller.signal.aborted) return;
        const message =
          err instanceof Error
            ? err.message
            : 'CeVIO AI への接続に失敗しました。';
        setConnectionError(message);
        setConnectionState('error');
        setShowConnectionPanel(true);
      }
    },
    [bridgeUrl, connectionMode]
  );

  // Detect host platform and load config file default params on mount without auto-connecting or launching CeVIO AI
  useEffect(() => {
    const capController = new AbortController();
    fetchExternalTtsCapabilities(capController.signal)
      .then((caps) => {
        if (capController.signal.aborted) return;
        setIsWindowsHost(caps.isWindows);
        if (caps.isWindows) {
          setConnectionMode('local-win32');
        }
      })
      .catch(() => {});

    fetchCevioPriorityConfig(capController.signal)
      .then((priorityConfig) => {
        if (capController.signal.aborted) return;
        const resolved = mergeCevioParams(priorityConfig.defaultParams);
        setConfigDefaultParams(resolved);
        setActivePresetParams(resolved);
        setCevioParams(resolved);
      })
      .catch(() => {});

    void refreshAudioOutputDevices(false);
    const handleDeviceChange = () => {
      void refreshAudioOutputDevices(false);
    };
    navigator.mediaDevices?.addEventListener?.(
      'devicechange',
      handleDeviceChange
    );

    return () => {
      navigator.mediaDevices?.removeEventListener?.(
        'devicechange',
        handleDeviceChange
      );
      capController.abort();
      connectAbortRef.current?.abort();
      synthesisAbortRef.current?.abort();
      testAbortRef.current?.abort();
      stopVoiceInput();
      stopStreaming();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
      createdUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      createdUrlsRef.current.clear();
    };
    // Run once on mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedSpeaker = useMemo(
    () => speakers.find((s) => s.id === selectedSpeakerId) ?? null,
    [speakers, selectedSpeakerId]
  );

  const availableStyles = selectedSpeaker?.styles ?? [];

  const selectedStyle = useMemo(
    () => availableStyles.find((st) => st.id === selectedStyleId) ?? null,
    [availableStyles, selectedStyleId]
  );

  const resolvedStyleLabel = useMemo(() => {
    if (selectedStyleId === DEFAULT_STYLE_VALUE) {
      return '標準（既定）';
    }
    return selectedStyle?.name ?? '標準';
  }, [selectedStyle, selectedStyleId]);

  const handleSpeakerChange = (nextId: string) => {
    setSelectedSpeakerId(nextId);
    const preferredStyle =
      preferredStyleBySpeakerIdRef.current.get(nextId) ?? DEFAULT_STYLE_VALUE;
    setSelectedStyleId(preferredStyle);
    const preferredParams =
      preferredParamsBySpeakerIdRef.current.get(nextId) ?? configDefaultParams;
    setActivePresetParams(preferredParams);
    setCevioParams(preferredParams);
  };

  const handleReloadParamsConfig = async () => {
    setIsReloadingParamsConfig(true);
    try {
      const priorityConfig = await fetchCevioPriorityConfig();
      if (speakers.length > 0) {
        const {
          orderedSpeakers,
          preferredStyleBySpeakerId,
          preferredParamsBySpeakerId,
          resolvedDefaultParams,
        } = applyCevioCastPriority(speakers, priorityConfig);
        setSpeakers(orderedSpeakers);
        preferredStyleBySpeakerIdRef.current = preferredStyleBySpeakerId;
        preferredParamsBySpeakerIdRef.current = preferredParamsBySpeakerId;
        setConfigDefaultParams(resolvedDefaultParams);
        const targetParams =
          preferredParamsBySpeakerId.get(selectedSpeakerIdRef.current) ??
          resolvedDefaultParams;
        setActivePresetParams(targetParams);
        setCevioParams(targetParams);
      } else {
        const resolved = mergeCevioParams(priorityConfig.defaultParams);
        setConfigDefaultParams(resolved);
        setActivePresetParams(resolved);
        setCevioParams(resolved);
      }
    } finally {
      setIsReloadingParamsConfig(false);
    }
  };

  const handleResetToConfigParams = () => {
    setCevioParams(activePresetParams);
  };

  const handleResetToNativeDefaults = () => {
    setCevioParams(CEVIO_NATIVE_DEFAULTS);
  };

  const isDiffFromConfig = useMemo(
    () => !areCevioParamsEqual(cevioParams, activePresetParams),
    [cevioParams, activePresetParams]
  );

  const isDiffFromNative = useMemo(
    () => !areCevioParamsEqual(cevioParams, CEVIO_NATIVE_DEFAULTS),
    [cevioParams]
  );

  const isConfigDiffFromNative = useMemo(
    () => !areCevioParamsEqual(activePresetParams, CEVIO_NATIVE_DEFAULTS),
    [activePresetParams]
  );

  const handleCopyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  const readTextFile = async (file: File) => {
    setFileLoadError(null);
    try {
      const buffer = await file.arrayBuffer();
      let decoded: string;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        decoded = new TextDecoder('shift_jis').decode(buffer);
      }
      const normalized = decoded.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      latestTextInputRef.current = normalized;
      voiceConfirmedTextRef.current = normalized;
      setTextInput(normalized);
      setLoadedFileName(file.name);
    } catch {
      setFileLoadError('テキストファイルの読み込みに失敗しました。');
    }
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      void readTextFile(file);
    }
    e.target.value = '';
  };

  const handleDragOver = (e: DragEvent<HTMLTextAreaElement>) => {
    e.preventDefault();
    if (!isGenerating) setIsDraggingFile(true);
  };

  const handleDragLeave = () => {
    setIsDraggingFile(false);
  };

  const handleDrop = (e: DragEvent<HTMLTextAreaElement>) => {
    e.preventDefault();
    setIsDraggingFile(false);
    if (isGenerating) return;
    const file = e.dataTransfer.files?.[0];
    if (file) {
      void readTextFile(file);
    }
  };

  const nonEmptyLines = useMemo(
    () =>
      textInput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    [textInput]
  );

  const sampleFilename = useMemo(() => {
    const sampleText = nonEmptyLines[0] ?? 'こんにちは';
    const speakerName = selectedSpeaker?.name ?? 'さとうささら';
    return buildAudioFilename(
      sampleText,
      speakerName,
      new Date(),
      filenameSeparator,
      audioFormat
    );
  }, [audioFormat, filenameSeparator, nonEmptyLines, selectedSpeaker]);

  const currentConfig: ExternalTtsConnectionConfig = useMemo(
    () => ({
      mode: connectionMode,
      bridgeUrl: bridgeUrl.trim() || DEFAULT_CEVIO_BRIDGE_URL,
    }),
    [bridgeUrl, connectionMode]
  );

  const synthesizeLineToWav = useCallback(
    async (lineText: string, signal?: AbortSignal): Promise<Blob> => {
      if (!selectedSpeaker) {
        throw new Error('話者が選択されていません。');
      }
      return await synthesizeCevioSpeech(
        currentConfig,
        {
          text: lineText,
          cast: selectedSpeaker.id,
          styleName: selectedStyleId,
          params: cevioParams,
        },
        signal
      );
    },
    [cevioParams, currentConfig, selectedSpeaker, selectedStyleId]
  );

  const handleTestPlay = async () => {
    if (!selectedSpeaker || nonEmptyLines.length === 0) return;

    testAbortRef.current?.abort();
    const controller = new AbortController();
    testAbortRef.current = controller;

    stopPlayback();
    setTestError(null);
    setIsTesting(true);

    const speakerLabel = `${selectedSpeaker.name}（${resolvedStyleLabel}）`;

    try {
      for (let i = 0; i < nonEmptyLines.length; i++) {
        if (controller.signal.aborted) break;
        const lineText = nonEmptyLines[i];

        setTestProgress({
          current: i + 1,
          total: nonEmptyLines.length,
          lineText,
          speakerLabel,
          phase: 'loading',
        });

        const wavBlob = await synthesizeLineToWav(lineText, controller.signal);
        if (controller.signal.aborted) break;

        setTestProgress({
          current: i + 1,
          total: nonEmptyLines.length,
          lineText,
          speakerLabel,
          phase: 'playing',
        });

        await new Promise<void>((resolve, reject) => {
          const audioUrl = URL.createObjectURL(wavBlob);
          const audio = new Audio(audioUrl);
          audioRef.current = audio;

          const cleanup = () => {
            controller.signal.removeEventListener('abort', onAbort);
            if (audioRef.current === audio) {
              audioRef.current = null;
            }
            URL.revokeObjectURL(audioUrl);
          };

          const onAbort = () => {
            audio.pause();
            cleanup();
            resolve();
          };

          controller.signal.addEventListener('abort', onAbort, { once: true });

          audio.onended = () => {
            cleanup();
            resolve();
          };
          audio.onerror = () => {
            cleanup();
            reject(new Error('音声の再生に失敗しました。'));
          };

          audio.play().catch((playErr) => {
            cleanup();
            reject(
              playErr instanceof Error
                ? playErr
                : new Error('ブラウザでの自動再生がブロックされました。')
            );
          });
        });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setTestError(
          err instanceof Error
            ? err.message
            : 'テスト再生中にエラーが発生しました。'
        );
      }
    } finally {
      if (testAbortRef.current === controller) {
        testAbortRef.current = null;
      }
      setIsTesting(false);
      setTestProgress(null);
    }
  };

  const handleStopTest = () => {
    testAbortRef.current?.abort();
    testAbortRef.current = null;
    stopPlayback();
    setIsTesting(false);
    setTestProgress(null);
  };

  const handleSynthesize = async () => {
    if (!selectedSpeaker || nonEmptyLines.length === 0) return;

    testAbortRef.current?.abort();
    synthesisAbortRef.current?.abort();
    const controller = new AbortController();
    synthesisAbortRef.current = controller;

    setIsGenerating(true);
    setGenerationMode('single');
    setGenerationProgress({ current: 0, total: nonEmptyLines.length });

    const newJobs: ExternalSynthesisJob[] = nonEmptyLines.map((lineText, idx) => ({
      id: `cevio-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      lineNumber: idx + 1,
      text: lineText,
      speakerName: selectedSpeaker.name,
      styleName: resolvedStyleLabel,
      status: 'queued',
    }));

    setJobs((prev) => [...newJobs, ...prev]);

    const updateJob = (jobId: string, patch: Partial<ExternalSynthesisJob>) => {
      setJobs((prev) =>
        prev.map((item) => (item.id === jobId ? { ...item, ...patch } : item))
      );
    };

    try {
      for (let i = 0; i < newJobs.length; i++) {
        const job = newJobs[i];
        if (controller.signal.aborted) {
          updateJob(job.id, { status: 'cancelled' });
          continue;
        }

        try {
          updateJob(job.id, { status: 'synthesizing' });
          const wavBlob = await synthesizeLineToWav(job.text, controller.signal);
          const durationSec = await getWavBlobDurationSeconds(wavBlob);

          let outputBlob: Blob = wavBlob;
          if (audioFormat === 'mp3') {
            outputBlob = await convertWavBlobToMp3(wavBlob);
          }

          const filename = buildAudioFilename(
            job.text,
            selectedSpeaker.name,
            new Date(),
            filenameSeparator,
            audioFormat
          );
          const audioUrl = registerUrl(URL.createObjectURL(outputBlob));
          triggerBrowserDownload(audioUrl, filename);

          updateJob(job.id, {
            status: 'completed',
            filename,
            audioUrl,
            audioBlob: outputBlob,
            durationSec: durationSec ?? undefined,
          });
          setGenerationProgress({ current: i + 1, total: newJobs.length });
        } catch (err) {
          if (controller.signal.aborted) {
            updateJob(job.id, { status: 'cancelled' });
          } else {
            updateJob(job.id, {
              status: 'error',
              errorMessage:
                err instanceof Error ? err.message : '音声合成に失敗しました。',
            });
          }
        }
      }
    } finally {
      setIsGenerating(false);
      setGenerationMode(null);
      setGenerationProgress(null);
      synthesisAbortRef.current = null;
    }
  };

  const handleSynthesizeMerged = async () => {
    if (!selectedSpeaker || nonEmptyLines.length === 0) return;

    testAbortRef.current?.abort();
    synthesisAbortRef.current?.abort();
    const controller = new AbortController();
    synthesisAbortRef.current = controller;

    setIsGenerating(true);
    setGenerationMode('merged');
    setGenerationProgress({ current: 0, total: nonEmptyLines.length });

    const jobId = `cevio-merged-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const firstLine = nonEmptyLines[0];
    const summaryText =
      nonEmptyLines.length === 1
        ? firstLine
        : `${firstLine}（ほか${nonEmptyLines.length - 1}行・計${nonEmptyLines.length}行まとめ）`;

    const initialJob: ExternalSynthesisJob = {
      id: jobId,
      lineNumber: 1,
      isMerged: true,
      mergedLineCount: nonEmptyLines.length,
      text: summaryText,
      speakerName: selectedSpeaker.name,
      styleName: resolvedStyleLabel,
      status: 'synthesizing',
    };

    setJobs((prev) => [initialJob, ...prev]);

    const updateMergedJob = (patch: Partial<ExternalSynthesisJob>) => {
      setJobs((prev) =>
        prev.map((item) => (item.id === jobId ? { ...item, ...patch } : item))
      );
    };

    try {
      let mergedWavBlob: Blob;
      let lineDurations: { text: string; durationSec: number }[];
      let totalDurationSec: number;

      if (connectionMode === 'local-win32') {
        const batchResult = await synthesizeCevioBatchLocal(
          {
            lines: nonEmptyLines,
            cast: selectedSpeaker.id,
            styleName: selectedStyleId,
            params: cevioParams,
          },
          (current, total) => {
            if (!controller.signal.aborted) {
              setGenerationProgress({ current, total });
            }
          },
          controller.signal
        );
        mergedWavBlob = batchResult.wavBlob;
        lineDurations = batchResult.lineDurations;
        totalDurationSec =
          batchResult.totalDurationSec ||
          lineDurations.reduce((sum, item) => sum + item.durationSec, 0);
      } else {
        const wavBlobs: Blob[] = [];
        lineDurations = [];

        for (let i = 0; i < nonEmptyLines.length; i++) {
          if (controller.signal.aborted) {
            throw new DOMException('Aborted', 'AbortError');
          }
          const lineText = nonEmptyLines[i];
          const wavBlob = await synthesizeLineToWav(lineText, controller.signal);
          const lineDurSec = await getWavBlobDurationSeconds(wavBlob);
          wavBlobs.push(wavBlob);
          lineDurations.push({
            text: lineText,
            durationSec: lineDurSec ?? Math.max(0.5, lineText.length * 0.16),
          });
          setGenerationProgress({ current: i + 1, total: nonEmptyLines.length });
        }

        mergedWavBlob = await mergeWavBlobs(wavBlobs);
        totalDurationSec =
          (await getWavBlobDurationSeconds(mergedWavBlob)) ??
          lineDurations.reduce((sum, item) => sum + item.durationSec, 0);
      }

      let outputBlob: Blob = mergedWavBlob;
      if (audioFormat === 'mp3') {
        outputBlob = await convertWavBlobToMp3(mergedWavBlob);
      }

      const baseFilename = buildAudioFilename(
        firstLine,
        selectedSpeaker.name,
        new Date(),
        filenameSeparator,
        audioFormat
      );
      const extIndex = baseFilename.lastIndexOf('.');
      const stem = extIndex > 0 ? baseFilename.slice(0, extIndex) : baseFilename;
      const ext = extIndex > 0 ? baseFilename.slice(extIndex) : `.${audioFormat}`;
      const sep = filenameSeparator || '_';
      const filename = `${stem}${sep}まとめ${nonEmptyLines.length}行${ext}`;
      const srtFilename = `${stem}${sep}まとめ${nonEmptyLines.length}行.srt`;
      const srtContent = buildSrtFromLineDurations(lineDurations);

      const audioUrl = registerUrl(URL.createObjectURL(outputBlob));
      triggerBrowserDownload(audioUrl, filename);

      let srtUrl: string | undefined;
      if (srtContent) {
        const srtBlob = new Blob([`${srtContent}\n`], {
          type: 'application/x-subrip;charset=utf-8',
        });
        srtUrl = registerUrl(URL.createObjectURL(srtBlob));
        triggerBrowserDownload(srtUrl, srtFilename);
      }

      updateMergedJob({
        status: 'completed',
        filename,
        audioUrl,
        audioBlob: outputBlob,
        durationSec: totalDurationSec,
        srtUrl,
        srtFilename,
        srtContent,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        updateMergedJob({ status: 'cancelled' });
      } else {
        updateMergedJob({
          status: 'error',
          errorMessage:
            err instanceof Error
              ? err.message
              : 'まとめて作成中にエラーが発生しました。',
        });
      }
    } finally {
      setIsGenerating(false);
      setGenerationMode(null);
      setGenerationProgress(null);
      synthesisAbortRef.current = null;
    }
  };

  const handleCancelGeneration = () => {
    synthesisAbortRef.current?.abort();
  };

  const handleTogglePlay = (job: ExternalSynthesisJob) => {
    if (!job.audioUrl) return;
    if (playingJobId === job.id) {
      stopPlayback();
      return;
    }
    stopPlayback();
    const audio = new Audio(job.audioUrl);
    audioRef.current = audio;
    setPlayingJobId(job.id);
    audio.onended = () => {
      setPlayingJobId((curr) => (curr === job.id ? null : curr));
      if (audioRef.current === audio) audioRef.current = null;
    };
    audio.onerror = () => {
      setPlayingJobId((curr) => (curr === job.id ? null : curr));
      if (audioRef.current === audio) audioRef.current = null;
    };
    void audio.play();
  };

  const handleDownloadAgain = (job: ExternalSynthesisJob) => {
    if (!job.audioUrl || !job.filename) return;
    triggerBrowserDownload(job.audioUrl, job.filename);
  };

  const handleDownloadSrt = (job: ExternalSynthesisJob) => {
    if (job.srtUrl && job.srtFilename) {
      triggerBrowserDownload(job.srtUrl, job.srtFilename);
      return;
    }
    if (!job.srtContent || !job.srtFilename) return;
    const blob = new Blob([`${job.srtContent}\n`], {
      type: 'application/x-subrip;charset=utf-8',
    });
    const url = registerUrl(URL.createObjectURL(blob));
    triggerBrowserDownload(url, job.srtFilename);
  };

  const handleSendMergedToVideo = (job: ExternalSynthesisJob) => {
    if (!job.srtContent || !job.srtFilename || !onSendToVideo) return;
    const srtFile = new File([`${job.srtContent}\n`], job.srtFilename, {
      type: 'application/x-subrip;charset=utf-8',
    });
    let audioFile: File | null = null;
    if (job.audioBlob && job.filename) {
      const mime =
        job.audioBlob.type ||
        (job.filename.toLowerCase().endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav');
      audioFile = new File([job.audioBlob], job.filename, { type: mime });
    }
    onSendToVideo({ audioFile, srtFile });
  };

  const handleClearHistory = () => {
    stopPlayback();
    for (const job of jobs) {
      if (job.audioUrl) {
        URL.revokeObjectURL(job.audioUrl);
        createdUrlsRef.current.delete(job.audioUrl);
      }
      if (job.srtUrl) {
        URL.revokeObjectURL(job.srtUrl);
        createdUrlsRef.current.delete(job.srtUrl);
      }
    }
    setJobs([]);
  };

  const handleTunnelSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = tunnelUrlInput.trim();
    if (!trimmed) return;
    setConnectionMode('bridge');
    setBridgeUrl(trimmed);
    void connectAndLoadSpeakers({ mode: 'bridge', bridgeUrl: trimmed });
  };

  const canSynthesize =
    connectionState === 'connected' &&
    !isGenerating &&
    !isTesting &&
    !isStreaming &&
    nonEmptyLines.length > 0 &&
    selectedSpeaker !== null;

  const canStartStream =
    connectionState === 'connected' &&
    !isGenerating &&
    !isTesting &&
    selectedSpeaker !== null;

  const selectedOutputDeviceLabel = useMemo(() => {
    const found = audioOutputDevices.find(
      (d) => d.deviceId === selectedOutputDeviceId
    );
    return found?.label ?? 'システム既定の出力デバイス';
  }, [audioOutputDevices, selectedOutputDeviceId]);

  const isBusy = isGenerating || isTesting || isStreaming;

  return (
    <div className="max-w-[1120px] mx-auto px-6 py-8 space-y-6">
      {/* Connection Card (Collapsible once connected) */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-sm font-semibold text-[#111827]">
                CeVIO AI API 接続
              </h2>
              {connectionState === 'connected' && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#16A34A]">
                  <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>
                    接続済み
                    {connectionMode === 'local-win32'
                      ? '（Windows 直接連携）'
                      : viaProxy
                        ? '（プロキシ経由）'
                        : '（ローカルブリッジ）'}
                    {engineVersion ? ` · v${engineVersion}` : ''}
                  </span>
                </span>
              )}
              {connectionState === 'connecting' && (
                <span className="inline-flex items-center gap-1.5 text-xs text-[#4B5563]">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>接続・話者取得中...</span>
                </span>
              )}
              {connectionState === 'error' && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#DC2626]">
                  <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>未接続</span>
                </span>
              )}
              {connectionState === 'idle' && (
                <span className="text-xs text-[#6B7280]">
                  Windows 上の CeVIO AI と接続してください
                </span>
              )}
            </div>
            {connectionError && (
              <p className="text-xs text-[#DC2626] leading-relaxed pt-1 whitespace-pre-wrap break-words">
                {connectionError}
              </p>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void connectAndLoadSpeakers()}
              disabled={connectionState === 'connecting' || isBusy}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${connectionState === 'connecting' ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>再接続・話者取得</span>
            </button>
            <button
              type="button"
              onClick={() => setShowConnectionPanel((prev) => !prev)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#4B5563] hover:text-[#111827] transition-colors whitespace-nowrap"
            >
              <span>{showConnectionPanel ? '接続設定を閉じる' : '接続設定'}</span>
              {showConnectionPanel ? (
                <ChevronUp className="w-4 h-4 text-[#6B7280]" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-4 h-4 text-[#6B7280]" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {showConnectionPanel && (
          <div className="px-6 pb-5 pt-4 border-t border-[#F3F4F6] bg-[#FAFAFA] space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-[#4B5563] leading-relaxed">
                CeVIO AI は Windows 外部連携インターフェイス（CeVIO.Talk.RemoteService2）を使用して音声合成を行います。
              </p>

              {isWindowsHost && (
                <div
                  role="group"
                  aria-label="実行方式の選択"
                  className="inline-flex items-center p-1 bg-[#E5E7EB]/70 rounded-lg"
                >
                  <button
                    type="button"
                    onClick={() => setConnectionMode('local-win32')}
                    className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      connectionMode === 'local-win32'
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#4B5563] hover:text-[#111827]'
                    }`}
                  >
                    Windows 直接連携
                  </button>
                  <button
                    type="button"
                    onClick={() => setConnectionMode('bridge')}
                    className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      connectionMode === 'bridge'
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#4B5563] hover:text-[#111827]'
                    }`}
                  >
                    ブリッジ / トンネル経由
                  </button>
                </div>
              )}
            </div>

            {connectionMode === 'local-win32' ? (
              <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 bg-white border border-[#E5E7EB] rounded-lg text-xs">
                <span className="text-[#4B5563]">
                  このサーバーは Windows 上で動作しているため、PowerShell 経由で直接 CeVIO AI の API を呼び出せます（CeVIO AI の自動起動は無効です。あらかじめ手動で CeVIO AI を起動してから接続してください）。
                </span>
                <button
                  type="button"
                  onClick={() =>
                    void connectAndLoadSpeakers({ mode: 'local-win32' })
                  }
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>CeVIO AI に接続して話者取得</span>
                </button>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="text-xs font-semibold text-[#111827]">
                    Windows PC の CeVIO AI へ接続する手順
                  </p>
                  <div
                    role="tablist"
                    aria-label="接続方式の選択"
                    className="inline-flex items-center p-1 bg-[#E5E7EB]/70 rounded-lg"
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={connectMethod === 'tunnel'}
                      onClick={() => setConnectMethod('tunnel')}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        connectMethod === 'tunnel'
                          ? 'bg-[#0F8A5F] text-white'
                          : 'text-[#4B5563] hover:text-[#111827]'
                      }`}
                    >
                      方法1: HTTPS トンネル（クラウド推奨）
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={connectMethod === 'bridge'}
                      onClick={() => setConnectMethod('bridge')}
                      className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                        connectMethod === 'bridge'
                          ? 'bg-[#0F8A5F] text-white'
                          : 'text-[#4B5563] hover:text-[#111827]'
                      }`}
                    >
                      方法2: ローカル直結（127.0.0.1:{bridgePort}）
                    </button>
                  </div>
                </div>

                {/* Step 1: Download & run PowerShell Bridge */}
                <div className="p-3.5 bg-white border border-[#E5E7EB] rounded-lg space-y-2.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[#111827]">
                      手順 1. CeVIO AI を手動で起動したうえで、Windows PC で専用ローカルブリッジを起動（初回のみ保存）
                    </span>
                    <button
                      type="button"
                      onClick={() => downloadCevioBridgeScript(currentOrigin)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#111827] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F9FAFB] transition-colors whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>{bridgeFilename} を保存</span>
                    </button>
                  </div>
                  <div className="flex items-center justify-between gap-2 px-3 py-2 bg-[#F8F9FA] border border-[#E5E7EB] rounded-lg">
                    <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#111827] truncate">
                      <Terminal className="w-3.5 h-3.5 text-[#6B7280] shrink-0" aria-hidden="true" />
                      <span className="truncate">{bridgeRunCmd}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyText('bridge-cmd', bridgeRunCmd)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded hover:bg-[#F3F4F6] shrink-0 whitespace-nowrap"
                    >
                      {copiedKey === 'bridge-cmd' ? (
                        <>
                          <Check className="w-3 h-3 text-[#16A34A]" aria-hidden="true" />
                          <span>コピー済み</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3 h-3" aria-hidden="true" />
                          <span>コピー</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {connectMethod === 'tunnel' ? (
                  <div className="space-y-3 text-xs">
                    <div className="space-y-2">
                      <div className="font-medium text-[#111827]">
                        手順 2. 別のターミナルで以下のトンネルコマンドを実行
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                        <div className="flex items-center justify-between gap-2 px-3 py-2 bg-white border border-[#E5E7EB] rounded-lg">
                          <div className="min-w-0 space-y-0.5">
                            <div className="text-[11px] text-[#6B7280]">
                              Cloudflare Tunnel（登録不要）
                            </div>
                            <code className="block font-mono text-[11px] text-[#111827] truncate">
                              {cloudflaredCmd}
                            </code>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleCopyText('cf', cloudflaredCmd)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[#374151] bg-[#F8F9FA] border border-[#D1D5DB] rounded hover:bg-[#F3F4F6] shrink-0 whitespace-nowrap"
                          >
                            {copiedKey === 'cf' ? (
                              <>
                                <Check className="w-3 h-3 text-[#16A34A]" aria-hidden="true" />
                                <span>コピー済み</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" aria-hidden="true" />
                                <span>コピー</span>
                              </>
                            )}
                          </button>
                        </div>

                        <div className="flex items-center justify-between gap-2 px-3 py-2 bg-white border border-[#E5E7EB] rounded-lg">
                          <div className="min-w-0 space-y-0.5">
                            <div className="text-[11px] text-[#6B7280]">
                              ngrok を使う場合
                            </div>
                            <code className="block font-mono text-[11px] text-[#111827] truncate">
                              {ngrokCmd}
                            </code>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleCopyText('ngrok', ngrokCmd)}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[#374151] bg-[#F8F9FA] border border-[#D1D5DB] rounded hover:bg-[#F3F4F6] shrink-0 whitespace-nowrap"
                          >
                            {copiedKey === 'ngrok' ? (
                              <>
                                <Check className="w-3 h-3 text-[#16A34A]" aria-hidden="true" />
                                <span>コピー済み</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" aria-hidden="true" />
                                <span>コピー</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    <form onSubmit={handleTunnelSubmit} className="space-y-2">
                      <label
                        htmlFor="cevio-tunnel-url"
                        className="block font-medium text-[#111827]"
                      >
                        手順 3. 表示された <code className="font-mono">https://...</code> を貼り付けて接続
                      </label>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          id="cevio-tunnel-url"
                          type="url"
                          value={tunnelUrlInput}
                          onChange={(e) => setTunnelUrlInput(e.target.value)}
                          placeholder="https://example-words.trycloudflare.com"
                          className="flex-1 h-10 px-3 text-xs font-mono bg-white border border-[#D1D5DB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:border-[#0F8A5F] focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={!tunnelUrlInput.trim() || connectionState === 'connecting'}
                          className="inline-flex items-center justify-center gap-1.5 px-4 h-10 text-xs font-semibold text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:bg-[#9CA3AF] rounded-lg transition-colors whitespace-nowrap shrink-0"
                        >
                          <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>トンネル URL で接続</span>
                        </button>
                      </div>
                    </form>
                  </div>
                ) : (
                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 text-xs">
                    <input
                      type="url"
                      aria-label="ローカルブリッジ URL"
                      value={bridgeUrl}
                      onChange={(e) => setBridgeUrl(e.target.value)}
                      placeholder={DEFAULT_CEVIO_BRIDGE_URL}
                      className="flex-1 h-10 px-3 text-xs font-mono bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setConnectionMode('bridge');
                        setBridgeUrl(DEFAULT_CEVIO_BRIDGE_URL);
                        void connectAndLoadSpeakers({
                          mode: 'bridge',
                          bridgeUrl: DEFAULT_CEVIO_BRIDGE_URL,
                        });
                      }}
                      className="inline-flex items-center justify-center gap-1.5 px-4 h-10 text-xs font-semibold text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      <span>{DEFAULT_CEVIO_BRIDGE_URL.replace('http://', '')} で接続</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Primary Synthesis Panel */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        {/* Step 1: Collapsible Single Speaker & Style Selection */}
        <div className="border-b border-[#E5E7EB]">
          <button
            type="button"
            onClick={() => setShowSpeakers((prev) => !prev)}
            aria-expanded={showSpeakers}
            aria-controls="cevio-speaker-panel"
            className="w-full px-6 py-4 flex items-center justify-between gap-4 text-left hover:bg-[#F9FAFB] transition-colors"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h1 className="text-base font-semibold text-[#111827] tracking-tight">
                  話者とスタイルの選択
                </h1>
                <span className="text-xs text-[#6B7280] tabular-nums">
                  {connectionState === 'connecting'
                    ? '話者一覧を取得中...'
                    : selectedSpeaker
                      ? '1名設定中'
                      : '話者未取得'}
                </span>
              </div>

              {!showSpeakers && selectedSpeaker && (
                <p className="text-xs text-[#4B5563] truncate">
                  話者: {selectedSpeaker.name}（{resolvedStyleLabel}）
                </p>
              )}
            </div>

            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap shrink-0">
              <span>{showSpeakers ? '閉じる' : '設定を開く'}</span>
              {showSpeakers ? (
                <ChevronUp className="w-4 h-4 text-[#6B7280]" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-4 h-4 text-[#6B7280]" aria-hidden="true" />
              )}
            </span>
          </button>

          {showSpeakers && (
            <div
              id="cevio-speaker-panel"
              className="px-6 pb-6 pt-4 border-t border-[#F3F4F6]"
            >
              <div className="grid grid-cols-1 md:grid-cols-[120px_1fr_1fr] gap-3 md:gap-4 items-center">
                <div className="flex items-baseline gap-2">
                  <span className="font-mono text-xs tabular-nums text-[#6B7280]">
                    01.
                  </span>
                  <span className="text-sm font-semibold text-[#111827]">
                    話者 1
                  </span>
                </div>

                {/* Cast Select */}
                <div className="space-y-1">
                  <label
                    htmlFor="cevio-speaker-select"
                    className="block text-[11px] font-medium text-[#6B7280]"
                  >
                    キャスト (Cast)
                  </label>
                  <select
                    id="cevio-speaker-select"
                    value={selectedSpeakerId}
                    onChange={(e) => handleSpeakerChange(e.target.value)}
                    disabled={speakers.length === 0 || isGenerating}
                    className="w-full h-10 px-3 text-sm text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF] transition-colors"
                  >
                    {speakers.length === 0 ? (
                      <option value="">
                        {connectionState === 'connecting'
                          ? '話者を取得中...'
                          : 'CeVIO AI に接続してください'}
                      </option>
                    ) : (
                      speakers.map((sp) => (
                        <option key={sp.id} value={sp.id}>
                          {sp.name}
                          {sp.styles.length > 0 ? `（${sp.styles.length}スタイル）` : ''}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                {/* Style / Emotion Select */}
                <div className="space-y-1">
                  <label
                    htmlFor="cevio-style-select"
                    className="block text-[11px] font-medium text-[#6B7280]"
                  >
                    スタイル (感情)
                  </label>
                  <select
                    id="cevio-style-select"
                    value={selectedStyleId}
                    onChange={(e) => setSelectedStyleId(e.target.value)}
                    disabled={!selectedSpeaker || isGenerating}
                    className="w-full h-10 px-3 text-sm text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF] transition-colors"
                  >
                    <option value={DEFAULT_STYLE_VALUE}>標準（既定）</option>
                    {availableStyles.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Step 2: Text Input & Output Options */}
        <div className="p-6 space-y-6">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <label
                  htmlFor="cevio-synthesis-text"
                  className="text-sm font-semibold text-[#111827]"
                >
                  作成するテキスト
                </label>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.srt,.csv,.md,text/plain"
                  onChange={handleFileInputChange}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isGenerating}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F9FAFB] disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  <FileUp className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>テキストファイルから読み込み</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleVoiceInput()}
                  disabled={isGenerating || isTesting || isStreaming}
                  title={
                    voiceInputMethod === 'win-h'
                      ? 'テキスト欄にフォーカスを合わせ、Windows 11 標準の音声入力（Win + H）で直接入力します'
                      : voiceInputMethod === 'win-speech'
                        ? 'Windows OS 標準音声認識（バックグラウンド対応）で発話をテキストボックスへ反映します'
                        : isVoiceInputSupported
                          ? 'ブラウザの Web Speech API で発話をそのままテキストボックスへ反映します'
                          : 'お使いのブラウザは Web Speech API に対応していません'
                  }
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-40 ${
                    isVoiceInputActive
                      ? 'bg-[#DC2626] text-white border-[#DC2626] hover:bg-[#B91C1C]'
                      : voiceInputMethod === 'win-h' && isWinHTextBoxReady
                        ? 'bg-[#0F8A5F] text-white border-[#0F8A5F] hover:bg-[#0B6E4C]'
                        : 'bg-white text-[#374151] border-[#D1D5DB] hover:bg-[#F9FAFB]'
                  }`}
                >
                  {isStartingWinSpeech && !isStreaming ? (
                    <>
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin text-[#0F8A5F]"
                        aria-hidden="true"
                      />
                      <span>Windows音声認識を起動中...</span>
                    </>
                  ) : isVoiceInputActive ? (
                    <>
                      <span
                        className="w-2 h-2 rounded-full bg-white animate-pulse"
                        aria-hidden="true"
                      />
                      <MicOff className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>音声入力を停止</span>
                    </>
                  ) : voiceInputMethod === 'win-h' ? (
                    <>
                      <Keyboard
                        className={`w-3.5 h-3.5 ${
                          isWinHTextBoxReady ? 'text-white' : 'text-[#0F8A5F]'
                        }`}
                        aria-hidden="true"
                      />
                      <span>
                        {isWinHTextBoxReady ? 'Win+H 待機中' : 'Win+H 音声入力'}
                      </span>
                    </>
                  ) : (
                    <>
                      <Mic
                        className="w-3.5 h-3.5 text-[#0F8A5F]"
                        aria-hidden="true"
                      />
                      <span>
                        {voiceInputMethod === 'win-speech'
                          ? '音声入力 (Win標準)'
                          : '音声入力 (Web)'}
                      </span>
                    </>
                  )}
                </button>
                {loadedFileName && (
                  <span className="text-xs text-[#6B7280] truncate max-w-[200px]">
                    読込済み: {loadedFileName}
                  </span>
                )}
              </div>
              <span className="text-xs font-mono tabular-nums text-[#6B7280]">
                {nonEmptyLines.length}行 / {textInput.length}文字
              </span>
            </div>

            {voiceInputMethod === 'win-h' && isWinHTextBoxReady && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs bg-[#ECFDF5] border border-[#A7F3D0] rounded-lg text-[#065F46]">
                <div className="flex items-center gap-2 min-w-0">
                  <Keyboard className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Windows 11 音声入力の準備完了 —{' '}
                    <kbd className="px-1.5 py-0.5 text-[11px] font-mono font-semibold bg-white border border-[#6EE7B7] rounded text-[#065F46]">
                      Win
                    </kbd>{' '}
                    +{' '}
                    <kbd className="px-1.5 py-0.5 text-[11px] font-mono font-semibold bg-white border border-[#6EE7B7] rounded text-[#065F46]">
                      H
                    </kbd>{' '}
                    を押して話すと、そのまま下のテキストボックスに入力されます
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setIsWinHTextBoxReady(false)}
                  className="text-[11px] font-medium text-[#047857] hover:underline whitespace-nowrap shrink-0"
                >
                  閉じる
                </button>
              </div>
            )}

            {isVoiceInputActive && (
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs bg-[#FEF2F2] border border-[#FECACA] rounded-lg text-[#991B1B]">
                <div className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2 h-2 rounded-full bg-[#DC2626] animate-pulse shrink-0"
                    aria-hidden="true"
                  />
                  <span>
                    {voiceInputMethod === 'win-speech'
                      ? `Windows 標準音声認識（バックグラウンド対応${winSpeechRecognizerName ? `・${winSpeechRecognizerName}` : ''}）— 別アプリ操作中でも話した内容が下のテキストボックスに反映されます`
                      : 'Web Speech API 音声入力中（日本語）— 話した内容がそのまま下のテキストボックスに反映されます'}
                  </span>
                </div>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-[#7F1D1D] cursor-pointer select-none whitespace-nowrap shrink-0">
                  <input
                    type="checkbox"
                    checked={voiceNewlinePerUtterance}
                    onChange={(e) =>
                      setVoiceNewlinePerUtterance(e.target.checked)
                    }
                    className="accent-[#DC2626] rounded"
                  />
                  <span>発話ごとに改行</span>
                </label>
              </div>
            )}

            {voiceInputError && (
              <p
                role="alert"
                className="text-xs text-[#DC2626] flex items-center gap-1.5"
              >
                <AlertCircle
                  className="w-3.5 h-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{voiceInputError}</span>
              </p>
            )}

            <textarea
              ref={mainTextareaRef}
              id="cevio-synthesis-text"
              value={textInput}
              onChange={(e) => {
                const nextVal = e.target.value;
                latestTextInputRef.current = nextVal;
                voiceConfirmedTextRef.current = nextVal;
                setTextInput(nextVal);
                if (loadedFileName) setLoadedFileName(null);
              }}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              rows={6}
              disabled={isGenerating}
              placeholder="ここに CeVIO AI で読み上げたいテキストを入力してください（Win + H / Windows 標準認識 / Web Speech API の音声入力、または .txt ファイルのドラッグ＆ドロップにも対応）。&#10;改行ごとに音声ファイルを作成し、「まとめて作成」で 1 本の結合音声と SRT 字幕を同時生成できます。"
              className={`w-full px-4 py-3 text-[15px] leading-relaxed bg-[#F8F9FA] border rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#6B7280] transition-colors resize-y ${
                isDraggingFile
                  ? 'border-[#0F8A5F] bg-[#0F8A5F]/5'
                  : isVoiceInputActive
                    ? 'border-[#DC2626] bg-white'
                    : voiceInputMethod === 'win-h' && isWinHTextBoxReady
                      ? 'border-[#0F8A5F] bg-white'
                      : 'border-[#E5E7EB]'
              }`}
            />

            {fileLoadError && (
              <p className="text-xs text-[#DC2626]">{fileLoadError}</p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#6B7280]">
              <span>
                形式: <code className="font-mono text-[#374151]">{sampleFilename}</code>
              </span>
              {textInput.length > 0 && !isGenerating && (
                <button
                  type="button"
                  onClick={() => {
                    latestTextInputRef.current = '';
                    voiceConfirmedTextRef.current = '';
                    setTextInput('');
                    setLoadedFileName(null);
                    setFileLoadError(null);
                  }}
                  className="text-xs text-[#6B7280] hover:text-[#111827] transition-colors"
                >
                  テキストをクリア
                </button>
              )}
            </div>
          </div>

          {/* Audio Format & Filename Separator Controls */}
          <div className="pt-2 flex flex-wrap items-center gap-x-8 gap-y-3">
            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-[#374151] whitespace-nowrap">
                出力形式
              </span>
              <div
                role="group"
                aria-label="出力ファイル形式"
                className="inline-flex items-center p-0.5 bg-[#F3F4F6] rounded-lg border border-[#E5E7EB]"
              >
                <button
                  type="button"
                  onClick={() => setAudioFormat('mp3')}
                  disabled={isGenerating}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                    audioFormat === 'mp3'
                      ? 'bg-[#0F8A5F] text-white'
                      : 'text-[#6B7280] hover:text-[#111827]'
                  }`}
                >
                  MP3
                </button>
                <button
                  type="button"
                  onClick={() => setAudioFormat('wav')}
                  disabled={isGenerating}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                    audioFormat === 'wav'
                      ? 'bg-[#0F8A5F] text-white'
                      : 'text-[#6B7280] hover:text-[#111827]'
                  }`}
                >
                  WAV
                </button>
              </div>
            </div>

            <div className="flex items-center gap-3">
              <span className="text-xs font-medium text-[#374151] whitespace-nowrap">
                区切り文字
              </span>
              <div
                role="group"
                aria-label="ファイル名の日付・テキスト区切り文字"
                className="inline-flex items-center p-0.5 bg-[#F3F4F6] rounded-lg border border-[#E5E7EB]"
              >
                <button
                  type="button"
                  onClick={() => setFilenameSeparator('_')}
                  disabled={isGenerating}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                    filenameSeparator === '_'
                      ? 'bg-[#0F8A5F] text-white'
                      : 'text-[#6B7280] hover:text-[#111827]'
                  }`}
                >
                  _ 区切り
                </button>
                <button
                  type="button"
                  onClick={() => setFilenameSeparator('')}
                  disabled={isGenerating}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                    filenameSeparator === ''
                      ? 'bg-[#0F8A5F] text-white'
                      : 'text-[#6B7280] hover:text-[#111827]'
                  }`}
                >
                  区切りなし
                </button>
              </div>
            </div>
          </div>

          {/* Voice Input Method & External Audio Output Device Selector */}
          <div className="pt-3 border-t border-[#F3F4F6] space-y-3">
            <div className="space-y-1.5">
              <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
                <span className="text-xs font-medium text-[#374151] whitespace-nowrap shrink-0">
                  音声入力方式
                </span>
                <div
                  role="group"
                  aria-label="音声入力・配信の認識方式"
                  className="inline-flex flex-wrap items-center p-0.5 bg-[#F3F4F6] rounded-lg border border-[#E5E7EB] gap-0.5"
                >
                  <button
                    type="button"
                    onClick={() => setVoiceInputMethod('win-h')}
                    disabled={isStreaming || isVoiceInputActive || isStartingWinSpeech}
                    className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                      voiceInputMethod === 'win-h'
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#6B7280] hover:text-[#111827]'
                    }`}
                  >
                    Win + H (OS標準)
                  </button>
                  <button
                    type="button"
                    onClick={() => setVoiceInputMethod('win-speech')}
                    disabled={isStreaming || isVoiceInputActive || isStartingWinSpeech}
                    className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                      voiceInputMethod === 'win-speech'
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#6B7280] hover:text-[#111827]'
                    }`}
                  >
                    Windows 標準認識 (背景対応)
                  </button>
                  <button
                    type="button"
                    onClick={() => setVoiceInputMethod('web-speech')}
                    disabled={isStreaming || isVoiceInputActive || isStartingWinSpeech}
                    className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                      voiceInputMethod === 'web-speech'
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#6B7280] hover:text-[#111827]'
                    }`}
                  >
                    Web Speech API
                  </button>
                </div>
              </div>
              <p className="text-[11px] text-[#6B7280] leading-relaxed">
                {voiceInputMethod === 'win-h' &&
                  'Windows 11 標準の音声入力（Win + H）と連動します。日本語精度・自動句読点に優れ、CPU負荷はほぼ0%です（入力欄フォーカス中に受付）。'}
                {voiceInputMethod === 'win-speech' &&
                  'Windows OS 内蔵の音声認識（System.Speech）をバックグラウンドで実行します。ゲームや別アプリ操作中でもフォーカス不要・完全オフラインで認識します（※ブリッジ利用時は最新の cevio-bridge.ps1 が必要）。'}
                {voiceInputMethod === 'web-speech' &&
                  'Chrome / Edge のブラウザ標準 Web Speech API でリアルタイム文字起こしします。フォーカス不要で手軽に利用できます。'}
              </p>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
              <label
                htmlFor="cevio-output-device"
                className="text-xs font-medium text-[#374151] whitespace-nowrap shrink-0"
              >
                外部出力（オーディオ出力デバイス）
              </label>
              <div className="flex flex-1 flex-wrap items-center gap-2 min-w-0">
                <select
                  id="cevio-output-device"
                  value={selectedOutputDeviceId}
                  onChange={(e) => setSelectedOutputDeviceId(e.target.value)}
                  disabled={!supportsSinkId && audioOutputDevices.length <= 1}
                  className="flex-1 min-w-[220px] h-9 px-3 text-xs text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#6B7280]"
                >
                  {audioOutputDevices.length === 0 ? (
                    <option value="default">システム既定の出力デバイス</option>
                  ) : (
                    audioOutputDevices.map((dev) => (
                      <option key={dev.deviceId} value={dev.deviceId}>
                        {dev.label}
                      </option>
                    ))
                  )}
                </select>
                <button
                  type="button"
                  onClick={() => void refreshAudioOutputDevices(true)}
                  disabled={isRefreshingOutputDevices}
                  title="マイク権限を許可して Windows の全オーディオ出力デバイス名（仮想ケーブル等）を再取得します"
                  className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${
                      isRefreshingOutputDevices ? 'animate-spin' : ''
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    {hasNamedOutputDevices ? 'デバイス更新' : 'デバイス名を取得'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleTestOutputDevice()}
                  disabled={isTestingOutputDevice}
                  title="選択したオーディオ出力デバイスへ短い確認音を鳴らします"
                  className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
                >
                  <Volume2 className="w-3.5 h-3.5 text-[#0F8A5F]" aria-hidden="true" />
                  <span>{isTestingOutputDevice ? '出力中...' : '出力テスト'}</span>
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-0.5">
              <label className="inline-flex items-center gap-2 text-xs text-[#374151] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={streamAutoSaveWav}
                  onChange={(e) => setStreamAutoSaveWav(e.target.checked)}
                  className="accent-[#0F8A5F] rounded"
                />
                <span className="font-medium">
                  配信の変換音声を WAV で自動保存
                </span>
                <span className="text-[11px] text-[#6B7280]">
                  （ON にしておくと、CeVIO AI で変換した発話ごとに自動で WAV ファイルをダウンロード保存します）
                </span>
              </label>
            </div>
            {!supportsSinkId && (
              <p className="text-[11px] text-[#6B7280]">
                ※お使いのブラウザはオーディオ出力デバイス指定（setSinkId）に対応していないため、システムの既定出力へ再生されます（Chrome / Edge を推奨）。
              </p>
            )}
            {outputDeviceError && (
              <p
                role="alert"
                className="text-xs text-[#DC2626] flex items-center gap-1.5"
              >
                <AlertCircle
                  className="w-3.5 h-3.5 shrink-0"
                  aria-hidden="true"
                />
                <span>{outputDeviceError}</span>
              </p>
            )}
          </div>

          {/* Voice Parameters Accordion */}
          <div className="pt-2 border-t border-[#F3F4F6]">
            <button
              type="button"
              onClick={() => setShowParams((prev) => !prev)}
              aria-expanded={showParams}
              className="inline-flex items-center gap-2 text-xs font-medium text-[#4B5563] hover:text-[#111827] transition-colors whitespace-nowrap"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
              <span>音声の詳細パラメータ</span>
              {isDiffFromConfig ? (
                <span className="text-[#0F8A5F] font-mono tabular-nums">
                  (手動変更済み)
                </span>
              ) : isConfigDiffFromNative ? (
                <span className="text-[#0F8A5F] font-mono tabular-nums">
                  (設定ファイル適用中)
                </span>
              ) : null}
              {showParams ? (
                <ChevronUp className="w-3.5 h-3.5 text-[#9CA3AF]" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 text-[#9CA3AF]" aria-hidden="true" />
              )}
            </button>

            {showParams && (
              <div className="mt-4 pt-4 border-t border-[#F3F4F6] space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-8 gap-y-4">
                  <ParamSlider
                    id="cevio-speed"
                    label="話す速さ (Speed)"
                    value={cevioParams.speed}
                    min={0}
                    max={100}
                    step={1}
                    display={String(cevioParams.speed)}
                    nativeDefaultLabel={`CeVIO初期値: ${CEVIO_NATIVE_DEFAULTS.speed}`}
                    configDefault={activePresetParams.speed}
                    nativeDefault={CEVIO_NATIVE_DEFAULTS.speed}
                    disabled={isGenerating}
                    onChange={(v) => setCevioParams((p) => ({ ...p, speed: v }))}
                  />
                  <ParamSlider
                    id="cevio-tone"
                    label="高さ (Tone)"
                    value={cevioParams.tone}
                    min={0}
                    max={100}
                    step={1}
                    display={String(cevioParams.tone)}
                    nativeDefaultLabel={`CeVIO初期値: ${CEVIO_NATIVE_DEFAULTS.tone}`}
                    configDefault={activePresetParams.tone}
                    nativeDefault={CEVIO_NATIVE_DEFAULTS.tone}
                    disabled={isGenerating}
                    onChange={(v) => setCevioParams((p) => ({ ...p, tone: v }))}
                  />
                  <ParamSlider
                    id="cevio-tonescale"
                    label="抑揚 (ToneScale)"
                    value={cevioParams.toneScale}
                    min={0}
                    max={100}
                    step={1}
                    display={String(cevioParams.toneScale)}
                    nativeDefaultLabel={`CeVIO初期値: ${CEVIO_NATIVE_DEFAULTS.toneScale}`}
                    configDefault={activePresetParams.toneScale}
                    nativeDefault={CEVIO_NATIVE_DEFAULTS.toneScale}
                    disabled={isGenerating}
                    onChange={(v) =>
                      setCevioParams((p) => ({ ...p, toneScale: v }))
                    }
                  />
                  <ParamSlider
                    id="cevio-alpha"
                    label="声質 (Alpha)"
                    value={cevioParams.alpha}
                    min={0}
                    max={100}
                    step={1}
                    display={String(cevioParams.alpha)}
                    nativeDefaultLabel={`CeVIO初期値: ${CEVIO_NATIVE_DEFAULTS.alpha}`}
                    configDefault={activePresetParams.alpha}
                    nativeDefault={CEVIO_NATIVE_DEFAULTS.alpha}
                    disabled={isGenerating}
                    onChange={(v) => setCevioParams((p) => ({ ...p, alpha: v }))}
                  />
                  <ParamSlider
                    id="cevio-volume"
                    label="大きさ (Volume)"
                    value={cevioParams.volume}
                    min={0}
                    max={100}
                    step={1}
                    display={String(cevioParams.volume)}
                    nativeDefaultLabel={`CeVIO初期値: ${CEVIO_NATIVE_DEFAULTS.volume}`}
                    configDefault={activePresetParams.volume}
                    nativeDefault={CEVIO_NATIVE_DEFAULTS.volume}
                    disabled={isGenerating}
                    onChange={(v) => setCevioParams((p) => ({ ...p, volume: v }))}
                  />
                  <ParamSlider
                    id="cevio-style-value"
                    label="選択スタイルの強さ"
                    value={cevioParams.styleValue}
                    min={0}
                    max={100}
                    step={1}
                    display={String(cevioParams.styleValue)}
                    nativeDefaultLabel={
                      selectedStyle &&
                      typeof selectedStyle.defaultValue === 'number'
                        ? `CeVIO初期値: ${CEVIO_NATIVE_DEFAULTS.styleValue} (読込時: ${selectedStyle.defaultValue})`
                        : `CeVIO初期値: ${CEVIO_NATIVE_DEFAULTS.styleValue}`
                    }
                    configDefault={activePresetParams.styleValue}
                    nativeDefault={CEVIO_NATIVE_DEFAULTS.styleValue}
                    helperNote={
                      selectedStyleId === DEFAULT_STYLE_VALUE
                        ? '※感情スタイル選択時に適用'
                        : undefined
                    }
                    disabled={isGenerating}
                    onChange={(v) =>
                      setCevioParams((p) => ({ ...p, styleValue: v }))
                    }
                  />
                </div>

                <div className="pt-2 border-t border-[#F3F4F6] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] text-[#6B7280]">
                  <p className="leading-relaxed">
                    自動設定ファイル:{' '}
                    <code className="font-mono text-[#374151]">
                      public/priority-cevio-casts.json
                    </code>{' '}
                    （CeVIO AI 初期値: 速さ・高さ・抑揚・声質・大きさ = 50 /
                    スタイル強さ = 100）
                  </p>
                  <div className="flex flex-wrap items-center gap-3 shrink-0">
                    <button
                      type="button"
                      onClick={() => void handleReloadParamsConfig()}
                      disabled={isGenerating || isReloadingParamsConfig}
                      className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] hover:text-[#111827] disabled:opacity-50 transition-colors whitespace-nowrap"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${
                          isReloadingParamsConfig ? 'animate-spin' : ''
                        }`}
                        aria-hidden="true"
                      />
                      <span>設定を再読込</span>
                    </button>
                    {isDiffFromConfig && (
                      <button
                        type="button"
                        onClick={handleResetToConfigParams}
                        disabled={isGenerating}
                        className="inline-flex items-center gap-1.5 text-xs text-[#0B6E4B] hover:text-[#0F8A5F] disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>設定ファイルの値に戻す</span>
                      </button>
                    )}
                    {isDiffFromNative && (
                      <button
                        type="button"
                        onClick={handleResetToNativeDefaults}
                        disabled={isGenerating}
                        className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] hover:text-[#111827] disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>CeVIO初期値に戻す</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Test Playback Status / Error */}
          {(testProgress || testError) && (
            <div className="pt-3 border-t border-[#F3F4F6] text-xs">
              {testProgress && (
                <div className="flex items-center gap-2 text-[#0B6E4B] min-w-0">
                  {testProgress.phase === 'playing' ? (
                    <Volume2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                  ) : (
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" aria-hidden="true" />
                  )}
                  <span className="font-mono tabular-nums shrink-0">
                    {testProgress.phase === 'playing' ? '再生中' : '音声準備中'} (
                    {testProgress.current}/{testProgress.total})
                  </span>
                  <span aria-hidden="true" className="text-[#9CA3AF]">
                    ·
                  </span>
                  <span className="shrink-0 text-[#374151]">
                    {testProgress.speakerLabel}
                  </span>
                  <span aria-hidden="true" className="text-[#9CA3AF]">
                    ·
                  </span>
                  <span className="truncate text-[#111827]">
                    {testProgress.lineText}
                  </span>
                </div>
              )}
              {testError && (
                <p role="alert" className="text-[#DC2626] flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                  <span>{testError}</span>
                </p>
              )}
            </div>
          )}

          {/* Progress Bar */}
          {isGenerating && generationProgress && generationProgress.total > 0 && (
            <ProgressPanel
              percent={Math.round(
                (generationProgress.current / generationProgress.total) * 100
              )}
              stage={
                generationMode === 'merged'
                  ? 'CeVIO AI で音声を結合して作成中...'
                  : 'CeVIO AI で音声を作成中...'
              }
              detail={`${generationProgress.current} / ${generationProgress.total} 行`}
            />
          )}

          {/* Live Streaming Status Panel */}
          {(isStreaming || streamError || streamLogs.length > 0) && (
            <div className="pt-3 border-t border-[#F3F4F6] space-y-2.5">
              <div
                className={`rounded-lg border p-3.5 space-y-3 ${
                  isStreaming
                    ? 'bg-[#FEF2F2]/70 border-[#FECACA]'
                    : 'bg-[#F8F9FA] border-[#E5E7EB]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
                    {isStreaming ? (
                      <span className="inline-flex items-center gap-1.5 font-semibold text-[#DC2626]">
                        <span
                          className="w-2 h-2 rounded-full bg-[#DC2626] animate-pulse"
                          aria-hidden="true"
                        />
                        <span>配信中</span>
                      </span>
                    ) : (
                      <span className="font-semibold text-[#374151]">
                        配信ログ
                      </span>
                    )}
                    <span className="text-[#9CA3AF]" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-[#374151] whitespace-nowrap">
                      方式:{' '}
                      {voiceInputMethod === 'win-h'
                        ? 'Win + H (OS標準)'
                        : voiceInputMethod === 'win-speech'
                          ? 'Windows 標準認識 (背景対応)'
                          : 'Web Speech API'}
                    </span>
                    <span className="text-[#9CA3AF]" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-[#374151] truncate">
                      話者: {selectedSpeaker?.name ?? '未選択'}（{resolvedStyleLabel}）
                    </span>
                    <span className="text-[#9CA3AF]" aria-hidden="true">
                      ·
                    </span>
                    <span className="text-[#374151] truncate max-w-[260px]">
                      外部出力: {selectedOutputDeviceLabel}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#4B5563]">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={streamAutoSaveWav}
                        onChange={(e) =>
                          setStreamAutoSaveWav(e.target.checked)
                        }
                        className="accent-[#0F8A5F] rounded"
                      />
                      <span>WAVを自動保存</span>
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap">
                      <input
                        type="checkbox"
                        checked={streamAppendToTextBox}
                        onChange={(e) =>
                          setStreamAppendToTextBox(e.target.checked)
                        }
                        className="accent-[#0F8A5F] rounded"
                      />
                      <span>テキスト欄にも追記</span>
                    </label>
                    {voiceInputMethod !== 'win-h' && (
                      <label
                        className="inline-flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap"
                        title="スピーカー出力がマイクに回り込む場合はオンにしてください（仮想オーディオケーブルやヘッドホン利用時はオフ推奨）"
                      >
                        <input
                          type="checkbox"
                          checked={streamPauseMicOnPlay}
                          onChange={(e) =>
                            setStreamPauseMicOnPlay(e.target.checked)
                          }
                          className="accent-[#0F8A5F] rounded"
                        />
                        <span>再生中はマイク一時停止</span>
                      </label>
                    )}
                    {streamLogs.some((item) => Boolean(item.wavBlob)) && (
                      <button
                        type="button"
                        onClick={() => void handleSaveMergedStreamWav()}
                        disabled={isExportingMergedStreamWav}
                        className="inline-flex items-center gap-1 text-[#0F8A5F] hover:underline disabled:opacity-50 whitespace-nowrap"
                      >
                        <Download className="w-3 h-3" aria-hidden="true" />
                        <span>
                          {isExportingMergedStreamWav
                            ? '結合中...'
                            : 'まとめてWAV保存'}
                        </span>
                      </button>
                    )}
                    {isStreaming &&
                      streamLogs.some((item) => item.status === 'queued') && (
                        <button
                          type="button"
                          onClick={handleClearStreamQueue}
                          className="text-[#DC2626] hover:underline whitespace-nowrap"
                        >
                          待機キューをクリア
                        </button>
                      )}
                    {!isStreaming && streamLogs.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          stopStreamLogPreview();
                          setStreamLogs([]);
                          setStreamError(null);
                        }}
                        className="text-[#6B7280] hover:text-[#111827] whitespace-nowrap"
                      >
                        ログをクリア
                      </button>
                    )}
                  </div>
                </div>

                {isStreaming && voiceInputMethod === 'win-h' && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        {isWinHInputFocused ? (
                          <span className="inline-flex items-center gap-1.5 text-[#065F46] font-medium">
                            <span
                              className="w-2 h-2 rounded-full bg-[#16A34A]"
                              aria-hidden="true"
                            />
                            <span>フォーカス中（Win + H 受付可）</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-2 text-[#B45309] font-medium">
                            <span
                              className="w-2 h-2 rounded-full bg-[#D97706]"
                              aria-hidden="true"
                            />
                            <span>フォーカス外れ（Win + H を受け付けるには下の欄をクリック）</span>
                            <button
                              type="button"
                              onClick={() => winHStreamInputRef.current?.focus()}
                              className="px-2 py-0.5 text-[11px] bg-white border border-[#F59E0B] text-[#B45309] rounded hover:bg-[#FFFBEB] transition-colors whitespace-nowrap"
                            >
                              フォーカスを戻す
                            </button>
                          </span>
                        )}
                      </div>
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-[#4B5563] whitespace-nowrap">
                        <span>無入力確定:</span>
                        <select
                          value={winHPauseMs}
                          onChange={(e) => setWinHPauseMs(Number(e.target.value))}
                          className="h-6 px-1.5 text-[11px] bg-white border border-[#D1D5DB] rounded text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                        >
                          <option value={500}>0.5秒</option>
                          <option value={800}>0.8秒 (推奨)</option>
                          <option value={1200}>1.2秒</option>
                          <option value={1500}>1.5秒</option>
                        </select>
                      </label>
                    </div>
                    <div className="flex items-stretch gap-2">
                      <textarea
                        ref={winHStreamInputRef}
                        value={winHStreamBuffer}
                        onChange={handleWinHStreamChange}
                        onCompositionStart={handleWinHCompositionStart}
                        onCompositionEnd={handleWinHCompositionEnd}
                        onKeyDown={handleWinHKeyDown}
                        onFocus={() => setIsWinHInputFocused(true)}
                        onBlur={() => setIsWinHInputFocused(false)}
                        rows={2}
                        placeholder="この欄にフォーカスした状態で [Win] + [H] を押して話してください。句読点（。！？）または無入力で自動合成 → 外部出力へ送出します（Enter で即時送信）。"
                        className={`flex-1 px-3 py-2 text-sm bg-white border rounded-md text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none resize-none transition-colors ${
                          isWinHInputFocused
                            ? 'border-[#0F8A5F] ring-1 ring-[#0F8A5F]/20'
                            : 'border-[#F59E0B]'
                        }`}
                      />
                      <button
                        type="button"
                        onClick={() => flushWinHBuffer(true)}
                        disabled={!winHStreamBuffer.trim()}
                        title="入力中のテキストを今すぐ CeVIO AI へ送信"
                        className="inline-flex items-center justify-center gap-1.5 px-3 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4C] disabled:bg-[#D1D5DB] disabled:cursor-not-allowed rounded-md transition-colors whitespace-nowrap shrink-0"
                      >
                        <Send className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>今すぐ送信</span>
                      </button>
                    </div>
                  </div>
                )}

                {isStreaming && voiceInputMethod !== 'win-h' && (
                  <div className="px-3 py-2 bg-white border border-[#FECACA] rounded-md text-xs flex items-center gap-2 min-w-0">
                    <Mic
                      className="w-3.5 h-3.5 text-[#DC2626] shrink-0"
                      aria-hidden="true"
                    />
                    <span className="text-[#6B7280] shrink-0">
                      {voiceInputMethod === 'win-speech'
                        ? 'バックグラウンド認識中:'
                        : '認識中:'}
                    </span>
                    <span className="text-[#111827] truncate">
                      {streamInterimText ||
                        (voiceInputMethod === 'win-speech'
                          ? `別アプリ操作中でも自動で CeVIO AI 合成 → 外部出力へ送出します${winSpeechRecognizerName ? ` (${winSpeechRecognizerName})` : ''}...`
                          : 'マイクに向かって話すと自動で CeVIO AI 合成 → 外部出力へ送出します...')}
                    </span>
                  </div>
                )}

                {streamError && (
                  <p
                    role="alert"
                    className="text-xs text-[#DC2626] flex items-center gap-1.5"
                  >
                    <AlertCircle
                      className="w-3.5 h-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{streamError}</span>
                  </p>
                )}

                {streamLogs.length > 0 && (
                  <div className="max-h-36 overflow-y-auto divide-y divide-[#F3F4F6] bg-white border border-[#E5E7EB] rounded-md text-xs">
                    {streamLogs.map((item) => (
                      <div
                        key={item.id}
                        className="px-3 py-1.5 flex items-center justify-between gap-3"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-[11px] tabular-nums text-[#9CA3AF] shrink-0">
                            {item.createdAt}
                          </span>
                          <span
                            className="text-[#111827] truncate"
                            title={item.text}
                          >
                            {item.text}
                          </span>
                          {item.errorMessage && (
                            <span className="text-[11px] text-[#DC2626] truncate">
                              ({item.errorMessage})
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 shrink-0 text-[11px] font-medium whitespace-nowrap">
                          {item.savedWav && (
                            <span className="text-[10px] font-medium text-[#0F8A5F] bg-[#ECFDF5] border border-[#A7F3D0] px-1.5 py-0.5 rounded">
                              WAV保存済
                            </span>
                          )}
                          {item.wavBlob && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleTogglePlayStreamLogWav(item)}
                                title={
                                  playingStreamLogId === item.id
                                    ? '再生を停止'
                                    : 'この発話の音声を再生'
                                }
                                className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] border rounded transition-colors ${
                                  playingStreamLogId === item.id
                                    ? 'text-white bg-[#0F8A5F] border-[#0F8A5F] hover:bg-[#0B6E4B]'
                                    : 'text-[#374151] bg-white border-[#D1D5DB] hover:bg-[#F9FAFB]'
                                }`}
                              >
                                {playingStreamLogId === item.id ? (
                                  <>
                                    <Square
                                      className="w-2.5 h-2.5 fill-current"
                                      aria-hidden="true"
                                    />
                                    <span>停止</span>
                                  </>
                                ) : (
                                  <>
                                    <Play
                                      className="w-2.5 h-2.5 fill-current"
                                      aria-hidden="true"
                                    />
                                    <span>再生</span>
                                  </>
                                )}
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSaveStreamLogWav(item)}
                                title="この発話の WAV ファイルを保存"
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] text-[#374151] bg-white border border-[#D1D5DB] rounded hover:bg-[#F9FAFB] transition-colors"
                              >
                                <Download className="w-3 h-3" aria-hidden="true" />
                                <span>WAV</span>
                              </button>
                            </>
                          )}
                          {item.status === 'queued' && (
                            <span className="text-[#6B7280]">待機中</span>
                          )}
                          {item.status === 'synthesizing' && (
                            <span className="inline-flex items-center gap-1 text-[#0F8A5F]">
                              <Loader2
                                className="w-3 h-3 animate-spin"
                                aria-hidden="true"
                              />
                              <span>CeVIO合成中</span>
                            </span>
                          )}
                          {item.status === 'playing' && (
                            <span className="inline-flex items-center gap-1 text-[#DC2626]">
                              <Volume2 className="w-3 h-3" aria-hidden="true" />
                              <span>外部出力中</span>
                            </span>
                          )}
                          {item.status === 'done' && (
                            <span className="text-[#16A34A]">出力完了</span>
                          )}
                          {item.status === 'error' && (
                            <span className="text-[#DC2626]">エラー</span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Primary Action Bar */}
          <div className="pt-4 border-t border-[#E5E7EB] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="text-xs text-[#6B7280] space-y-0.5">
              <div>保存先: ローカルのダウンロードフォルダ（自動ダウンロード）</div>
              <div className="font-mono text-[11px] text-[#6B7280]">
                連携 API: CeVIO.Talk.RemoteService2.Talker2V40 (OutputWaveToFile)
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              {isGenerating && (
                <button
                  type="button"
                  onClick={handleCancelGeneration}
                  className="px-4 py-2.5 text-sm font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap"
                >
                  中止
                </button>
              )}

              {isStreaming ? (
                <button
                  type="button"
                  onClick={() => void handleToggleStreaming()}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-white bg-[#DC2626] hover:bg-[#B91C1C] rounded-lg transition-colors whitespace-nowrap min-w-[120px]"
                >
                  <span
                    className="w-2 h-2 rounded-full bg-white animate-pulse"
                    aria-hidden="true"
                  />
                  <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                  <span>配信停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleToggleStreaming()}
                  disabled={!canStartStream || isStartingWinSpeech}
                  title={
                    canStartStream
                      ? '選択中の音声入力方式で文字起こしし、CeVIO AI で合成した音声を外部出力デバイスへ送出します'
                      : 'CeVIO AI へ接続すると配信を開始できます'
                  }
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#DC2626] bg-white border border-[#DC2626] hover:bg-[#FEF2F2] disabled:text-[#9CA3AF] disabled:border-[#D1D5DB] disabled:bg-[#F9FAFB] disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap min-w-[112px]"
                >
                  {isStartingWinSpeech ? (
                    <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Radio className="w-4 h-4" aria-hidden="true" />
                  )}
                  <span>{isStartingWinSpeech ? '起動中...' : '配信'}</span>
                </button>
              )}

              {isTesting ? (
                <button
                  type="button"
                  onClick={handleStopTest}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#111827] bg-white border border-[#D1D5DB] hover:bg-[#F3F4F6] rounded-lg transition-colors whitespace-nowrap"
                >
                  <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                  <span>テスト停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleTestPlay()}
                  disabled={!canSynthesize}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#0B6E4B] bg-white border border-[#0F8A5F] hover:bg-[#0F8A5F]/5 disabled:text-[#9CA3AF] disabled:border-[#D1D5DB] disabled:bg-[#F9FAFB] disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap min-w-[112px]"
                >
                  <Volume2 className="w-4 h-4" aria-hidden="true" />
                  <span>テスト</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => void handleSynthesizeMerged()}
                disabled={!canSynthesize}
                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#111827] bg-white border border-[#D1D5DB] hover:bg-[#F9FAFB] hover:border-[#9CA3AF] disabled:text-[#9CA3AF] disabled:bg-[#F9FAFB] disabled:border-[#E5E7EB] disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap min-w-[140px]"
              >
                {isGenerating && generationMode === 'merged' ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Layers className="w-4 h-4 text-[#4B5563]" aria-hidden="true" />
                )}
                <span>
                  {isGenerating &&
                  generationMode === 'merged' &&
                  generationProgress
                    ? `結合中 (${generationProgress.current}/${generationProgress.total})`
                    : 'まとめて作成'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => void handleSynthesize()}
                disabled={!canSynthesize}
                className="inline-flex items-center justify-center gap-2 px-6 py-2.5 text-sm font-semibold text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:bg-[#9CA3AF] disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap min-w-[140px]"
              >
                {isGenerating && generationMode === 'single' && (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                )}
                <span>
                  {isGenerating &&
                  generationMode === 'single' &&
                  generationProgress
                    ? `作成中 (${generationProgress.current}/${generationProgress.total})`
                    : '音声作成'}
                </span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Generated Audio History */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex items-center justify-between gap-4">
          <div className="flex items-baseline gap-3">
            <h2 className="text-base font-semibold text-[#111827]">
              生成キュー・保存履歴（CeVIO AI）
            </h2>
            <span className="text-xs font-mono tabular-nums text-[#6B7280]">
              {jobs.length}件
            </span>
          </div>
          {jobs.length > 0 && !isGenerating && (
            <button
              type="button"
              onClick={handleClearHistory}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#6B7280] hover:text-[#DC2626] transition-colors whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>履歴をクリア</span>
            </button>
          )}
        </div>

        {jobs.length === 0 ? (
          <div className="px-6 py-12 text-center space-y-1.5">
            <p className="text-sm font-medium text-[#374151]">
              まだ音声は作成されていません
            </p>
            <p className="text-xs text-[#6B7280]">
              上のテキストボックスに文章を入力し、「音声作成」または「まとめて作成」を押すと CeVIO AI で合成・保存されます。
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E5E7EB] bg-[#F8F9FA] text-xs font-medium text-[#6B7280]">
                  <th className="py-2.5 pl-6 pr-3 w-14">行</th>
                  <th className="py-2.5 px-3">テキスト</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">話者・スタイル</th>
                  <th className="py-2.5 px-3 whitespace-nowrap">状態</th>
                  <th className="py-2.5 px-3">保存ファイル名</th>
                  <th className="py-2.5 pl-3 pr-6 text-right whitespace-nowrap">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F3F4F6] text-sm">
                {jobs.map((job) => {
                  const isPlaying = playingJobId === job.id;
                  return (
                    <tr
                      key={job.id}
                      className="hover:bg-[#F9FAFB] transition-colors align-middle"
                    >
                      <td className="py-3 pl-6 pr-3 font-mono text-xs tabular-nums text-[#6B7280] whitespace-nowrap">
                        {job.isMerged
                          ? `全${job.mergedLineCount ?? 1}行`
                          : String(job.lineNumber).padStart(2, '0')}
                      </td>
                      <td className="py-3 px-3 max-w-[260px]">
                        <p className="text-[#111827] truncate" title={job.text}>
                          {job.text}
                        </p>
                        {job.errorMessage && (
                          <p className="text-xs text-[#DC2626] mt-0.5">
                            {job.errorMessage}
                          </p>
                        )}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-xs text-[#4B5563]">
                        <span className="text-[#0B6E4B] font-medium tabular-nums">
                          {job.isMerged ? 'まとめ' : '話者1'}
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span className="text-[#111827] font-medium">
                          {job.speakerName}
                        </span>
                        <span aria-hidden="true"> / </span>
                        <span>{job.styleName}</span>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-xs">
                        <ExternalJobStatusLabel status={job.status} />
                      </td>
                      <td className="py-3 px-3 max-w-[280px]">
                        {job.filename ? (
                          <div className="space-y-0.5">
                            <span
                              className="block font-mono text-xs text-[#374151] truncate"
                              title={job.filename}
                            >
                              {job.filename}
                            </span>
                            {typeof job.durationSec === 'number' &&
                              Number.isFinite(job.durationSec) && (
                                <span className="block font-mono text-[11px] tabular-nums text-[#6B7280]">
                                  再生時間 {formatCompactDuration(job.durationSec)}
                                  {job.srtFilename ? ' · SRT生成済み' : ''}
                                </span>
                              )}
                          </div>
                        ) : (
                          <span className="text-xs text-[#9CA3AF]">—</span>
                        )}
                      </td>
                      <td className="py-3 pl-3 pr-6 text-right whitespace-nowrap">
                        {job.status === 'completed' && job.audioUrl ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleTogglePlay(job)}
                              aria-label={isPlaying ? '再生を停止' : '音声を再生'}
                              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                                isPlaying
                                  ? 'bg-[#0F8A5F] text-white border-[#0F8A5F]'
                                  : 'bg-white text-[#374151] border-[#D1D5DB] hover:bg-[#F3F4F6]'
                              }`}
                            >
                              {isPlaying ? (
                                <>
                                  <Square className="w-3 h-3 fill-current" aria-hidden="true" />
                                  <span>停止</span>
                                </>
                              ) : (
                                <>
                                  <Play className="w-3 h-3 fill-current" aria-hidden="true" />
                                  <span>再生</span>
                                </>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDownloadAgain(job)}
                              aria-label="音声を再ダウンロード"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F3F4F6] transition-colors whitespace-nowrap"
                            >
                              <Download className="w-3 h-3" aria-hidden="true" />
                              <span>再保存</span>
                            </button>
                            {job.srtUrl && job.srtFilename && (
                              <button
                                type="button"
                                onClick={() => handleDownloadSrt(job)}
                                aria-label="SRT字幕ファイルをダウンロード"
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-md transition-colors whitespace-nowrap"
                              >
                                <FileText className="w-3 h-3" aria-hidden="true" />
                                <span>SRT保存</span>
                              </button>
                            )}
                            {job.srtContent && job.srtFilename && onSendToVideo && (
                              <button
                                type="button"
                                onClick={() => handleSendMergedToVideo(job)}
                                aria-label="音声とSRTを動画作成へ送る"
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#0B6E4B] bg-[#0F8A5F]/10 hover:bg-[#0F8A5F]/15 rounded-md transition-colors whitespace-nowrap"
                              >
                                <Film className="w-3 h-3" aria-hidden="true" />
                                <span>動画作成へ</span>
                              </button>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-[#9CA3AF]">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function ParamSlider({
  id,
  label,
  value,
  min,
  max,
  step,
  display,
  nativeDefaultLabel,
  nativeDefault,
  configDefault,
  helperNote,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  nativeDefaultLabel?: string;
  nativeDefault?: number;
  configDefault?: number;
  helperNote?: string;
  disabled: boolean;
  onChange: (val: number) => void;
}) {
  const hasConfigOverride =
    typeof configDefault === 'number' &&
    typeof nativeDefault === 'number' &&
    configDefault !== nativeDefault;

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <label htmlFor={id} className="text-[#374151] font-medium">
          {label}
        </label>
        <span className="font-mono tabular-nums font-semibold text-[#111827]">
          {display}
        </span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        disabled={disabled}
        className="w-full accent-[#0F8A5F] cursor-pointer"
      />
      {(nativeDefaultLabel || hasConfigOverride || helperNote) && (
        <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B7280]">
          <span>{nativeDefaultLabel}</span>
          {hasConfigOverride ? (
            <span className="text-[#0B6E4B]">設定値: {configDefault}</span>
          ) : helperNote ? (
            <span className="font-sans text-[#9CA3AF]">{helperNote}</span>
          ) : null}
        </div>
      )}
    </div>
  );
}

function formatCompactDuration(seconds: number): string {
  const clamped = Math.max(0, seconds);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  const sStr = s.toFixed(1).padStart(4, '0');
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sStr}`;
  }
  return `${String(m).padStart(2, '0')}:${sStr}`;
}

function ExternalJobStatusLabel({ status }: { status: JobStatus }) {
  switch (status) {
    case 'queued':
      return (
        <span className="inline-flex items-center gap-1.5 text-[#6B7280]">
          <Clock className="w-3.5 h-3.5" aria-hidden="true" />
          <span>待機中</span>
        </span>
      );
    case 'querying':
    case 'synthesizing':
      return (
        <span className="inline-flex items-center gap-1.5 text-[#0F8A5F]">
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          <span>音声合成中</span>
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex items-center gap-1.5 text-[#16A34A] font-medium">
          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
          <span>保存完了</span>
        </span>
      );
    case 'cancelled':
      return (
        <span className="inline-flex items-center gap-1.5 text-[#D97706]">
          <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
          <span>中止</span>
        </span>
      );
    case 'error':
      return (
        <span className="inline-flex items-center gap-1.5 text-[#DC2626] font-medium">
          <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
          <span>エラー</span>
        </span>
      );
  }
}

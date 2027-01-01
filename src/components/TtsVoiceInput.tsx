import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import {
  AlertCircle,
  Download,
  Keyboard,
  Loader2,
  Mic,
  MicOff,
  Play,
  Radio,
  RefreshCw,
  Send,
  Square,
  Volume2,
} from 'lucide-react';
import type { FilenameSeparator } from '../types/voicevox';
import {
  buildAudioFilename,
  mergeWavBlobs,
  triggerBrowserDownload,
} from '../services/voicevoxApi';
import {
  DEFAULT_CEVIO_BRIDGE_URL,
  fetchExternalTtsCapabilities,
  pollWindowsSpeechRecognition,
  startWindowsSpeechRecognition,
  stopWindowsSpeechRecognition,
  type ExternalTtsConnectionConfig,
} from '../services/externalTtsApi';

export type TtsVoiceInputMethod = 'win-h' | 'win-speech' | 'web-speech';

type StreamUtteranceStatus =
  | 'queued'
  | 'synthesizing'
  | 'playing'
  | 'done'
  | 'error';

export interface StreamUtteranceItem {
  id: string;
  text: string;
  status: StreamUtteranceStatus;
  errorMessage?: string;
  createdAt: string;
  wavBlob?: Blob;
  wavFilename?: string;
  savedWav?: boolean;
}

interface AudioOutputDeviceOption {
  deviceId: string;
  label: string;
}

const VOICE_METHOD_STORAGE_KEY = 'vv-studio-cevio-voice-method';
const OUTPUT_DEVICE_STORAGE_KEY = 'vv-studio-cevio-output-device-id';
const STREAM_AUTOSAVE_WAV_STORAGE_KEY = 'vv-studio-cevio-stream-autosave-wav';
const WIN_H_SENTENCE_END_REGEX = /[。！？!?\n]/;

interface BrowserSpeechRecognitionAlternative {
  transcript: string;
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
}

interface BrowserSpeechRecognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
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

function isSetSinkIdSupported(): boolean {
  return (
    typeof HTMLMediaElement !== 'undefined' &&
    'setSinkId' in HTMLMediaElement.prototype
  );
}

function parseStoredVoiceMethod(): TtsVoiceInputMethod {
  if (typeof window === 'undefined') return 'win-h';
  try {
    const raw = window.localStorage.getItem(VOICE_METHOD_STORAGE_KEY);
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

function appendVoiceSegment(
  base: string,
  segment: string,
  useNewline: boolean
): string {
  const trimmed = segment.trim();
  if (!trimmed) return base;
  if (!base) return trimmed;
  if (useNewline) {
    return base.endsWith('\n') ? `${base}${trimmed}` : `${base}\n${trimmed}`;
  }
  return `${base}${trimmed}`;
}

function formatTimeHHMMSS(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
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
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  const half = Math.floor(numSamples / 2);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const freq = i < half ? 523.25 : 659.25;
    const localPos = i < half ? i / half : (i - half) / (numSamples - half);
    const env = Math.sin(Math.PI * localPos);
    const sample = Math.sin(2 * Math.PI * freq * t) * env * 0.22;
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 32767, true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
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

export interface UseTtsVoiceAndStreamOptions {
  engineLabel: string;
  textInput: string;
  onTextChange: (nextText: string) => void;
  onVoiceTextApplied?: () => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  disabled?: boolean;
  canStartStream: boolean;
  speakerLabel: string;
  speakerFilenameLabel: string;
  filenameSeparator: FilenameSeparator;
  synthesizeSpeech: (text: string, signal?: AbortSignal) => Promise<Blob>;
  onBeforeStartStream?: () => void;
}

export interface UseTtsVoiceAndStreamResult {
  engineLabel: string;
  voiceInputMethod: TtsVoiceInputMethod;
  setVoiceInputMethod: (method: TtsVoiceInputMethod) => void;
  isVoiceInputActive: boolean;
  isWinHReady: boolean;
  setIsWinHReady: (ready: boolean) => void;
  isStartingWinSpeech: boolean;
  voiceInputError: string | null;
  voiceNewlinePerUtterance: boolean;
  setVoiceNewlinePerUtterance: (next: boolean) => void;
  winSpeechRecognizerName: string;
  isWebSpeechSupported: boolean;
  toggleVoiceInput: () => Promise<void>;
  stopVoiceInput: () => void;
  syncManualText: (nextText: string) => void;

  // External audio output
  supportsSinkId: boolean;
  audioOutputDevices: AudioOutputDeviceOption[];
  hasNamedOutputDevices: boolean;
  isRefreshingOutputDevices: boolean;
  outputDeviceError: string | null;
  isTestingOutputDevice: boolean;
  selectedOutputDeviceId: string;
  setSelectedOutputDeviceId: (id: string) => void;
  selectedOutputDeviceLabel: string;
  refreshAudioOutputDevices: (requestMicPermission?: boolean) => Promise<boolean>;
  testOutputDevice: () => Promise<void>;

  // Live streaming
  canStartStream: boolean;
  isStreaming: boolean;
  streamError: string | null;
  setStreamError: (err: string | null) => void;
  streamInterimText: string;
  streamLogs: StreamUtteranceItem[];
  clearStreamLogs: () => void;
  streamPauseMicOnPlay: boolean;
  setStreamPauseMicOnPlay: (next: boolean) => void;
  streamAppendToTextBox: boolean;
  setStreamAppendToTextBox: (next: boolean) => void;
  streamAutoSaveWav: boolean;
  setStreamAutoSaveWav: (next: boolean) => void;
  isExportingMergedStreamWav: boolean;
  speakerLabel: string;
  toggleStreaming: () => Promise<void>;
  stopStreaming: () => void;
  clearStreamQueue: () => void;
  saveStreamLogWav: (item: StreamUtteranceItem) => void;
  saveMergedStreamWav: () => Promise<void>;
  playingStreamLogId: string | null;
  togglePlayStreamLogWav: (item: StreamUtteranceItem) => void;

  // Win + H stream capture
  winHStreamBuffer: string;
  winHStreamInputRef: RefObject<HTMLTextAreaElement | null>;
  isWinHInputFocused: boolean;
  setIsWinHInputFocused: (focused: boolean) => void;
  winHPauseMs: number;
  setWinHPauseMs: (ms: number) => void;
  handleWinHStreamChange: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  handleWinHCompositionStart: () => void;
  handleWinHCompositionEnd: (e: CompositionEvent<HTMLTextAreaElement>) => void;
  handleWinHKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  flushWinHBufferNow: () => void;
}

export function useTtsVoiceAndStream({
  engineLabel,
  textInput,
  onTextChange,
  onVoiceTextApplied,
  textareaRef,
  disabled = false,
  canStartStream,
  speakerLabel,
  speakerFilenameLabel,
  filenameSeparator,
  synthesizeSpeech,
  onBeforeStartStream,
}: UseTtsVoiceAndStreamOptions): UseTtsVoiceAndStreamResult {
  const [voiceInputMethod, setVoiceInputMethodState] =
    useState<TtsVoiceInputMethod>(() => parseStoredVoiceMethod());
  const voiceInputMethodRef = useRef<TtsVoiceInputMethod>(voiceInputMethod);

  const [isVoiceInputActive, setIsVoiceInputActive] = useState<boolean>(false);
  const [isWinHReady, setIsWinHReady] = useState<boolean>(false);
  const [isStartingWinSpeech, setIsStartingWinSpeech] =
    useState<boolean>(false);
  const [voiceInputError, setVoiceInputError] = useState<string | null>(null);
  const [voiceNewlinePerUtterance, setVoiceNewlinePerUtterance] =
    useState<boolean>(true);
  const [winSpeechRecognizerName, setWinSpeechRecognizerName] =
    useState<string>('');

  const isWebSpeechSupported = useMemo(
    () => getSpeechRecognitionConstructor() !== null,
    []
  );

  // External audio output states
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
          window.localStorage.getItem(OUTPUT_DEVICE_STORAGE_KEY) || 'default'
        );
      } catch {
        return 'default';
      }
    }
  );

  // Live streaming states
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
        window.localStorage.getItem(STREAM_AUTOSAVE_WAV_STORAGE_KEY) === 'true'
      );
    } catch {
      return false;
    }
  });
  const [isExportingMergedStreamWav, setIsExportingMergedStreamWav] =
    useState<boolean>(false);

  // Win + H stream capture states
  const [winHStreamBuffer, setWinHStreamBuffer] = useState<string>('');
  const winHStreamBufferRef = useRef<string>('');
  const winHStreamInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [isWinHInputFocused, setIsWinHInputFocused] = useState<boolean>(false);
  const [winHPauseMs, setWinHPauseMs] = useState<number>(800);
  const winHPauseMsRef = useRef<number>(800);
  const isWinHComposingRef = useRef<boolean>(false);
  const winHFlushTimerRef = useRef<number | null>(null);

  const winSpeechConfigRef = useRef<ExternalTtsConnectionConfig>({
    mode: 'bridge',
    bridgeUrl: DEFAULT_CEVIO_BRIDGE_URL,
  });

  const onTextChangeRef = useRef(onTextChange);
  const onVoiceTextAppliedRef = useRef(onVoiceTextApplied);
  const synthesizeSpeechRef = useRef(synthesizeSpeech);
  const onBeforeStartStreamRef = useRef(onBeforeStartStream);
  const speakerFilenameLabelRef = useRef(speakerFilenameLabel);
  const filenameSeparatorRef = useRef(filenameSeparator);

  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const shouldContinueVoiceRef = useRef<boolean>(false);
  const voiceConfirmedTextRef = useRef<string>(textInput);
  const latestTextInputRef = useRef<string>(textInput);
  const voiceNewlineRef = useRef<boolean>(voiceNewlinePerUtterance);
  const voiceRestartTimerRef = useRef<number | null>(null);
  const winSpeechVoiceAbortRef = useRef<AbortController | null>(null);
  const winSpeechStreamAbortRef = useRef<AbortController | null>(null);
  const winSpeechActiveSessionRef = useRef<'none' | 'voice' | 'stream'>('none');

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
  const selectedOutputDeviceIdRef = useRef<string>(selectedOutputDeviceId);
  const streamPauseMicOnPlayRef = useRef<boolean>(streamPauseMicOnPlay);
  const streamAppendToTextBoxRef = useRef<boolean>(streamAppendToTextBox);
  const streamAutoSaveWavRef = useRef<boolean>(streamAutoSaveWav);

  useEffect(() => {
    onTextChangeRef.current = onTextChange;
  }, [onTextChange]);

  useEffect(() => {
    onVoiceTextAppliedRef.current = onVoiceTextApplied;
  }, [onVoiceTextApplied]);

  useEffect(() => {
    synthesizeSpeechRef.current = synthesizeSpeech;
  }, [synthesizeSpeech]);

  useEffect(() => {
    onBeforeStartStreamRef.current = onBeforeStartStream;
  }, [onBeforeStartStream]);

  useEffect(() => {
    speakerFilenameLabelRef.current = speakerFilenameLabel;
  }, [speakerFilenameLabel]);

  useEffect(() => {
    filenameSeparatorRef.current = filenameSeparator;
  }, [filenameSeparator]);

  useEffect(() => {
    latestTextInputRef.current = textInput;
    if (!shouldContinueVoiceRef.current) {
      voiceConfirmedTextRef.current = textInput;
    }
  }, [textInput]);

  useEffect(() => {
    voiceNewlineRef.current = voiceNewlinePerUtterance;
  }, [voiceNewlinePerUtterance]);

  useEffect(() => {
    winHPauseMsRef.current = winHPauseMs;
  }, [winHPauseMs]);

  useEffect(() => {
    selectedOutputDeviceIdRef.current = selectedOutputDeviceId;
    try {
      window.localStorage.setItem(
        OUTPUT_DEVICE_STORAGE_KEY,
        selectedOutputDeviceId
      );
    } catch {
      // Ignore storage errors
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
        STREAM_AUTOSAVE_WAV_STORAGE_KEY,
        streamAutoSaveWav ? 'true' : 'false'
      );
    } catch {
      // Ignore storage errors
    }
  }, [streamAutoSaveWav]);

  useEffect(() => {
    const controller = new AbortController();
    fetchExternalTtsCapabilities(controller.signal)
      .then((caps) => {
        if (controller.signal.aborted) return;
        winSpeechConfigRef.current = {
          mode: caps.isWindows ? 'local-win32' : 'bridge',
          bridgeUrl: caps.defaultCevioBridgeUrl || DEFAULT_CEVIO_BRIDGE_URL,
        };
      })
      .catch(() => {
        // Fallback to local bridge URL
      });
    return () => controller.abort();
  }, []);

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

        const options: AudioOutputDeviceOption[] = [];
        const seen = new Set<string>();
        let unnamedIndex = 1;

        for (const dev of outputs) {
          const id = dev.deviceId || 'default';
          if (seen.has(id)) continue;
          seen.add(id);
          const rawLabel = dev.label.trim();
          const label =
            rawLabel ||
            (id === 'default'
              ? 'システム既定の出力デバイス'
              : id === 'communications'
                ? '既定の通信デバイス'
                : `オーディオ出力デバイス ${unnamedIndex++}`);
          options.push({ deviceId: id, label });
        }

        if (options.length === 0) {
          options.push({
            deviceId: 'default',
            label: 'システム既定の出力デバイス',
          });
        }

        setAudioOutputDevices(options);
        setSelectedOutputDeviceId((prev) =>
          options.some((o) => o.deviceId === prev) ? prev : options[0].deviceId
        );
        return true;
      } catch (err) {
        if (requestMicPermission) {
          setOutputDeviceError(
            err instanceof Error && err.name === 'NotAllowedError'
              ? 'マイク権限が拒否されたため出力デバイス名を取得できませんでした。ブラウザの権限設定からマイクを許可して再試行してください。'
              : 'オーディオ出力デバイス一覧の取得に失敗しました。'
          );
        }
        return false;
      } finally {
        setIsRefreshingOutputDevices(false);
      }
    },
    []
  );

  useEffect(() => {
    void refreshAudioOutputDevices(false);
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.addEventListener
    ) {
      return;
    }
    const handleDeviceChange = () => {
      void refreshAudioOutputDevices(false);
    };
    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
    return () => {
      navigator.mediaDevices.removeEventListener(
        'devicechange',
        handleDeviceChange
      );
    };
  }, [refreshAudioOutputDevices]);

  const testOutputDevice = useCallback(async () => {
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
          reject(
            new Error('選択した出力デバイスでテスト音を再生できませんでした。')
          );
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

  const setVoiceInputMethod = useCallback((method: TtsVoiceInputMethod) => {
    voiceInputMethodRef.current = method;
    setVoiceInputMethodState(method);
    try {
      window.localStorage.setItem(VOICE_METHOD_STORAGE_KEY, method);
    } catch {
      // Ignore storage errors
    }
    if (method !== 'win-h') {
      setIsWinHReady(false);
    }
    setVoiceInputError(null);
    setStreamError(null);
  }, []);

  const syncManualText = useCallback((nextText: string) => {
    latestTextInputRef.current = nextText;
    voiceConfirmedTextRef.current = nextText;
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
          // Ignore stop/abort errors
        }
      }
    }

    if (winSpeechVoiceAbortRef.current) {
      winSpeechVoiceAbortRef.current.abort();
      winSpeechVoiceAbortRef.current = null;
    }
    if (winSpeechActiveSessionRef.current === 'voice') {
      winSpeechActiveSessionRef.current = 'none';
      void stopWindowsSpeechRecognition(winSpeechConfigRef.current);
    }

    setIsStartingWinSpeech(false);
    setIsWinHReady(false);
    setIsVoiceInputActive(false);
  }, []);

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

  const downloadStreamWavBlob = useCallback((blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload(url, filename);
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }, []);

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

  const togglePlayStreamLogWav = useCallback(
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

  const saveStreamLogWav = useCallback(
    (item: StreamUtteranceItem) => {
      if (!item.wavBlob) return;
      const filename =
        item.wavFilename ||
        buildAudioFilename(
          item.text,
          speakerFilenameLabelRef.current || engineLabel,
          new Date(),
          filenameSeparatorRef.current,
          'wav'
        );
      downloadStreamWavBlob(item.wavBlob, filename);
      updateStreamLogItem(item.id, { savedWav: true, wavFilename: filename });
    },
    [downloadStreamWavBlob, engineLabel, updateStreamLogItem]
  );

  const saveMergedStreamWav = useCallback(async () => {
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
      const filename = buildAudioFilename(
        `配信まとめ_${readyItems.length}件`,
        speakerFilenameLabelRef.current || engineLabel,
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
  }, [downloadStreamWavBlob, engineLabel, streamLogs]);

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

  const drainStreamSynthQueue = useCallback(async () => {
    if (isSynthWorkerRunningRef.current) return;
    isSynthWorkerRunningRef.current = true;

    try {
      while (isStreamingRef.current && streamSynthQueueRef.current.length > 0) {
        const next = streamSynthQueueRef.current.shift()!;
        const signal = streamAbortRef.current?.signal;
        if (!isStreamingRef.current || signal?.aborted) continue;

        updateStreamLogItem(next.id, { status: 'synthesizing' });

        try {
          const wavBlob = await synthesizeSpeechRef.current(next.text, signal);
          if (!isStreamingRef.current || signal?.aborted) {
            continue;
          }

          // Start audio playback first so WAV auto-download never adds startup latency
          const audioUrl = URL.createObjectURL(wavBlob);
          streamPlayQueueRef.current.push({
            id: next.id,
            text: next.text,
            audioUrl,
          });
          void drainStreamPlayQueue();

          const wavFilename = buildAudioFilename(
            next.text,
            speakerFilenameLabelRef.current || engineLabel,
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
                  : `${engineLabel} での音声合成に失敗しました。`,
            });
          }
        }
      }
    } finally {
      isSynthWorkerRunningRef.current = false;
    }
  }, [
    downloadStreamWavBlob,
    drainStreamPlayQueue,
    engineLabel,
    updateStreamLogItem,
  ]);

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
        onTextChangeRef.current(nextText);
        onVoiceTextAppliedRef.current?.();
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
      void stopWindowsSpeechRecognition(winSpeechConfigRef.current);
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

  useEffect(() => {
    if (disabled) {
      stopVoiceInput();
      stopStreaming();
    }
  }, [disabled, stopStreaming, stopVoiceInput]);

  useEffect(() => {
    return () => {
      stopVoiceInput();
      stopStreaming();
      stopStreamLogPreview();
    };
  }, [stopStreamLogPreview, stopStreaming, stopVoiceInput]);

  const spawnWebSpeechVoiceInput = useCallback(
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
        onTextChangeRef.current(nextDisplay);
        onVoiceTextAppliedRef.current?.();
      };

      recognition.onerror = (event: BrowserSpeechRecognitionErrorEvent) => {
        const code = event.error;
        if (code === 'no-speech') return;
        if (code === 'aborted' && !shouldContinueVoiceRef.current) return;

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
          setVoiceInputError(
            'お使いのブラウザは日本語の音声認識に対応していません。'
          );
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
              spawnWebSpeechVoiceInput(Ctor);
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
        setVoiceInputError(
          '音声入力を開始できませんでした。少し待ってから再度お試しください。'
        );
      }
    },
    []
  );

  const startWinSpeechVoiceLoop = useCallback(
    async (abortController: AbortController) => {
      let cursor = 0;
      let consecutiveErrors = 0;

      while (!abortController.signal.aborted && shouldContinueVoiceRef.current) {
        try {
          const poll = await pollWindowsSpeechRecognition(
            winSpeechConfigRef.current,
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
            onTextChangeRef.current(nextDisplay);
            onVoiceTextAppliedRef.current?.();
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

  const toggleVoiceInput = useCallback(async () => {
    const method = voiceInputMethodRef.current;

    if (method === 'win-h') {
      if (isWinHReady) {
        setIsWinHReady(false);
        return;
      }
      setVoiceInputError(null);
      setIsWinHReady(true);

      const current = latestTextInputRef.current;
      if (current && !current.endsWith('\n') && voiceNewlineRef.current) {
        const nextVal = `${current}\n`;
        latestTextInputRef.current = nextVal;
        voiceConfirmedTextRef.current = nextVal;
        onTextChangeRef.current(nextVal);
      }

      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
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

    if (
      isVoiceInputActive ||
      shouldContinueVoiceRef.current ||
      isStartingWinSpeech
    ) {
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
          winSpeechConfigRef.current,
          { lang: 'ja-JP', endSilenceMs: 700 },
          abortController.signal
        );
        if (abortController.signal.aborted) {
          void stopWindowsSpeechRecognition(winSpeechConfigRef.current);
          return;
        }
        winSpeechActiveSessionRef.current = 'voice';
        setWinSpeechRecognizerName(started.recognizerName);
        voiceConfirmedTextRef.current = latestTextInputRef.current;
        shouldContinueVoiceRef.current = true;
        setIsVoiceInputActive(true);
        void startWinSpeechVoiceLoop(abortController);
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
    spawnWebSpeechVoiceInput(Ctor);
  }, [
    isStartingWinSpeech,
    isVoiceInputActive,
    isWinHReady,
    spawnWebSpeechVoiceInput,
    startWinSpeechVoiceLoop,
    stopVoiceInput,
    textareaRef,
  ]);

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

  const startWinSpeechStreamLoop = useCallback(
    async (abortController: AbortController) => {
      let cursor = 0;
      let consecutiveErrors = 0;

      while (!abortController.signal.aborted && isStreamingRef.current) {
        try {
          const poll = await pollWindowsSpeechRecognition(
            winSpeechConfigRef.current,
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

  const toggleStreaming = useCallback(async () => {
    if (isStreaming || isStreamingRef.current || isStartingWinSpeech) {
      stopStreaming();
      return;
    }

    if (!canStartStream) {
      setStreamError(
        `配信を開始する前に ${engineLabel} へ接続し、話者を選択してください。`
      );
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
      onBeforeStartStreamRef.current?.();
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
      onBeforeStartStreamRef.current?.();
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

    // method === 'win-speech'
    stopVoiceInput();
    onBeforeStartStreamRef.current?.();
    setStreamError(null);
    setStreamInterimText('');
    setIsStartingWinSpeech(true);

    const pollAbort = new AbortController();
    winSpeechStreamAbortRef.current = pollAbort;
    try {
      const started = await startWindowsSpeechRecognition(
        winSpeechConfigRef.current,
        { lang: 'ja-JP', endSilenceMs: 700 },
        pollAbort.signal
      );
      if (pollAbort.signal.aborted) {
        void stopWindowsSpeechRecognition(winSpeechConfigRef.current);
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
    canStartStream,
    engineLabel,
    hasNamedOutputDevices,
    isStartingWinSpeech,
    isStreaming,
    refreshAudioOutputDevices,
    spawnStreamRecognition,
    startWinSpeechStreamLoop,
    stopStreaming,
    stopVoiceInput,
  ]);

  const clearStreamQueue = useCallback(() => {
    streamSynthQueueRef.current = [];
    for (const queued of streamPlayQueueRef.current) {
      URL.revokeObjectURL(queued.audioUrl);
    }
    streamPlayQueueRef.current = [];
    setStreamLogs((prev) => prev.filter((item) => item.status !== 'queued'));
  }, []);

  const clearStreamLogs = useCallback(() => {
    stopStreamLogPreview();
    setStreamLogs([]);
    setStreamError(null);
  }, [stopStreamLogPreview]);

  const flushWinHBufferNow = useCallback(() => {
    flushWinHBuffer(true);
  }, [flushWinHBuffer]);

  const selectedOutputDeviceLabel = useMemo(() => {
    const found = audioOutputDevices.find(
      (d) => d.deviceId === selectedOutputDeviceId
    );
    return found?.label ?? 'システム既定の出力デバイス';
  }, [audioOutputDevices, selectedOutputDeviceId]);

  return {
    engineLabel,
    voiceInputMethod,
    setVoiceInputMethod,
    isVoiceInputActive,
    isWinHReady,
    setIsWinHReady,
    isStartingWinSpeech,
    voiceInputError,
    voiceNewlinePerUtterance,
    setVoiceNewlinePerUtterance,
    winSpeechRecognizerName,
    isWebSpeechSupported,
    toggleVoiceInput,
    stopVoiceInput,
    syncManualText,

    supportsSinkId,
    audioOutputDevices,
    hasNamedOutputDevices,
    isRefreshingOutputDevices,
    outputDeviceError,
    isTestingOutputDevice,
    selectedOutputDeviceId,
    setSelectedOutputDeviceId,
    selectedOutputDeviceLabel,
    refreshAudioOutputDevices,
    testOutputDevice,

    canStartStream,
    isStreaming,
    streamError,
    setStreamError,
    streamInterimText,
    streamLogs,
    clearStreamLogs,
    streamPauseMicOnPlay,
    setStreamPauseMicOnPlay,
    streamAppendToTextBox,
    setStreamAppendToTextBox,
    streamAutoSaveWav,
    setStreamAutoSaveWav,
    isExportingMergedStreamWav,
    speakerLabel,
    toggleStreaming,
    stopStreaming,
    clearStreamQueue,
    saveStreamLogWav,
    saveMergedStreamWav,
    playingStreamLogId,
    togglePlayStreamLogWav,

    winHStreamBuffer,
    winHStreamInputRef,
    isWinHInputFocused,
    setIsWinHInputFocused,
    winHPauseMs,
    setWinHPauseMs,
    handleWinHStreamChange,
    handleWinHCompositionStart,
    handleWinHCompositionEnd,
    handleWinHKeyDown,
    flushWinHBufferNow,
  };
}

export function VoiceInputTriggerButton({
  voice,
  disabled,
}: {
  voice: UseTtsVoiceAndStreamResult;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={() => void voice.toggleVoiceInput()}
      disabled={disabled || voice.isStreaming}
      title={
        voice.voiceInputMethod === 'win-h'
          ? 'テキスト欄にフォーカスを合わせ、Windows 11 標準の音声入力（Win + H）で直接入力します'
          : voice.voiceInputMethod === 'win-speech'
            ? 'Windows OS 標準音声認識（バックグラウンド対応）で発話をテキストボックスへ反映します'
            : voice.isWebSpeechSupported
              ? 'ブラウザの Web Speech API で発話をそのままテキストボックスへ反映します'
              : 'お使いのブラウザは Web Speech API に対応していません'
      }
      className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap disabled:opacity-40 ${
        voice.isVoiceInputActive
          ? 'bg-[#DC2626] text-white border-[#DC2626] hover:bg-[#B91C1C]'
          : voice.voiceInputMethod === 'win-h' && voice.isWinHReady
            ? 'bg-[#0F8A5F] text-white border-[#0F8A5F] hover:bg-[#0B6E4C]'
            : 'bg-white text-[#374151] border-[#D1D5DB] hover:bg-[#F9FAFB]'
      }`}
    >
      {voice.isStartingWinSpeech && !voice.isStreaming ? (
        <>
          <Loader2
            className="w-3.5 h-3.5 animate-spin text-[#0F8A5F]"
            aria-hidden="true"
          />
          <span>Windows音声認識を起動中...</span>
        </>
      ) : voice.isVoiceInputActive ? (
        <>
          <span
            className="w-2 h-2 rounded-full bg-white animate-pulse"
            aria-hidden="true"
          />
          <MicOff className="w-3.5 h-3.5" aria-hidden="true" />
          <span>音声入力を停止</span>
        </>
      ) : voice.voiceInputMethod === 'win-h' ? (
        <>
          <Keyboard
            className={`w-3.5 h-3.5 ${
              voice.isWinHReady ? 'text-white' : 'text-[#0F8A5F]'
            }`}
            aria-hidden="true"
          />
          <span>{voice.isWinHReady ? 'Win+H 待機中' : 'Win+H 音声入力'}</span>
        </>
      ) : (
        <>
          <Mic className="w-3.5 h-3.5 text-[#0F8A5F]" aria-hidden="true" />
          <span>
            {voice.voiceInputMethod === 'win-speech'
              ? '音声入力 (Win標準)'
              : '音声入力 (Web)'}
          </span>
        </>
      )}
    </button>
  );
}

export function VoiceInputStatusBanners({
  voice,
}: {
  voice: UseTtsVoiceAndStreamResult;
}) {
  return (
    <>
      {voice.voiceInputMethod === 'win-h' && voice.isWinHReady && (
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
            onClick={() => voice.setIsWinHReady(false)}
            className="text-[11px] font-medium text-[#047857] hover:underline whitespace-nowrap shrink-0"
          >
            閉じる
          </button>
        </div>
      )}

      {voice.isVoiceInputActive && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs bg-[#FEF2F2] border border-[#FECACA] rounded-lg text-[#991B1B]">
          <div className="flex items-center gap-2 min-w-0">
            <span
              className="w-2 h-2 rounded-full bg-[#DC2626] animate-pulse shrink-0"
              aria-hidden="true"
            />
            <span>
              {voice.voiceInputMethod === 'win-speech'
                ? `Windows 標準音声認識（バックグラウンド対応${voice.winSpeechRecognizerName ? `・${voice.winSpeechRecognizerName}` : ''}）— 別アプリ操作中でも話した内容が下のテキストボックスに反映されます`
                : 'Web Speech API 音声入力中（日本語）— 話した内容がそのまま下のテキストボックスに反映されます'}
            </span>
          </div>
          <label className="inline-flex items-center gap-1.5 text-[11px] text-[#7F1D1D] cursor-pointer select-none whitespace-nowrap shrink-0">
            <input
              type="checkbox"
              checked={voice.voiceNewlinePerUtterance}
              onChange={(e) =>
                voice.setVoiceNewlinePerUtterance(e.target.checked)
              }
              className="accent-[#DC2626] rounded"
            />
            <span>発話ごとに改行</span>
          </label>
        </div>
      )}

      {voice.voiceInputError && (
        <p
          role="alert"
          className="text-xs text-[#DC2626] flex items-center gap-1.5"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{voice.voiceInputError}</span>
        </p>
      )}
    </>
  );
}

export function VoiceAndStreamSettingsPanel({
  voice,
  idPrefix,
  disabled,
}: {
  voice: UseTtsVoiceAndStreamResult;
  idPrefix: string;
  disabled?: boolean;
}) {
  const isMethodLocked =
    Boolean(disabled) ||
    voice.isStreaming ||
    voice.isVoiceInputActive ||
    voice.isStartingWinSpeech;

  return (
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
              onClick={() => voice.setVoiceInputMethod('win-h')}
              disabled={isMethodLocked}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                voice.voiceInputMethod === 'win-h'
                  ? 'bg-[#0F8A5F] text-white'
                  : 'text-[#6B7280] hover:text-[#111827]'
              }`}
            >
              Win + H (OS標準)
            </button>
            <button
              type="button"
              onClick={() => voice.setVoiceInputMethod('win-speech')}
              disabled={isMethodLocked}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                voice.voiceInputMethod === 'win-speech'
                  ? 'bg-[#0F8A5F] text-white'
                  : 'text-[#6B7280] hover:text-[#111827]'
              }`}
            >
              Windows 標準認識 (背景対応)
            </button>
            <button
              type="button"
              onClick={() => voice.setVoiceInputMethod('web-speech')}
              disabled={isMethodLocked}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                voice.voiceInputMethod === 'web-speech'
                  ? 'bg-[#0F8A5F] text-white'
                  : 'text-[#6B7280] hover:text-[#111827]'
              }`}
            >
              Web Speech API
            </button>
          </div>
        </div>
        <p className="text-[11px] text-[#6B7280] leading-relaxed">
          {voice.voiceInputMethod === 'win-h' &&
            'Windows 11 標準の音声入力（Win + H）と連動します。日本語精度・自動句読点に優れ、CPU負荷はほぼ0%です（入力欄フォーカス中に受付）。'}
          {voice.voiceInputMethod === 'win-speech' &&
            'Windows OS 内蔵の音声認識（System.Speech）をバックグラウンドで実行します。ゲームや別アプリ操作中でもフォーカス不要・完全オフラインで認識します。'}
          {voice.voiceInputMethod === 'web-speech' &&
            'Chrome / Edge のブラウザ標準 Web Speech API でリアルタイム文字起こしします。フォーカス不要で手軽に利用できます。'}
        </p>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
        <label
          htmlFor={`${idPrefix}-output-device`}
          className="text-xs font-medium text-[#374151] whitespace-nowrap shrink-0"
        >
          外部出力（オーディオ出力デバイス）
        </label>
        <div className="flex flex-1 flex-wrap items-center gap-2 min-w-0">
          <select
            id={`${idPrefix}-output-device`}
            value={voice.selectedOutputDeviceId}
            onChange={(e) => voice.setSelectedOutputDeviceId(e.target.value)}
            disabled={
              !voice.supportsSinkId && voice.audioOutputDevices.length <= 1
            }
            className="flex-1 min-w-[220px] h-9 px-3 text-xs text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#6B7280]"
          >
            {voice.audioOutputDevices.length === 0 ? (
              <option value="default">システム既定の出力デバイス</option>
            ) : (
              voice.audioOutputDevices.map((dev) => (
                <option key={dev.deviceId} value={dev.deviceId}>
                  {dev.label}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            onClick={() => void voice.refreshAudioOutputDevices(true)}
            disabled={voice.isRefreshingOutputDevices}
            title="マイク権限を許可して Windows の全オーディオ出力デバイス名（仮想ケーブル等）を再取得します"
            className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${
                voice.isRefreshingOutputDevices ? 'animate-spin' : ''
              }`}
              aria-hidden="true"
            />
            <span>
              {voice.hasNamedOutputDevices ? 'デバイス更新' : 'デバイス名を取得'}
            </span>
          </button>
          <button
            type="button"
            onClick={() => void voice.testOutputDevice()}
            disabled={voice.isTestingOutputDevice}
            title="選択したオーディオ出力デバイスへ短い確認音を鳴らします"
            className="inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-50 transition-colors whitespace-nowrap shrink-0"
          >
            <Volume2 className="w-3.5 h-3.5 text-[#0F8A5F]" aria-hidden="true" />
            <span>{voice.isTestingOutputDevice ? '出力中...' : '出力テスト'}</span>
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 pt-0.5">
        <label className="inline-flex items-center gap-2 text-xs text-[#374151] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={voice.streamAutoSaveWav}
            onChange={(e) => voice.setStreamAutoSaveWav(e.target.checked)}
            className="accent-[#0F8A5F] rounded"
          />
          <span className="font-medium">
            配信の変換音声を WAV で自動保存
          </span>
          <span className="text-[11px] text-[#6B7280]">
            （ON にしておくと、{voice.engineLabel} で変換した発話ごとに自動で WAV ファイルをダウンロード保存します）
          </span>
        </label>
      </div>

      {!voice.supportsSinkId && (
        <p className="text-[11px] text-[#6B7280]">
          ※お使いのブラウザはオーディオ出力デバイス指定（setSinkId）に対応していないため、システムの既定出力へ再生されます（Chrome / Edge を推奨）。
        </p>
      )}
      {voice.outputDeviceError && (
        <p
          role="alert"
          className="text-xs text-[#DC2626] flex items-center gap-1.5"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
          <span>{voice.outputDeviceError}</span>
        </p>
      )}
    </div>
  );
}

export function LiveStreamStatusPanel({
  voice,
}: {
  voice: UseTtsVoiceAndStreamResult;
}) {
  if (
    !voice.isStreaming &&
    !voice.streamError &&
    voice.streamLogs.length === 0
  ) {
    return null;
  }

  return (
    <div className="pt-3 border-t border-[#F3F4F6] space-y-2.5">
      <div
        className={`rounded-lg border p-3.5 space-y-3 ${
          voice.isStreaming
            ? 'bg-[#FEF2F2]/70 border-[#FECACA]'
            : 'bg-[#F8F9FA] border-[#E5E7EB]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
            {voice.isStreaming ? (
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#DC2626]">
                <span
                  className="w-2 h-2 rounded-full bg-[#DC2626] animate-pulse"
                  aria-hidden="true"
                />
                <span>配信中</span>
              </span>
            ) : (
              <span className="font-semibold text-[#374151]">配信ログ</span>
            )}
            <span className="text-[#9CA3AF]" aria-hidden="true">
              ·
            </span>
            <span className="text-[#374151] whitespace-nowrap">
              方式:{' '}
              {voice.voiceInputMethod === 'win-h'
                ? 'Win + H (OS標準)'
                : voice.voiceInputMethod === 'win-speech'
                  ? 'Windows 標準認識 (背景対応)'
                  : 'Web Speech API'}
            </span>
            <span className="text-[#9CA3AF]" aria-hidden="true">
              ·
            </span>
            <span className="text-[#374151] truncate">
              話者: {voice.speakerLabel}
            </span>
            <span className="text-[#9CA3AF]" aria-hidden="true">
              ·
            </span>
            <span className="text-[#374151] truncate max-w-[260px]">
              外部出力: {voice.selectedOutputDeviceLabel}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#4B5563]">
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap">
              <input
                type="checkbox"
                checked={voice.streamAutoSaveWav}
                onChange={(e) => voice.setStreamAutoSaveWav(e.target.checked)}
                className="accent-[#0F8A5F] rounded"
              />
              <span>WAVを自動保存</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap">
              <input
                type="checkbox"
                checked={voice.streamAppendToTextBox}
                onChange={(e) =>
                  voice.setStreamAppendToTextBox(e.target.checked)
                }
                className="accent-[#0F8A5F] rounded"
              />
              <span>テキスト欄にも追記</span>
            </label>
            {voice.voiceInputMethod !== 'win-h' && (
              <label
                className="inline-flex items-center gap-1.5 cursor-pointer select-none whitespace-nowrap"
                title="スピーカー出力がマイクに回り込む場合はオンにしてください（仮想オーディオケーブルやヘッドホン利用時はオフ推奨）"
              >
                <input
                  type="checkbox"
                  checked={voice.streamPauseMicOnPlay}
                  onChange={(e) =>
                    voice.setStreamPauseMicOnPlay(e.target.checked)
                  }
                  className="accent-[#0F8A5F] rounded"
                />
                <span>再生中はマイク一時停止</span>
              </label>
            )}
            {voice.streamLogs.some((item) => Boolean(item.wavBlob)) && (
              <button
                type="button"
                onClick={() => void voice.saveMergedStreamWav()}
                disabled={voice.isExportingMergedStreamWav}
                className="inline-flex items-center gap-1 text-[#0F8A5F] hover:underline disabled:opacity-50 whitespace-nowrap"
              >
                <Download className="w-3 h-3" aria-hidden="true" />
                <span>
                  {voice.isExportingMergedStreamWav
                    ? '結合中...'
                    : 'まとめてWAV保存'}
                </span>
              </button>
            )}
            {voice.isStreaming &&
              voice.streamLogs.some((item) => item.status === 'queued') && (
                <button
                  type="button"
                  onClick={voice.clearStreamQueue}
                  className="text-[#DC2626] hover:underline whitespace-nowrap"
                >
                  待機キューをクリア
                </button>
              )}
            {!voice.isStreaming && voice.streamLogs.length > 0 && (
              <button
                type="button"
                onClick={voice.clearStreamLogs}
                className="text-[#6B7280] hover:text-[#111827] whitespace-nowrap"
              >
                ログをクリア
              </button>
            )}
          </div>
        </div>

        {voice.isStreaming && voice.voiceInputMethod === 'win-h' && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                {voice.isWinHInputFocused ? (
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
                    <span>
                      フォーカス外れ（Win + H を受け付けるには下の欄をクリック）
                    </span>
                    <button
                      type="button"
                      onClick={() => voice.winHStreamInputRef.current?.focus()}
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
                  value={voice.winHPauseMs}
                  onChange={(e) => voice.setWinHPauseMs(Number(e.target.value))}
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
                ref={voice.winHStreamInputRef}
                value={voice.winHStreamBuffer}
                onChange={voice.handleWinHStreamChange}
                onCompositionStart={voice.handleWinHCompositionStart}
                onCompositionEnd={voice.handleWinHCompositionEnd}
                onKeyDown={voice.handleWinHKeyDown}
                onFocus={() => voice.setIsWinHInputFocused(true)}
                onBlur={() => voice.setIsWinHInputFocused(false)}
                rows={2}
                placeholder={`この欄にフォーカスした状態で [Win] + [H] を押して話してください。句読点（。！？）または無入力で自動合成（${voice.engineLabel}）→ 外部出力へ送出します（Enter で即時送信）。`}
                className={`flex-1 px-3 py-2 text-sm bg-white border rounded-md text-[#111827] placeholder:text-[#9CA3AF] focus:outline-none resize-none transition-colors ${
                  voice.isWinHInputFocused
                    ? 'border-[#0F8A5F] ring-1 ring-[#0F8A5F]/20'
                    : 'border-[#F59E0B]'
                }`}
              />
              <button
                type="button"
                onClick={voice.flushWinHBufferNow}
                disabled={!voice.winHStreamBuffer.trim()}
                title={`入力中のテキストを今すぐ ${voice.engineLabel} へ送信`}
                className="inline-flex items-center justify-center gap-1.5 px-3 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4C] disabled:bg-[#D1D5DB] disabled:cursor-not-allowed rounded-md transition-colors whitespace-nowrap shrink-0"
              >
                <Send className="w-3.5 h-3.5" aria-hidden="true" />
                <span>今すぐ送信</span>
              </button>
            </div>
          </div>
        )}

        {voice.isStreaming && voice.voiceInputMethod !== 'win-h' && (
          <div className="px-3 py-2 bg-white border border-[#FECACA] rounded-md text-xs flex items-center gap-2 min-w-0">
            <Mic
              className="w-3.5 h-3.5 text-[#DC2626] shrink-0"
              aria-hidden="true"
            />
            <span className="text-[#6B7280] shrink-0">
              {voice.voiceInputMethod === 'win-speech'
                ? 'バックグラウンド認識中:'
                : '認識中:'}
            </span>
            <span className="text-[#111827] truncate">
              {voice.streamInterimText ||
                (voice.voiceInputMethod === 'win-speech'
                  ? `別アプリ操作中でも自動で ${voice.engineLabel} 合成 → 外部出力へ送出します${voice.winSpeechRecognizerName ? ` (${voice.winSpeechRecognizerName})` : ''}...`
                  : `マイクに向かって話すと自動で ${voice.engineLabel} 合成 → 外部出力へ送出します...`)}
            </span>
          </div>
        )}

        {voice.streamError && (
          <p
            role="alert"
            className="text-xs text-[#DC2626] flex items-center gap-1.5"
          >
            <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            <span>{voice.streamError}</span>
          </p>
        )}

        {voice.streamLogs.length > 0 && (
          <div className="max-h-36 overflow-y-auto divide-y divide-[#F3F4F6] bg-white border border-[#E5E7EB] rounded-md text-xs">
            {voice.streamLogs.map((item) => (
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
                        onClick={() => voice.togglePlayStreamLogWav(item)}
                        title={
                          voice.playingStreamLogId === item.id
                            ? '再生を停止'
                            : 'この発話の音声を再生'
                        }
                        className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] border rounded transition-colors ${
                          voice.playingStreamLogId === item.id
                            ? 'text-white bg-[#0F8A5F] border-[#0F8A5F] hover:bg-[#0B6E4B]'
                            : 'text-[#374151] bg-white border-[#D1D5DB] hover:bg-[#F9FAFB]'
                        }`}
                      >
                        {voice.playingStreamLogId === item.id ? (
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
                        onClick={() => voice.saveStreamLogWav(item)}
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
                      <span>{voice.engineLabel}合成中</span>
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
  );
}

export function LiveStreamActionButton({
  voice,
  compact = false,
}: {
  voice: UseTtsVoiceAndStreamResult;
  compact?: boolean;
}) {
  if (voice.isStreaming) {
    return (
      <button
        type="button"
        onClick={() => void voice.toggleStreaming()}
        className={`inline-flex items-center justify-center gap-2 font-semibold text-white bg-[#DC2626] hover:bg-[#B91C1C] rounded-lg transition-colors whitespace-nowrap ${
          compact ? 'px-3.5 py-2 text-xs' : 'px-5 py-2.5 text-sm min-w-[120px]'
        }`}
      >
        <span
          className="w-2 h-2 rounded-full bg-white animate-pulse"
          aria-hidden="true"
        />
        <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
        <span>配信停止</span>
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => void voice.toggleStreaming()}
      disabled={!voice.canStartStream || voice.isStartingWinSpeech}
      title={
        voice.canStartStream
          ? `選択中の音声入力方式で文字起こしし、${voice.engineLabel} で合成した音声を外部出力デバイスへ送出します`
          : `${voice.engineLabel} へ接続すると配信を開始できます`
      }
      className={`inline-flex items-center justify-center gap-2 font-semibold text-[#DC2626] bg-white border border-[#DC2626] hover:bg-[#FEF2F2] disabled:text-[#9CA3AF] disabled:border-[#D1D5DB] disabled:bg-[#F9FAFB] disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap ${
        compact ? 'px-3.5 py-2 text-xs' : 'px-5 py-2.5 text-sm min-w-[112px]'
      }`}
    >
      {voice.isStartingWinSpeech ? (
        <Loader2
          className={`${compact ? 'w-3.5 h-3.5' : 'w-4 h-4'} animate-spin`}
          aria-hidden="true"
        />
      ) : (
        <Radio
          className={compact ? 'w-3.5 h-3.5' : 'w-4 h-4'}
          aria-hidden="true"
        />
      )}
      <span>{voice.isStartingWinSpeech ? '起動中...' : '配信'}</span>
    </button>
  );
}

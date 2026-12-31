import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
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
  Layers,
  Link2,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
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

  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : '';

  const registerUrl = (url: string) => {
    createdUrlsRef.current.add(url);
    return url;
  };

  const stopPlayback = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    setPlayingJobId(null);
  }, []);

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

    return () => {
      capController.abort();
      connectAbortRef.current?.abort();
      synthesisAbortRef.current?.abort();
      testAbortRef.current?.abort();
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
    nonEmptyLines.length > 0 &&
    selectedSpeaker !== null;

  const isBusy = isGenerating || isTesting;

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
              <div className="flex items-center gap-3">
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

            <textarea
              id="cevio-synthesis-text"
              value={textInput}
              onChange={(e) => {
                setTextInput(e.target.value);
                if (loadedFileName) setLoadedFileName(null);
              }}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              rows={6}
              disabled={isGenerating}
              placeholder="ここに CeVIO AI で読み上げたいテキストを入力してください（または .txt ファイルをドラッグ＆ドロップ）。&#10;改行ごとに音声ファイルを作成し、「まとめて作成」で 1 本の結合音声と SRT 字幕を同時生成できます。"
              className={`w-full px-4 py-3 text-[15px] leading-relaxed bg-[#F8F9FA] border rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#6B7280] transition-colors resize-y ${
                isDraggingFile
                  ? 'border-[#0F8A5F] bg-[#0F8A5F]/5'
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

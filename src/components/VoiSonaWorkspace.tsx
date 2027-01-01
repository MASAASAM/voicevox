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
  triggerBrowserDownload,
} from '../services/voicevoxApi';
import {
  applyVoiSonaVoicePriority,
  DEFAULT_VOISONA_PARAMS,
  DEFAULT_VOISONA_STYLE_ID,
  DEFAULT_VOISONA_URL,
  fetchVoiSonaPriorityConfig,
  fetchVoiSonaServerConfig,
  fetchVoiSonaVoices,
  synthesizeVoiSonaBatch,
  synthesizeVoiSonaSpeech,
  type VoiSonaConnectionConfig,
  type VoiSonaVoice,
  type VoiSonaVoiceParams,
} from '../services/voisonaApi';
import { ProgressPanel } from './ProgressPanel';
import {
  LiveStreamActionButton,
  LiveStreamStatusPanel,
  VoiceAndStreamSettingsPanel,
  VoiceInputStatusBanners,
  VoiceInputTriggerButton,
  useTtsVoiceAndStream,
} from './TtsVoiceInput';

interface VoiSonaWorkspaceProps {
  onSendToVideo?: (payload: { audioFile: File | null; srtFile: File }) => void;
}

interface VoiSonaSynthesisJob {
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

const DEFAULT_STYLE_VALUE = DEFAULT_VOISONA_STYLE_ID;

export function VoiSonaWorkspace({ onSendToVideo }: VoiSonaWorkspaceProps) {
  const cloudflaredCmd = 'cloudflared tunnel --url http://127.0.0.1:32766';
  const ngrokCmd = 'ngrok http 32766';

  const [baseUrlInput, setBaseUrlInput] = useState<string>(DEFAULT_VOISONA_URL);
  const [usernameInput, setUsernameInput] = useState<string>('');
  const [passwordInput, setPasswordInput] = useState<string>('');
  const [hasEnvCredentials, setHasEnvCredentials] = useState<boolean>(false);
  const [connectedUrl, setConnectedUrl] = useState<string>('');
  const [isLocalConnection, setIsLocalConnection] = useState<boolean>(true);
  const [showConnectionPanel, setShowConnectionPanel] = useState<boolean>(true);

  const [connectionState, setConnectionState] = useState<ConnectionState>('idle');
  const [connectionError, setConnectionError] = useState<string | null>(null);

  // Single speaker + style selection
  const [voices, setVoices] = useState<VoiSonaVoice[]>([]);
  const [selectedVoiceId, setSelectedVoiceId] = useState<string>('');
  const [selectedStyleId, setSelectedStyleId] =
    useState<string>(DEFAULT_STYLE_VALUE);
  const [showSpeakers, setShowSpeakers] = useState<boolean>(true);

  // Text & output format settings
  const [textInput, setTextInput] = useState<string>('');
  const [audioFormat, setAudioFormat] = useState<AudioFormat>('wav');
  const [filenameSeparator, setFilenameSeparator] =
    useState<FilenameSeparator>('_');
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [fileLoadError, setFileLoadError] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // VoiSona Talk voice parameters
  const [showParams, setShowParams] = useState<boolean>(false);
  const [voiceParams, setVoiceParams] = useState<VoiSonaVoiceParams>(
    DEFAULT_VOISONA_PARAMS
  );

  // Generation & test playback states
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [generationMode, setGenerationMode] = useState<'single' | 'merged' | null>(
    null
  );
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

  const [jobs, setJobs] = useState<VoiSonaSynthesisJob[]>([]);
  const [playingJobId, setPlayingJobId] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const connectAbortRef = useRef<AbortController | null>(null);
  const synthesisAbortRef = useRef<AbortController | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);
  const mainTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const createdUrlsRef = useRef<Set<string>>(new Set());
  const selectedVoiceIdRef = useRef<string>('');
  const preferredStyleByVoiceIdRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    selectedVoiceIdRef.current = selectedVoiceId;
  }, [selectedVoiceId]);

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

  const connectAndLoadVoices = useCallback(
    async (overrideConfig?: Partial<VoiSonaConnectionConfig>) => {
      connectAbortRef.current?.abort();
      const controller = new AbortController();
      connectAbortRef.current = controller;

      const effectiveConfig: VoiSonaConnectionConfig = {
        baseUrl:
          (overrideConfig?.baseUrl ?? baseUrlInput).trim() || DEFAULT_VOISONA_URL,
        username: (overrideConfig?.username ?? usernameInput).trim(),
        password: overrideConfig?.password ?? passwordInput,
      };

      setConnectionState('connecting');
      setConnectionError(null);

      try {
        const [res, priorityConfig] = await Promise.all([
          fetchVoiSonaVoices(effectiveConfig, controller.signal),
          fetchVoiSonaPriorityConfig(controller.signal),
        ]);
        if (controller.signal.aborted) return;

        const { orderedVoices, preferredStyleByVoiceId } =
          applyVoiSonaVoicePriority(res.voices, priorityConfig);

        setVoices(orderedVoices);
        preferredStyleByVoiceIdRef.current = preferredStyleByVoiceId;
        setConnectedUrl(res.baseUrl);
        setIsLocalConnection(res.isLocal);

        if (orderedVoices.length > 0) {
          const existing = orderedVoices.find(
            (v) => v.id === selectedVoiceIdRef.current
          );
          const resolvedTarget = existing ?? orderedVoices[0];
          const preservedExisting = Boolean(existing);
          const preferredStyle =
            preferredStyleByVoiceId.get(resolvedTarget.id) ?? DEFAULT_STYLE_VALUE;

          setSelectedVoiceId(resolvedTarget.id);
          setSelectedStyleId((prevStyle) => {
            if (!preservedExisting) {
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
          setShowConnectionPanel(false);
        } else {
          setSelectedVoiceId('');
          setSelectedStyleId(DEFAULT_STYLE_VALUE);
          setConnectionError(
            'VoiSona Talk には接続できましたが、利用可能なボイスライブラリが見つかりませんでした。'
          );
        }
        setConnectionState('connected');
      } catch (err) {
        if (controller.signal.aborted) return;
        const message =
          err instanceof Error
            ? err.message
            : 'VoiSona Talk への接続に失敗しました。';
        setConnectionError(message);
        setConnectionState('error');
        setShowConnectionPanel(true);
      }
    },
    [baseUrlInput, passwordInput, usernameInput]
  );

  // Load server defaults on mount (and auto-connect if env credentials are configured)
  useEffect(() => {
    const cfgController = new AbortController();
    fetchVoiSonaServerConfig(cfgController.signal)
      .then((cfg) => {
        if (cfgController.signal.aborted) return;
        if (cfg.defaultBaseUrl) {
          setBaseUrlInput(cfg.defaultBaseUrl);
        }
        setHasEnvCredentials(cfg.hasEnvCredentials);
        if (cfg.hasEnvCredentials) {
          void connectAndLoadVoices({
            baseUrl: cfg.defaultBaseUrl,
            username: '',
            password: '',
          });
        }
      })
      .catch(() => {});

    return () => {
      cfgController.abort();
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

  const selectedVoice = useMemo(
    () => voices.find((v) => v.id === selectedVoiceId) ?? null,
    [voices, selectedVoiceId]
  );

  const availableStyles = selectedVoice?.styles ?? [];

  const selectedStyleObj = useMemo(() => {
    if (selectedStyleId === DEFAULT_STYLE_VALUE) return null;
    return availableStyles.find((st) => st.id === selectedStyleId) ?? null;
  }, [availableStyles, selectedStyleId]);

  const resolvedStyleLabel = selectedStyleObj?.name ?? '標準（既定）';

  const handleVoiceChange = (nextId: string) => {
    setSelectedVoiceId(nextId);
    const preferredStyle =
      preferredStyleByVoiceIdRef.current.get(nextId) ?? DEFAULT_STYLE_VALUE;
    setSelectedStyleId(preferredStyle);
  };

  const handleResetParams = () => {
    setVoiceParams(DEFAULT_VOISONA_PARAMS);
  };

  const isParamsCustomized = useMemo(
    () =>
      voiceParams.speed !== DEFAULT_VOISONA_PARAMS.speed ||
      voiceParams.pitch !== DEFAULT_VOISONA_PARAMS.pitch ||
      voiceParams.intonation !== DEFAULT_VOISONA_PARAMS.intonation ||
      voiceParams.alp !== DEFAULT_VOISONA_PARAMS.alp ||
      voiceParams.huskiness !== DEFAULT_VOISONA_PARAMS.huskiness ||
      voiceParams.volume !== DEFAULT_VOISONA_PARAMS.volume ||
      voiceParams.styleValue !== DEFAULT_VOISONA_PARAMS.styleValue,
    [voiceParams]
  );

  const handleCopyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard unavailable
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
    const speakerName = selectedVoice?.displayName ?? '田中傘';
    return buildAudioFilename(
      sampleText,
      speakerName,
      new Date(),
      filenameSeparator,
      audioFormat
    );
  }, [audioFormat, filenameSeparator, nonEmptyLines, selectedVoice]);

  const currentConfig: VoiSonaConnectionConfig = useMemo(
    () => ({
      baseUrl: baseUrlInput.trim() || DEFAULT_VOISONA_URL,
      username: usernameInput.trim(),
      password: passwordInput,
    }),
    [baseUrlInput, passwordInput, usernameInput]
  );

  const synthesizeLineToWav = useCallback(
    async (lineText: string, signal?: AbortSignal): Promise<Blob> => {
      if (!selectedVoice) {
        throw new Error('ボイスライブラリが選択されていません。');
      }
      return await synthesizeVoiSonaSpeech(
        currentConfig,
        {
          text: lineText,
          voiceName: selectedVoice.voiceName,
          voiceVersion: selectedVoice.voiceVersion,
          language: selectedVoice.defaultLanguage,
          styleIndex: selectedStyleObj ? selectedStyleObj.index : null,
          styleCount: selectedVoice.styles.length,
          params: voiceParams,
        },
        signal
      );
    },
    [currentConfig, selectedStyleObj, selectedVoice, voiceParams]
  );

  const handleVoiceTextApplied = useCallback(() => {
    setLoadedFileName(null);
    setFileLoadError(null);
  }, []);

  const canStartStream =
    connectionState === 'connected' &&
    Boolean(selectedVoice) &&
    !isGenerating &&
    !isTesting;

  const voice = useTtsVoiceAndStream({
    engineLabel: 'VoiSona Talk',
    textInput,
    onTextChange: setTextInput,
    onVoiceTextApplied: handleVoiceTextApplied,
    textareaRef: mainTextareaRef,
    disabled: isGenerating || isTesting,
    canStartStream,
    speakerLabel: selectedVoice
      ? `${selectedVoice.displayName}（${resolvedStyleLabel}）`
      : '未選択',
    speakerFilenameLabel: selectedVoice?.displayName ?? 'VoiSona',
    filenameSeparator,
    synthesizeSpeech: synthesizeLineToWav,
    onBeforeStartStream: stopPlayback,
  });

  const handleTestPlay = async () => {
    if (!selectedVoice || nonEmptyLines.length === 0) return;

    testAbortRef.current?.abort();
    const controller = new AbortController();
    testAbortRef.current = controller;

    stopPlayback();
    setTestError(null);
    setIsTesting(true);

    const speakerLabel = `${selectedVoice.displayName}（${resolvedStyleLabel}）`;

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
    if (!selectedVoice || nonEmptyLines.length === 0) return;

    testAbortRef.current?.abort();
    synthesisAbortRef.current?.abort();
    const controller = new AbortController();
    synthesisAbortRef.current = controller;

    setIsGenerating(true);
    setGenerationMode('single');
    setGenerationProgress({ current: 0, total: nonEmptyLines.length });

    const newJobs: VoiSonaSynthesisJob[] = nonEmptyLines.map((lineText, idx) => ({
      id: `voisona-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      lineNumber: idx + 1,
      text: lineText,
      speakerName: selectedVoice.displayName,
      styleName: resolvedStyleLabel,
      status: 'queued',
    }));

    setJobs((prev) => [...newJobs, ...prev]);

    const updateJob = (jobId: string, patch: Partial<VoiSonaSynthesisJob>) => {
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
            selectedVoice.displayName,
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
    if (!selectedVoice || nonEmptyLines.length === 0) return;

    testAbortRef.current?.abort();
    synthesisAbortRef.current?.abort();
    const controller = new AbortController();
    synthesisAbortRef.current = controller;

    setIsGenerating(true);
    setGenerationMode('merged');
    setGenerationProgress({ current: 0, total: nonEmptyLines.length });

    const jobId = `voisona-merged-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const firstLine = nonEmptyLines[0];
    const summaryText =
      nonEmptyLines.length === 1
        ? firstLine
        : `${firstLine}（ほか${nonEmptyLines.length - 1}行・計${nonEmptyLines.length}行まとめ）`;

    const initialJob: VoiSonaSynthesisJob = {
      id: jobId,
      lineNumber: 1,
      isMerged: true,
      mergedLineCount: nonEmptyLines.length,
      text: summaryText,
      speakerName: selectedVoice.displayName,
      styleName: resolvedStyleLabel,
      status: 'synthesizing',
    };

    setJobs((prev) => [initialJob, ...prev]);

    const updateMergedJob = (patch: Partial<VoiSonaSynthesisJob>) => {
      setJobs((prev) =>
        prev.map((item) => (item.id === jobId ? { ...item, ...patch } : item))
      );
    };

    try {
      const batchResult = await synthesizeVoiSonaBatch(
        currentConfig,
        {
          lines: nonEmptyLines,
          voiceName: selectedVoice.voiceName,
          voiceVersion: selectedVoice.voiceVersion,
          language: selectedVoice.defaultLanguage,
          styleIndex: selectedStyleObj ? selectedStyleObj.index : null,
          styleCount: selectedVoice.styles.length,
          params: voiceParams,
        },
        (current, total) => {
          if (!controller.signal.aborted) {
            setGenerationProgress({ current, total });
          }
        },
        controller.signal
      );

      const mergedWavBlob = batchResult.wavBlob;
      const lineDurations = batchResult.lineDurations;
      const totalDurationSec =
        batchResult.totalDurationSec ||
        lineDurations.reduce((sum, item) => sum + item.durationSec, 0);

      let outputBlob: Blob = mergedWavBlob;
      if (audioFormat === 'mp3') {
        outputBlob = await convertWavBlobToMp3(mergedWavBlob);
      }

      const baseFilename = buildAudioFilename(
        firstLine,
        selectedVoice.displayName,
        new Date(),
        filenameSeparator,
        audioFormat
      );
      const extIndex = baseFilename.lastIndexOf('.');
      const stem = extIndex > 0 ? baseFilename.slice(0, extIndex) : baseFilename;
      const ext = extIndex > 0 ? baseFilename.slice(extIndex) : `.${audioFormat}`;
      const sep = filenameSeparator || '_';
      const mergedFilename = `${stem}${sep}全${nonEmptyLines.length}行${ext}`;
      const srtFilename = `${stem}${sep}全${nonEmptyLines.length}行.srt`;

      const srtContent = buildSrtFromLineDurations(lineDurations);
      const srtBlob = new Blob([`${srtContent}\n`], {
        type: 'application/x-subrip;charset=utf-8',
      });

      const audioUrl = registerUrl(URL.createObjectURL(outputBlob));
      const srtUrl = registerUrl(URL.createObjectURL(srtBlob));

      triggerBrowserDownload(audioUrl, mergedFilename);
      setTimeout(() => {
        triggerBrowserDownload(srtUrl, srtFilename);
      }, 250);

      updateMergedJob({
        status: 'completed',
        filename: mergedFilename,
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
              : 'まとめて音声合成中にエラーが発生しました。',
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

  const handleTogglePlay = (job: VoiSonaSynthesisJob) => {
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
      if (audioRef.current === audio) audioRef.current = null;
      setPlayingJobId(null);
    };
    audio.onerror = () => {
      if (audioRef.current === audio) audioRef.current = null;
      setPlayingJobId(null);
    };
    void audio.play().catch(() => {
      setPlayingJobId(null);
    });
  };

  const handleClearHistory = () => {
    stopPlayback();
    setJobs((prev) => {
      prev.forEach((job) => {
        if (job.audioUrl) {
          URL.revokeObjectURL(job.audioUrl);
          createdUrlsRef.current.delete(job.audioUrl);
        }
        if (job.srtUrl) {
          URL.revokeObjectURL(job.srtUrl);
          createdUrlsRef.current.delete(job.srtUrl);
        }
      });
      return [];
    });
  };

  const handleSendToVideo = (job: VoiSonaSynthesisJob) => {
    if (!onSendToVideo || !job.srtContent || !job.srtFilename) return;
    const srtText = job.srtContent.endsWith('\n')
      ? job.srtContent
      : `${job.srtContent}\n`;
    const srtFile = new File([srtText], job.srtFilename, {
      type: 'application/x-subrip;charset=utf-8',
    });
    const audioFile =
      job.audioBlob && job.filename
        ? new File([job.audioBlob], job.filename, {
            type: job.filename.toLowerCase().endsWith('.mp3')
              ? 'audio/mpeg'
              : 'audio/wav',
          })
        : null;
    onSendToVideo({ audioFile, srtFile });
  };

  const handleConnectSubmit = (e: FormEvent) => {
    e.preventDefault();
    void connectAndLoadVoices();
  };

  const isConnected = connectionState === 'connected' && voices.length > 0;
  const canRun =
    isConnected &&
    Boolean(selectedVoice) &&
    nonEmptyLines.length > 0 &&
    !isGenerating &&
    !voice.isStreaming;

  const isMergedGenerating = isGenerating && generationMode === 'merged';
  const generationPercent = generationProgress
    ? Math.round((generationProgress.current / generationProgress.total) * 100)
    : 0;
  const testPercent = testProgress
    ? Math.round(
        ((testProgress.current - (testProgress.phase === 'loading' ? 0.5 : 0)) /
          testProgress.total) *
          100
      )
    : 0;

  return (
    <div className="max-w-[1040px] mx-auto px-6 py-8 space-y-6">
      {/* Connection Status & Settings Panel */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            {connectionState === 'connected' ? (
              <CheckCircle2
                className="w-5 h-5 text-[#16A34A] shrink-0"
                aria-hidden="true"
              />
            ) : connectionState === 'connecting' ? (
              <Loader2
                className="w-5 h-5 text-[#0F8A5F] animate-spin shrink-0"
                aria-hidden="true"
              />
            ) : (
              <AlertCircle
                className={`w-5 h-5 shrink-0 ${
                  connectionState === 'error'
                    ? 'text-[#DC2626]'
                    : 'text-[#6B7280]'
                }`}
                aria-hidden="true"
              />
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                <h2 className="text-sm font-semibold text-[#111827]">
                  VoiSona Talk REST API 接続
                </h2>
                <span className="text-xs text-[#6B7280] font-mono tabular-nums">
                  {connectionState === 'connected'
                    ? `接続済み · ${voices.length}ボイス${connectedUrl ? ` (${connectedUrl})` : ''}`
                    : connectionState === 'connecting'
                      ? '接続中...'
                      : connectionState === 'error'
                        ? '接続エラー'
                        : '未接続'}
                </span>
              </div>
              {connectionError && (
                <p className="text-xs text-[#DC2626] mt-0.5 break-all">
                  {connectionError}
                </p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void connectAndLoadVoices()}
              disabled={connectionState === 'connecting' || isGenerating}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${
                  connectionState === 'connecting' ? 'animate-spin' : ''
                }`}
                aria-hidden="true"
              />
              <span>再接続・ボイス再取得</span>
            </button>

            <button
              type="button"
              onClick={() => setShowConnectionPanel((prev) => !prev)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#4B5563] hover:text-[#111827] transition-colors whitespace-nowrap"
            >
              <span>{showConnectionPanel ? '接続設定を閉じる' : '接続設定を開く'}</span>
              {showConnectionPanel ? (
                <ChevronUp className="w-4 h-4" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {showConnectionPanel && (
          <div className="px-6 pb-6 pt-4 border-t border-[#F3F4F6] space-y-4">
            <p className="text-xs text-[#4B5563] leading-relaxed">
              VoiSona Talk の REST API（既定:{' '}
              <code className="font-mono text-[#111827]">
                http://127.0.0.1:32766/api/talk/v1/
              </code>
              ）に Basic 認証で接続し、インストール済みのボイスライブラリから音声を作成します。
            </p>

            <form
              onSubmit={handleConnectSubmit}
              className="p-4 rounded-xl border border-[#E5E7EB] bg-[#F9FAFB] space-y-3"
            >
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="space-y-1">
                  <label
                    htmlFor="voisona-base-url"
                    className="block text-[11px] font-medium text-[#4B5563]"
                  >
                    接続先 URL
                  </label>
                  <input
                    id="voisona-base-url"
                    type="url"
                    value={baseUrlInput}
                    onChange={(e) => setBaseUrlInput(e.target.value)}
                    placeholder={DEFAULT_VOISONA_URL}
                    disabled={connectionState === 'connecting' || isGenerating}
                    className="w-full h-9 px-3 text-xs font-mono text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="voisona-username"
                    className="block text-[11px] font-medium text-[#4B5563]"
                  >
                    ユーザー名（VoiSona アカウント）
                  </label>
                  <input
                    id="voisona-username"
                    type="text"
                    value={usernameInput}
                    onChange={(e) => setUsernameInput(e.target.value)}
                    placeholder={
                      hasEnvCredentials
                        ? '（.env の設定を使用中）'
                        : 'example@email.com'
                    }
                    autoComplete="username"
                    disabled={connectionState === 'connecting' || isGenerating}
                    className="w-full h-9 px-3 text-xs text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="voisona-password"
                    className="block text-[11px] font-medium text-[#4B5563]"
                  >
                    REST API パスワード
                  </label>
                  <input
                    id="voisona-password"
                    type="password"
                    value={passwordInput}
                    onChange={(e) => setPasswordInput(e.target.value)}
                    placeholder={
                      hasEnvCredentials
                        ? '（.env の設定を使用中）'
                        : '環境設定 > API で設定したパスワード'
                    }
                    autoComplete="current-password"
                    disabled={connectionState === 'connecting' || isGenerating}
                    className="w-full h-9 px-3 text-xs text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <span className="text-[11px] text-[#6B7280]">
                  VoiSona Talk の「編集 &gt; 環境設定 &gt; API」で REST API を有効化し、パスワードを設定した状態で接続してください。
                </span>
                <button
                  type="submit"
                  disabled={connectionState === 'connecting' || isGenerating}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                >
                  <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>接続してボイス取得</span>
                </button>
              </div>
            </form>

            <details className="text-xs text-[#4B5563] border border-[#E5E7EB] rounded-lg px-4 py-3 bg-white">
              <summary className="cursor-pointer font-medium text-[#111827] select-none">
                リモート環境から接続する場合（トンネリング手順）
              </summary>
              <div className="mt-3 space-y-2.5 text-xs leading-relaxed">
                <p>
                  クラウド上の画面から手元 PC の VoiSona Talk に接続する場合は、以下のコマンドでポート{' '}
                  <code className="font-mono text-[#111827]">32766</code>{' '}
                  を公開し、表示された{' '}
                  <code className="font-mono text-[#111827]">https://...</code>{' '}
                  を上の接続先 URL に入力してください（リモート WAV 取得には VoiSona Talk v1.3.7 以降が必要です）。
                </p>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#111827] text-[#F9FAFB] font-mono text-[11px]">
                    <code className="overflow-x-auto">{cloudflaredCmd}</code>
                    <button
                      type="button"
                      onClick={() => void handleCopyText('cf', cloudflaredCmd)}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] text-[#D1D5DB] hover:text-white shrink-0"
                    >
                      {copiedKey === 'cf' ? (
                        <Check className="w-3.5 h-3.5 text-[#34D399]" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedKey === 'cf' ? 'コピー済' : 'コピー'}</span>
                    </button>
                  </div>
                  <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#111827] text-[#F9FAFB] font-mono text-[11px]">
                    <code className="overflow-x-auto">{ngrokCmd}</code>
                    <button
                      type="button"
                      onClick={() => void handleCopyText('ngrok', ngrokCmd)}
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] text-[#D1D5DB] hover:text-white shrink-0"
                    >
                      {copiedKey === 'ngrok' ? (
                        <Check className="w-3.5 h-3.5 text-[#34D399]" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedKey === 'ngrok' ? 'コピー済' : 'コピー'}</span>
                    </button>
                  </div>
                </div>
              </div>
            </details>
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
            aria-controls="voisona-speaker-panel"
            className="w-full px-6 py-4 flex items-center justify-between gap-4 text-left hover:bg-[#F9FAFB] transition-colors"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h1 className="text-base font-semibold text-[#111827] tracking-tight">
                  話者とスタイルの選択
                </h1>
                <span className="text-xs text-[#6B7280] tabular-nums">
                  {connectionState === 'connecting'
                    ? 'ボイス一覧を取得中...'
                    : selectedVoice
                      ? '1名設定中'
                      : 'ボイス未取得'}
                </span>
              </div>

              {!showSpeakers && selectedVoice && (
                <p className="text-xs text-[#4B5563] truncate">
                  話者: {selectedVoice.displayName}（{resolvedStyleLabel}）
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
              id="voisona-speaker-panel"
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

                {/* Voice Select */}
                <div className="space-y-1">
                  <label
                    htmlFor="voisona-voice-select"
                    className="block text-[11px] font-medium text-[#6B7280]"
                  >
                    ボイスライブラリ
                  </label>
                  <select
                    id="voisona-voice-select"
                    value={selectedVoiceId}
                    onChange={(e) => handleVoiceChange(e.target.value)}
                    disabled={voices.length === 0 || isGenerating}
                    className="w-full h-10 px-3 text-sm text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF] transition-colors"
                  >
                    {voices.length === 0 ? (
                      <option value="">
                        {connectionState === 'connecting'
                          ? 'ボイスを取得中...'
                          : 'VoiSona Talk に接続してください'}
                      </option>
                    ) : (
                      voices.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.displayName}
                          {v.voiceVersion ? ` (v${v.voiceVersion})` : ''}
                          {v.styles.length > 0 ? `（${v.styles.length}スタイル）` : ''}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                {/* Style Select */}
                <div className="space-y-1">
                  <label
                    htmlFor="voisona-style-select"
                    className="block text-[11px] font-medium text-[#6B7280]"
                  >
                    スタイル（感情）
                  </label>
                  <select
                    id="voisona-style-select"
                    value={selectedStyleId}
                    onChange={(e) => setSelectedStyleId(e.target.value)}
                    disabled={!selectedVoice || isGenerating}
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
                  htmlFor="voisona-synthesis-text"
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
                  disabled={isGenerating || voice.isStreaming}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F9FAFB] disabled:opacity-45 transition-colors"
                >
                  <FileUp className="w-3.5 h-3.5 text-[#6B7280]" aria-hidden="true" />
                  <span>テキストファイル読込</span>
                </button>
                <VoiceInputTriggerButton
                  voice={voice}
                  disabled={isGenerating || isTesting}
                />
              </div>
              <span className="text-xs text-[#6B7280] font-mono tabular-nums">
                {nonEmptyLines.length} 行
                {loadedFileName ? ` · ${loadedFileName}` : ''}
              </span>
            </div>

            <VoiceInputStatusBanners voice={voice} />

            <textarea
              ref={mainTextareaRef}
              id="voisona-synthesis-text"
              rows={7}
              value={textInput}
              onChange={(e) => {
                setTextInput(e.target.value);
                voice.syncManualText(e.target.value);
                if (loadedFileName) setLoadedFileName(null);
              }}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              disabled={isGenerating}
              placeholder="ここに VoiSona Talk で読み上げたいテキストを入力してください（または .txt ファイルをドラッグ＆ドロップ）。&#10;改行ごとに音声ファイルを作成し、「まとめて作成」で 1 本の結合音声と SRT 字幕を同時生成できます。"
              className={`w-full px-4 py-3 text-sm text-[#111827] leading-relaxed border rounded-xl resize-y focus:bg-white focus:border-[#0F8A5F] focus:outline-none transition-colors placeholder:text-[#9CA3AF] disabled:opacity-60 ${
                isDraggingFile
                  ? 'border-[#0F8A5F] bg-[#0F8A5F]/5 ring-2 ring-[#0F8A5F]/20'
                  : voice.isVoiceInputActive
                    ? 'border-[#DC2626] bg-[#FEF2F2]/40'
                    : voice.voiceInputMethod === 'win-h' && voice.isWinHReady
                      ? 'border-[#0F8A5F] bg-[#ECFDF5]/40'
                      : 'border-[#D1D5DB] bg-[#F9FAFB]'
              }`}
            />

            {fileLoadError && (
              <p className="text-xs text-[#DC2626]">{fileLoadError}</p>
            )}

            {/* Output Format & Filename Preview */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-[#4B5563]">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-[#374151]">出力形式:</span>
                  <div className="inline-flex rounded-lg border border-[#D1D5DB] bg-[#F9FAFB] p-0.5">
                    {(
                      [
                        { value: 'mp3', label: 'MP3' },
                        { value: 'wav', label: 'WAV' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        disabled={isGenerating}
                        onClick={() => setAudioFormat(opt.value)}
                        className={`px-2.5 py-0.5 text-xs font-medium rounded-md transition-colors ${
                          audioFormat === opt.value
                            ? 'bg-[#0F8A5F] text-white'
                            : 'text-[#4B5563] hover:text-[#111827]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-[#374151]">区切り:</span>
                  <div className="inline-flex rounded-lg border border-[#D1D5DB] bg-[#F9FAFB] p-0.5">
                    {(
                      [
                        { value: '_', label: '_ 区切り' },
                        { value: '', label: '区切りなし' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        disabled={isGenerating}
                        onClick={() => setFilenameSeparator(opt.value)}
                        className={`px-2.5 py-0.5 text-xs font-medium rounded-md transition-colors ${
                          filenameSeparator === opt.value
                            ? 'bg-[#0F8A5F] text-white'
                            : 'text-[#4B5563] hover:text-[#111827]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <span className="text-[11px] text-[#6B7280] font-mono truncate max-w-full">
                保存名例: {sampleFilename}
              </span>
            </div>

            <VoiceAndStreamSettingsPanel
              voice={voice}
              idPrefix="voisona"
              disabled={isGenerating || isTesting}
            />
          </div>

          {/* Voice Parameters Accordion */}
          <div className="border border-[#E5E7EB] rounded-xl overflow-hidden">
            <button
              type="button"
              onClick={() => setShowParams((prev) => !prev)}
              className="w-full px-4 py-3 flex items-center justify-between gap-3 bg-[#F9FAFB] hover:bg-[#F3F4F6] transition-colors text-left"
            >
              <div className="flex items-center gap-2">
                <SlidersHorizontal
                  className="w-4 h-4 text-[#0F8A5F]"
                  aria-hidden="true"
                />
                <span className="text-xs font-semibold text-[#111827]">
                  音声詳細パラメータ（VoiSona Talk）
                </span>
                {isParamsCustomized && (
                  <span className="text-[11px] font-medium text-[#0F8A5F]">
                    · 変更あり
                  </span>
                )}
              </div>
              <span className="inline-flex items-center gap-1 text-xs text-[#6B7280]">
                <span>{showParams ? '閉じる' : '調整する'}</span>
                {showParams ? (
                  <ChevronUp className="w-4 h-4" aria-hidden="true" />
                ) : (
                  <ChevronDown className="w-4 h-4" aria-hidden="true" />
                )}
              </span>
            </button>

            {showParams && (
              <div className="p-4 bg-white border-t border-[#E5E7EB] space-y-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[#6B7280]">
                    VoiSona Talk の global_parameters に渡す値を調整します（既定値のままの項目は自動的に省略されます）。
                  </span>
                  <button
                    type="button"
                    onClick={handleResetParams}
                    disabled={!isParamsCustomized || isGenerating}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[#4B5563] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F9FAFB] disabled:opacity-40 whitespace-nowrap"
                  >
                    <RotateCcw className="w-3 h-3" aria-hidden="true" />
                    <span>既定値に戻す</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  <ParamSlider
                    id="voisona-speed"
                    label="話速 (speed)"
                    value={voiceParams.speed}
                    min={0.5}
                    max={2.0}
                    step={0.05}
                    display={`${voiceParams.speed.toFixed(2)}x`}
                    disabled={isGenerating}
                    onChange={(v) => setVoiceParams((p) => ({ ...p, speed: v }))}
                  />
                  <ParamSlider
                    id="voisona-pitch"
                    label="音高 (pitch)"
                    value={voiceParams.pitch}
                    min={-6.0}
                    max={6.0}
                    step={0.1}
                    display={voiceParams.pitch.toFixed(1)}
                    disabled={isGenerating}
                    onChange={(v) => setVoiceParams((p) => ({ ...p, pitch: v }))}
                  />
                  <ParamSlider
                    id="voisona-intonation"
                    label="抑揚 (intonation)"
                    value={voiceParams.intonation}
                    min={0.0}
                    max={2.0}
                    step={0.05}
                    display={voiceParams.intonation.toFixed(2)}
                    disabled={isGenerating}
                    onChange={(v) =>
                      setVoiceParams((p) => ({ ...p, intonation: v }))
                    }
                  />
                  <ParamSlider
                    id="voisona-alp"
                    label="声質 (alp)"
                    value={voiceParams.alp}
                    min={-1.0}
                    max={1.0}
                    step={0.05}
                    display={voiceParams.alp.toFixed(2)}
                    disabled={isGenerating}
                    onChange={(v) => setVoiceParams((p) => ({ ...p, alp: v }))}
                  />
                  <ParamSlider
                    id="voisona-huskiness"
                    label="ハスキー度 (huskiness)"
                    value={voiceParams.huskiness}
                    min={-20}
                    max={20}
                    step={1}
                    display={String(voiceParams.huskiness)}
                    disabled={isGenerating}
                    onChange={(v) =>
                      setVoiceParams((p) => ({ ...p, huskiness: v }))
                    }
                  />
                  <ParamSlider
                    id="voisona-volume"
                    label="音量 (volume)"
                    value={voiceParams.volume}
                    min={-8}
                    max={8}
                    step={0.5}
                    display={`${voiceParams.volume > 0 ? '+' : ''}${voiceParams.volume.toFixed(1)} dB`}
                    disabled={isGenerating}
                    onChange={(v) => setVoiceParams((p) => ({ ...p, volume: v }))}
                  />
                  {selectedStyleObj && (
                    <ParamSlider
                      id="voisona-style-value"
                      label={`スタイル強さ (${selectedStyleObj.name})`}
                      value={voiceParams.styleValue}
                      min={0.05}
                      max={1.0}
                      step={0.05}
                      display={voiceParams.styleValue.toFixed(2)}
                      disabled={isGenerating}
                      onChange={(v) =>
                        setVoiceParams((p) => ({ ...p, styleValue: v }))
                      }
                    />
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Progress Banners */}
          {testProgress && (
            <div className="space-y-2">
              <ProgressPanel
                percent={testPercent}
                stage={
                  testProgress.phase === 'loading'
                    ? `テスト再生の音声を合成中... (${testProgress.current}/${testProgress.total})`
                    : `テスト再生中... (${testProgress.current}/${testProgress.total})`
                }
                detail={`${testProgress.speakerLabel} — ${testProgress.lineText.slice(0, 40)}`}
              />
            </div>
          )}

          {testError && (
            <div className="p-3.5 rounded-lg border border-[#FCA5A5] bg-[#FEF2F2] text-xs text-[#991B1B] flex items-start gap-2">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
              <span className="break-all">{testError}</span>
            </div>
          )}

          {isGenerating && generationProgress && (
            <ProgressPanel
              percent={generationPercent}
              stage={
                isMergedGenerating
                  ? 'VoiSona Talk で音声を結合して作成中...'
                  : 'VoiSona Talk で音声を作成中...'
              }
              detail={`${generationProgress.current} / ${generationProgress.total} 行処理済み`}
            />
          )}

          <LiveStreamStatusPanel voice={voice} />

          {/* Action Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <span className="text-xs text-[#6B7280]">
              連携 API: VoiSona Talk REST API (/api/talk/v1/speech-syntheses)
              {connectedUrl && !isLocalConnection ? ' · リモート接続' : ''}
            </span>

            <div className="flex flex-wrap items-center gap-2">
              <LiveStreamActionButton voice={voice} compact />

              {isTesting ? (
                <button
                  type="button"
                  onClick={handleStopTest}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#DC2626] bg-white border border-[#FCA5A5] rounded-lg hover:bg-[#FEF2F2] transition-colors whitespace-nowrap"
                >
                  <Square className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>テスト停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!canRun}
                  onClick={() => void handleTestPlay()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                >
                  <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>テスト再生</span>
                </button>
              )}

              {isGenerating ? (
                <button
                  type="button"
                  onClick={handleCancelGeneration}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#DC2626] bg-white border border-[#FCA5A5] rounded-lg hover:bg-[#FEF2F2] transition-colors whitespace-nowrap"
                >
                  <Square className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>中止</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={!canRun || isTesting}
                    onClick={() => void handleSynthesize()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>個別に作成</span>
                  </button>

                  <button
                    type="button"
                    disabled={!canRun || isTesting}
                    onClick={() => void handleSynthesizeMerged()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap"
                  >
                    <Layers className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>まとめて作成（音声＋SRT）</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* History / Queue Card */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex items-center justify-between gap-4">
          <div className="flex items-baseline gap-2.5">
            <h2 className="text-sm font-semibold text-[#111827]">
              生成キュー・保存履歴（VoiSona Talk）
            </h2>
            <span className="text-xs text-[#6B7280] font-mono tabular-nums">
              {jobs.length} 件
            </span>
          </div>

          {jobs.length > 0 && (
            <button
              type="button"
              disabled={isGenerating}
              onClick={handleClearHistory}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-[#6B7280] hover:text-[#DC2626] disabled:opacity-45 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>履歴をクリア</span>
            </button>
          )}
        </div>

        {jobs.length === 0 ? (
          <div className="px-6 py-10 text-center text-xs text-[#6B7280]">
            上のテキストボックスに文章を入力し、「個別に作成」または「まとめて作成」を押すと VoiSona Talk で合成・保存されます。
          </div>
        ) : (
          <div className="divide-y divide-[#F3F4F6]">
            {jobs.map((job) => {
              const isPlaying = playingJobId === job.id;
              return (
                <div
                  key={job.id}
                  className="px-6 py-3.5 flex flex-wrap items-center justify-between gap-4"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <StatusIcon status={job.status} />
                      <span className="text-sm font-medium text-[#111827] truncate">
                        {job.text}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[#6B7280]">
                      <span>
                        {job.speakerName}（{job.styleName}）
                      </span>
                      {job.durationSec !== undefined && (
                        <span className="font-mono tabular-nums">
                          {job.durationSec.toFixed(1)}秒
                        </span>
                      )}
                      {job.filename && (
                        <span className="font-mono text-[11px] truncate max-w-[320px]">
                          {job.filename}
                        </span>
                      )}
                    </div>
                    {job.errorMessage && (
                      <p className="text-xs text-[#DC2626] break-all">
                        {job.errorMessage}
                      </p>
                    )}
                  </div>

                  {job.status === 'completed' && job.audioUrl && (
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleTogglePlay(job)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors"
                      >
                        {isPlaying ? (
                          <>
                            <Square className="w-3 h-3" aria-hidden="true" />
                            <span>停止</span>
                          </>
                        ) : (
                          <>
                            <Play className="w-3 h-3" aria-hidden="true" />
                            <span>再生</span>
                          </>
                        )}
                      </button>

                      {job.filename && (
                        <button
                          type="button"
                          onClick={() =>
                            triggerBrowserDownload(job.audioUrl!, job.filename!)
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors"
                        >
                          <Download className="w-3 h-3" aria-hidden="true" />
                          <span>保存</span>
                        </button>
                      )}

                      {job.srtUrl && job.srtFilename && (
                        <button
                          type="button"
                          onClick={() =>
                            triggerBrowserDownload(job.srtUrl!, job.srtFilename!)
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors"
                        >
                          <FileText className="w-3 h-3" aria-hidden="true" />
                          <span>SRT保存</span>
                        </button>
                      )}

                      {onSendToVideo && job.srtContent && job.srtFilename && (
                        <button
                          type="button"
                          onClick={() => handleSendToVideo(job)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-lg transition-colors"
                        >
                          <Film className="w-3 h-3" aria-hidden="true" />
                          <span>動画作成へ</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

interface ParamSliderProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  disabled?: boolean;
  onChange: (value: number) => void;
}

function ParamSlider({
  id,
  label,
  value,
  min,
  max,
  step,
  display,
  disabled,
  onChange,
}: ParamSliderProps) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <label htmlFor={id} className="font-medium text-[#374151]">
          {label}
        </label>
        <span className="font-mono tabular-nums text-[#111827]">{display}</span>
      </div>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-[#0F8A5F] cursor-pointer disabled:opacity-50"
      />
    </div>
  );
}

function StatusIcon({ status }: { status: JobStatus }) {
  switch (status) {
    case 'completed':
      return (
        <CheckCircle2
          className="w-4 h-4 text-[#16A34A] shrink-0"
          aria-hidden="true"
        />
      );
    case 'error':
      return (
        <AlertCircle
          className="w-4 h-4 text-[#DC2626] shrink-0"
          aria-hidden="true"
        />
      );
    case 'cancelled':
      return (
        <XCircle
          className="w-4 h-4 text-[#9CA3AF] shrink-0"
          aria-hidden="true"
        />
      );
    case 'synthesizing':
    case 'querying':
      return (
        <Loader2
          className="w-4 h-4 text-[#0F8A5F] animate-spin shrink-0"
          aria-hidden="true"
        />
      );
    default:
      return (
        <Clock
          className="w-4 h-4 text-[#9CA3AF] shrink-0"
          aria-hidden="true"
        />
      );
  }
}

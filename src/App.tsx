import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ArrowLeft } from 'lucide-react';
import type {
  ActiveTab,
  ApiEndpoint,
  AudioFormat,
  ConnectionState,
  FilenameSeparator,
  ResolvedEndpoints,
  Speaker,
  SpeakerSlot,
  SpeakerSlotNumber,
  SpeakerStyle,
  SynthesisJob,
  VoiceParams,
} from './types/voicevox';
import {
  DEFAULT_VOICEVOX_PARAMS,
  DEFAULT_VOICEVOX_URL,
  VOICEVOX_NATIVE_DEFAULTS,
  applySpeakerPriority,
  buildAudioFilename,
  buildSrtFromLineDurations,
  convertWavBlobToMp3,
  createAudioQuery,
  fetchAvailableApis,
  fetchSpeakers,
  fetchVoicevoxPriorityConfig,
  getWavBlobDurationSeconds,
  mergeVoicevoxParams,
  mergeWavBlobs,
  normalizeBaseUrl,
  pickRandomSpeakersWithoutDuplicates,
  sanitizeFilenameSegment,
  synthesizeAudio,
  triggerBrowserDownload,
} from './services/voicevoxApi';
import { Sidebar } from './components/Sidebar';
import { SynthesisWorkspace } from './components/SynthesisWorkspace';
import { TranscriptionWorkspace } from './components/TranscriptionWorkspace';
import { PseudoTranscriptionWorkspace } from './components/PseudoTranscriptionWorkspace';
import {
  VideoCreatorWorkspace,
  type ImportedVideoFiles,
} from './components/VideoCreatorWorkspace';
import { SpeakersDirectory } from './components/SpeakersDirectory';
import { ApiDirectory } from './components/ApiDirectory';
import { ExternalTtsWorkspace } from './components/ExternalTtsWorkspace';
import { VoiSonaWorkspace } from './components/VoiSonaWorkspace';

const DEFAULT_ENDPOINTS: ResolvedEndpoints = {
  speakersPath: '/speakers',
  audioQueryPath: '/audio_query',
  synthesisPath: '/synthesis',
};

const INITIAL_SPEAKER_SLOTS: SpeakerSlot[] = [
  { slotNumber: 1, speakerUuid: '', styleId: null },
  { slotNumber: 2, speakerUuid: '', styleId: null },
  { slotNumber: 3, speakerUuid: '', styleId: null },
  { slotNumber: 4, speakerUuid: '', styleId: null },
];

function buildPairedDefaultSlots(
  prioritySpeakers: Speaker[],
  allSpeakers: Speaker[],
  preferredStyleByUuid: Map<string, number>
): SpeakerSlot[] {
  if (allSpeakers.length === 0) {
    return INITIAL_SPEAKER_SLOTS.map((slot) => ({ ...slot }));
  }

  const [firstPicked, secondPicked] = pickRandomSpeakersWithoutDuplicates(
    prioritySpeakers,
    allSpeakers,
    2
  );
  const firstSpeaker = firstPicked ?? allSpeakers[0];
  const secondSpeaker = secondPicked ?? firstSpeaker;
  const assignmentBySlot: Record<SpeakerSlotNumber, Speaker> = {
    1: firstSpeaker,
    2: secondSpeaker,
    3: firstSpeaker,
    4: secondSpeaker,
  };

  return ([1, 2, 3, 4] as const).map((slotNumber) => {
    const speaker = assignmentBySlot[slotNumber];
    return {
      slotNumber,
      speakerUuid: speaker.speaker_uuid,
      styleId:
        preferredStyleByUuid.get(speaker.speaker_uuid) ??
        speaker.styles[0]?.id ??
        null,
    };
  });
}

const TAB_LABELS: Record<ActiveTab, string> = {
  synthesis: '音声作成',
  cevio: 'Cevio AI',
  voisona: 'VoiSona Talk',
  transcribe: '文字起こし',
  pseudoTranscribe: '議事文字起こし',
  video: '動画作成',
  speakers: '話者・スタイル一覧',
  apis: '利用可能なAPI一覧',
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('synthesis');
  const [baseUrl, setBaseUrl] = useState<string>(DEFAULT_VOICEVOX_URL);
  const [connectionState, setConnectionState] = useState<ConnectionState>('idle');
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [viaProxy, setViaProxy] = useState<boolean>(false);
  const [engineVersion, setEngineVersion] = useState<string>('');

  const [endpoints, setEndpoints] = useState<ApiEndpoint[]>([]);
  const [resolvedEndpoints, setResolvedEndpoints] =
    useState<ResolvedEndpoints>(DEFAULT_ENDPOINTS);
  const [speakers, setSpeakers] = useState<Speaker[]>([]);
  const [speakerSlots, setSpeakerSlots] =
    useState<SpeakerSlot[]>(INITIAL_SPEAKER_SLOTS);

  const [textInput, setTextInput] = useState<string>('');
  const [filenameSeparator, setFilenameSeparator] =
    useState<FilenameSeparator>('_');
  const [audioFormat, setAudioFormat] = useState<AudioFormat>('wav');
  const [voiceParams, setVoiceParams] = useState<VoiceParams>(
    DEFAULT_VOICEVOX_PARAMS
  );
  const [configDefaultVoiceParams, setConfigDefaultVoiceParams] =
    useState<VoiceParams>(DEFAULT_VOICEVOX_PARAMS);
  const [isReloadingVoiceParamsConfig, setIsReloadingVoiceParamsConfig] =
    useState<boolean>(false);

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
  const [jobs, setJobs] = useState<SynthesisJob[]>([]);
  const [playingJobId, setPlayingJobId] = useState<string | null>(null);
  const [importedVideoFiles, setImportedVideoFiles] =
    useState<ImportedVideoFiles | null>(null);

  const connectAbortRef = useRef<AbortController | null>(null);
  const synthesisAbortRef = useRef<AbortController | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const createdUrlsRef = useRef<Set<string>>(new Set());
  const prioritySpeakersRef = useRef<Speaker[]>([]);
  const preferredStyleByUuidRef = useRef<Map<string, number>>(new Map());

  const totalStyles = useMemo(
    () => speakers.reduce((sum, sp) => sum + sp.styles.length, 0),
    [speakers]
  );

  const initializeEngine = useCallback(async (targetUrl: string) => {
    connectAbortRef.current?.abort();
    const controller = new AbortController();
    connectAbortRef.current = controller;

    const cleanUrl = normalizeBaseUrl(targetUrl);
    setBaseUrl(cleanUrl);
    setConnectionState('connecting');
    setConnectionError(null);

    try {
      // Step 1: Access /docs#/ and retrieve available APIs
      const discovery = await fetchAvailableApis(cleanUrl, controller.signal);
      setEndpoints(discovery.endpoints);
      setResolvedEndpoints(discovery.resolved);
      setEngineVersion(discovery.engineVersion);
      setViaProxy(discovery.viaProxy);

      // Step 2: After API list retrieval, access /speakers and apply priority-speakers.json order & defaultParams
      const [rawSpeakerList, priorityConfig] = await Promise.all([
        fetchSpeakers(
          cleanUrl,
          discovery.resolved.speakersPath,
          controller.signal
        ),
        fetchVoicevoxPriorityConfig(controller.signal),
      ]);
      const resolvedDefaultParams = mergeVoicevoxParams(
        priorityConfig.defaultParams
      );
      setConfigDefaultVoiceParams(resolvedDefaultParams);
      setVoiceParams(resolvedDefaultParams);

      const {
        orderedSpeakers: speakerList,
        prioritySpeakers,
        preferredStyleByUuid,
      } = applySpeakerPriority(rawSpeakerList, priorityConfig.prioritySpeakers);
      setSpeakers(speakerList);
      prioritySpeakersRef.current = prioritySpeakers;
      preferredStyleByUuidRef.current = preferredStyleByUuid;

      // Initialize 4 speaker slots by randomly selecting 2 distinct priority speakers:
      // 1st speaker -> Slot 1 & Slot 3, 2nd speaker -> Slot 2 & Slot 4
      // (preserve valid existing selections on reconnect)
      setSpeakerSlots((prevSlots) => {
        if (speakerList.length === 0) {
          return prevSlots.map((slot) => ({
            ...slot,
            speakerUuid: '',
            styleId: null,
          }));
        }

        const hasExistingSelection = prevSlots.some((slot) =>
          speakerList.some((s) => s.speaker_uuid === slot.speakerUuid)
        );
        if (!hasExistingSelection) {
          return buildPairedDefaultSlots(
            prioritySpeakers,
            speakerList,
            preferredStyleByUuid
          );
        }

        const fallbackSlots = buildPairedDefaultSlots(
          prioritySpeakers,
          speakerList,
          preferredStyleByUuid
        );

        return prevSlots.map((slot, index) => {
          const existingSpeaker = speakerList.find(
            (s) => s.speaker_uuid === slot.speakerUuid
          );
          if (existingSpeaker) {
            const styleValid = existingSpeaker.styles.some(
              (st) => st.id === slot.styleId
            );
            return {
              ...slot,
              speakerUuid: existingSpeaker.speaker_uuid,
              styleId: styleValid
                ? slot.styleId
                : (preferredStyleByUuid.get(existingSpeaker.speaker_uuid) ??
                  existingSpeaker.styles[0]?.id ??
                  null),
            };
          }

          return fallbackSlots[index] ?? slot;
        });
      });

      setConnectionState('connected');
    } catch (err) {
      if (controller.signal.aborted) return;
      const message =
        err instanceof Error ? err.message : 'エンジン接続中にエラーが発生しました。';
      setConnectionError(message);
      setConnectionState('error');
    }
  }, []);

  // Automatically load config defaults and connect on startup
  useEffect(() => {
    const configController = new AbortController();
    fetchVoicevoxPriorityConfig(configController.signal)
      .then((priorityConfig) => {
        if (configController.signal.aborted) return;
        const resolved = mergeVoicevoxParams(priorityConfig.defaultParams);
        setConfigDefaultVoiceParams(resolved);
        setVoiceParams(resolved);
      })
      .catch(() => {});

    void initializeEngine(DEFAULT_VOICEVOX_URL);
    return () => {
      configController.abort();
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
  }, [initializeEngine]);

  const handleReloadVoiceParamsConfig = useCallback(async () => {
    setIsReloadingVoiceParamsConfig(true);
    try {
      const priorityConfig = await fetchVoicevoxPriorityConfig();
      const resolved = mergeVoicevoxParams(priorityConfig.defaultParams);
      setConfigDefaultVoiceParams(resolved);
      setVoiceParams(resolved);
      if (speakers.length > 0) {
        const {
          orderedSpeakers,
          prioritySpeakers,
          preferredStyleByUuid,
        } = applySpeakerPriority(speakers, priorityConfig.prioritySpeakers);
        setSpeakers(orderedSpeakers);
        prioritySpeakersRef.current = prioritySpeakers;
        preferredStyleByUuidRef.current = preferredStyleByUuid;
      }
    } finally {
      setIsReloadingVoiceParamsConfig(false);
    }
  }, [speakers]);

  const handleSlotSpeakerChange = useCallback(
    (slotNumber: SpeakerSlotNumber, uuid: string) => {
      const found = speakers.find((s) => s.speaker_uuid === uuid);
      setSpeakerSlots((prev) =>
        prev.map((slot) =>
          slot.slotNumber === slotNumber
            ? {
                ...slot,
                speakerUuid: uuid,
                styleId: found ? (found.styles[0]?.id ?? null) : null,
              }
            : slot
        )
      );
    },
    [speakers]
  );

  const handleSlotStyleChange = useCallback(
    (slotNumber: SpeakerSlotNumber, styleId: number) => {
      setSpeakerSlots((prev) =>
        prev.map((slot) =>
          slot.slotNumber === slotNumber ? { ...slot, styleId } : slot
        )
      );
    },
    []
  );

  const handleRandomizeSpeakers = useCallback(() => {
    if (speakers.length === 0) return;
    setSpeakerSlots(
      buildPairedDefaultSlots(
        prioritySpeakersRef.current,
        speakers,
        preferredStyleByUuidRef.current
      )
    );
  }, [speakers]);

  const handleSelectSpeakerStyleForSlot = useCallback(
    (slotNumber: SpeakerSlotNumber, uuid: string, styleId: number) => {
      setSpeakerSlots((prev) =>
        prev.map((slot) =>
          slot.slotNumber === slotNumber
            ? { ...slot, speakerUuid: uuid, styleId }
            : slot
        )
      );
      setActiveTab('synthesis');
    },
    []
  );

  const stopPlayback = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    setPlayingJobId(null);
  }, []);

  const handleTogglePlay = useCallback(
    (job: SynthesisJob) => {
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
        setPlayingJobId(null);
        audioRef.current = null;
      };
      audio.onerror = () => {
        setPlayingJobId(null);
        audioRef.current = null;
      };
      void audio.play().catch(() => {
        setPlayingJobId(null);
        audioRef.current = null;
      });
    },
    [playingJobId, stopPlayback]
  );

  const handleDownloadAgain = useCallback((job: SynthesisJob) => {
    if (!job.audioUrl || !job.filename) return;
    triggerBrowserDownload(job.audioUrl, job.filename);
  }, []);

  const handleDownloadSrt = useCallback((job: SynthesisJob) => {
    if (!job.srtUrl || !job.srtFilename) return;
    triggerBrowserDownload(job.srtUrl, job.srtFilename);
  }, []);

  const handleSendMergedJobToVideo = useCallback((job: SynthesisJob) => {
    if (!job.srtContent || !job.srtFilename) return;
    const srtText = job.srtContent.endsWith('\n')
      ? job.srtContent
      : `${job.srtContent}\n`;
    const srtFile = new File([srtText], job.srtFilename, {
      type: 'application/x-subrip;charset=utf-8',
    });
    const audioFile =
      job.audioBlob && job.filename
        ? new File([job.audioBlob], job.filename, {
            type:
              job.filename.toLowerCase().endsWith('.mp3')
                ? 'audio/mpeg'
                : 'audio/wav',
          })
        : null;
    setImportedVideoFiles({
      id: Date.now(),
      audioFile,
      srtFile,
    });
    setActiveTab('video');
  }, []);

  const handleClearHistory = useCallback(() => {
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
  }, [stopPlayback]);

  const handleCancelGeneration = useCallback(() => {
    synthesisAbortRef.current?.abort();
  }, []);

  const handleStopTest = useCallback(() => {
    testAbortRef.current?.abort();
    testAbortRef.current = null;
    stopPlayback();
    setIsTesting(false);
    setTestProgress(null);
  }, [stopPlayback]);

  const handleTestPlay = useCallback(async () => {
    const activeSlots: {
      slotNumber: SpeakerSlotNumber;
      speaker: Speaker;
      style: SpeakerStyle;
    }[] = [];

    for (const slot of speakerSlots) {
      if (!slot.speakerUuid || slot.styleId === null) continue;
      const speaker = speakers.find((s) => s.speaker_uuid === slot.speakerUuid);
      const style = speaker?.styles.find((st) => st.id === slot.styleId);
      if (speaker && style) {
        activeSlots.push({
          slotNumber: slot.slotNumber,
          speaker,
          style,
        });
      }
    }

    if (activeSlots.length === 0) return;

    const lines = textInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) return;

    stopPlayback();
    testAbortRef.current?.abort();
    const controller = new AbortController();
    testAbortRef.current = controller;

    setTestError(null);
    setIsTesting(true);

    const safePreSilence =
      Number.isFinite(voiceParams.prePhonemeLength) &&
      voiceParams.prePhonemeLength >= 0
        ? voiceParams.prePhonemeLength
        : 0.1;
    const safePostSilence =
      Number.isFinite(voiceParams.postPhonemeLength) &&
      voiceParams.postPhonemeLength >= 0
        ? voiceParams.postPhonemeLength
        : 1.0;

    const synthesizeLine = async (index: number): Promise<Blob> => {
      const assigned = activeSlots[index % activeSlots.length];
      const query = await createAudioQuery(
        baseUrl,
        resolvedEndpoints.audioQueryPath,
        lines[index],
        assigned.style.id,
        controller.signal
      );
      const synthesisPayload = {
        ...query,
        speedScale: voiceParams.speedScale,
        pitchScale: voiceParams.pitchScale,
        intonationScale: voiceParams.intonationScale,
        volumeScale: voiceParams.volumeScale,
        prePhonemeLength: safePreSilence,
        postPhonemeLength: safePostSilence,
      };
      const { blob } = await synthesizeAudio(
        baseUrl,
        resolvedEndpoints.synthesisPath,
        synthesisPayload,
        assigned.style.id,
        controller.signal
      );
      return blob;
    };

    const playBlob = (blob: Blob): Promise<void> =>
      new Promise((resolve, reject) => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        audioRef.current = audio;

        const cleanup = () => {
          controller.signal.removeEventListener('abort', onAbort);
          audio.onended = null;
          audio.onerror = null;
          if (audioRef.current === audio) {
            audioRef.current = null;
          }
          URL.revokeObjectURL(url);
        };

        const onAbort = () => {
          audio.pause();
          audio.currentTime = 0;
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
          reject(new Error('音声のブラウザ再生に失敗しました。'));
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

    try {
      // Pipelined streaming: prefetch the next line while the current line plays
      let nextTask: Promise<{ blob?: Blob; error?: unknown }> | null =
        synthesizeLine(0).then(
          (blob) => ({ blob }),
          (error) => ({ error })
        );

      for (let i = 0; i < lines.length; i++) {
        if (controller.signal.aborted) break;

        const assigned = activeSlots[i % activeSlots.length];
        const speakerLabel = `話者${assigned.slotNumber}: ${assigned.speaker.name}（${assigned.style.name}）`;

        setTestProgress({
          current: i + 1,
          total: lines.length,
          lineText: lines[i],
          speakerLabel,
          phase: 'loading',
        });

        const result = await nextTask!;
        if (controller.signal.aborted) break;
        if (result.error) {
          throw result.error;
        }

        // Start fetching next line in the background while current line plays
        nextTask =
          i + 1 < lines.length
            ? synthesizeLine(i + 1).then(
                (blob) => ({ blob }),
                (error) => ({ error })
              )
            : null;

        setTestProgress({
          current: i + 1,
          total: lines.length,
          lineText: lines[i],
          speakerLabel,
          phase: 'playing',
        });

        await playBlob(result.blob!);
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        const message =
          err instanceof Error
            ? err.message
            : 'テスト再生中にエラーが発生しました。';
        setTestError(message);
      }
    } finally {
      if (testAbortRef.current === controller) {
        testAbortRef.current = null;
      }
      setIsTesting(false);
      setTestProgress(null);
    }
  }, [
    baseUrl,
    resolvedEndpoints.audioQueryPath,
    resolvedEndpoints.synthesisPath,
    speakerSlots,
    speakers,
    stopPlayback,
    textInput,
    voiceParams,
  ]);

  const handleSynthesize = useCallback(async () => {
    const activeSlots: {
      slotNumber: SpeakerSlotNumber;
      speaker: Speaker;
      style: SpeakerStyle;
    }[] = [];

    for (const slot of speakerSlots) {
      if (!slot.speakerUuid || slot.styleId === null) continue;
      const speaker = speakers.find((s) => s.speaker_uuid === slot.speakerUuid);
      const style = speaker?.styles.find((st) => st.id === slot.styleId);
      if (speaker && style) {
        activeSlots.push({
          slotNumber: slot.slotNumber,
          speaker,
          style,
        });
      }
    }

    if (activeSlots.length === 0) return;

    const lines = textInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) return;

    const controller = new AbortController();
    synthesisAbortRef.current = controller;

    const batchId = Date.now();
    const newJobs: SynthesisJob[] = lines.map((line, index) => {
      const assigned = activeSlots[index % activeSlots.length];
      return {
        id: `${batchId}-${index}`,
        lineNumber: index + 1,
        slotNumber: assigned.slotNumber,
        text: line,
        speakerName: assigned.speaker.name,
        styleName: assigned.style.name,
        styleId: assigned.style.id,
        status: 'queued',
      };
    });

    setJobs((prev) => [...newJobs, ...prev]);
    setIsGenerating(true);
    setGenerationMode('single');
    setGenerationProgress({ current: 0, total: newJobs.length });

    const updateJob = (id: string, patch: Partial<SynthesisJob>) => {
      setJobs((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
      );
    };

    const safePreSilence =
      Number.isFinite(voiceParams.prePhonemeLength) &&
      voiceParams.prePhonemeLength >= 0
        ? voiceParams.prePhonemeLength
        : 0.1;
    const safePostSilence =
      Number.isFinite(voiceParams.postPhonemeLength) &&
      voiceParams.postPhonemeLength >= 0
        ? voiceParams.postPhonemeLength
        : 1.0;

    for (let i = 0; i < newJobs.length; i++) {
      const job = newJobs[i];
      if (controller.signal.aborted) {
        updateJob(job.id, { status: 'cancelled' });
        continue;
      }

      setGenerationProgress({ current: i + 1, total: newJobs.length });

      try {
        // Step A: Create AudioQuery from single line + assigned slot's speaker style
        updateJob(job.id, { status: 'querying' });
        const query = await createAudioQuery(
          baseUrl,
          resolvedEndpoints.audioQueryPath,
          job.text,
          job.styleId,
          controller.signal
        );

        const synthesisPayload = {
          ...query,
          speedScale: voiceParams.speedScale,
          pitchScale: voiceParams.pitchScale,
          intonationScale: voiceParams.intonationScale,
          volumeScale: voiceParams.volumeScale,
          prePhonemeLength: safePreSilence,
          postPhonemeLength: safePostSilence,
        };

        // Step B: Synthesize WAV audio using the received AudioQuery
        updateJob(job.id, { status: 'synthesizing' });
        const { blob, receivedAt } = await synthesizeAudio(
          baseUrl,
          resolvedEndpoints.synthesisPath,
          synthesisPayload,
          job.styleId,
          controller.signal
        );

        // Step C: Convert to MP3 if selected, build filename, and save to Downloads
        const durationSec = await getWavBlobDurationSeconds(blob).catch(() => undefined);
        const outputBlob =
          audioFormat === 'mp3' ? await convertWavBlobToMp3(blob) : blob;
        const filename = buildAudioFilename(
          job.text,
          job.speakerName,
          receivedAt,
          filenameSeparator,
          audioFormat
        );
        const audioUrl = URL.createObjectURL(outputBlob);
        createdUrlsRef.current.add(audioUrl);

        triggerBrowserDownload(audioUrl, filename);

        updateJob(job.id, {
          status: 'completed',
          filename,
          receivedAt,
          audioUrl,
          audioBlob: outputBlob,
          durationSec,
        });

        // Slight spacing between consecutive downloads to prevent browser download throttling
        if (i < newJobs.length - 1 && !controller.signal.aborted) {
          await sleep(260);
        }
      } catch (err) {
        if (controller.signal.aborted) {
          updateJob(job.id, { status: 'cancelled' });
        } else {
          const message =
            err instanceof Error ? err.message : '音声作成に失敗しました。';
          updateJob(job.id, { status: 'error', errorMessage: message });
        }
      }
    }

    setIsGenerating(false);
    setGenerationMode(null);
    setGenerationProgress(null);
    synthesisAbortRef.current = null;
  }, [
    audioFormat,
    baseUrl,
    filenameSeparator,
    resolvedEndpoints.audioQueryPath,
    resolvedEndpoints.synthesisPath,
    speakerSlots,
    speakers,
    textInput,
    voiceParams,
  ]);

  const handleSynthesizeMerged = useCallback(async () => {
    const activeSlots: {
      slotNumber: SpeakerSlotNumber;
      speaker: Speaker;
      style: SpeakerStyle;
    }[] = [];

    for (const slot of speakerSlots) {
      if (!slot.speakerUuid || slot.styleId === null) continue;
      const speaker = speakers.find((s) => s.speaker_uuid === slot.speakerUuid);
      const style = speaker?.styles.find((st) => st.id === slot.styleId);
      if (speaker && style) {
        activeSlots.push({
          slotNumber: slot.slotNumber,
          speaker,
          style,
        });
      }
    }

    if (activeSlots.length === 0) return;

    const lines = textInput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) return;

    const controller = new AbortController();
    synthesisAbortRef.current = controller;

    const uniqueSpeakerNames = Array.from(
      new Set(
        lines.map(
          (_, idx) => activeSlots[idx % activeSlots.length].speaker.name
        )
      )
    );
    const speakerSummary =
      uniqueSpeakerNames.length === 1
        ? uniqueSpeakerNames[0]
        : `${uniqueSpeakerNames[0]}他${uniqueSpeakerNames.length - 1}名`;

    const textSummary =
      lines.length === 1
        ? lines[0]
        : `${sanitizeFilenameSegment(lines[0], 30)}他${lines.length - 1}行`;

    const mergedJobId = `merged-${Date.now()}`;
    const mergedJob: SynthesisJob = {
      id: mergedJobId,
      lineNumber: 1,
      slotNumber: activeSlots[0].slotNumber,
      isMerged: true,
      mergedLineCount: lines.length,
      text:
        lines.length === 1
          ? lines[0]
          : `${lines[0]}（全${lines.length}行を結合）`,
      speakerName: speakerSummary,
      styleName:
        uniqueSpeakerNames.length === 1
          ? activeSlots[0].style.name
          : '複数話者',
      styleId: activeSlots[0].style.id,
      status: 'queued',
    };

    setJobs((prev) => [mergedJob, ...prev]);
    setIsGenerating(true);
    setGenerationMode('merged');
    setGenerationProgress({ current: 0, total: lines.length });

    const updateMergedJob = (patch: Partial<SynthesisJob>) => {
      setJobs((prev) =>
        prev.map((item) =>
          item.id === mergedJobId ? { ...item, ...patch } : item
        )
      );
    };

    const safePreSilence =
      Number.isFinite(voiceParams.prePhonemeLength) &&
      voiceParams.prePhonemeLength >= 0
        ? voiceParams.prePhonemeLength
        : 0.1;
    const safePostSilence =
      Number.isFinite(voiceParams.postPhonemeLength) &&
      voiceParams.postPhonemeLength >= 0
        ? voiceParams.postPhonemeLength
        : 1.0;

    try {
      const blobs = new Array<Blob>(lines.length);
      const lineTimings = new Array<{ text: string; durationSec: number }>(
        lines.length
      );
      let lastReceivedAt = new Date();
      let nextIndex = 0;
      let completedCount = 0;
      let firstError: unknown = null;

      const workerAbort = new AbortController();
      const onParentAbort = () => workerAbort.abort();
      controller.signal.addEventListener('abort', onParentAbort, { once: true });

      updateMergedJob({ status: 'synthesizing' });

      const concurrency = Math.min(3, lines.length);
      const runWorker = async () => {
        while (true) {
          if (workerAbort.signal.aborted) return;
          const i = nextIndex++;
          if (i >= lines.length) return;

          const assigned = activeSlots[i % activeSlots.length];
          try {
            const query = await createAudioQuery(
              baseUrl,
              resolvedEndpoints.audioQueryPath,
              lines[i],
              assigned.style.id,
              workerAbort.signal
            );

            const synthesisPayload = {
              ...query,
              speedScale: voiceParams.speedScale,
              pitchScale: voiceParams.pitchScale,
              intonationScale: voiceParams.intonationScale,
              volumeScale: voiceParams.volumeScale,
              prePhonemeLength: safePreSilence,
              postPhonemeLength: safePostSilence,
            };

            const { blob, receivedAt } = await synthesizeAudio(
              baseUrl,
              resolvedEndpoints.synthesisPath,
              synthesisPayload,
              assigned.style.id,
              workerAbort.signal
            );

            const lineDurationSec = await getWavBlobDurationSeconds(blob);
            blobs[i] = blob;
            lineTimings[i] = { text: lines[i], durationSec: lineDurationSec };
            if (receivedAt > lastReceivedAt) {
              lastReceivedAt = receivedAt;
            }
            completedCount += 1;
            if (!workerAbort.signal.aborted) {
              setGenerationProgress({ current: completedCount, total: lines.length });
            }
          } catch (err) {
            if (!firstError && !controller.signal.aborted) {
              firstError = err;
            }
            workerAbort.abort();
            return;
          }
        }
      };

      try {
        await Promise.all(
          Array.from({ length: concurrency }, () => runWorker())
        );
      } finally {
        controller.signal.removeEventListener('abort', onParentAbort);
      }

      if (controller.signal.aborted) {
        updateMergedJob({ status: 'cancelled' });
        return;
      }
      if (firstError) {
        throw firstError;
      }

      const totalDurationSec = lineTimings.reduce(
        (sum, item) => sum + item.durationSec,
        0
      );

      const mergedWavBlob = await mergeWavBlobs(blobs);
      const outputBlob =
        audioFormat === 'mp3'
          ? await convertWavBlobToMp3(mergedWavBlob)
          : mergedWavBlob;
      const filename = buildAudioFilename(
        textSummary,
        speakerSummary,
        lastReceivedAt,
        filenameSeparator,
        audioFormat
      );
      const audioUrl = URL.createObjectURL(outputBlob);
      createdUrlsRef.current.add(audioUrl);

      const srtContent = buildSrtFromLineDurations(lineTimings);
      const srtFilename = filename.replace(/\.(wav|mp3)$/i, '.srt');
      const srtBlob = new Blob(
        [srtContent.endsWith('\n') ? srtContent : `${srtContent}\n`],
        { type: 'application/x-subrip;charset=utf-8' }
      );
      const srtUrl = URL.createObjectURL(srtBlob);
      createdUrlsRef.current.add(srtUrl);

      triggerBrowserDownload(audioUrl, filename);
      await sleep(260);
      if (!controller.signal.aborted) {
        triggerBrowserDownload(srtUrl, srtFilename);
      }

      updateMergedJob({
        status: 'completed',
        filename,
        receivedAt: lastReceivedAt,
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
        const message =
          err instanceof Error
            ? err.message
            : 'まとめて作成中にエラーが発生しました。';
        updateMergedJob({ status: 'error', errorMessage: message });
      }
    } finally {
      setIsGenerating(false);
      setGenerationMode(null);
      setGenerationProgress(null);
      synthesisAbortRef.current = null;
    }
  }, [
    audioFormat,
    baseUrl,
    filenameSeparator,
    resolvedEndpoints.audioQueryPath,
    resolvedEndpoints.synthesisPath,
    speakerSlots,
    speakers,
    textInput,
    voiceParams,
  ]);

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-[#F8F9FA] text-[#111827]">
      <Sidebar
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        baseUrl={baseUrl}
        onReconnect={(nextUrl) => void initializeEngine(nextUrl)}
        connectionState={connectionState}
        viaProxy={viaProxy}
        apiCount={endpoints.length}
        speakerCount={speakers.length}
        styleCount={totalStyles}
        engineVersion={engineVersion}
      />

      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract: Breadcrumb on left, single contextual action on right */}
        <header className="h-16 px-6 bg-white border-b border-[#E5E7EB] flex items-center justify-between gap-8 shrink-0">
          <div className="flex items-center gap-2 text-sm min-w-0">
            <span className="text-[#6B7280] whitespace-nowrap">
              VV Studio
            </span>
            <span className="text-[#D1D5DB]" aria-hidden="true">
              /
            </span>
            <span className="font-semibold text-[#111827] truncate">
              {TAB_LABELS[activeTab]}
            </span>
          </div>

          <div className="shrink-0">
            {activeTab === 'synthesis' ? (
              <button
                type="button"
                onClick={() => void initializeEngine(baseUrl)}
                disabled={connectionState === 'connecting' || isGenerating}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${
                    connectionState === 'connecting' ? 'animate-spin' : ''
                  }`}
                  aria-hidden="true"
                />
                <span>エンジン再読込</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setActiveTab('synthesis')}
                className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-lg transition-colors whitespace-nowrap"
              >
                <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                <span>音声作成へ戻る</span>
              </button>
            )}
          </div>
        </header>

        {/* Main Viewport */}
        <main className="flex-1 overflow-y-auto">
          {activeTab === 'synthesis' && (
            <SynthesisWorkspace
              connectionState={connectionState}
              connectionError={connectionError}
              onRetryConnection={() => void initializeEngine(baseUrl)}
              onConnectWithUrl={(nextUrl) => void initializeEngine(nextUrl)}
              speakers={speakers}
              speakerSlots={speakerSlots}
              onSlotSpeakerChange={handleSlotSpeakerChange}
              onSlotStyleChange={handleSlotStyleChange}
              onRandomizeSpeakers={handleRandomizeSpeakers}
              textInput={textInput}
              onTextChange={setTextInput}
              filenameSeparator={filenameSeparator}
              onSeparatorChange={setFilenameSeparator}
              audioFormat={audioFormat}
              onAudioFormatChange={setAudioFormat}
              voiceParams={voiceParams}
              configDefaultVoiceParams={configDefaultVoiceParams}
              isReloadingVoiceParamsConfig={isReloadingVoiceParamsConfig}
              onVoiceParamsChange={setVoiceParams}
              onReloadVoiceParamsConfig={() =>
                void handleReloadVoiceParamsConfig()
              }
              onResetVoiceParams={() =>
                setVoiceParams(configDefaultVoiceParams)
              }
              onResetToNativeVoiceParams={() =>
                setVoiceParams(VOICEVOX_NATIVE_DEFAULTS)
              }
              isGenerating={isGenerating}
              generationMode={generationMode}
              generationProgress={generationProgress}
              onSynthesize={() => void handleSynthesize()}
              onSynthesizeMerged={() => void handleSynthesizeMerged()}
              onCancelGeneration={handleCancelGeneration}
              isTesting={isTesting}
              testProgress={testProgress}
              testError={testError}
              onTestPlay={() => void handleTestPlay()}
              onStopTest={handleStopTest}
              jobs={jobs}
              playingJobId={playingJobId}
              onTogglePlay={handleTogglePlay}
              onDownloadAgain={handleDownloadAgain}
              onDownloadSrt={handleDownloadSrt}
              onSendMergedToVideo={handleSendMergedJobToVideo}
              onClearHistory={handleClearHistory}
              resolvedEndpoints={resolvedEndpoints}
              baseUrl={baseUrl}
            />
          )}

          <div className={activeTab === 'cevio' ? '' : 'hidden'}>
            <ExternalTtsWorkspace
              onSendToVideo={({ audioFile, srtFile }) => {
                setImportedVideoFiles({
                  id: Date.now(),
                  audioFile,
                  srtFile,
                });
                setActiveTab('video');
              }}
            />
          </div>

          <div className={activeTab === 'voisona' ? '' : 'hidden'}>
            <VoiSonaWorkspace
              onSendToVideo={({ audioFile, srtFile }) => {
                setImportedVideoFiles({
                  id: Date.now(),
                  audioFile,
                  srtFile,
                });
                setActiveTab('video');
              }}
            />
          </div>

          <div className={activeTab === 'transcribe' ? '' : 'hidden'}>
            <TranscriptionWorkspace
              onSendToSynthesis={(text) => {
                setTextInput(text);
                setActiveTab('synthesis');
              }}
              onSendToVideo={({ audioFile, srtFile }) => {
                setImportedVideoFiles({
                  id: Date.now(),
                  audioFile,
                  srtFile,
                });
                setActiveTab('video');
              }}
            />
          </div>

          <div className={activeTab === 'pseudoTranscribe' ? '' : 'hidden'}>
            <PseudoTranscriptionWorkspace
              onSendToVideo={({ audioFile, srtFile }) => {
                setImportedVideoFiles({
                  id: Date.now(),
                  audioFile,
                  srtFile,
                });
                setActiveTab('video');
              }}
            />
          </div>

          <div className={activeTab === 'video' ? '' : 'hidden'}>
            <VideoCreatorWorkspace importedFiles={importedVideoFiles} />
          </div>

          {activeTab === 'speakers' && (
            <SpeakersDirectory
              speakers={speakers}
              connectionState={connectionState}
              speakerSlots={speakerSlots}
              onSelectSpeakerStyleForSlot={handleSelectSpeakerStyleForSlot}
            />
          )}

          {activeTab === 'apis' && (
            <ApiDirectory
              endpoints={endpoints}
              connectionState={connectionState}
              baseUrl={baseUrl}
              resolvedEndpoints={resolvedEndpoints}
            />
          )}
        </main>
      </div>
    </div>
  );
}

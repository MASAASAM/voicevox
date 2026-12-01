import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, ArrowLeft } from 'lucide-react';
import type {
  ActiveTab,
  ApiEndpoint,
  ConnectionState,
  FilenameSeparator,
  ResolvedEndpoints,
  Speaker,
  SpeakerSlot,
  SpeakerStyle,
  SynthesisJob,
  VoiceParams,
} from './types/voicevox';
import {
  DEFAULT_VOICEVOX_URL,
  buildAudioFilename,
  createAudioQuery,
  fetchAvailableApis,
  fetchSpeakers,
  normalizeBaseUrl,
  synthesizeAudio,
  triggerBrowserDownload,
} from './services/voicevoxApi';
import { Sidebar } from './components/Sidebar';
import { SynthesisWorkspace } from './components/SynthesisWorkspace';
import { SpeakersDirectory } from './components/SpeakersDirectory';
import { ApiDirectory } from './components/ApiDirectory';

const DEFAULT_VOICE_PARAMS: VoiceParams = {
  speedScale: 1.0,
  pitchScale: 0.0,
  intonationScale: 1.0,
  volumeScale: 1.0,
  prePhonemeLength: 0.1,
  postPhonemeLength: 0.1,
};

const DEFAULT_ENDPOINTS: ResolvedEndpoints = {
  speakersPath: '/speakers',
  audioQueryPath: '/audio_query',
  synthesisPath: '/synthesis',
};

const INITIAL_SPEAKER_SLOTS: SpeakerSlot[] = [
  { slotNumber: 1, speakerUuid: '', styleId: null },
  { slotNumber: 2, speakerUuid: '', styleId: null },
  { slotNumber: 3, speakerUuid: '', styleId: null },
];

const TAB_LABELS: Record<ActiveTab, string> = {
  synthesis: '音声作成',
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
    useState<FilenameSeparator>('');
  const [voiceParams, setVoiceParams] =
    useState<VoiceParams>(DEFAULT_VOICE_PARAMS);

  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [generationProgress, setGenerationProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [jobs, setJobs] = useState<SynthesisJob[]>([]);
  const [playingJobId, setPlayingJobId] = useState<string | null>(null);

  const connectAbortRef = useRef<AbortController | null>(null);
  const synthesisAbortRef = useRef<AbortController | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const createdUrlsRef = useRef<Set<string>>(new Set());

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

      // Step 2: After API list retrieval, access /speakers to list speakers and styles
      const speakerList = await fetchSpeakers(
        cleanUrl,
        discovery.resolved.speakersPath,
        controller.signal
      );
      setSpeakers(speakerList);

      // Initialize all 3 speaker slots (preserve valid existing selections on reconnect)
      setSpeakerSlots((prevSlots) =>
        prevSlots.map((slot, index) => {
          if (speakerList.length === 0) {
            return { ...slot, speakerUuid: '', styleId: null };
          }
          // Preserve explicitly skipped slots 2/3 if already configured previously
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
                : (existingSpeaker.styles[0]?.id ?? null),
            };
          }
          const defaultSpeaker = speakerList[index] ?? speakerList[0];
          return {
            ...slot,
            speakerUuid: defaultSpeaker.speaker_uuid,
            styleId: defaultSpeaker.styles[0]?.id ?? null,
          };
        })
      );

      setConnectionState('connected');
    } catch (err) {
      if (controller.signal.aborted) return;
      const message =
        err instanceof Error ? err.message : 'エンジン接続中にエラーが発生しました。';
      setConnectionError(message);
      setConnectionState('error');
    }
  }, []);

  // Automatically connect on startup
  useEffect(() => {
    void initializeEngine(DEFAULT_VOICEVOX_URL);
    return () => {
      connectAbortRef.current?.abort();
      synthesisAbortRef.current?.abort();
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current = null;
      }
      createdUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      createdUrlsRef.current.clear();
    };
  }, [initializeEngine]);

  const handleSlotSpeakerChange = useCallback(
    (slotNumber: 1 | 2 | 3, uuid: string) => {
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
    (slotNumber: 1 | 2 | 3, styleId: number) => {
      setSpeakerSlots((prev) =>
        prev.map((slot) =>
          slot.slotNumber === slotNumber ? { ...slot, styleId } : slot
        )
      );
    },
    []
  );

  const handleSelectSpeakerStyleForSlot = useCallback(
    (slotNumber: 1 | 2 | 3, uuid: string, styleId: number) => {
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

  const handleClearHistory = useCallback(() => {
    stopPlayback();
    setJobs((prev) => {
      prev.forEach((job) => {
        if (job.audioUrl) {
          URL.revokeObjectURL(job.audioUrl);
          createdUrlsRef.current.delete(job.audioUrl);
        }
      });
      return [];
    });
  }, [stopPlayback]);

  const handleCancelGeneration = useCallback(() => {
    synthesisAbortRef.current?.abort();
  }, []);

  const handleSynthesize = useCallback(async () => {
    const activeSlots: {
      slotNumber: 1 | 2 | 3;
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
    setGenerationProgress({ current: 0, total: newJobs.length });

    const updateJob = (id: string, patch: Partial<SynthesisJob>) => {
      setJobs((prev) =>
        prev.map((item) => (item.id === id ? { ...item, ...patch } : item))
      );
    };

    const isCustomParams =
      voiceParams.speedScale !== 1.0 ||
      voiceParams.pitchScale !== 0.0 ||
      voiceParams.intonationScale !== 1.0 ||
      voiceParams.volumeScale !== 1.0 ||
      voiceParams.prePhonemeLength !== 0.1 ||
      voiceParams.postPhonemeLength !== 0.1;

    const safePreSilence =
      Number.isFinite(voiceParams.prePhonemeLength) &&
      voiceParams.prePhonemeLength >= 0
        ? voiceParams.prePhonemeLength
        : 0.1;
    const safePostSilence =
      Number.isFinite(voiceParams.postPhonemeLength) &&
      voiceParams.postPhonemeLength >= 0
        ? voiceParams.postPhonemeLength
        : 0.1;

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

        const synthesisPayload = isCustomParams
          ? {
              ...query,
              speedScale: voiceParams.speedScale,
              pitchScale: voiceParams.pitchScale,
              intonationScale: voiceParams.intonationScale,
              volumeScale: voiceParams.volumeScale,
              prePhonemeLength: safePreSilence,
              postPhonemeLength: safePostSilence,
            }
          : query;

        // Step B: Synthesize WAV audio using the received AudioQuery
        updateJob(job.id, { status: 'synthesizing' });
        const { blob, receivedAt } = await synthesizeAudio(
          baseUrl,
          resolvedEndpoints.synthesisPath,
          synthesisPayload,
          job.styleId,
          controller.signal
        );

        // Step C: Build filename ("YYYYMMDDHHmmss"+"テキスト名"+"話者名".wav) and save to Downloads
        const filename = buildAudioFilename(
          job.text,
          job.speakerName,
          receivedAt,
          filenameSeparator
        );
        const audioUrl = URL.createObjectURL(blob);
        createdUrlsRef.current.add(audioUrl);

        triggerBrowserDownload(audioUrl, filename);

        updateJob(job.id, {
          status: 'completed',
          filename,
          receivedAt,
          audioUrl,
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
    setGenerationProgress(null);
    synthesisAbortRef.current = null;
  }, [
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
              VOICEVOX Studio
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
              textInput={textInput}
              onTextChange={setTextInput}
              filenameSeparator={filenameSeparator}
              onSeparatorChange={setFilenameSeparator}
              voiceParams={voiceParams}
              onVoiceParamsChange={setVoiceParams}
              onResetVoiceParams={() => setVoiceParams(DEFAULT_VOICE_PARAMS)}
              isGenerating={isGenerating}
              generationProgress={generationProgress}
              onSynthesize={() => void handleSynthesize()}
              onCancelGeneration={handleCancelGeneration}
              jobs={jobs}
              playingJobId={playingJobId}
              onTogglePlay={handleTogglePlay}
              onDownloadAgain={handleDownloadAgain}
              onClearHistory={handleClearHistory}
              resolvedEndpoints={resolvedEndpoints}
              baseUrl={baseUrl}
            />
          )}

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

import { useCallback, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import {
  Play,
  Square,
  Download,
  Trash2,
  SlidersHorizontal,
  ChevronDown,
  ChevronUp,
  RotateCcw,
  AlertCircle,
  CheckCircle2,
  Loader2,
  Clock,
  XCircle,
  RefreshCw,
  Copy,
  Check,
  Terminal,
  Link2,
  FileUp,
  FileText,
  Film,
  Volume2,
  Layers,
  Shuffle,
} from 'lucide-react';
import type {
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
} from '../types/voicevox';
import {
  VOICEVOX_NATIVE_DEFAULTS,
  areVoicevoxParamsEqual,
  buildAudioFilename,
  createAudioQuery,
  downloadLocalBridgeScript,
  synthesizeAudio,
} from '../services/voicevoxApi';
import { ProgressPanel } from './ProgressPanel';
import {
  LiveStreamActionButton,
  LiveStreamStatusPanel,
  VoiceAndStreamSettingsPanel,
  VoiceInputStatusBanners,
  VoiceInputTriggerButton,
  useTtsVoiceAndStream,
} from './TtsVoiceInput';

interface SynthesisWorkspaceProps {
  connectionState: ConnectionState;
  connectionError: string | null;
  onRetryConnection: () => void;
  onConnectWithUrl: (url: string) => void;
  speakers: Speaker[];
  speakerSlots: SpeakerSlot[];
  onSlotSpeakerChange: (slotNumber: SpeakerSlotNumber, uuid: string) => void;
  onSlotStyleChange: (slotNumber: SpeakerSlotNumber, styleId: number) => void;
  onRandomizeSpeakers: () => void;
  textInput: string;
  onTextChange: (value: string) => void;
  filenameSeparator: FilenameSeparator;
  onSeparatorChange: (sep: FilenameSeparator) => void;
  audioFormat: AudioFormat;
  onAudioFormatChange: (format: AudioFormat) => void;
  voiceParams: VoiceParams;
  configDefaultVoiceParams: VoiceParams;
  isReloadingVoiceParamsConfig: boolean;
  onVoiceParamsChange: (next: VoiceParams) => void;
  onReloadVoiceParamsConfig: () => void;
  onResetVoiceParams: () => void;
  onResetToNativeVoiceParams: () => void;
  isGenerating: boolean;
  generationMode: 'single' | 'merged' | null;
  generationProgress: { current: number; total: number } | null;
  onSynthesize: () => void;
  onSynthesizeMerged: () => void;
  onCancelGeneration: () => void;
  isTesting: boolean;
  testProgress: {
    current: number;
    total: number;
    lineText: string;
    speakerLabel: string;
    phase: 'loading' | 'playing';
  } | null;
  testError: string | null;
  onTestPlay: () => void;
  onStopTest: () => void;
  jobs: SynthesisJob[];
  playingJobId: string | null;
  onTogglePlay: (job: SynthesisJob) => void;
  onDownloadAgain: (job: SynthesisJob) => void;
  onDownloadSrt: (job: SynthesisJob) => void;
  onSendMergedToVideo: (job: SynthesisJob) => void;
  onClearHistory: () => void;
  resolvedEndpoints: ResolvedEndpoints;
  baseUrl: string;
}

interface ResolvedSlot {
  slotNumber: SpeakerSlotNumber;
  speaker: Speaker;
  style: SpeakerStyle;
}

const CLOUDFLARED_CMD = 'cloudflared tunnel --url http://127.0.0.1:50021';
const NGROK_CMD = 'ngrok http 50021';

export function SynthesisWorkspace({
  connectionState,
  connectionError,
  onRetryConnection,
  onConnectWithUrl,
  speakers,
  speakerSlots,
  onSlotSpeakerChange,
  onSlotStyleChange,
  onRandomizeSpeakers,
  textInput,
  onTextChange,
  filenameSeparator,
  onSeparatorChange,
  audioFormat,
  onAudioFormatChange,
  voiceParams,
  configDefaultVoiceParams,
  isReloadingVoiceParamsConfig,
  onVoiceParamsChange,
  onReloadVoiceParamsConfig,
  onResetVoiceParams,
  onResetToNativeVoiceParams,
  isGenerating,
  generationMode,
  generationProgress,
  onSynthesize,
  onSynthesizeMerged,
  onCancelGeneration,
  isTesting,
  testProgress,
  testError,
  onTestPlay,
  onStopTest,
  jobs,
  playingJobId,
  onTogglePlay,
  onDownloadAgain,
  onDownloadSrt,
  onSendMergedToVideo,
  onClearHistory,
  resolvedEndpoints,
  baseUrl,
}: SynthesisWorkspaceProps) {
  const [showSpeakers, setShowSpeakers] = useState(false);
  const [showParams, setShowParams] = useState(false);
  const [connectMethod, setConnectMethod] = useState<'tunnel' | 'bridge'>('tunnel');
  const [tunnelUrlInput, setTunnelUrlInput] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [loadedFileName, setLoadedFileName] = useState<string | null>(null);
  const [fileLoadError, setFileLoadError] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const mainTextareaRef = useRef<HTMLTextAreaElement | null>(null);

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
      // Remove UTF-8 BOM if present and normalize CRLF -> LF
      const normalized = decoded.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
      onTextChange(normalized);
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
    if (!isGenerating) {
      setIsDraggingFile(true);
    }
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

  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : '';
  const isRemoteHttps =
    typeof window !== 'undefined' &&
    window.location.protocol === 'https:' &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1';

  const handleCopyText = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      // Clipboard API unavailable in restricted iframe
    }
  };

  const handleTunnelSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = tunnelUrlInput.trim();
    if (!trimmed) return;
    onConnectWithUrl(trimmed);
  };

  const activeResolvedSlots = useMemo<ResolvedSlot[]>(() => {
    const result: ResolvedSlot[] = [];
    for (const slot of speakerSlots) {
      if (!slot.speakerUuid || slot.styleId === null) continue;
      const speaker = speakers.find((s) => s.speaker_uuid === slot.speakerUuid);
      const style = speaker?.styles.find((st) => st.id === slot.styleId);
      if (speaker && style) {
        result.push({
          slotNumber: slot.slotNumber,
          speaker,
          style,
        });
      }
    }
    return result;
  }, [speakerSlots, speakers]);

  const nonEmptyLines = useMemo(
    () =>
      textInput
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    [textInput]
  );

  const lineAssignments = useMemo(() => {
    if (activeResolvedSlots.length === 0) return [];
    return nonEmptyLines.map((line, index) => {
      const assigned = activeResolvedSlots[index % activeResolvedSlots.length];
      return {
        lineNumber: index + 1,
        text: line,
        assigned,
      };
    });
  }, [nonEmptyLines, activeResolvedSlots]);

  const sampleFilename = useMemo(() => {
    const sampleText = nonEmptyLines[0] ?? 'こんにちは';
    const firstSpeakerName = activeResolvedSlots[0]?.speaker.name ?? 'ずんだもん';
    return buildAudioFilename(
      sampleText,
      firstSpeakerName,
      new Date(),
      filenameSeparator,
      audioFormat
    );
  }, [nonEmptyLines, activeResolvedSlots, filenameSeparator, audioFormat]);

  const primaryStreamSlot = activeResolvedSlots[0] ?? null;

  const synthesizeStreamSpeech = useCallback(
    async (text: string, signal?: AbortSignal): Promise<Blob> => {
      if (!primaryStreamSlot) {
        throw new Error('話者1が選択されていません。');
      }
      const query = await createAudioQuery(
        baseUrl,
        resolvedEndpoints.audioQueryPath,
        text,
        primaryStreamSlot.style.id,
        signal
      );
      const tunedQuery = {
        ...query,
        speedScale: voiceParams.speedScale,
        pitchScale: voiceParams.pitchScale,
        intonationScale: voiceParams.intonationScale,
        volumeScale: voiceParams.volumeScale,
        prePhonemeLength: voiceParams.prePhonemeLength,
        postPhonemeLength: voiceParams.postPhonemeLength,
      };
      const result = await synthesizeAudio(
        baseUrl,
        resolvedEndpoints.synthesisPath,
        tunedQuery,
        primaryStreamSlot.style.id,
        signal
      );
      return result.blob;
    },
    [
      baseUrl,
      primaryStreamSlot,
      resolvedEndpoints.audioQueryPath,
      resolvedEndpoints.synthesisPath,
      voiceParams.intonationScale,
      voiceParams.pitchScale,
      voiceParams.postPhonemeLength,
      voiceParams.prePhonemeLength,
      voiceParams.speedScale,
      voiceParams.volumeScale,
    ]
  );

  const handleVoiceTextApplied = useCallback(() => {
    setLoadedFileName(null);
    setFileLoadError(null);
  }, []);

  const canStartStream =
    connectionState === 'connected' &&
    !isGenerating &&
    !isTesting &&
    Boolean(primaryStreamSlot);

  const voice = useTtsVoiceAndStream({
    engineLabel: 'VOICEVOX',
    textInput,
    onTextChange,
    onVoiceTextApplied: handleVoiceTextApplied,
    textareaRef: mainTextareaRef,
    disabled: isGenerating || isTesting,
    canStartStream,
    speakerLabel: primaryStreamSlot
      ? `話者1: ${primaryStreamSlot.speaker.name}（${primaryStreamSlot.style.name}）`
      : '未選択',
    speakerFilenameLabel: primaryStreamSlot?.speaker.name ?? 'VOICEVOX',
    filenameSeparator,
    synthesizeSpeech: synthesizeStreamSpeech,
    onBeforeStartStream: onStopTest,
  });

  const canSynthesize =
    connectionState === 'connected' &&
    !isGenerating &&
    !isTesting &&
    !voice.isStreaming &&
    nonEmptyLines.length > 0 &&
    activeResolvedSlots.length > 0;

  const canTestPlay =
    connectionState === 'connected' &&
    !isGenerating &&
    !isTesting &&
    !voice.isStreaming &&
    nonEmptyLines.length > 0 &&
    activeResolvedSlots.length > 0;

  const isBusy = isGenerating || isTesting;

  const eps = 1e-6;
  const isSilenceDiffFromConfig =
    Math.abs(
      voiceParams.prePhonemeLength - configDefaultVoiceParams.prePhonemeLength
    ) >= eps ||
    Math.abs(
      voiceParams.postPhonemeLength - configDefaultVoiceParams.postPhonemeLength
    ) >= eps;

  const isCoreDiffFromConfig =
    Math.abs(voiceParams.speedScale - configDefaultVoiceParams.speedScale) >=
      eps ||
    Math.abs(voiceParams.pitchScale - configDefaultVoiceParams.pitchScale) >=
      eps ||
    Math.abs(
      voiceParams.intonationScale - configDefaultVoiceParams.intonationScale
    ) >= eps ||
    Math.abs(voiceParams.volumeScale - configDefaultVoiceParams.volumeScale) >=
      eps;

  const isCoreConfigDiffFromNative =
    Math.abs(
      configDefaultVoiceParams.speedScale - VOICEVOX_NATIVE_DEFAULTS.speedScale
    ) >= eps ||
    Math.abs(
      configDefaultVoiceParams.pitchScale - VOICEVOX_NATIVE_DEFAULTS.pitchScale
    ) >= eps ||
    Math.abs(
      configDefaultVoiceParams.intonationScale -
        VOICEVOX_NATIVE_DEFAULTS.intonationScale
    ) >= eps ||
    Math.abs(
      configDefaultVoiceParams.volumeScale -
        VOICEVOX_NATIVE_DEFAULTS.volumeScale
    ) >= eps;

  const isAnyDiffFromConfig = !areVoicevoxParamsEqual(
    voiceParams,
    configDefaultVoiceParams
  );

  const isAnyDiffFromNative = !areVoicevoxParamsEqual(
    voiceParams,
    VOICEVOX_NATIVE_DEFAULTS
  );

  return (
    <div className="max-w-[1120px] mx-auto px-6 py-8 space-y-8">
      {/* Connection Error & Guided Cloud-to-Local Connector */}
      {connectionState === 'error' && connectionError && (
        <section
          role="alert"
          className="bg-white border border-[#FECACA] rounded-xl overflow-hidden"
        >
          <div className="p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4 border-b border-[#F3F4F6]">
            <div className="flex items-start gap-3 min-w-0">
              <AlertCircle className="w-5 h-5 text-[#DC2626] shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-1 text-sm min-w-0">
                <h2 className="font-semibold text-[#111827]">
                  VOICEVOX Engine に接続できません
                </h2>
                <p className="text-xs text-[#4B5563] leading-relaxed">
                  {connectionError}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onRetryConnection}
              className="inline-flex items-center justify-center gap-2 px-3.5 py-2 text-xs font-medium text-[#111827] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
              <span>現在のURLで再接続</span>
            </button>
          </div>

          {isRemoteHttps && (
            <div className="p-5 bg-[#FAFAFA] space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs font-semibold text-[#111827]">
                  クラウド画面からローカルの VOICEVOX へ接続する手順
                </p>
                <div
                  role="tablist"
                  aria-label="接続方式の選択"
                  className="inline-flex items-center p-1 bg-[#E5E7EB]/70 rounded-lg self-start"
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
                    方法1: HTTPS トンネル（おすすめ）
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
                    方法2: ローカル直結（トンネル不要）
                  </button>
                </div>
              </div>

              {connectMethod === 'tunnel' ? (
                <div className="space-y-4 text-xs text-[#4B5563]">
                  <p className="leading-relaxed">
                    本アプリ内蔵のサーバープロキシを経由して接続するため、<strong className="text-[#111827]">VOICEVOX 側の CORS 設定変更もブラウザの制限解除も不要</strong>で、このまま AI Studio 画面内から接続できます。
                  </p>

                  {/* Step 1 */}
                  <div className="space-y-2">
                    <div className="font-medium text-[#111827]">
                      1. 手元の PC で VOICEVOX を起動し、ターミナルで次のどちらかを実行
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                      <div className="flex items-center justify-between gap-2 px-3 py-2 bg-white border border-[#E5E7EB] rounded-lg">
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-[11px] text-[#6B7280]">Cloudflare Tunnel（登録不要）</div>
                          <code className="block font-mono text-[11px] text-[#111827] truncate">
                            {CLOUDFLARED_CMD}
                          </code>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleCopyText('cf', CLOUDFLARED_CMD)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[#374151] bg-[#F8F9FA] border border-[#D1D5DB] rounded hover:bg-[#F3F4F6] transition-colors shrink-0 whitespace-nowrap"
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
                          <div className="text-[11px] text-[#6B7280]">ngrok を使う場合</div>
                          <code className="block font-mono text-[11px] text-[#111827] truncate">
                            {NGROK_CMD}
                          </code>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleCopyText('ngrok', NGROK_CMD)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[#374151] bg-[#F8F9FA] border border-[#D1D5DB] rounded hover:bg-[#F3F4F6] transition-colors shrink-0 whitespace-nowrap"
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

                  {/* Step 2 */}
                  <form onSubmit={handleTunnelSubmit} className="space-y-2">
                    <label
                      htmlFor="tunnel-url-input"
                      className="block font-medium text-[#111827]"
                    >
                      2. 表示された <code className="font-mono">https://...</code> の URL を貼り付けて接続
                    </label>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        id="tunnel-url-input"
                        type="url"
                        value={tunnelUrlInput}
                        onChange={(e) => setTunnelUrlInput(e.target.value)}
                        placeholder="https://example-words.trycloudflare.com"
                        className="flex-1 h-10 px-3 text-xs font-mono bg-white border border-[#D1D5DB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:border-[#0F8A5F] focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={!tunnelUrlInput.trim()}
                        className="inline-flex items-center justify-center gap-1.5 px-4 h-10 text-xs font-semibold text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:bg-[#9CA3AF] rounded-lg transition-colors whitespace-nowrap shrink-0"
                      >
                        <Link2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>トンネル URL で接続</span>
                      </button>
                    </div>
                  </form>
                </div>
              ) : (
                <div className="space-y-3 text-xs text-[#4B5563]">
                  <p className="leading-relaxed">
                    外部トンネルを使わずに PC 内だけで接続したい場合は、次のどちらかを利用してください。
                  </p>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="p-3.5 bg-white border border-[#E5E7EB] rounded-lg space-y-2.5">
                      <div className="font-semibold text-[#111827]">
                        A. ローカル接続ブリッジを使う（別タブで開く）
                      </div>
                      <p className="leading-relaxed text-[11px] text-[#6B7280]">
                        CORS・Private Network Access ヘッダーを付与する 1 ファイルの Node.js スクリプトを手元で起動します（<code className="font-mono text-[#111827]">node voicevox-bridge.mjs</code>）。このページを新しいタブで直接開いたうえで <code className="font-mono text-[#111827]">127.0.0.1:50022</code> に接続します。
                      </p>
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => downloadLocalBridgeScript(currentOrigin)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#111827] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F9FAFB] transition-colors whitespace-nowrap"
                        >
                          <Download className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>voicevox-bridge.mjs を保存</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onConnectWithUrl('http://127.0.0.1:50022')}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-md transition-colors whitespace-nowrap"
                        >
                          <span>127.0.0.1:50022 で接続</span>
                        </button>
                      </div>
                    </div>

                    <div className="p-3.5 bg-white border border-[#E5E7EB] rounded-lg space-y-2.5">
                      <div className="font-semibold text-[#111827]">
                        B. このアプリ自体をローカル PC で起動する
                      </div>
                      <p className="leading-relaxed text-[11px] text-[#6B7280]">
                        プロジェクトをダウンロードして手元の PC で起動すると、<code className="font-mono text-[#111827]">http://localhost:3000</code> から <code className="font-mono text-[#111827]">{baseUrl}</code> へ制限なしでそのまま接続できます。
                      </p>
                      <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 bg-[#F8F9FA] border border-[#E5E7EB] rounded font-mono text-[11px] text-[#111827]">
                        <span className="inline-flex items-center gap-1.5 truncate">
                          <Terminal className="w-3 h-3 text-[#6B7280] shrink-0" aria-hidden="true" />
                          <span>npm install &amp;&amp; npm run dev</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleCopyText('local', 'npm install && npm run dev')}
                          className="text-[11px] font-sans text-[#4B5563] hover:text-[#111827] whitespace-nowrap"
                        >
                          {copiedKey === 'local' ? 'コピー済み' : 'コピー'}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* Primary Synthesis Panel */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        {/* Step 1: Collapsible 3 Speaker & Style Slots Accordion */}
        <div className="border-b border-[#E5E7EB]">
          <button
            type="button"
            onClick={() => setShowSpeakers((prev) => !prev)}
            aria-expanded={showSpeakers}
            aria-controls="speaker-accordion-panel"
            className="w-full px-6 py-4 flex items-center justify-between gap-4 text-left hover:bg-[#F9FAFB] transition-colors"
          >
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h1 className="text-base font-semibold text-[#111827] tracking-tight">
                  話者とスタイルの選択
                </h1>
                <span className="text-xs text-[#6B7280] tabular-nums">
                  {connectionState === 'connecting' ? (
                    '話者一覧を取得中...'
                  ) : activeResolvedSlots.length > 0 ? (
                    <>
                      {activeResolvedSlots.length}名設定中 · 改行ごとに順番に使用
                    </>
                  ) : (
                    '話者未取得'
                  )}
                </span>
              </div>

              {!showSpeakers && activeResolvedSlots.length > 0 && (
                <p className="text-xs text-[#4B5563] truncate">
                  {activeResolvedSlots
                    .map(
                      (s) =>
                        `話者${s.slotNumber}: ${s.speaker.name}（${s.style.name}）`
                    )
                    .join(' · ')}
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
              id="speaker-accordion-panel"
              className="px-6 pb-6 pt-4 border-t border-[#F3F4F6] space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                {activeResolvedSlots.length > 0 ? (
                  <div className="text-xs text-[#6B7280] tabular-nums">
                    使用順:{' '}
                    {activeResolvedSlots
                      .map((s) => `話者${s.slotNumber}`)
                      .join(' → ')}
                    {activeResolvedSlots.length > 1 ? ' → 繰り返し' : ''}
                  </div>
                ) : (
                  <div />
                )}

                <button
                  type="button"
                  onClick={onRandomizeSpeakers}
                  disabled={speakers.length === 0 || isGenerating}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-45 transition-colors whitespace-nowrap"
                >
                  <Shuffle className="w-3.5 h-3.5 text-[#0F8A5F]" aria-hidden="true" />
                  <span>優先話者からランダム選択</span>
                </button>
              </div>

              <div className="divide-y divide-[#F3F4F6]">
                {speakerSlots.map((slot) => {
                  const slotSpeaker =
                    speakers.find((s) => s.speaker_uuid === slot.speakerUuid) ??
                    null;
                  const slotStyles = slotSpeaker?.styles ?? [];
                  const isSkipped =
                    slot.slotNumber > 1 && slot.speakerUuid === '';

                  return (
                    <div
                      key={slot.slotNumber}
                      className="py-3.5 first:pt-0 last:pb-0 grid grid-cols-1 md:grid-cols-[120px_1fr_1fr] gap-3 md:gap-4 items-center"
                    >
                      <div className="flex items-baseline gap-2">
                        <span className="font-mono text-xs tabular-nums text-[#6B7280]">
                          0{slot.slotNumber}.
                        </span>
                        <span className="text-sm font-semibold text-[#111827]">
                          話者 {slot.slotNumber}
                        </span>
                      </div>

                      {/* Speaker Select */}
                      <div className="space-y-1">
                        <label
                          htmlFor={`speaker-select-${slot.slotNumber}`}
                          className="block text-[11px] font-medium text-[#6B7280]"
                        >
                          話者 (Speaker)
                        </label>
                        <select
                          id={`speaker-select-${slot.slotNumber}`}
                          value={slot.speakerUuid}
                          onChange={(e) =>
                            onSlotSpeakerChange(slot.slotNumber, e.target.value)
                          }
                          disabled={speakers.length === 0 || isGenerating}
                          className="w-full h-10 px-3 text-sm text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF] transition-colors"
                        >
                          {speakers.length === 0 ? (
                            <option value="">
                              {connectionState === 'connecting'
                                ? '話者を取得中...'
                                : '話者が見つかりません'}
                            </option>
                          ) : (
                            <>
                              {slot.slotNumber > 1 && (
                                <option value="">使用しない（スキップ）</option>
                              )}
                              {speakers.map((speaker) => (
                                <option
                                  key={speaker.speaker_uuid}
                                  value={speaker.speaker_uuid}
                                >
                                  {speaker.name}（{speaker.styles.length}スタイル）
                                </option>
                              ))}
                            </>
                          )}
                        </select>
                      </div>

                      {/* Style Select */}
                      <div className="space-y-1">
                        <label
                          htmlFor={`style-select-${slot.slotNumber}`}
                          className="block text-[11px] font-medium text-[#6B7280]"
                        >
                          スタイル (Style)
                        </label>
                        <select
                          id={`style-select-${slot.slotNumber}`}
                          value={
                            !isSkipped && slot.styleId !== null
                              ? String(slot.styleId)
                              : ''
                          }
                          onChange={(e) =>
                            onSlotStyleChange(
                              slot.slotNumber,
                              Number(e.target.value)
                            )
                          }
                          disabled={
                            isSkipped || slotStyles.length === 0 || isGenerating
                          }
                          className="w-full h-10 px-3 text-sm text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF] transition-colors"
                        >
                          {isSkipped ? (
                            <option value="">—</option>
                          ) : slotStyles.length === 0 ? (
                            <option value="">スタイルを選択</option>
                          ) : (
                            slotStyles.map((style) => (
                              <option key={style.id} value={String(style.id)}>
                                {style.name}（ID: {style.id}）
                              </option>
                            ))
                          )}
                        </select>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Step 2: Multi-line Text Input */}
        <div className="p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-baseline gap-2.5">
              <label
                htmlFor="synthesis-textarea"
                className="text-sm font-semibold text-[#111827]"
              >
                読み上げテキスト（改行ごとに設定した話者・スタイルを順番に適用）
              </label>
              {loadedFileName && (
                <span className="text-xs text-[#0B6E4B] font-mono">
                  読込: {loadedFileName}
                </span>
              )}
            </div>
            <div className="flex items-center gap-3 text-xs text-[#6B7280] tabular-nums">
              <input
                ref={fileInputRef}
                type="file"
                accept=".txt,.text,.md,.csv,text/plain"
                onChange={handleFileInputChange}
                className="hidden"
                aria-label="テキストファイルを選択"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isGenerating || voice.isStreaming}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F9FAFB] disabled:opacity-40 transition-colors whitespace-nowrap"
              >
                <FileUp className="w-3.5 h-3.5" aria-hidden="true" />
                <span>テキスト読込</span>
              </button>
              <VoiceInputTriggerButton
                voice={voice}
                disabled={isGenerating || isTesting}
              />
              <span aria-hidden="true" className="text-[#D1D5DB]">·</span>
              <span>有効行数: {nonEmptyLines.length}行</span>
              {textInput.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    onTextChange('');
                    voice.syncManualText('');
                    setLoadedFileName(null);
                    setFileLoadError(null);
                  }}
                  disabled={isGenerating || voice.isStreaming}
                  className="text-[#4B5563] hover:text-[#111827] disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  クリア
                </button>
              )}
            </div>
          </div>

          <VoiceInputStatusBanners voice={voice} />

          {fileLoadError && (
            <p role="alert" className="text-xs text-[#DC2626]">
              {fileLoadError}
            </p>
          )}

          <textarea
            ref={mainTextareaRef}
            id="synthesis-textarea"
            rows={7}
            value={textInput}
            onChange={(e) => {
              onTextChange(e.target.value);
              voice.syncManualText(e.target.value);
            }}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            disabled={isGenerating}
            placeholder={
              '1行目（話者1が読み上げます）\n2行目（話者2が読み上げます）\n3行目（話者3が読み上げます）\n4行目（再び話者1から順番に繰り返します）\n※ .txt ファイルをここにドラッグ＆ドロップして読み込むこともできます'
            }
            className={`w-full p-4 text-[15px] leading-relaxed text-[#111827] border rounded-lg placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#0F8A5F] focus:outline-none resize-y disabled:opacity-60 transition-colors ${
              isDraggingFile
                ? 'bg-[#0F8A5F]/5 border-[#0F8A5F]'
                : voice.isVoiceInputActive
                  ? 'bg-[#FEF2F2]/40 border-[#DC2626]'
                  : voice.voiceInputMethod === 'win-h' && voice.isWinHReady
                    ? 'bg-[#ECFDF5]/40 border-[#0F8A5F]'
                    : 'bg-[#F8F9FA] border-[#D1D5DB]'
            }`}
          />

          {/* Live Line-to-Speaker Assignment Preview */}
          {lineAssignments.length > 0 && (
            <div className="border border-[#E5E7EB] rounded-lg overflow-hidden">
              <div className="px-3.5 py-2 bg-[#F8F9FA] border-b border-[#E5E7EB] flex items-center justify-between text-xs text-[#4B5563]">
                <span className="font-medium text-[#111827]">
                  行ごとの話者割り当てプレビュー
                </span>
                <span className="tabular-nums text-[#6B7280]">
                  全{lineAssignments.length}行
                </span>
              </div>
              <div className="max-h-40 overflow-y-auto divide-y divide-[#F3F4F6] text-xs">
                {lineAssignments.map((item) => {
                  const isActiveTestLine =
                    testProgress !== null &&
                    testProgress.current === item.lineNumber;
                  return (
                    <div
                      key={item.lineNumber}
                      className={`px-3.5 py-2 flex items-center justify-between gap-4 transition-colors ${
                        isActiveTestLine ? 'bg-[#0F8A5F]/10' : ''
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="font-mono tabular-nums text-[#6B7280] shrink-0">
                          {String(item.lineNumber).padStart(2, '0')}
                        </span>
                        {isActiveTestLine && (
                          testProgress.phase === 'playing' ? (
                            <Volume2
                              className="w-3.5 h-3.5 text-[#0F8A5F] shrink-0"
                              aria-hidden="true"
                            />
                          ) : (
                            <Loader2
                              className="w-3.5 h-3.5 text-[#0F8A5F] animate-spin shrink-0"
                              aria-hidden="true"
                            />
                          )
                        )}
                        <span
                          className={`truncate ${
                            isActiveTestLine
                              ? 'text-[#0B6E4B] font-medium'
                              : 'text-[#111827]'
                          }`}
                          title={item.text}
                        >
                          {item.text}
                        </span>
                      </div>
                      <span className="text-[#4B5563] whitespace-nowrap shrink-0 tabular-nums">
                        <span className="font-medium text-[#0B6E4B]">
                          話者{item.assigned.slotNumber}
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>{item.assigned.speaker.name}</span>
                        <span aria-hidden="true"> / </span>
                        <span className="text-[#6B7280]">
                          {item.assigned.style.name}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Filename Preview, Format & Separator Options */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pt-1 text-xs text-[#4B5563]">
            <div className="flex items-center gap-2 min-w-0">
              <span className="shrink-0 text-[#6B7280]">保存ファイル名例:</span>
              <span
                className="font-mono text-[#111827] truncate"
                title={sampleFilename}
              >
                {sampleFilename}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-4 shrink-0">
              <div className="flex items-center gap-2">
                <span className="text-[#6B7280]">形式:</span>
                <div
                  role="group"
                  aria-label="保存ファイル形式"
                  className="inline-flex items-center p-0.5 bg-[#F3F4F6] rounded-md"
                >
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onAudioFormatChange('wav')}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap disabled:opacity-50 ${
                      audioFormat === 'wav'
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#6B7280] hover:text-[#111827]'
                    }`}
                  >
                    WAV
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onAudioFormatChange('mp3')}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap disabled:opacity-50 ${
                      audioFormat === 'mp3'
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#6B7280] hover:text-[#111827]'
                    }`}
                  >
                    MP3
                  </button>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-[#6B7280]">区切り文字:</span>
                <div
                  role="group"
                  aria-label="ファイル名区切り文字"
                  className="inline-flex items-center p-0.5 bg-[#F3F4F6] rounded-md"
                >
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onSeparatorChange('')}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap disabled:opacity-50 ${
                      filenameSeparator === ''
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#6B7280] hover:text-[#111827]'
                    }`}
                  >
                    連結
                  </button>
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => onSeparatorChange('_')}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap disabled:opacity-50 ${
                      filenameSeparator === '_'
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#6B7280] hover:text-[#111827]'
                    }`}
                  >
                    _ 区切り
                  </button>
                </div>
              </div>
            </div>
          </div>

          <VoiceAndStreamSettingsPanel
            voice={voice}
            idPrefix="voicevox"
            disabled={isGenerating || isTesting}
          />

          {/* Start / End Silence Duration (prePhonemeLength / postPhonemeLength) */}
          <div className="pt-3 border-t border-[#F3F4F6] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <span className="text-xs font-semibold text-[#111827]">
                  開始・末尾の無音設定
                </span>
                <span className="text-[11px] text-[#6B7280] font-mono">
                  prePhonemeLength / postPhonemeLength
                </span>
              </div>
              {isSilenceDiffFromConfig && (
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={() =>
                    onVoiceParamsChange({
                      ...voiceParams,
                      prePhonemeLength:
                        configDefaultVoiceParams.prePhonemeLength,
                      postPhonemeLength:
                        configDefaultVoiceParams.postPhonemeLength,
                    })
                  }
                  className="inline-flex items-center gap-1 text-xs text-[#0B6E4B] hover:text-[#0F8A5F] disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  <RotateCcw className="w-3 h-3" aria-hidden="true" />
                  <span>設定ファイルの値に戻す</span>
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-1">
                <div className="flex items-center gap-3">
                  <label
                    htmlFor="param-pre-silence"
                    className="text-xs font-medium text-[#374151] whitespace-nowrap shrink-0 w-20"
                  >
                    開始無音
                  </label>
                  <input
                    type="range"
                    min={0}
                    max={3}
                    step={0.05}
                    value={Math.min(3, Math.max(0, voiceParams.prePhonemeLength))}
                    disabled={isGenerating}
                    aria-label="開始無音スライダー"
                    onChange={(e) =>
                      onVoiceParamsChange({
                        ...voiceParams,
                        prePhonemeLength: Number(e.target.value),
                      })
                    }
                    className="flex-1 accent-[#0F8A5F]"
                  />
                  <div className="flex items-center gap-1 shrink-0">
                    <input
                      id="param-pre-silence"
                      type="number"
                      min={0}
                      max={10}
                      step={0.05}
                      value={voiceParams.prePhonemeLength}
                      disabled={isGenerating}
                      onChange={(e) => {
                        const val = Number.parseFloat(e.target.value);
                        onVoiceParamsChange({
                          ...voiceParams,
                          prePhonemeLength: Number.isNaN(val)
                            ? 0
                            : Math.min(10, Math.max(0, val)),
                        });
                      }}
                      className="w-20 h-8 px-2 text-right text-xs font-mono tabular-nums text-[#111827] bg-white border border-[#D1D5DB] rounded-md focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6]"
                    />
                    <span className="text-xs text-[#6B7280]">秒</span>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B7280] pl-[5.75rem]">
                  <span>
                    VOICEVOX初期値: {VOICEVOX_NATIVE_DEFAULTS.prePhonemeLength.toFixed(2)}秒
                  </span>
                  {Math.abs(
                    configDefaultVoiceParams.prePhonemeLength -
                      VOICEVOX_NATIVE_DEFAULTS.prePhonemeLength
                  ) >= eps && (
                    <span className="text-[#0B6E4B]">
                      設定値: {configDefaultVoiceParams.prePhonemeLength.toFixed(2)}秒
                    </span>
                  )}
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex items-center gap-3">
                  <label
                    htmlFor="param-post-silence"
                    className="text-xs font-medium text-[#374151] whitespace-nowrap shrink-0 w-20"
                  >
                    末尾無音
                  </label>
                  <input
                    type="range"
                    min={0}
                    max={3}
                    step={0.05}
                    value={Math.min(3, Math.max(0, voiceParams.postPhonemeLength))}
                    disabled={isGenerating}
                    aria-label="末尾無音スライダー"
                    onChange={(e) =>
                      onVoiceParamsChange({
                        ...voiceParams,
                        postPhonemeLength: Number(e.target.value),
                      })
                    }
                    className="flex-1 accent-[#0F8A5F]"
                  />
                  <div className="flex items-center gap-1 shrink-0">
                    <input
                      id="param-post-silence"
                      type="number"
                      min={0}
                      max={10}
                      step={0.05}
                      value={voiceParams.postPhonemeLength}
                      disabled={isGenerating}
                      onChange={(e) => {
                        const val = Number.parseFloat(e.target.value);
                        onVoiceParamsChange({
                          ...voiceParams,
                          postPhonemeLength: Number.isNaN(val)
                            ? 0
                            : Math.min(10, Math.max(0, val)),
                        });
                      }}
                      className="w-20 h-8 px-2 text-right text-xs font-mono tabular-nums text-[#111827] bg-white border border-[#D1D5DB] rounded-md focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6]"
                    />
                    <span className="text-xs text-[#6B7280]">秒</span>
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B7280] pl-[5.75rem]">
                  <span>
                    VOICEVOX初期値: {VOICEVOX_NATIVE_DEFAULTS.postPhonemeLength.toFixed(2)}秒
                  </span>
                  {Math.abs(
                    configDefaultVoiceParams.postPhonemeLength -
                      VOICEVOX_NATIVE_DEFAULTS.postPhonemeLength
                  ) >= eps && (
                    <span className="text-[#0B6E4B]">
                      設定値: {configDefaultVoiceParams.postPhonemeLength.toFixed(2)}秒
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Optional Collapsible Voice Parameters */}
          <div className="pt-2 border-t border-[#F3F4F6]">
            <button
              type="button"
              onClick={() => setShowParams((prev) => !prev)}
              aria-expanded={showParams}
              className="inline-flex items-center gap-2 text-xs font-medium text-[#4B5563] hover:text-[#111827] transition-colors whitespace-nowrap"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
              <span>音声パラメータ調整（任意）</span>
              {isCoreDiffFromConfig ? (
                <span className="text-[#0F8A5F] font-mono tabular-nums">
                  (手動変更済み)
                </span>
              ) : isCoreConfigDiffFromNative ? (
                <span className="text-[#0F8A5F] font-mono tabular-nums">
                  (設定ファイル適用中)
                </span>
              ) : null}
              {showParams ? (
                <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>

            {showParams && (
              <div className="mt-4 pt-4 border-t border-[#F3F4F6] space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="param-speed" className="text-[#374151] font-medium">
                        話速
                      </label>
                      <span className="font-mono tabular-nums font-semibold text-[#111827]">
                        {voiceParams.speedScale.toFixed(2)}
                      </span>
                    </div>
                    <input
                      id="param-speed"
                      type="range"
                      min={0.5}
                      max={2.0}
                      step={0.05}
                      value={voiceParams.speedScale}
                      disabled={isGenerating}
                      onChange={(e) =>
                        onVoiceParamsChange({
                          ...voiceParams,
                          speedScale: Number(e.target.value),
                        })
                      }
                      className="w-full accent-[#0F8A5F]"
                    />
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B7280]">
                      <span>
                        初期値: {VOICEVOX_NATIVE_DEFAULTS.speedScale.toFixed(2)}
                      </span>
                      {Math.abs(
                        configDefaultVoiceParams.speedScale -
                          VOICEVOX_NATIVE_DEFAULTS.speedScale
                      ) >= eps && (
                        <span className="text-[#0B6E4B]">
                          設定値: {configDefaultVoiceParams.speedScale.toFixed(2)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="param-pitch" className="text-[#374151] font-medium">
                        音高
                      </label>
                      <span className="font-mono tabular-nums font-semibold text-[#111827]">
                        {voiceParams.pitchScale.toFixed(2)}
                      </span>
                    </div>
                    <input
                      id="param-pitch"
                      type="range"
                      min={-0.15}
                      max={0.15}
                      step={0.01}
                      value={voiceParams.pitchScale}
                      disabled={isGenerating}
                      onChange={(e) =>
                        onVoiceParamsChange({
                          ...voiceParams,
                          pitchScale: Number(e.target.value),
                        })
                      }
                      className="w-full accent-[#0F8A5F]"
                    />
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B7280]">
                      <span>
                        初期値: {VOICEVOX_NATIVE_DEFAULTS.pitchScale.toFixed(2)}
                      </span>
                      {Math.abs(
                        configDefaultVoiceParams.pitchScale -
                          VOICEVOX_NATIVE_DEFAULTS.pitchScale
                      ) >= eps && (
                        <span className="text-[#0B6E4B]">
                          設定値: {configDefaultVoiceParams.pitchScale.toFixed(2)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="param-intonation" className="text-[#374151] font-medium">
                        抑揚
                      </label>
                      <span className="font-mono tabular-nums font-semibold text-[#111827]">
                        {voiceParams.intonationScale.toFixed(2)}
                      </span>
                    </div>
                    <input
                      id="param-intonation"
                      type="range"
                      min={0}
                      max={2.0}
                      step={0.05}
                      value={voiceParams.intonationScale}
                      disabled={isGenerating}
                      onChange={(e) =>
                        onVoiceParamsChange({
                          ...voiceParams,
                          intonationScale: Number(e.target.value),
                        })
                      }
                      className="w-full accent-[#0F8A5F]"
                    />
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B7280]">
                      <span>
                        初期値: {VOICEVOX_NATIVE_DEFAULTS.intonationScale.toFixed(2)}
                      </span>
                      {Math.abs(
                        configDefaultVoiceParams.intonationScale -
                          VOICEVOX_NATIVE_DEFAULTS.intonationScale
                      ) >= eps && (
                        <span className="text-[#0B6E4B]">
                          設定値: {configDefaultVoiceParams.intonationScale.toFixed(2)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="param-volume" className="text-[#374151] font-medium">
                        音量
                      </label>
                      <span className="font-mono tabular-nums font-semibold text-[#111827]">
                        {voiceParams.volumeScale.toFixed(2)}
                      </span>
                    </div>
                    <input
                      id="param-volume"
                      type="range"
                      min={0}
                      max={2.0}
                      step={0.05}
                      value={voiceParams.volumeScale}
                      disabled={isGenerating}
                      onChange={(e) =>
                        onVoiceParamsChange({
                          ...voiceParams,
                          volumeScale: Number(e.target.value),
                        })
                      }
                      className="w-full accent-[#0F8A5F]"
                    />
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[#6B7280]">
                      <span>
                        初期値: {VOICEVOX_NATIVE_DEFAULTS.volumeScale.toFixed(2)}
                      </span>
                      {Math.abs(
                        configDefaultVoiceParams.volumeScale -
                          VOICEVOX_NATIVE_DEFAULTS.volumeScale
                      ) >= eps && (
                        <span className="text-[#0B6E4B]">
                          設定値: {configDefaultVoiceParams.volumeScale.toFixed(2)}
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="pt-2 border-t border-[#F3F4F6] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] text-[#6B7280]">
                  <p className="leading-relaxed">
                    自動設定ファイル:{' '}
                    <code className="font-mono text-[#374151]">
                      public/priority-speakers.json
                    </code>{' '}
                    （VOICEVOX 初期値: 話速・抑揚・音量 = 1.00 / 音高 = 0.00 /
                    開始・末尾無音 = 0.10秒）
                  </p>
                  <div className="flex flex-wrap items-center gap-3 shrink-0">
                    <button
                      type="button"
                      onClick={onReloadVoiceParamsConfig}
                      disabled={isGenerating || isReloadingVoiceParamsConfig}
                      className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] hover:text-[#111827] disabled:opacity-50 transition-colors whitespace-nowrap"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${
                          isReloadingVoiceParamsConfig ? 'animate-spin' : ''
                        }`}
                        aria-hidden="true"
                      />
                      <span>設定を再読込</span>
                    </button>
                    {isAnyDiffFromConfig && (
                      <button
                        type="button"
                        onClick={onResetVoiceParams}
                        disabled={isGenerating}
                        className="inline-flex items-center gap-1.5 text-xs text-[#0B6E4B] hover:text-[#0F8A5F] disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>設定ファイルの値に戻す</span>
                      </button>
                    )}
                    {isAnyDiffFromNative && (
                      <button
                        type="button"
                        onClick={onResetToNativeVoiceParams}
                        disabled={isGenerating}
                        className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] hover:text-[#111827] disabled:opacity-50 transition-colors whitespace-nowrap"
                      >
                        <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>VOICEVOX初期値に戻す</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Streaming Test Playback Status / Error */}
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
                    {testProgress.phase === 'playing' ? 'ストリーミング再生中' : '音声準備中'}{' '}
                    ({testProgress.current}/{testProgress.total})
                  </span>
                  <span aria-hidden="true" className="text-[#9CA3AF]">·</span>
                  <span className="shrink-0 text-[#374151]">
                    {testProgress.speakerLabel}
                  </span>
                  <span aria-hidden="true" className="text-[#9CA3AF]">·</span>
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

          {/* Synthesis Progress Percentage Bar */}
          {isGenerating && generationProgress && generationProgress.total > 0 && (
            <ProgressPanel
              percent={Math.round(
                (generationProgress.current / generationProgress.total) * 100
              )}
              stage={
                generationMode === 'merged'
                  ? '音声を結合して作成中...'
                  : '音声を作成中...'
              }
              detail={`${generationProgress.current} / ${generationProgress.total} 行`}
            />
          )}

          <LiveStreamStatusPanel voice={voice} />

          {/* Primary Action Bar */}
          <div className="pt-4 border-t border-[#E5E7EB] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="text-xs text-[#6B7280] space-y-0.5">
              <div>
                保存先: ローカルのダウンロードフォルダ（自動ダウンロード）
              </div>
              <div className="font-mono text-[11px] text-[#6B7280]">
                使用API: {resolvedEndpoints.audioQueryPath} → {resolvedEndpoints.synthesisPath}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3 shrink-0">
              {isGenerating && (
                <button
                  type="button"
                  onClick={onCancelGeneration}
                  className="px-4 py-2.5 text-sm font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap"
                >
                  中止
                </button>
              )}

              <LiveStreamActionButton voice={voice} />

              {isTesting ? (
                <button
                  type="button"
                  onClick={onStopTest}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#111827] bg-white border border-[#D1D5DB] hover:bg-[#F3F4F6] rounded-lg transition-colors whitespace-nowrap"
                >
                  <Square className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
                  <span>テスト停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onTestPlay}
                  disabled={!canTestPlay}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-sm font-semibold text-[#0B6E4B] bg-white border border-[#0F8A5F] hover:bg-[#0F8A5F]/5 disabled:text-[#9CA3AF] disabled:border-[#D1D5DB] disabled:bg-[#F9FAFB] disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap min-w-[112px]"
                >
                  <Volume2 className="w-4 h-4" aria-hidden="true" />
                  <span>テスト</span>
                </button>
              )}

              <button
                type="button"
                onClick={onSynthesizeMerged}
                disabled={!canSynthesize || isBusy}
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
                onClick={onSynthesize}
                disabled={!canSynthesize || isBusy}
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

      {/* Processing Queue & Generated Audio History */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex items-center justify-between gap-4">
          <div className="flex items-baseline gap-3">
            <h2 className="text-base font-semibold text-[#111827]">
              生成キュー・保存履歴
            </h2>
            <span className="text-xs font-mono tabular-nums text-[#6B7280]">
              {jobs.length}件
            </span>
          </div>
          {jobs.length > 0 && !isGenerating && (
            <button
              type="button"
              onClick={onClearHistory}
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
              上のテキストボックスに文章を入力し、「音声作成」を押すと1行ごとに話者1→話者2→話者3の順で合成・保存されます。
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
                          {job.isMerged ? 'まとめ' : `話者${job.slotNumber}`}
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span className="text-[#111827] font-medium">
                          {job.speakerName}
                        </span>
                        <span aria-hidden="true"> / </span>
                        <span>{job.styleName}</span>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-xs">
                        <JobStatusLabel status={job.status} />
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
                              onClick={() => onTogglePlay(job)}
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
                              onClick={() => onDownloadAgain(job)}
                              aria-label="音声を再ダウンロード"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F3F4F6] transition-colors whitespace-nowrap"
                            >
                              <Download className="w-3 h-3" aria-hidden="true" />
                              <span>再保存</span>
                            </button>
                            {job.srtUrl && job.srtFilename && (
                              <button
                                type="button"
                                onClick={() => onDownloadSrt(job)}
                                aria-label="SRT字幕ファイルをダウンロード"
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-md transition-colors whitespace-nowrap"
                              >
                                <FileText className="w-3 h-3" aria-hidden="true" />
                                <span>SRT保存</span>
                              </button>
                            )}
                            {job.srtContent && job.srtFilename && (
                              <button
                                type="button"
                                onClick={() => onSendMergedToVideo(job)}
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

function JobStatusLabel({ status }: { status: SynthesisJob['status'] }) {
  switch (status) {
    case 'queued':
      return (
        <span className="inline-flex items-center gap-1.5 text-[#6B7280]">
          <Clock className="w-3.5 h-3.5" aria-hidden="true" />
          <span>待機中</span>
        </span>
      );
    case 'querying':
      return (
        <span className="inline-flex items-center gap-1.5 text-[#0F8A5F]">
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          <span>クエリ作成中</span>
        </span>
      );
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

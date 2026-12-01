import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileAudio,
  FileUp,
  Film,
  RefreshCw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { ErrorAlert, type ApiErrorDetails } from './ErrorAlert';
import { ProgressPanel } from './ProgressPanel';
import {
  detectSelectedAudioKind,
  fetchTranscriptionEngines,
  TranscribeApiError,
  transcribeAudioFile,
  type TranscribeEngine,
  type TranscribeFormat,
  type TranscribeProgressUpdate,
  type TranscriptionEnginesStatus,
  type WhisperDevice,
  type WhisperLanguage,
  type WhisperModel,
} from '../services/transcriptionApi';
import { triggerBrowserDownload } from '../services/voicevoxApi';

interface TranscriptionWorkspaceProps {
  onSendToSynthesis: (text: string) => void;
  onSendToVideo?: (payload: { audioFile: File | null; srtFile: File }) => void;
}

const WHISPER_MODELS: { id: WhisperModel; label: string }[] = [
  { id: 'tiny', label: 'tiny（最速・CPU推奨）' },
  { id: 'base', label: 'base（軽量・CPU向け）' },
  { id: 'small', label: 'small（標準）' },
  { id: 'medium', label: 'medium（高精度・重め）' },
  { id: 'large-v3', label: 'large-v3（最高精度・GPU推奨）' },
  { id: 'turbo', label: 'turbo（高速・高精度）' },
];

const WHISPER_LANGUAGES: { id: WhisperLanguage; label: string }[] = [
  { id: 'ja', label: '日本語 (ja)' },
  { id: 'en', label: '英語 (en)' },
  { id: 'auto', label: '自動判定' },
];

const WHISPER_DEVICES: { id: WhisperDevice; label: string }[] = [
  { id: 'auto', label: '自動' },
  { id: 'cpu', label: 'CPU（FP32）' },
  { id: 'cuda', label: 'CUDA（GPU）' },
];

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
  const totalSec = Math.round(seconds);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function TranscriptionWorkspace({
  onSendToSynthesis,
  onSendToVideo,
}: TranscriptionWorkspaceProps) {
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [audioPreviewUrl, setAudioPreviewUrl] = useState<string | null>(null);
  const [audioDuration, setAudioDuration] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const [engine, setEngine] = useState<TranscribeEngine>('whisper');
  const [engineStatus, setEngineStatus] =
    useState<TranscriptionEnginesStatus | null>(null);
  const [checkingEngines, setCheckingEngines] = useState(false);

  const [whisperModel, setWhisperModel] = useState<WhisperModel>('small');
  const [whisperLanguage, setWhisperLanguage] = useState<WhisperLanguage>('ja');
  const [whisperDevice, setWhisperDevice] = useState<WhisperDevice>('auto');
  const [format, setFormat] = useState<TranscribeFormat>('srt');

  const [isTranscribing, setIsTranscribing] = useState(false);
  const [progress, setProgress] = useState<TranscribeProgressUpdate | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<ApiErrorDetails | null>(null);
  const [transcriptText, setTranscriptText] = useState('');
  const [lastTranscribedFileName, setLastTranscribedFileName] = useState<string | null>(
    null
  );
  const [lastTranscribedFormat, setLastTranscribedFormat] =
    useState<TranscribeFormat | null>(null);
  const [compressedNote, setCompressedNote] = useState(false);
  const [copied, setCopied] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const checkEngines = async (refresh = false) => {
    setCheckingEngines(true);
    try {
      const status = await fetchTranscriptionEngines(refresh);
      setEngineStatus(status);
    } catch {
      // ignore probe failure
    } finally {
      setCheckingEngines(false);
    }
  };

  useEffect(() => {
    void checkEngines(false);
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (audioPreviewUrl) {
        URL.revokeObjectURL(audioPreviewUrl);
      }
    };
  }, [audioPreviewUrl]);

  const fileKind = useMemo(
    () => (selectedFile ? detectSelectedAudioKind(selectedFile) : null),
    [selectedFile]
  );

  const lineCount = useMemo(() => {
    if (!transcriptText.trim()) return 0;
    return transcriptText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0).length;
  }, [transcriptText]);

  const selectFile = (file: File) => {
    const kind = detectSelectedAudioKind(file);
    if (!kind) {
      setErrorMessage(
        'WAV（.wav）または MP3（.mp3）形式の音声ファイルを選択してください。'
      );
      return;
    }

    setErrorMessage(null);
    setCompressedNote(false);
    setAudioDuration(null);

    const nextUrl = URL.createObjectURL(file);
    setSelectedFile(file);
    setAudioPreviewUrl(nextUrl);
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      selectFile(file);
    }
    e.target.value = '';
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      selectFile(file);
    }
  };

  const handleClearFile = () => {
    if (isTranscribing) return;
    setSelectedFile(null);
    setAudioPreviewUrl(null);
    setAudioDuration(null);
    setErrorMessage(null);
    setCompressedNote(false);
  };

  const handleTranscribe = async () => {
    if (!selectedFile || isTranscribing) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setIsTranscribing(true);
    setProgress({ percent: 0, stage: '文字起こしを準備中...' });
    setErrorMessage(null);
    setErrorDetails(null);
    setCompressedNote(false);

    try {
      const result = await transcribeAudioFile(
        selectedFile,
        {
          engine,
          format,
          diarize: false,
          whisperModel,
          language: whisperLanguage,
          whisperDevice,
        },
        (nextProgress) => setProgress(nextProgress),
        controller.signal
      );

      setTranscriptText(result.text);
      setLastTranscribedFileName(selectedFile.name);
      setLastTranscribedFormat(format);
      setCompressedNote(result.compressedFromWav);
      if (!result.text) {
        setErrorMessage('音声から発話を検出できませんでした。別の音声ファイルでお試しください。');
        setErrorDetails(null);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (err instanceof TranscribeApiError) {
        setErrorMessage(err.message);
        setErrorDetails(err.details);
      } else {
        const message =
          err instanceof Error
            ? err.message
            : '文字起こしの実行中にエラーが発生しました。';
        setErrorMessage(message);
        setErrorDetails(
          err instanceof Error
            ? { stage: '文字起こし', rawMessage: err.message }
            : null
        );
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setIsTranscribing(false);
      setProgress(null);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsTranscribing(false);
    setProgress(null);
  };

  const handleCopy = async () => {
    if (!transcriptText.trim()) return;
    try {
      await navigator.clipboard.writeText(transcriptText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setErrorMessage('クリップボードへのコピーに失敗しました。');
    }
  };

  const isSrtContent = useMemo(
    () =>
      lastTranscribedFormat === 'srt' ||
      (format === 'srt' && transcriptText.trim().length > 0) ||
      /\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3}/.test(
        transcriptText
      ),
    [format, lastTranscribedFormat, transcriptText]
  );

  const getBaseFilename = () => {
    const raw = (lastTranscribedFileName || selectedFile?.name || 'transcript')
      .replace(/\.(wav|mp3)$/i, '')
      .trim();
    return raw || 'transcript';
  };

  const handleDownloadTxt = () => {
    if (!transcriptText.trim()) return;
    const filename = `${getBaseFilename()}_文字起こし.txt`;
    const blob = new Blob([transcriptText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload(url, filename);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleDownloadSrt = () => {
    if (!transcriptText.trim()) return;
    const filename = `${getBaseFilename()}.srt`;
    const content = transcriptText.endsWith('\n')
      ? transcriptText
      : `${transcriptText}\n`;
    const blob = new Blob([content], {
      type: 'application/x-subrip;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload(url, filename);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleSendToSynthesis = () => {
    if (!transcriptText.trim()) return;
    onSendToSynthesis(transcriptText);
  };

  const handleSendToVideo = () => {
    if (!transcriptText.trim() || !onSendToVideo) return;
    const filename = `${getBaseFilename()}.srt`;
    const content = transcriptText.endsWith('\n')
      ? transcriptText
      : `${transcriptText}\n`;
    const srtFile = new File([content], filename, {
      type: 'application/x-subrip;charset=utf-8',
    });
    onSendToVideo({ audioFile: selectedFile, srtFile });
  };

  return (
    <div className="max-w-[1040px] mx-auto px-6 py-8 space-y-6">
      {/* Page Title */}
      <div className="space-y-1">
        <h1 className="text-[22px] font-bold tracking-tight text-[#111827]">
          文字起こし
        </h1>
        <p className="text-sm text-[#6B7280]">
          WAV または MP3 音声ファイルを読み込み、PC にインストール済みの Whisper（または Gemini API）でテキスト・SRT 字幕へ書き起こします。
        </p>
      </div>

      {/* Audio File Upload & Transcription Options Card */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-[#111827]">
            音声ファイル選択
          </h2>
          <span className="text-xs text-[#6B7280] font-mono tabular-nums whitespace-nowrap">
            対応形式: WAV / MP3
          </span>
        </div>

        <div className="p-6 space-y-5">
          <input
            ref={fileInputRef}
            type="file"
            accept=".wav,.mp3,audio/wav,audio/x-wav,audio/mpeg,audio/mp3"
            onChange={handleFileInputChange}
            className="hidden"
          />

          {!selectedFile ? (
            <div
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`border-2 border-dashed rounded-xl px-6 py-10 text-center cursor-pointer transition-colors focus:outline-none focus:ring-2 focus:ring-[#0F8A5F]/40 ${
                isDragging
                  ? 'border-[#0F8A5F] bg-[#0F8A5F]/5'
                  : 'border-[#D1D5DB] bg-[#F9FAFB] hover:border-[#0F8A5F]/60 hover:bg-[#F3F4F6]/60'
              }`}
            >
              <FileUp
                className="w-8 h-8 mx-auto text-[#6B7280] mb-3"
                aria-hidden="true"
              />
              <p className="text-sm font-medium text-[#111827]">
                WAV / MP3 ファイルをここにドラッグ＆ドロップ
              </p>
              <p className="text-xs text-[#6B7280] mt-1">
                またはクリックしてファイルを選択（ローカル Whisper は最大 100MB まで対応）
              </p>
            </div>
          ) : (
            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              className={`border rounded-xl p-4 space-y-4 transition-colors ${
                isDragging
                  ? 'border-[#0F8A5F] bg-[#0F8A5F]/5'
                  : 'border-[#E5E7EB] bg-[#F9FAFB]'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-lg bg-white border border-[#E5E7EB] flex items-center justify-center shrink-0">
                    <FileAudio
                      className="w-5 h-5 text-[#0F8A5F]"
                      aria-hidden="true"
                    />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-[#111827] truncate">
                      {selectedFile.name}
                    </p>
                    <p className="text-xs text-[#6B7280] font-mono tabular-nums mt-0.5">
                      {fileKind ? fileKind.toUpperCase() : 'AUDIO'} /{' '}
                      {formatFileSize(selectedFile.size)}
                      {audioDuration !== null && ` / ${formatDuration(audioDuration)}`}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isTranscribing}
                    className="px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F3F4F6] disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    ファイル変更
                  </button>
                  <button
                    type="button"
                    onClick={handleClearFile}
                    disabled={isTranscribing}
                    aria-label="選択したファイルを解除"
                    className="p-1.5 text-[#6B7280] hover:text-[#DC2626] hover:bg-white rounded-lg disabled:opacity-50 transition-colors"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {audioPreviewUrl && (
                <audio
                  controls
                  src={audioPreviewUrl}
                  onLoadedMetadata={(e) =>
                    setAudioDuration(e.currentTarget.duration)
                  }
                  className="w-full h-10"
                />
              )}
            </div>
          )}

          {/* Engine & Whisper Settings Row */}
          <div className="pt-3 border-t border-[#F3F4F6] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-4">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-[#4B5563] whitespace-nowrap">
                    エンジン:
                  </span>
                  <div
                    role="group"
                    aria-label="文字起こしエンジン"
                    className="inline-flex rounded-lg border border-[#D1D5DB] bg-[#F9FAFB] p-0.5"
                  >
                    {(
                      [
                        { id: 'whisper', label: 'ローカル Whisper（API不要）' },
                        { id: 'gemini', label: 'Gemini API' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={isTranscribing}
                        onClick={() => {
                          setEngine(opt.id);
                          setErrorMessage(null);
                        }}
                        className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                          engine === opt.id
                            ? 'bg-[#0F8A5F] text-white'
                            : 'text-[#6B7280] hover:text-[#111827]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {engine === 'whisper' && (
                  <>
                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap">
                      <span>モデル:</span>
                      <select
                        value={whisperModel}
                        disabled={isTranscribing}
                        onChange={(e) =>
                          setWhisperModel(e.target.value as WhisperModel)
                        }
                        className="px-2.5 py-1 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                      >
                        {WHISPER_MODELS.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap">
                      <span>言語:</span>
                      <select
                        value={whisperLanguage}
                        disabled={isTranscribing}
                        onChange={(e) =>
                          setWhisperLanguage(e.target.value as WhisperLanguage)
                        }
                        className="px-2.5 py-1 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                      >
                        {WHISPER_LANGUAGES.map((lang) => (
                          <option key={lang.id} value={lang.id}>
                            {lang.label}
                          </option>
                        ))}
                      </select>
                    </label>

                    <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap">
                      <span>デバイス:</span>
                      <select
                        value={whisperDevice}
                        disabled={isTranscribing}
                        onChange={(e) =>
                          setWhisperDevice(e.target.value as WhisperDevice)
                        }
                        className="px-2.5 py-1 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                      >
                        {WHISPER_DEVICES.map((dev) => (
                          <option key={dev.id} value={dev.id}>
                            {dev.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </>
                )}
              </div>

              {engine === 'whisper' && engineStatus && (
                <div className="flex items-center gap-2 text-xs">
                  {engineStatus.whisperAvailable ? (
                    <span className="inline-flex items-center gap-1 text-[#16A34A] whitespace-nowrap">
                      <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        利用可能（<code className="font-mono">{engineStatus.whisperCommand}</code>）
                      </span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[#B45309] whitespace-nowrap">
                      <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>このサーバーには未導入</span>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void checkEngines(true)}
                    disabled={checkingEngines || isTranscribing}
                    aria-label="Whisper 導入状態を再確認"
                    className="p-1 text-[#6B7280] hover:text-[#111827] disabled:opacity-40 rounded"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${checkingEngines ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                  </button>
                </div>
              )}
            </div>

            {engine === 'whisper' &&
              engineStatus &&
              !engineStatus.whisperAvailable && (
                <p className="text-xs text-[#6B7280] leading-relaxed">
                  ローカル PC で <code className="font-mono text-[#374151]">pip install openai-whisper</code> を導入して本アプリを起動すると、API キー不要でそのまま実行できます（このクラウド画面上でお試しになる場合は「Gemini API」を選択してください）。
                </p>
              )}
          </div>

          {/* Output Format & Execute Row */}
          <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-[#F3F4F6]">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-[#4B5563] whitespace-nowrap">
                出力形式:
              </span>
              <div
                role="group"
                aria-label="文字起こし出力形式"
                className="inline-flex rounded-lg border border-[#D1D5DB] bg-[#F9FAFB] p-0.5"
              >
                {(
                  [
                    { id: 'plain', label: '通常テキスト' },
                    { id: 'lines', label: '1文ごとに改行' },
                    { id: 'timestamps', label: 'タイムスタンプ付き' },
                    { id: 'srt', label: 'SRT字幕 (.srt)' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={isTranscribing}
                    onClick={() => setFormat(opt.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                      format === opt.id
                        ? 'bg-[#0F8A5F] text-white'
                        : 'text-[#6B7280] hover:text-[#111827]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {isTranscribing ? (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#DC2626] bg-white border border-[#FCA5A5] rounded-lg hover:bg-[#FEF2F2] transition-colors whitespace-nowrap"
                >
                  <Square className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>中止</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleTranscribe()}
                  disabled={!selectedFile}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap"
                >
                  <FileAudio className="w-4 h-4" aria-hidden="true" />
                  <span>文字起こしを実行</span>
                </button>
              )}
            </div>
          </div>

          {isTranscribing && progress && (
            <ProgressPanel
              percent={progress.percent}
              stage={progress.stage}
              detail={progress.detail}
            />
          )}

          {errorMessage && (
            <ErrorAlert message={errorMessage} details={errorDetails} />
          )}

          {compressedNote && !errorMessage && (
            <p className="text-xs text-[#6B7280]">
              ファイルサイズが 15MB を超えていたため、自動的に MP3 へ圧縮してから文字起こしを実行しました。
            </p>
          )}
        </div>
      </section>

      {/* Transcription Output Card */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <h2 className="text-sm font-semibold text-[#111827] whitespace-nowrap">
              文字起こし結果
            </h2>
            <span className="text-xs text-[#6B7280] font-mono tabular-nums whitespace-nowrap">
              {transcriptText.length} 文字 / {lineCount} 行
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopy()}
              disabled={!transcriptText.trim()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-45 transition-colors whitespace-nowrap"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[#16A34A]" aria-hidden="true" />
                  <span>コピー済み</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>コピー</span>
                </>
              )}
            </button>

            {isSrtContent && (
              <button
                type="button"
                onClick={handleDownloadSrt}
                disabled={!transcriptText.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                <span>SRT保存 (.srt)</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleDownloadTxt}
              disabled={!transcriptText.trim()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-45 transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>テキスト保存 (.txt)</span>
            </button>

            {isSrtContent && onSendToVideo ? (
              <button
                type="button"
                onClick={handleSendToVideo}
                disabled={!transcriptText.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#0B6E4B] bg-[#0F8A5F]/10 hover:bg-[#0F8A5F]/15 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap"
              >
                <Film className="w-3.5 h-3.5" aria-hidden="true" />
                <span>動画作成へ送る</span>
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            ) : (
              <button
                type="button"
                onClick={handleSendToSynthesis}
                disabled={!transcriptText.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#0B6E4B] bg-[#0F8A5F]/10 hover:bg-[#0F8A5F]/15 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap"
              >
                <span>音声作成へ送る</span>
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}

            {transcriptText.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setTranscriptText('');
                  setLastTranscribedFileName(null);
                  setLastTranscribedFormat(null);
                  setCompressedNote(false);
                }}
                aria-label="文字起こし結果をクリア"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#6B7280] hover:text-[#DC2626] rounded-lg transition-colors whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>クリア</span>
              </button>
            )}
          </div>
        </div>

        <div className="p-6">
          <label htmlFor="transcription-output" className="sr-only">
            文字起こし結果テキスト
          </label>
          <textarea
            id="transcription-output"
            value={transcriptText}
            onChange={(e) => setTranscriptText(e.target.value)}
            rows={12}
            placeholder="音声ファイルを選択して「文字起こしを実行」を押すと、ここに書き起こし結果が表示されます。結果はそのまま編集できます。"
            className={`w-full px-4 py-3 text-sm leading-relaxed bg-[#F9FAFB] border border-[#E5E7EB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#0F8A5F] focus:outline-none transition-colors resize-y ${
              isSrtContent ? 'font-mono text-[13px]' : ''
            }`}
          />
        </div>
      </section>
    </div>
  );
}

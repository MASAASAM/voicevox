import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileAudio,
  FileText,
  Film,
  Image as ImageIcon,
  RefreshCw,
  RotateCcw,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { ErrorAlert, type ApiErrorDetails } from './ErrorAlert';
import { ProgressPanel } from './ProgressPanel';
import {
  AUDIO_BITRATE_OPTIONS,
  buildLocalFfmpegCommand,
  computeAutoMaxCharsClient,
  createVideoWithFfmpeg,
  detectVideoAudioKind,
  detectVideoImageKind,
  fetchFfmpegCapabilities,
  isSrtFile,
  SUBTITLE_FONT_OPTIONS,
  VIDEO_CODEC_OPTIONS,
  VIDEO_FPS_OPTIONS,
  VIDEO_PRESET_OPTIONS,
  VIDEO_TUNE_OPTIONS,
  VideoApiError,
  wrapSrtClient,
  type AudioBitrateOption,
  type ExecutedFfmpegStep,
  type FfmpegCapabilities,
  type LocalShellTarget,
  type SubtitleAlignment,
  type SubtitleFontOption,
  type VideoCodecOption,
  type VideoFpsOption,
  type VideoPresetOption,
  type VideoProgressUpdate,
  type VideoResolutionPreset,
  type VideoTuneOption,
} from '../services/videoApi';
import {
  formatDateYYYYMMDD,
  sanitizeFilenameSegment,
  triggerBrowserDownload,
} from '../services/voicevoxApi';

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

function detectDefaultShell(): LocalShellTarget {
  if (typeof navigator === 'undefined') return 'powershell';
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('win')) return 'powershell';
  return 'posix';
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback to execCommand below
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();
  const ok = document.execCommand('copy');
  document.body.removeChild(textarea);
  if (!ok) {
    throw new Error('Clipboard copy failed');
  }
}

export interface ImportedVideoFiles {
  id: number;
  audioFile: File | null;
  srtFile: File;
}

interface VideoCreatorWorkspaceProps {
  importedFiles?: ImportedVideoFiles | null;
}

type ExecutionMode = 'direct' | 'local-command';

export function VideoCreatorWorkspace({
  importedFiles,
}: VideoCreatorWorkspaceProps = {}) {
  const [executionMode, setExecutionMode] = useState<ExecutionMode>('direct');
  const [ffmpegCaps, setFfmpegCaps] = useState<FfmpegCapabilities | null>(null);
  const [checkingFfmpeg, setCheckingFfmpeg] = useState(false);

  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioDuration, setAudioDuration] = useState<number | null>(null);

  const [imageFile, setImageFile] = useState<File | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageDimensions, setImageDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);

  const [subtitleFile, setSubtitleFile] = useState<File | null>(null);
  const [subtitleRawText, setSubtitleRawText] = useState<string>('');
  const [subtitleCueCount, setSubtitleCueCount] = useState<number>(0);
  const [subtitlePreview, setSubtitlePreview] = useState<string>('');

  const [dragTarget, setDragTarget] = useState<'audio' | 'image' | 'subtitle' | null>(
    null
  );

  // Basic & subtitle options
  const [resolution, setResolution] = useState<VideoResolutionPreset>('1280x720');
  const [fontSize, setFontSize] = useState<number>(24);
  const [alignment, setAlignment] = useState<SubtitleAlignment>('bottom');
  const [marginV, setMarginV] = useState<number>(28);
  const [maxCharsInput, setMaxCharsInput] = useState<string>('25');
  const [fontName, setFontName] = useState<SubtitleFontOption>('auto');
  const [outline, setOutline] = useState<number>(2);

  // FFmpeg encoding options
  const [videoCodec, setVideoCodec] = useState<VideoCodecOption>('libx264');
  const [preset, setPreset] = useState<VideoPresetOption>('slow');
  const [crf, setCrf] = useState<number>(30);
  const [fps, setFps] = useState<VideoFpsOption>('auto');
  const [audioBitrate, setAudioBitrate] = useState<AudioBitrateOption>('192k');
  const [tune, setTune] = useState<VideoTuneOption>('stillimage');
  const [faststart, setFaststart] = useState<boolean>(true);

  // Local command mode states
  const [localShell, setLocalShell] = useState<LocalShellTarget>(() =>
    detectDefaultShell()
  );
  const [useWrappedSrtInCommand, setUseWrappedSrtInCommand] = useState<boolean>(true);
  const [copiedLocalCmd, setCopiedLocalCmd] = useState<boolean>(false);
  const [copiedExecutedCmd, setCopiedExecutedCmd] = useState<boolean>(false);

  // Execution states
  const [isCreating, setIsCreating] = useState(false);
  const [progress, setProgress] = useState<VideoProgressUpdate | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<ApiErrorDetails | null>(null);

  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoFilename, setVideoFilename] = useState<string>('');
  const [videoSizeBytes, setVideoSizeBytes] = useState<number>(0);
  const [videoDurationSec, setVideoDurationSec] = useState<number | null>(null);
  const [executedCommand, setExecutedCommand] = useState<string | null>(null);
  const [executedCommands, setExecutedCommands] = useState<ExecutedFfmpegStep[]>([]);

  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastImportedIdRef = useRef<number | null>(null);
  const userChangedCodecRef = useRef<boolean>(false);

  const checkFfmpeg = useCallback(async (refresh = false) => {
    setCheckingFfmpeg(true);
    try {
      const caps = await fetchFfmpegCapabilities(refresh);
      setFfmpegCaps(caps);
      if (!userChangedCodecRef.current) {
        const nextDefault: VideoCodecOption =
          caps.recommendedCodec ?? (caps.hasIntelQsvHevc ? 'hevc_qsv' : 'libx264');
        setVideoCodec(nextDefault);
      }
    } catch {
      setFfmpegCaps(null);
    } finally {
      setCheckingFfmpeg(false);
    }
  }, []);

  useEffect(() => {
    void checkFfmpeg(false);
  }, [checkFfmpeg]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  useEffect(() => {
    return () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [imageUrl]);

  useEffect(() => {
    return () => {
      if (videoUrl) URL.revokeObjectURL(videoUrl);
    };
  }, [videoUrl]);

  // If switching to direct mode while an encoder unsupported on this host is selected, revert to first available
  useEffect(() => {
    if (
      executionMode === 'direct' &&
      ffmpegCaps?.available &&
      ffmpegCaps.encoders.length > 0 &&
      !ffmpegCaps.encoders.includes(videoCodec)
    ) {
      setVideoCodec(ffmpegCaps.encoders[0]);
    }
  }, [executionMode, ffmpegCaps, videoCodec]);

  const handleSelectAudio = (file: File) => {
    const kind = detectVideoAudioKind(file);
    if (!kind) {
      setErrorMessage('音声ファイルは WAV（.wav）または MP3（.mp3）を選択してください。');
      return;
    }
    setErrorMessage(null);
    setAudioDuration(null);
    setAudioFile(file);
    setAudioUrl(URL.createObjectURL(file));
  };

  const handleSelectImage = (file: File) => {
    const kind = detectVideoImageKind(file);
    if (!kind) {
      setErrorMessage(
        '背景画像は JPEG（.jpg / .jpeg）・PNG（.png）・GIF（.gif）を選択してください。'
      );
      return;
    }
    setErrorMessage(null);
    setImageDimensions(null);
    setImageFile(file);
    setImageUrl(URL.createObjectURL(file));
  };

  const handleSelectSubtitle = async (file: File) => {
    if (!isSrtFile(file)) {
      setErrorMessage('字幕ファイルは SRT（.srt）形式を選択してください。');
      return;
    }
    try {
      const buffer = await file.arrayBuffer();
      let decoded: string;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        decoded = new TextDecoder('shift_jis').decode(buffer);
      }
      const normalized = decoded
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .trim();
      if (!normalized.includes('-->')) {
        setErrorMessage('SRT ファイル内に有効なタイムコード（-->）が見つかりませんでした。');
        return;
      }
      const cues = normalized
        .split('\n')
        .filter((line) => line.includes('-->')).length;
      const previewLines = normalized.split('\n').slice(0, 6).join('\n');

      setErrorMessage(null);
      setSubtitleFile(file);
      setSubtitleRawText(normalized);
      setSubtitleCueCount(cues);
      setSubtitlePreview(previewLines);
    } catch {
      setErrorMessage('SRT ファイルの読み込みに失敗しました。');
    }
  };

  useEffect(() => {
    if (!importedFiles || importedFiles.id === lastImportedIdRef.current) return;
    lastImportedIdRef.current = importedFiles.id;

    if (importedFiles.audioFile) {
      handleSelectAudio(importedFiles.audioFile);
    }
    void handleSelectSubtitle(importedFiles.srtFile);
  }, [importedFiles]);

  const audioKind = useMemo(
    () => (audioFile ? detectVideoAudioKind(audioFile) : null),
    [audioFile]
  );

  const imageKind = useMemo(
    () => (imageFile ? detectVideoImageKind(imageFile) : null),
    [imageFile]
  );

  const effectiveMaxChars = useMemo(() => {
    const parsed = maxCharsInput.trim()
      ? Number.parseInt(maxCharsInput.trim(), 10)
      : NaN;
    if (Number.isFinite(parsed) && parsed >= 4 && parsed <= 60) {
      return parsed;
    }
    const dims =
      resolution === 'source'
        ? (imageDimensions ?? { width: 1280, height: 720 })
        : (() => {
            const [wStr, hStr] = resolution.split('x');
            return {
              width: Number.parseInt(wStr, 10),
              height: Number.parseInt(hStr, 10),
            };
          })();
    return computeAutoMaxCharsClient(dims.width, dims.height, fontSize);
  }, [maxCharsInput, resolution, imageDimensions, fontSize]);

  const wrappedSrtFilename = useMemo(() => {
    if (!subtitleFile) return 'subtitles_wrapped.srt';
    const base = subtitleFile.name.replace(/\.srt$/i, '');
    return `${base}_wrapped.srt`;
  }, [subtitleFile]);

  const localFfmpegCommand = useMemo(() => {
    const imgName = imageFile?.name || 'background.jpg';
    const audName = audioFile?.name || 'audio.wav';
    const srtName =
      useWrappedSrtInCommand && subtitleFile
        ? wrappedSrtFilename
        : subtitleFile?.name || 'subtitles.srt';
    const outBase = audioFile
      ? sanitizeFilenameSegment(audioFile.name.replace(/\.(wav|mp3)$/i, ''), 50)
      : 'output';

    return buildLocalFfmpegCommand({
      options: {
        resolution,
        fontSize,
        marginV,
        alignment,
        maxCharsPerLine: effectiveMaxChars,
        fontName,
        outline,
        videoCodec,
        preset,
        crf,
        fps,
        audioBitrate,
        tune,
        faststart,
      },
      shell: localShell,
      imageFilename: imgName,
      audioFilename: audName,
      subtitleFilename: srtName,
      outputFilename: `${outBase}.mp4`,
      isGif: imageKind === 'gif',
      audioDurationSec: audioDuration,
    });
  }, [
    imageFile,
    audioFile,
    subtitleFile,
    useWrappedSrtInCommand,
    wrappedSrtFilename,
    resolution,
    fontSize,
    marginV,
    alignment,
    effectiveMaxChars,
    fontName,
    outline,
    videoCodec,
    preset,
    crf,
    fps,
    audioBitrate,
    tune,
    faststart,
    localShell,
    imageKind,
    audioDuration,
  ]);

  const handleDropFor = (
    target: 'audio' | 'image' | 'subtitle',
    e: DragEvent<HTMLDivElement>
  ) => {
    e.preventDefault();
    setDragTarget(null);
    if (isCreating) return;
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    if (target === 'audio') handleSelectAudio(file);
    else if (target === 'image') handleSelectImage(file);
    else void handleSelectSubtitle(file);
  };

  const handleFileChange = (
    target: 'audio' | 'image' | 'subtitle',
    e: ChangeEvent<HTMLInputElement>
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (target === 'audio') handleSelectAudio(file);
    else if (target === 'image') handleSelectImage(file);
    else void handleSelectSubtitle(file);
  };

  const handleResetEncodingOptions = () => {
    setResolution('1280x720');
    setAlignment('bottom');
    setFontSize(24);
    setMarginV(28);
    setMaxCharsInput('25');
    setFontName('auto');
    setOutline(2);
    userChangedCodecRef.current = false;
    setVideoCodec(
      ffmpegCaps?.recommendedCodec ??
        (ffmpegCaps?.hasIntelQsvHevc ? 'hevc_qsv' : 'libx264')
    );
    setPreset('slow');
    setCrf(30);
    setFps('auto');
    setAudioBitrate('192k');
    setTune('stillimage');
    setFaststart(true);
  };

  const allFilesReady = Boolean(audioFile && imageFile && subtitleFile);

  const handleCreateVideo = async () => {
    if (!audioFile || !imageFile || !subtitleFile || isCreating) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setIsCreating(true);
    setProgress({ percent: 0, stage: '動画作成を準備中...' });
    setErrorMessage(null);
    setErrorDetails(null);
    setExecutedCommand(null);
    setExecutedCommands([]);
    setCopiedExecutedCmd(false);

    try {
      const parsedMaxChars = maxCharsInput.trim()
        ? Number.parseInt(maxCharsInput.trim(), 10)
        : NaN;
      const maxCharsPerLine =
        Number.isFinite(parsedMaxChars) &&
        parsedMaxChars >= 4 &&
        parsedMaxChars <= 60
          ? parsedMaxChars
          : null;

      const result = await createVideoWithFfmpeg(
        {
          audioFile,
          imageFile,
          subtitleFile,
          resolution,
          fontSize,
          marginV,
          alignment,
          maxCharsPerLine,
          fontName,
          outline,
          videoCodec,
          preset,
          crf,
          fps,
          audioBitrate,
          tune,
          faststart,
        },
        (nextProgress) => {
          setProgress(nextProgress);
          if (nextProgress.executedCommand) {
            setExecutedCommand(nextProgress.executedCommand);
          }
          if (nextProgress.executedCommands && nextProgress.executedCommands.length > 0) {
            setExecutedCommands(nextProgress.executedCommands);
          }
        },
        controller.signal
      );

      const baseName = sanitizeFilenameSegment(
        audioFile.name.replace(/\.(wav|mp3)$/i, ''),
        50
      );
      const nextFilename = `${formatDateYYYYMMDD(new Date())}_${baseName}.mp4`;
      const nextVideoUrl = URL.createObjectURL(result.blob);

      setVideoUrl(nextVideoUrl);
      setVideoFilename(nextFilename);
      setVideoSizeBytes(result.blob.size);
      setVideoDurationSec(result.durationSec ?? audioDuration);
      if (result.executedCommand) {
        setExecutedCommand(result.executedCommand);
      }
      if (result.executedCommands.length > 0) {
        setExecutedCommands(result.executedCommands);
      }

      triggerBrowserDownload(nextVideoUrl, nextFilename);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      if (err instanceof VideoApiError) {
        setErrorMessage(err.message);
        setErrorDetails(err.details);
        if (err.details?.command) {
          setExecutedCommand((prev) => prev || err.details?.command || null);
        }
      } else {
        const message =
          err instanceof Error ? err.message : '動画の作成に失敗しました。';
        setErrorMessage(message);
        setErrorDetails(
          err instanceof Error
            ? { stage: '動画作成', rawMessage: err.message }
            : null
        );
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setIsCreating(false);
      setProgress(null);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsCreating(false);
    setProgress(null);
  };

  const handleCopyLocalCommand = async () => {
    try {
      await copyTextToClipboard(localFfmpegCommand);
      setCopiedLocalCmd(true);
      setTimeout(() => setCopiedLocalCmd(false), 1800);
    } catch {
      setErrorMessage('コマンドのコピーに失敗しました。');
    }
  };

  const handleCopyExecutedCommand = async () => {
    const textToCopy =
      executedCommands.length > 0
        ? executedCommands.map((step) => step.command).join('\n')
        : executedCommand;
    if (!textToCopy) return;
    try {
      await copyTextToClipboard(textToCopy);
      setCopiedExecutedCmd(true);
      setTimeout(() => setCopiedExecutedCmd(false), 1800);
    } catch {
      setErrorMessage('コマンドのコピーに失敗しました。');
    }
  };

  const handleDownloadWrappedSrt = () => {
    if (!subtitleRawText) return;
    const wrapped = wrapSrtClient(subtitleRawText, effectiveMaxChars);
    const blob = new Blob([`${wrapped}\n`], {
      type: 'application/x-subrip;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload(url, wrappedSrtFilename);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const isPresetSupported = videoCodec !== 'h264_videotoolbox';
  const isTuneSupported = videoCodec === 'libx264' || videoCodec === 'libx265';

  return (
    <div className="max-w-[1040px] mx-auto px-6 py-8 space-y-6">
      {/* Page Title */}
      <div className="space-y-1">
        <h1 className="text-[22px] font-bold tracking-tight text-[#111827]">
          動画作成
        </h1>
        <p className="text-sm text-[#6B7280]">
          音声（WAV / MP3）・背景画像（JPEG / PNG / GIF）・字幕（SRT）から MP4 動画を FFmpeg で作成します。ローカル PC の FFmpeg での直接実行・コマンド生成の両方に対応しています。
        </p>
      </div>

      {/* 3 Input Files & FFmpeg Options Card */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-[#111827]">
            入力ファイル（{executionMode === 'direct' ? '3ファイル必須' : 'ファイル名参照・任意'}）
          </h2>
          <span className="text-xs text-[#6B7280] font-mono tabular-nums whitespace-nowrap">
            {[audioFile, imageFile, subtitleFile].filter(Boolean).length} / 3 選択済み
          </span>
        </div>

        <div className="p-6 space-y-5">
          {/* Hidden File Inputs */}
          <input
            ref={audioInputRef}
            type="file"
            accept=".wav,.mp3,audio/wav,audio/x-wav,audio/mpeg,audio/mp3"
            onChange={(e) => handleFileChange('audio', e)}
            className="hidden"
          />
          <input
            ref={imageInputRef}
            type="file"
            accept=".jpg,.jpeg,.png,.gif,image/jpeg,image/png,image/gif"
            onChange={(e) => handleFileChange('image', e)}
            className="hidden"
          />
          <input
            ref={subtitleInputRef}
            type="file"
            accept=".srt,application/x-subrip,text/plain"
            onChange={(e) => handleFileChange('subtitle', e)}
            className="hidden"
          />

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Slot 1: Audio */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragTarget('audio');
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragTarget(null);
              }}
              onDrop={(e) => handleDropFor('audio', e)}
              className={`border rounded-xl p-4 flex flex-col justify-between gap-3 transition-colors ${
                dragTarget === 'audio'
                  ? 'border-[#0F8A5F] bg-[#0F8A5F]/5'
                  : audioFile
                    ? 'border-[#E5E7EB] bg-[#F9FAFB]'
                    : 'border-dashed border-[#D1D5DB] bg-[#F9FAFB]'
              }`}
            >
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
                    <FileAudio className="w-4 h-4 text-[#0F8A5F]" aria-hidden="true" />
                    <span>1. 音声ファイル</span>
                  </span>
                  {audioFile && (
                    <button
                      type="button"
                      disabled={isCreating}
                      onClick={() => {
                        setAudioFile(null);
                        setAudioUrl(null);
                        setAudioDuration(null);
                      }}
                      aria-label="音声ファイルを解除"
                      className="p-1 text-[#6B7280] hover:text-[#DC2626] rounded disabled:opacity-40"
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {audioFile ? (
                  <div className="space-y-2">
                    <p className="text-xs font-medium text-[#111827] truncate" title={audioFile.name}>
                      {audioFile.name}
                    </p>
                    <p className="text-[11px] text-[#6B7280] font-mono tabular-nums">
                      {audioKind?.toUpperCase()} / {formatFileSize(audioFile.size)}
                      {audioDuration !== null && ` / ${formatDuration(audioDuration)}`}
                    </p>
                    {audioUrl && (
                      <audio
                        controls
                        src={audioUrl}
                        onLoadedMetadata={(e) =>
                          setAudioDuration(e.currentTarget.duration)
                        }
                        className="w-full h-8"
                      />
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-[#6B7280] leading-relaxed">
                    WAV または MP3 ファイルをドロップ、または選択してください（最大 100MB）。
                  </p>
                )}
              </div>

              <button
                type="button"
                disabled={isCreating}
                onClick={() => audioInputRef.current?.click()}
                className="w-full px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F3F4F6] disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                {audioFile ? '音声を変更' : 'WAV / MP3 を選択'}
              </button>
            </div>

            {/* Slot 2: Background Image */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragTarget('image');
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragTarget(null);
              }}
              onDrop={(e) => handleDropFor('image', e)}
              className={`border rounded-xl p-4 flex flex-col justify-between gap-3 transition-colors ${
                dragTarget === 'image'
                  ? 'border-[#0F8A5F] bg-[#0F8A5F]/5'
                  : imageFile
                    ? 'border-[#E5E7EB] bg-[#F9FAFB]'
                    : 'border-dashed border-[#D1D5DB] bg-[#F9FAFB]'
              }`}
            >
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
                    <ImageIcon className="w-4 h-4 text-[#0F8A5F]" aria-hidden="true" />
                    <span>2. 背景画像</span>
                  </span>
                  {imageFile && (
                    <button
                      type="button"
                      disabled={isCreating}
                      onClick={() => {
                        setImageFile(null);
                        setImageUrl(null);
                        setImageDimensions(null);
                      }}
                      aria-label="背景画像を解除"
                      className="p-1 text-[#6B7280] hover:text-[#DC2626] rounded disabled:opacity-40"
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {imageFile ? (
                  <div className="space-y-2">
                    <p className="text-xs font-medium text-[#111827] truncate" title={imageFile.name}>
                      {imageFile.name}
                    </p>
                    <p className="text-[11px] text-[#6B7280] font-mono tabular-nums">
                      {imageKind?.toUpperCase()} / {formatFileSize(imageFile.size)}
                      {imageDimensions &&
                        ` / ${imageDimensions.width}×${imageDimensions.height}`}
                    </p>
                    {imageUrl && (
                      <div className="w-full h-24 rounded-lg overflow-hidden border border-[#E5E7EB] bg-[#111827] flex items-center justify-center">
                        <img
                          src={imageUrl}
                          alt="背景画像プレビュー"
                          onLoad={(e) =>
                            setImageDimensions({
                              width: e.currentTarget.naturalWidth,
                              height: e.currentTarget.naturalHeight,
                            })
                          }
                          className="max-w-full max-h-full object-contain"
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-[#6B7280] leading-relaxed">
                    JPEG・PNG・GIF（アニメーションGIF対応）をドロップ、または選択してください。
                  </p>
                )}
              </div>

              <button
                type="button"
                disabled={isCreating}
                onClick={() => imageInputRef.current?.click()}
                className="w-full px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F3F4F6] disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                {imageFile ? '画像を変更' : 'JPEG / PNG / GIF を選択'}
              </button>
            </div>

            {/* Slot 3: SRT Subtitle */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragTarget('subtitle');
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setDragTarget(null);
              }}
              onDrop={(e) => handleDropFor('subtitle', e)}
              className={`border rounded-xl p-4 flex flex-col justify-between gap-3 transition-colors ${
                dragTarget === 'subtitle'
                  ? 'border-[#0F8A5F] bg-[#0F8A5F]/5'
                  : subtitleFile
                    ? 'border-[#E5E7EB] bg-[#F9FAFB]'
                    : 'border-dashed border-[#D1D5DB] bg-[#F9FAFB]'
              }`}
            >
              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
                    <FileText className="w-4 h-4 text-[#0F8A5F]" aria-hidden="true" />
                    <span>3. 字幕ファイル (SRT)</span>
                  </span>
                  {subtitleFile && (
                    <button
                      type="button"
                      disabled={isCreating}
                      onClick={() => {
                        setSubtitleFile(null);
                        setSubtitleRawText('');
                        setSubtitleCueCount(0);
                        setSubtitlePreview('');
                      }}
                      aria-label="字幕ファイルを解除"
                      className="p-1 text-[#6B7280] hover:text-[#DC2626] rounded disabled:opacity-40"
                    >
                      <X className="w-3.5 h-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>

                {subtitleFile ? (
                  <div className="space-y-2">
                    <p className="text-xs font-medium text-[#111827] truncate" title={subtitleFile.name}>
                      {subtitleFile.name}
                    </p>
                    <p className="text-[11px] text-[#6B7280] font-mono tabular-nums">
                      SRT / {formatFileSize(subtitleFile.size)} / {subtitleCueCount} 件の字幕
                    </p>
                    {subtitlePreview && (
                      <pre className="text-[11px] leading-snug font-mono text-[#4B5563] bg-white border border-[#E5E7EB] rounded-lg p-2 max-h-24 overflow-hidden whitespace-pre-wrap break-all">
                        {subtitlePreview}
                      </pre>
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-[#6B7280] leading-relaxed">
                    SRT 字幕ファイルをドロップ、または選択してください。長い行は解像度に合わせて自動改行されます。
                  </p>
                )}
              </div>

              <button
                type="button"
                disabled={isCreating}
                onClick={() => subtitleInputRef.current?.click()}
                className="w-full px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F3F4F6] disabled:opacity-50 transition-colors whitespace-nowrap"
              >
                {subtitleFile ? 'SRT を変更' : 'SRT を選択'}
              </button>
            </div>
          </div>

          {/* Execution Mode & Local FFmpeg Detection Bar */}
          <div className="pt-4 border-t border-[#F3F4F6] space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-[#4B5563] whitespace-nowrap">
                  実行方式:
                </span>
                <div
                  role="group"
                  aria-label="FFmpeg 実行方式"
                  className="inline-flex rounded-lg border border-[#D1D5DB] bg-[#F9FAFB] p-0.5"
                >
                  {(
                    [
                      { id: 'direct', label: 'FFmpeg で直接生成（ローカルPC / サーバー）' },
                      { id: 'local-command', label: 'ローカル PC 用コマンド生成' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={isCreating}
                      onClick={() => {
                        setExecutionMode(opt.id);
                        setErrorMessage(null);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                        executionMode === opt.id
                          ? 'bg-[#0F8A5F] text-white'
                          : 'text-[#6B7280] hover:text-[#111827]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {ffmpegCaps && (
                <div className="flex items-center gap-2 text-xs">
                  {ffmpegCaps.available ? (
                    <span className="inline-flex items-center gap-1 text-[#16A34A] whitespace-nowrap">
                      <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>
                        FFmpeg 検出済み
                        {ffmpegCaps.version && (
                          <>
                            （<code className="font-mono">{ffmpegCaps.version.split('-')[0]}</code>）
                          </>
                        )}
                      </span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[#B45309] whitespace-nowrap">
                      <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>この環境に FFmpeg 未導入</span>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void checkFfmpeg(true)}
                    disabled={checkingFfmpeg || isCreating}
                    aria-label="FFmpeg 検出状態を再確認"
                    className="p-1 text-[#6B7280] hover:text-[#111827] disabled:opacity-40 rounded"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${checkingFfmpeg ? 'animate-spin' : ''}`}
                      aria-hidden="true"
                    />
                  </button>
                </div>
              )}
            </div>

            {executionMode === 'direct' && ffmpegCaps && !ffmpegCaps.available && (
              <p className="text-xs text-[#6B7280] leading-relaxed">
                ローカル PC で FFmpeg をインストールして PATH に追加する（または <code className="font-mono text-[#374151]">.env</code> の <code className="font-mono text-[#374151]">FFMPEG_PATH</code> を指定する）と直接生成できます。コマンドのみ取得したい場合は「ローカル PC 用コマンド生成」を選択してください。
              </p>
            )}
          </div>

          {/* Basic & Subtitle Options */}
          <div className="pt-4 border-t border-[#F3F4F6] space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-[#111827]">
                画面・字幕設定
              </h3>
              <button
                type="button"
                disabled={isCreating}
                onClick={handleResetEncodingOptions}
                className="inline-flex items-center gap-1 text-xs text-[#6B7280] hover:text-[#111827] disabled:opacity-50"
              >
                <RotateCcw className="w-3 h-3" aria-hidden="true" />
                <span>設定を初期値に戻す</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
              {/* Resolution */}
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-[#4B5563] whitespace-nowrap">
                  解像度:
                </span>
                <div
                  role="group"
                  aria-label="出力動画解像度"
                  className="inline-flex rounded-lg border border-[#D1D5DB] bg-[#F9FAFB] p-0.5"
                >
                  {(
                    [
                      { id: 'source', label: '元画像' },
                      { id: '1280x720', label: '1280×720' },
                      { id: '1920x1080', label: '1920×1080' },
                      { id: '1080x1920', label: '1080×1920' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={isCreating}
                      onClick={() => setResolution(opt.id)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                        resolution === opt.id
                          ? 'bg-[#0F8A5F] text-white'
                          : 'text-[#6B7280] hover:text-[#111827]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Alignment */}
              <div className="flex items-center gap-2">
                <span className="text-xs font-medium text-[#4B5563] whitespace-nowrap">
                  字幕位置:
                </span>
                <div
                  role="group"
                  aria-label="字幕位置"
                  className="inline-flex rounded-lg border border-[#D1D5DB] bg-[#F9FAFB] p-0.5"
                >
                  {(
                    [
                      { id: 'bottom', label: '下' },
                      { id: 'middle', label: '中央' },
                      { id: 'top', label: '上' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={isCreating}
                      onClick={() => setAlignment(opt.id)}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap disabled:opacity-50 ${
                        alignment === opt.id
                          ? 'bg-[#0F8A5F] text-white'
                          : 'text-[#6B7280] hover:text-[#111827]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Font Size */}
              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap">
                <span>文字サイズ:</span>
                <input
                  type="number"
                  min={12}
                  max={72}
                  step={2}
                  value={fontSize}
                  disabled={isCreating}
                  onChange={(e) => {
                    const v = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(v)) {
                      setFontSize(Math.min(72, Math.max(12, v)));
                    }
                  }}
                  className="w-16 px-2 py-1 text-xs font-mono tabular-nums bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                />
                <span className="text-[#6B7280]">px</span>
              </label>

              {/* Vertical Margin */}
              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap">
                <span>上下余白:</span>
                <input
                  type="number"
                  min={0}
                  max={200}
                  step={4}
                  value={marginV}
                  disabled={isCreating}
                  onChange={(e) => {
                    const v = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(v)) {
                      setMarginV(Math.min(200, Math.max(0, v)));
                    }
                  }}
                  className="w-16 px-2 py-1 text-xs font-mono tabular-nums bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                />
                <span className="text-[#6B7280]">px</span>
              </label>

              {/* Max Chars Per Line */}
              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap">
                <span>1行上限:</span>
                <input
                  type="number"
                  min={4}
                  max={60}
                  step={1}
                  value={maxCharsInput}
                  placeholder={`自動(${effectiveMaxChars})`}
                  disabled={isCreating}
                  onChange={(e) => setMaxCharsInput(e.target.value)}
                  className="w-20 px-2 py-1 text-xs font-mono tabular-nums bg-white border border-[#D1D5DB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:border-[#0F8A5F] focus:outline-none"
                />
                <span className="text-[#6B7280]">文字</span>
              </label>

              {/* Subtitle Outline */}
              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap">
                <span>縁取り:</span>
                <input
                  type="number"
                  min={0}
                  max={6}
                  step={1}
                  value={outline}
                  disabled={isCreating}
                  onChange={(e) => {
                    const v = Number.parseInt(e.target.value, 10);
                    if (Number.isFinite(v)) {
                      setOutline(Math.min(6, Math.max(0, v)));
                    }
                  }}
                  className="w-14 px-2 py-1 text-xs font-mono tabular-nums bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                />
                <span className="text-[#6B7280]">px</span>
              </label>

              {/* Subtitle Font */}
              <label className="inline-flex items-center gap-1.5 text-xs font-medium text-[#4B5563] whitespace-nowrap">
                <span>字幕フォント:</span>
                <select
                  value={fontName}
                  disabled={isCreating}
                  onChange={(e) =>
                    setFontName(e.target.value as SubtitleFontOption)
                  }
                  className="px-2.5 py-1 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                >
                  {SUBTITLE_FONT_OPTIONS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          {/* FFmpeg Encoding Options */}
          <div className="p-4 rounded-xl bg-[#F9FAFB] border border-[#E5E7EB] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-[#111827]">
                FFmpeg エンコードオプション
              </h3>
              {ffmpegCaps?.available && (
                <span className="text-[11px] text-[#6B7280] font-mono">
                  {ffmpegCaps.hasIntelQsvHevc
                    ? 'Intel GPU (QSV H.265) 検出済み'
                    : 'Intel GPU 未検出（CPU 標準）'}
                  {executionMode === 'direct'
                    ? ` · 検出コーデック: ${ffmpegCaps.encoders.join(', ')}`
                    : ''}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {/* Video Codec */}
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-[#4B5563]">
                  映像コーデック（-c:v）
                </span>
                <select
                  value={videoCodec}
                  disabled={isCreating}
                  onChange={(e) => {
                    userChangedCodecRef.current = true;
                    setVideoCodec(e.target.value as VideoCodecOption);
                  }}
                  className="px-2.5 py-1.5 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                >
                  {VIDEO_CODEC_OPTIONS.map((c) => {
                    const unsupportedInDirect =
                      executionMode === 'direct' &&
                      ffmpegCaps?.available &&
                      !ffmpegCaps.encoders.includes(c.id);
                    return (
                      <option
                        key={c.id}
                        value={c.id}
                        disabled={Boolean(unsupportedInDirect)}
                      >
                        {c.label}
                        {unsupportedInDirect ? '（この環境では未対応）' : ''}
                      </option>
                    );
                  })}
                </select>
              </label>

              {/* Preset */}
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-[#4B5563]">
                  エンコード速度（-preset）
                </span>
                <select
                  value={preset}
                  disabled={isCreating || !isPresetSupported}
                  onChange={(e) =>
                    setPreset(e.target.value as VideoPresetOption)
                  }
                  className="px-2.5 py-1.5 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF]"
                >
                  {VIDEO_PRESET_OPTIONS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>

              {/* CRF Quality */}
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-[#4B5563] flex items-center justify-between">
                  <span>画質 CRF（低いほど高画質）</span>
                  <span className="font-mono tabular-nums text-[#111827]">
                    {crf}
                  </span>
                </span>
                <div className="flex items-center gap-2 h-[30px]">
                  <input
                    type="range"
                    min={15}
                    max={35}
                    step={1}
                    value={crf}
                    disabled={isCreating}
                    onChange={(e) => setCrf(Number.parseInt(e.target.value, 10))}
                    className="flex-1 accent-[#0F8A5F]"
                  />
                  <span className="text-[11px] text-[#6B7280] whitespace-nowrap">
                    {crf <= 19 ? '高画質' : crf <= 25 ? '標準' : '軽量'}
                  </span>
                </div>
              </label>

              {/* Frame Rate */}
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-[#4B5563]">
                  フレームレート（FPS）
                </span>
                <select
                  value={fps}
                  disabled={isCreating}
                  onChange={(e) => setFps(e.target.value as VideoFpsOption)}
                  className="px-2.5 py-1.5 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                >
                  {VIDEO_FPS_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              {/* Audio Bitrate */}
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-[#4B5563]">
                  音声ビットレート（AAC -b:a）
                </span>
                <select
                  value={audioBitrate}
                  disabled={isCreating}
                  onChange={(e) =>
                    setAudioBitrate(e.target.value as AudioBitrateOption)
                  }
                  className="px-2.5 py-1.5 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                >
                  {AUDIO_BITRATE_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              {/* Tune */}
              <label className="flex flex-col gap-1 text-xs">
                <span className="font-medium text-[#4B5563]">
                  チューン（-tune / CPU向け）
                </span>
                <select
                  value={tune}
                  disabled={isCreating || !isTuneSupported}
                  onChange={(e) => setTune(e.target.value as VideoTuneOption)}
                  className="px-2.5 py-1.5 text-xs bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF]"
                >
                  {VIDEO_TUNE_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-[#4B5563] select-none cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={faststart}
                disabled={isCreating}
                onChange={(e) => setFaststart(e.target.checked)}
                className="rounded border-[#D1D5DB] accent-[#0F8A5F]"
              />
              <span>
                Web 再生向けに最適化（<code className="font-mono">-movflags +faststart</code>）
              </span>
            </label>
          </div>

          {/* Action Area: Direct Execution vs Local PC Command Generator */}
          {executionMode === 'direct' ? (
            <div className="space-y-3 pt-2">
              {isCreating && progress && (
                <ProgressPanel
                  percent={progress.percent}
                  stage={progress.stage}
                  detail={progress.detail}
                />
              )}

              <div className="flex flex-wrap items-center justify-between gap-4">
                <p className="text-xs text-[#6B7280] leading-relaxed">
                  選択中の設定（<code className="font-mono text-[#374151]">{videoCodec}</code> / <code className="font-mono text-[#374151]">{preset}</code> / CRF <code className="font-mono text-[#374151]">{crf}</code> / AAC <code className="font-mono text-[#374151]">{audioBitrate}</code>）で MP4 を直接生成します。
                </p>

                <div className="flex items-center gap-2 shrink-0">
                  {isCreating ? (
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
                      disabled={!allFilesReady || ffmpegCaps?.available === false}
                      onClick={() => void handleCreateVideo()}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap"
                    >
                      <Film className="w-4 h-4" aria-hidden="true" />
                      <span>動画を作成</span>
                    </button>
                  )}
                </div>
              </div>

              {(isCreating || executedCommand || executedCommands.length > 0) && (
                <div className="p-4 rounded-xl border border-[#E5E7EB] bg-[#F8F9FA] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Terminal
                        className="w-4 h-4 text-[#0F8A5F] shrink-0"
                        aria-hidden="true"
                      />
                      <span className="text-xs font-semibold text-[#111827]">
                        {isCreating
                          ? '実行中の FFmpeg コマンド'
                          : '実行された FFmpeg コマンド'}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={!executedCommand && executedCommands.length === 0}
                      onClick={() => void handleCopyExecutedCommand()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F3F4F6] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap"
                    >
                      {copiedExecutedCmd ? (
                        <>
                          <Check
                            className="w-3.5 h-3.5 text-[#0F8A5F]"
                            aria-hidden="true"
                          />
                          <span>コピーしました</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                          <span>コマンドをコピー</span>
                        </>
                      )}
                    </button>
                  </div>

                  {executedCommands.length > 0 ? (
                    <div className="space-y-3">
                      {executedCommands.map((step, idx) => (
                        <div key={`${step.label}-${idx}`} className="space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#4B5563]">
                            <span className="font-medium text-[#111827]">
                              {executedCommands.length > 1
                                ? `ステップ ${idx + 1}: ${step.label}`
                                : step.label}
                            </span>
                            <span className="font-mono text-[#6B7280] break-all">
                              作業ディレクトリ: {step.cwd}
                            </span>
                          </div>
                          <pre className="p-3.5 rounded-lg bg-[#111827] text-[#F9FAFB] text-xs font-mono leading-relaxed overflow-x-auto whitespace-pre-wrap break-all select-all">
                            {step.command}
                          </pre>
                          <details className="text-[11px] text-[#4B5563]">
                            <summary className="cursor-pointer select-none hover:text-[#111827] font-medium">
                              実行引数一覧（{step.args.length}個）
                            </summary>
                            <div className="mt-1.5 p-2.5 rounded-lg bg-white border border-[#E5E7EB] font-mono text-[11px] text-[#111827] space-y-0.5 overflow-x-auto">
                              <div className="text-[#6B7280] break-all">
                                実行ファイル: <span className="text-[#111827]">{step.executable}</span>
                              </div>
                              {step.args.map((arg, argIdx) => (
                                <div key={argIdx} className="flex gap-2 break-all">
                                  <span className="text-[#9CA3AF] shrink-0 select-none">
                                    [{argIdx}]
                                  </span>
                                  <span>{arg}</span>
                                </div>
                              ))}
                            </div>
                          </details>
                        </div>
                      ))}
                    </div>
                  ) : executedCommand ? (
                    <pre className="p-3.5 rounded-lg bg-[#111827] text-[#F9FAFB] text-xs font-mono leading-relaxed overflow-x-auto whitespace-pre-wrap break-all select-all">
                      {executedCommand}
                    </pre>
                  ) : (
                    <div className="p-3.5 rounded-lg bg-[#111827] text-[#9CA3AF] text-xs font-mono">
                      FFmpeg 実行コマンドを準備中...
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="p-4 rounded-xl border border-[#E5E7EB] bg-white space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Terminal className="w-4 h-4 text-[#0F8A5F]" aria-hidden="true" />
                  <span className="text-xs font-semibold text-[#111827]">
                    ローカル PC 実行用 FFmpeg コマンド
                  </span>
                  <div
                    role="group"
                    aria-label="コマンド対象シェル"
                    className="inline-flex rounded-lg border border-[#D1D5DB] bg-[#F9FAFB] p-0.5 ml-1"
                  >
                    {(
                      [
                        { id: 'powershell', label: 'Windows (PowerShell)' },
                        { id: 'cmd', label: 'Windows (CMD)' },
                        { id: 'posix', label: 'macOS / Linux' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setLocalShell(opt.id)}
                        className={`px-2 py-0.5 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap ${
                          localShell === opt.id
                            ? 'bg-[#0F8A5F] text-white'
                            : 'text-[#6B7280] hover:text-[#111827]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {subtitleRawText && (
                    <button
                      type="button"
                      onClick={handleDownloadWrappedSrt}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F3F4F6] transition-colors whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>自動改行済み SRT を保存（1行 {effectiveMaxChars}文字）</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleCopyLocalCommand()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-lg transition-colors whitespace-nowrap"
                  >
                    {copiedLocalCmd ? (
                      <>
                        <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>コピーしました</span>
                      </>
                    ) : (
                      <>
                        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>コマンドをコピー</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <pre className="p-3.5 rounded-lg bg-[#111827] text-[#F9FAFB] text-xs font-mono leading-relaxed overflow-x-auto whitespace-pre-wrap break-all">
                {localFfmpegCommand}
              </pre>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#6B7280]">
                <span>
                  音声・背景画像・SRT ファイルを同じフォルダに置いてターミナルから実行してください。
                </span>
                {subtitleFile && (
                  <label className="inline-flex items-center gap-1.5 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={useWrappedSrtInCommand}
                      onChange={(e) => setUseWrappedSrtInCommand(e.target.checked)}
                      className="rounded border-[#D1D5DB] accent-[#0F8A5F]"
                    />
                    <span>自動改行済みファイル名（{wrappedSrtFilename}）を使用</span>
                  </label>
                )}
              </div>
            </div>
          )}

          {errorMessage && (
            <ErrorAlert message={errorMessage} details={errorDetails} />
          )}
        </div>
      </section>

      {/* Created Video Preview & Download Card */}
      {videoUrl && (
        <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
          <div className="px-6 py-4 border-b border-[#E5E7EB] flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <CheckCircle2
                className="w-4 h-4 text-[#16A34A] shrink-0"
                aria-hidden="true"
              />
              <h2 className="text-sm font-semibold text-[#111827] truncate">
                {videoFilename}
              </h2>
              <span className="text-xs text-[#6B7280] font-mono tabular-nums whitespace-nowrap">
                {formatFileSize(videoSizeBytes)}
                {videoDurationSec !== null &&
                  ` / ${formatDuration(videoDurationSec)}`}
              </span>
            </div>

            <button
              type="button"
              onClick={() => triggerBrowserDownload(videoUrl, videoFilename)}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] rounded-lg transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>MP4 をダウンロード</span>
            </button>
          </div>

          <div className="p-6 bg-[#111827] flex items-center justify-center">
            <video
              controls
              src={videoUrl}
              className="max-w-full max-h-[480px] rounded-lg"
            />
          </div>
        </section>
      )}
    </div>
  );
}

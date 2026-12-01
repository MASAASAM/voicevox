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
  CheckCircle2,
  Download,
  FileAudio,
  FileText,
  Film,
  Image as ImageIcon,
  Loader2,
  Square,
  X,
} from 'lucide-react';
import {
  createVideoWithFfmpeg,
  detectVideoAudioKind,
  detectVideoImageKind,
  isSrtFile,
  type SubtitleAlignment,
  type VideoResolutionPreset,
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

export interface ImportedVideoFiles {
  id: number;
  audioFile: File | null;
  srtFile: File;
}

interface VideoCreatorWorkspaceProps {
  importedFiles?: ImportedVideoFiles | null;
}

export function VideoCreatorWorkspace({
  importedFiles,
}: VideoCreatorWorkspaceProps = {}) {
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
  const [subtitleCueCount, setSubtitleCueCount] = useState<number>(0);
  const [subtitlePreview, setSubtitlePreview] = useState<string>('');

  const [dragTarget, setDragTarget] = useState<'audio' | 'image' | 'subtitle' | null>(
    null
  );

  const [resolution, setResolution] = useState<VideoResolutionPreset>('1280x720');
  const [fontSize, setFontSize] = useState<number>(24);
  const [alignment, setAlignment] = useState<SubtitleAlignment>('bottom');
  const [marginV, setMarginV] = useState<number>(28);

  const [isCreating, setIsCreating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoFilename, setVideoFilename] = useState<string>('');
  const [videoSizeBytes, setVideoSizeBytes] = useState<number>(0);
  const [videoDurationSec, setVideoDurationSec] = useState<number | null>(null);

  const audioInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const lastImportedIdRef = useRef<number | null>(null);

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

  const vfPreview = useMemo(() => {
    const srtName = subtitleFile ? subtitleFile.name : 'subtitles.srt';
    const scalePart =
      resolution === 'source'
        ? 'scale=trunc(iw/2)*2:trunc(ih/2)*2'
        : `scale=${resolution.replace('x', ':')}:force_original_aspect_ratio=decrease,pad=${resolution.replace('x', ':')}:(ow-iw)/2:(oh-ih)/2:black`;
    return `-vf "${scalePart},subtitles=${srtName}"`;
  }, [resolution, subtitleFile]);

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
      const normalized = decoded.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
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
      setSubtitleCueCount(cues);
      setSubtitlePreview(previewLines);
    } catch {
      setErrorMessage('SRT ファイルの読み込みに失敗しました。');
    }
  };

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

  const allFilesReady = Boolean(audioFile && imageFile && subtitleFile);

  const handleCreateVideo = async () => {
    if (!audioFile || !imageFile || !subtitleFile || isCreating) return;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setIsCreating(true);
    setErrorMessage(null);

    try {
      const result = await createVideoWithFfmpeg(
        {
          audioFile,
          imageFile,
          subtitleFile,
          resolution,
          fontSize,
          marginV,
          alignment,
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

      triggerBrowserDownload(nextVideoUrl, nextFilename);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      const message =
        err instanceof Error ? err.message : '動画の作成に失敗しました。';
      setErrorMessage(message);
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setIsCreating(false);
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setIsCreating(false);
  };

  return (
    <div className="max-w-[1040px] mx-auto px-6 py-8 space-y-6">
      {/* Page Title */}
      <div className="space-y-1">
        <h1 className="text-[22px] font-bold tracking-tight text-[#111827]">
          動画作成
        </h1>
        <p className="text-sm text-[#6B7280]">
          音声（WAV / MP3）・背景画像（JPEG / PNG / GIF）・字幕（SRT）の3ファイルを読み込み、音声と同じ長さの MP4 動画を FFmpeg で作成します。
        </p>
      </div>

      {/* 3 Input Files Section */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-[#111827]">
            入力ファイル（3ファイル必須）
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
                    WAV または MP3 ファイルをドロップ、または選択してください。動画の長さはこの音声に一致します。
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
                    SRT 字幕ファイルをドロップ、または選択してください。FFmpeg の <code className="font-mono">-vf subtitles=...</code> で焼き込みます。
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

          {/* FFmpeg Output & Subtitle Options */}
          <div className="pt-4 border-t border-[#F3F4F6] space-y-4">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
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
                          ? 'bg-white text-[#111827] shadow-xs'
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
                          ? 'bg-white text-[#111827] shadow-xs'
                          : 'text-[#6B7280] hover:text-[#111827]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Font Size */}
              <label className="inline-flex items-center gap-2 text-xs font-medium text-[#4B5563] whitespace-nowrap">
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
              <label className="inline-flex items-center gap-2 text-xs font-medium text-[#4B5563] whitespace-nowrap">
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
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
              <div className="min-w-0 flex-1">
                <p
                  className="text-[11px] font-mono text-[#6B7280] truncate"
                  title={vfPreview}
                >
                  FFmpeg フィルター: {vfPreview}
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {isCreating ? (
                  <>
                    <span className="inline-flex items-center gap-2 text-xs text-[#4B5563] mr-1 whitespace-nowrap">
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin text-[#0F8A5F]"
                        aria-hidden="true"
                      />
                      <span>FFmpeg で動画を作成中...</span>
                    </span>
                    <button
                      type="button"
                      onClick={handleCancel}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#DC2626] bg-white border border-[#FCA5A5] rounded-lg hover:bg-[#FEF2F2] transition-colors whitespace-nowrap"
                    >
                      <Square className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>中止</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={!allFilesReady}
                    onClick={() => void handleCreateVideo()}
                    className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap"
                  >
                    <Film className="w-4 h-4" aria-hidden="true" />
                    <span>動画を作成</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2.5 p-3.5 rounded-lg bg-[#FEF2F2] border border-[#FECACA] text-xs text-[#991B1B]"
            >
              <AlertCircle
                className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <p className="leading-relaxed break-words">{errorMessage}</p>
            </div>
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

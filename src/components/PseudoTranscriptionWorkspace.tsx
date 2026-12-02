import { useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  Clock,
  Copy,
  Download,
  FileText,
  Film,
  Trash2,
} from 'lucide-react';
import { triggerBrowserDownload } from '../services/voicevoxApi';

interface PseudoTranscriptionWorkspaceProps {
  onSendToVideo?: (payload: { audioFile: File | null; srtFile: File }) => void;
}

export function formatSrtTimestamp(ms: number): string {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3600000);
  const minutes = Math.floor((clamped % 3600000) / 60000);
  const seconds = Math.floor((clamped % 60000) / 1000);
  const millis = clamped % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(
    2,
    '0'
  )}:${String(seconds).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

export function generatePseudoSrt(
  rawText: string,
  totalSeconds: number
): { srt: string; cueCount: number; perLineSeconds: number } {
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0 || !Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return { srt: '', cueCount: 0, perLineSeconds: 0 };
  }

  const totalMs = Math.round(totalSeconds * 1000);
  const count = lines.length;
  const blocks: string[] = [];

  for (let i = 0; i < count; i++) {
    const startMs = Math.round((totalMs * i) / count);
    const endMs = i === count - 1 ? totalMs : Math.round((totalMs * (i + 1)) / count);
    blocks.push(
      `${i + 1}\n${formatSrtTimestamp(startMs)} --> ${formatSrtTimestamp(endMs)}\n${lines[i]}`
    );
  }

  return {
    srt: blocks.join('\n\n'),
    cueCount: count,
    perLineSeconds: totalSeconds / count,
  };
}

function formatHmsClock(totalSeconds: number): string {
  const clamped = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatPerLineDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--';
  const totalMs = Math.round(seconds * 1000);
  const h = Math.floor(totalMs / 3600000);
  const m = Math.floor((totalMs % 3600000) / 60000);
  const s = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  const clock =
    h > 0
      ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
      : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  const secLabel = Number.isInteger(seconds) ? `${seconds}秒` : `${seconds.toFixed(1)}秒`;
  return ms > 0
    ? `${clock}.${String(ms).padStart(3, '0')}（${secLabel}）`
    : `${clock}（${secLabel}）`;
}

function parseNonNegativeInt(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function PseudoTranscriptionWorkspace({
  onSendToVideo,
}: PseudoTranscriptionWorkspaceProps) {
  const [sourceText, setSourceText] = useState('');
  const [hoursInput, setHoursInput] = useState('0');
  const [minutesInput, setMinutesInput] = useState('10');
  const [secondsInput, setSecondsInput] = useState('0');
  const [filenameBase, setFilenameBase] = useState('pseudo_subtitles');

  const [generatedSrt, setGeneratedSrt] = useState('');
  const [generatedCueCount, setGeneratedCueCount] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const parsedLines = useMemo(
    () =>
      sourceText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0),
    [sourceText]
  );

  const totalSeconds = useMemo(() => {
    const h = parseNonNegativeInt(hoursInput);
    const m = parseNonNegativeInt(minutesInput);
    const s = parseNonNegativeInt(secondsInput);
    return h * 3600 + m * 60 + s;
  }, [hoursInput, minutesInput, secondsInput]);

  const previewPerLineSec = useMemo(() => {
    if (parsedLines.length === 0 || totalSeconds <= 0) return null;
    return totalSeconds / parsedLines.length;
  }, [parsedLines.length, totalSeconds]);

  const handleGenerate = () => {
    setErrorMessage(null);

    if (parsedLines.length === 0) {
      setErrorMessage('テキストボックスに 1 行以上入力してください。');
      return;
    }
    if (totalSeconds <= 0) {
      setErrorMessage('音声再生時間は 1 秒以上を指定してください。');
      return;
    }

    const result = generatePseudoSrt(sourceText, totalSeconds);
    setGeneratedSrt(result.srt);
    setGeneratedCueCount(result.cueCount);
  };

  const getDownloadFilename = () => {
    const cleaned = filenameBase
      .trim()
      .replace(/\.srt$/i, '')
      .replace(/[\\/:*?"<>|]/g, '_');
    return `${cleaned || 'pseudo_subtitles'}.srt`;
  };

  const handleDownloadSrt = () => {
    if (!generatedSrt.trim()) return;
    const content = generatedSrt.endsWith('\n')
      ? generatedSrt
      : `${generatedSrt}\n`;
    const blob = new Blob([content], {
      type: 'application/x-subrip;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    triggerBrowserDownload(url, getDownloadFilename());
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleCopy = async () => {
    if (!generatedSrt.trim()) return;
    try {
      await navigator.clipboard.writeText(generatedSrt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setErrorMessage('クリップボードへのコピーに失敗しました。');
    }
  };

  const handleSendToVideo = () => {
    if (!generatedSrt.trim() || !onSendToVideo) return;
    const content = generatedSrt.endsWith('\n')
      ? generatedSrt
      : `${generatedSrt}\n`;
    const srtFile = new File([content], getDownloadFilename(), {
      type: 'application/x-subrip;charset=utf-8',
    });
    onSendToVideo({ audioFile: null, srtFile });
  };

  return (
    <div className="max-w-[1040px] mx-auto px-6 py-8 space-y-6">
      {/* Page Title */}
      <div className="space-y-1">
        <h1 className="text-[22px] font-bold tracking-tight text-[#111827]">
          議事文字起こし
        </h1>
        <p className="text-sm text-[#6B7280]">
          テキストの各行に対して音声再生時間を均等に割り当て、SRT 形式のタイムスタンプ付き字幕ファイルを疑似作成します。
        </p>
      </div>

      {/* Input Text & Duration Card */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-[#111827]">
            テキストボックス・音声再生時間
          </h2>
          <div className="flex items-center gap-3 text-xs text-[#6B7280] font-mono tabular-nums whitespace-nowrap">
            <span>{parsedLines.length} 行</span>
            <span aria-hidden="true">/</span>
            <span>{sourceText.length} 文字</span>
            {sourceText.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSourceText('');
                  setErrorMessage(null);
                }}
                className="inline-flex items-center gap-1 text-[#6B7280] hover:text-[#DC2626] font-sans transition-colors"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>クリア</span>
              </button>
            )}
          </div>
        </div>

        <div className="p-6 space-y-5">
          <div>
            <label htmlFor="pseudo-transcript-input" className="sr-only">
              テキストボックス
            </label>
            <textarea
              id="pseudo-transcript-input"
              value={sourceText}
              onChange={(e) => {
                setSourceText(e.target.value);
                if (errorMessage) setErrorMessage(null);
              }}
              rows={9}
              placeholder={
                '1行ごとにタイムスタンプを割り当てたいテキストを入力してください（空行は自動で除外されます）。\n例:\n1行目のセリフ\n2行目のセリフ\n3行目のセリフ'
              }
              className="w-full px-4 py-3 text-sm leading-relaxed bg-[#F9FAFB] border border-[#E5E7EB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#0F8A5F] focus:outline-none transition-colors resize-y"
            />
          </div>

          {/* Audio Duration & Action Row */}
          <div className="pt-4 border-t border-[#F3F4F6] flex flex-wrap items-end justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-[#111827]">
                <Clock className="w-3.5 h-3.5 text-[#6B7280]" aria-hidden="true" />
                <span>音声再生時間</span>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="flex items-center gap-2">
                  <label className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] whitespace-nowrap">
                    <input
                      type="number"
                      min={0}
                      max={99}
                      inputMode="numeric"
                      aria-label="時間"
                      value={hoursInput}
                      onChange={(e) => {
                        setHoursInput(e.target.value);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      className="w-20 h-10 px-3 text-sm font-mono tabular-nums text-right bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                    />
                    <span>時間</span>
                  </label>

                  <label className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] whitespace-nowrap">
                    <input
                      type="number"
                      min={0}
                      max={599}
                      inputMode="numeric"
                      aria-label="分"
                      value={minutesInput}
                      onChange={(e) => {
                        setMinutesInput(e.target.value);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      className="w-20 h-10 px-3 text-sm font-mono tabular-nums text-right bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                    />
                    <span>分</span>
                  </label>

                  <label className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] whitespace-nowrap">
                    <input
                      type="number"
                      min={0}
                      max={35999}
                      inputMode="numeric"
                      aria-label="秒"
                      value={secondsInput}
                      onChange={(e) => {
                        setSecondsInput(e.target.value);
                        if (errorMessage) setErrorMessage(null);
                      }}
                      className="w-20 h-10 px-3 text-sm font-mono tabular-nums text-right bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
                    />
                    <span>秒</span>
                  </label>
                </div>

                <div className="text-xs text-[#6B7280] font-mono tabular-nums flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span>
                    合計 {formatHmsClock(totalSeconds)}（{totalSeconds}秒）
                  </span>
                  {previewPerLineSec !== null && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>
                        1行あたり {formatPerLineDuration(previewPerLineSec)}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={handleGenerate}
              disabled={parsedLines.length === 0 || totalSeconds <= 0}
              className="inline-flex items-center gap-2 px-5 py-2.5 text-sm font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <FileText className="w-4 h-4" aria-hidden="true" />
              <span>疑似作成</span>
            </button>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2.5 px-4 py-3 text-xs text-[#B91C1C] bg-[#FEF2F2] border border-[#FECACA] rounded-lg"
            >
              <AlertCircle
                className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5"
                aria-hidden="true"
              />
              <span>{errorMessage}</span>
            </div>
          )}
        </div>
      </section>

      {/* SRT Result Card */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E5E7EB] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <h2 className="text-sm font-semibold text-[#111827] whitespace-nowrap">
              生成結果（SRT形式）
            </h2>
            <span className="text-xs text-[#6B7280] font-mono tabular-nums whitespace-nowrap">
              {generatedCueCount} ブロック / {generatedSrt.length} 文字
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] whitespace-nowrap">
              <span>ファイル名:</span>
              <input
                type="text"
                value={filenameBase}
                onChange={(e) => setFilenameBase(e.target.value)}
                placeholder="pseudo_subtitles"
                className="w-40 px-2.5 py-1.5 text-xs font-mono bg-white border border-[#D1D5DB] rounded-lg text-[#111827] focus:border-[#0F8A5F] focus:outline-none"
              />
              <span className="font-mono text-[#6B7280]">.srt</span>
            </label>

            <button
              type="button"
              onClick={() => void handleCopy()}
              disabled={!generatedSrt.trim()}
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

            <button
              type="button"
              onClick={handleDownloadSrt}
              disabled={!generatedSrt.trim()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
              <span>SRTダウンロード (.srt)</span>
            </button>

            {onSendToVideo && (
              <button
                type="button"
                onClick={handleSendToVideo}
                disabled={!generatedSrt.trim()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#0B6E4B] bg-[#0F8A5F]/10 hover:bg-[#0F8A5F]/15 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap"
              >
                <Film className="w-3.5 h-3.5" aria-hidden="true" />
                <span>動画作成へ送る</span>
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}

            {generatedSrt.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setGeneratedSrt('');
                  setGeneratedCueCount(0);
                }}
                aria-label="生成結果をクリア"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#6B7280] hover:text-[#DC2626] rounded-lg transition-colors whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>クリア</span>
              </button>
            )}
          </div>
        </div>

        <div className="p-6">
          <label htmlFor="pseudo-srt-output" className="sr-only">
            生成された SRT 字幕テキスト
          </label>
          <textarea
            id="pseudo-srt-output"
            value={generatedSrt}
            onChange={(e) => setGeneratedSrt(e.target.value)}
            rows={12}
            placeholder="テキストと音声再生時間を入力して「疑似作成」を押すと、ここに SRT 形式のタイムスタンプ付き字幕が生成されます。生成後は直接編集してダウンロードできます。"
            className="w-full px-4 py-3 font-mono text-[13px] leading-relaxed bg-[#F9FAFB] border border-[#E5E7EB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#0F8A5F] focus:outline-none transition-colors resize-y"
          />
        </div>
      </section>
    </div>
  );
}

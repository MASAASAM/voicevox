import { useMemo, useState } from 'react';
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
} from 'lucide-react';
import type {
  ConnectionState,
  FilenameSeparator,
  ResolvedEndpoints,
  Speaker,
  SynthesisJob,
  VoiceParams,
} from '../types/voicevox';
import { buildAudioFilename } from '../services/voicevoxApi';

interface SynthesisWorkspaceProps {
  connectionState: ConnectionState;
  connectionError: string | null;
  onRetryConnection: () => void;
  speakers: Speaker[];
  selectedSpeakerUuid: string;
  selectedStyleId: number | null;
  onSpeakerChange: (uuid: string) => void;
  onStyleChange: (styleId: number) => void;
  textInput: string;
  onTextChange: (value: string) => void;
  filenameSeparator: FilenameSeparator;
  onSeparatorChange: (sep: FilenameSeparator) => void;
  voiceParams: VoiceParams;
  onVoiceParamsChange: (next: VoiceParams) => void;
  onResetVoiceParams: () => void;
  isGenerating: boolean;
  generationProgress: { current: number; total: number } | null;
  onSynthesize: () => void;
  onCancelGeneration: () => void;
  jobs: SynthesisJob[];
  playingJobId: string | null;
  onTogglePlay: (job: SynthesisJob) => void;
  onDownloadAgain: (job: SynthesisJob) => void;
  onClearHistory: () => void;
  resolvedEndpoints: ResolvedEndpoints;
  baseUrl: string;
}

export function SynthesisWorkspace({
  connectionState,
  connectionError,
  onRetryConnection,
  speakers,
  selectedSpeakerUuid,
  selectedStyleId,
  onSpeakerChange,
  onStyleChange,
  textInput,
  onTextChange,
  filenameSeparator,
  onSeparatorChange,
  voiceParams,
  onVoiceParamsChange,
  onResetVoiceParams,
  isGenerating,
  generationProgress,
  onSynthesize,
  onCancelGeneration,
  jobs,
  playingJobId,
  onTogglePlay,
  onDownloadAgain,
  onClearHistory,
  resolvedEndpoints,
  baseUrl,
}: SynthesisWorkspaceProps) {
  const [showParams, setShowParams] = useState(false);

  const selectedSpeaker = useMemo(
    () => speakers.find((s) => s.speaker_uuid === selectedSpeakerUuid) ?? null,
    [speakers, selectedSpeakerUuid]
  );

  const availableStyles = selectedSpeaker?.styles ?? [];

  const selectedStyle = useMemo(
    () => availableStyles.find((st) => st.id === selectedStyleId) ?? null,
    [availableStyles, selectedStyleId]
  );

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
    const speakerName = selectedSpeaker?.name ?? 'ずんだもん';
    return buildAudioFilename(sampleText, speakerName, new Date(), filenameSeparator);
  }, [nonEmptyLines, selectedSpeaker, filenameSeparator]);

  const canSynthesize =
    connectionState === 'connected' &&
    !isGenerating &&
    nonEmptyLines.length > 0 &&
    selectedSpeaker !== null &&
    selectedStyle !== null;

  const isParamsCustomized =
    voiceParams.speedScale !== 1 ||
    voiceParams.pitchScale !== 0 ||
    voiceParams.intonationScale !== 1 ||
    voiceParams.volumeScale !== 1;

  return (
    <div className="max-w-[1120px] mx-auto px-6 py-8 space-y-8">
      {/* Connection Error Notice */}
      {connectionState === 'error' && connectionError && (
        <section
          role="alert"
          className="bg-white border border-[#FECACA] rounded-xl p-5 flex flex-col sm:flex-row sm:items-start justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-[#DC2626] shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1.5 text-sm">
              <h2 className="font-semibold text-[#111827]">
                VOICEVOX Engine に接続できません
              </h2>
              <p className="text-[#4B5563] leading-relaxed">{connectionError}</p>
              <ul className="text-xs text-[#6B7280] space-y-1 pt-1 list-disc list-inside">
                <li>
                  ローカル PC で VOICEVOX 本体または VOICEVOX Engine が起動しているか確認してください（既定: <code className="font-mono text-[#111827]">{baseUrl}</code>）。
                </li>
                <li>
                  ブラウザから接続する場合は、VOICEVOX の設定画面または起動オプションで CORS（許可オリジン）を有効にしてください。
                </li>
              </ul>
            </div>
          </div>
          <button
            type="button"
            onClick={onRetryConnection}
            className="inline-flex items-center justify-center gap-2 px-4 py-2 text-xs font-medium text-[#111827] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap shrink-0"
          >
            <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
            <span>再接続</span>
          </button>
        </section>
      )}

      {/* Primary Synthesis Panel */}
      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        {/* Step 1: Speaker & Style Selection */}
        <div className="p-6 border-b border-[#E5E7EB] space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-baseline justify-between gap-2">
            <h1 className="text-lg font-semibold text-[#111827] tracking-tight">
              話者とスタイルの選択
            </h1>
            <div className="text-xs text-[#6B7280] tabular-nums">
              {connectionState === 'connecting' ? (
                <span>話者一覧を取得中...</span>
              ) : selectedSpeaker && selectedStyle ? (
                <span>
                  {selectedSpeaker.name}
                  <span aria-hidden="true"> · </span>
                  {selectedStyle.name}
                  <span aria-hidden="true"> · </span>
                  <span className="font-mono">ID {selectedStyle.id}</span>
                </span>
              ) : (
                <span>話者未取得</span>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            {/* Speaker Select */}
            <div className="space-y-1.5">
              <label
                htmlFor="speaker-select"
                className="block text-xs font-medium text-[#374151]"
              >
                話者 (Speaker)
              </label>
              <select
                id="speaker-select"
                value={selectedSpeakerUuid}
                onChange={(e) => onSpeakerChange(e.target.value)}
                disabled={speakers.length === 0 || isGenerating}
                className="w-full h-11 px-3.5 text-sm text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF] transition-colors"
              >
                {speakers.length === 0 ? (
                  <option value="">
                    {connectionState === 'connecting'
                      ? '話者を取得中...'
                      : '話者が見つかりません'}
                  </option>
                ) : (
                  speakers.map((speaker) => (
                    <option key={speaker.speaker_uuid} value={speaker.speaker_uuid}>
                      {speaker.name}（{speaker.styles.length}スタイル）
                    </option>
                  ))
                )}
              </select>
            </div>

            {/* Style Select */}
            <div className="space-y-1.5">
              <label
                htmlFor="style-select"
                className="block text-xs font-medium text-[#374151]"
              >
                スタイル (Style)
              </label>
              <select
                id="style-select"
                value={selectedStyleId !== null ? String(selectedStyleId) : ''}
                onChange={(e) => onStyleChange(Number(e.target.value))}
                disabled={availableStyles.length === 0 || isGenerating}
                className="w-full h-11 px-3.5 text-sm text-[#111827] bg-white border border-[#D1D5DB] rounded-lg focus:border-[#0F8A5F] focus:outline-none disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF] transition-colors"
              >
                {availableStyles.length === 0 ? (
                  <option value="">スタイルを選択</option>
                ) : (
                  availableStyles.map((style) => (
                    <option key={style.id} value={String(style.id)}>
                      {style.name}（ID: {style.id}）
                    </option>
                  ))
                )}
              </select>
            </div>
          </div>
        </div>

        {/* Step 2: Multi-line Text Input */}
        <div className="p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor="synthesis-textarea"
              className="text-sm font-semibold text-[#111827]"
            >
              読み上げテキスト（1行ごとに個別の音声ファイルとして作成）
            </label>
            <div className="flex items-center gap-4 text-xs text-[#6B7280] tabular-nums">
              <span>有効行数: {nonEmptyLines.length}行</span>
              {textInput.length > 0 && (
                <button
                  type="button"
                  onClick={() => onTextChange('')}
                  disabled={isGenerating}
                  className="text-[#4B5563] hover:text-[#111827] disabled:opacity-40 transition-colors whitespace-nowrap"
                >
                  クリア
                </button>
              )}
            </div>
          </div>

          <textarea
            id="synthesis-textarea"
            rows={7}
            value={textInput}
            onChange={(e) => onTextChange(e.target.value)}
            disabled={isGenerating}
            placeholder={
              '音声にしたいテキストを入力してください。\n改行すると1行ごとに順番に音声を作成し、ダウンロードフォルダへ保存します。\n例:\nおはようございます\n今日も一日よろしくお願いします'
            }
            className="w-full p-4 text-[15px] leading-relaxed text-[#111827] bg-[#F8F9FA] border border-[#D1D5DB] rounded-lg placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#0F8A5F] focus:outline-none resize-y disabled:opacity-60 transition-colors"
          />

          {/* Filename Preview & Separator Option */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 pt-1 text-xs text-[#4B5563]">
            <div className="flex items-center gap-2 min-w-0">
              <span className="shrink-0 text-[#6B7280]">保存ファイル名例:</span>
              <span
                className="font-mono text-[#111827] truncate"
                title={sampleFilename}
              >
                {sampleFilename}
              </span>
            </div>

            <div className="flex items-center gap-3 shrink-0">
              <span className="text-[#6B7280]">区切り文字:</span>
              <div
                role="group"
                aria-label="ファイル名区切り文字"
                className="inline-flex items-center p-0.5 bg-[#F3F4F6] rounded-md"
              >
                <button
                  type="button"
                  onClick={() => onSeparatorChange('')}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    filenameSeparator === ''
                      ? 'bg-white text-[#111827] shadow-xs'
                      : 'text-[#6B7280] hover:text-[#111827]'
                  }`}
                >
                  連結（標準）
                </button>
                <button
                  type="button"
                  onClick={() => onSeparatorChange('_')}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    filenameSeparator === '_'
                      ? 'bg-white text-[#111827] shadow-xs'
                      : 'text-[#6B7280] hover:text-[#111827]'
                  }`}
                >
                  _ 区切り
                </button>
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
              {isParamsCustomized && (
                <span className="text-[#0F8A5F]">· 変更あり</span>
              )}
              {showParams ? (
                <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>

            {showParams && (
              <div className="mt-4 pt-4 border-t border-[#F3F4F6] space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="param-speed" className="text-[#374151] font-medium">
                        話速
                      </label>
                      <span className="font-mono tabular-nums text-[#111827]">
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
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="param-pitch" className="text-[#374151] font-medium">
                        音高
                      </label>
                      <span className="font-mono tabular-nums text-[#111827]">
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
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="param-intonation" className="text-[#374151] font-medium">
                        抑揚
                      </label>
                      <span className="font-mono tabular-nums text-[#111827]">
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
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <label htmlFor="param-volume" className="text-[#374151] font-medium">
                        音量
                      </label>
                      <span className="font-mono tabular-nums text-[#111827]">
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
                  </div>
                </div>

                {isParamsCustomized && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={onResetVoiceParams}
                      className="inline-flex items-center gap-1.5 text-xs text-[#4B5563] hover:text-[#111827] transition-colors whitespace-nowrap"
                    >
                      <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>初期値に戻す</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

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

            <div className="flex items-center gap-3 shrink-0">
              {isGenerating && (
                <button
                  type="button"
                  onClick={onCancelGeneration}
                  className="px-4 py-2.5 text-sm font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] transition-colors whitespace-nowrap"
                >
                  中止
                </button>
              )}
              <button
                type="button"
                onClick={onSynthesize}
                disabled={!canSynthesize}
                className="inline-flex items-center justify-center gap-2 px-6 py-2.5 text-sm font-semibold text-white bg-[#0F8A5F] hover:bg-[#0B6E4B] disabled:bg-[#9CA3AF] disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap min-w-[140px]"
              >
                {isGenerating && (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                )}
                <span>
                  {isGenerating && generationProgress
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
              上のテキストボックスに文章を入力し、「音声作成」を押すと1行ずつ合成・保存されます。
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
                      <td className="py-3 pl-6 pr-3 font-mono text-xs tabular-nums text-[#6B7280]">
                        {String(job.lineNumber).padStart(2, '0')}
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
                          <span
                            className="block font-mono text-xs text-[#374151] truncate"
                            title={job.filename}
                          >
                            {job.filename}
                          </span>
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
                              aria-label="再ダウンロード"
                              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F3F4F6] transition-colors whitespace-nowrap"
                            >
                              <Download className="w-3 h-3" aria-hidden="true" />
                              <span>再保存</span>
                            </button>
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

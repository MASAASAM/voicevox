import { useMemo, useState } from 'react';
import { Search, Check } from 'lucide-react';
import type {
  ConnectionState,
  Speaker,
  SpeakerSlot,
  SpeakerSlotNumber,
} from '../types/voicevox';

interface SpeakersDirectoryProps {
  speakers: Speaker[];
  connectionState: ConnectionState;
  speakerSlots: SpeakerSlot[];
  onSelectSpeakerStyleForSlot: (
    slotNumber: SpeakerSlotNumber,
    uuid: string,
    styleId: number
  ) => void;
}

export function SpeakersDirectory({
  speakers,
  connectionState,
  speakerSlots,
  onSelectSpeakerStyleForSlot,
}: SpeakersDirectoryProps) {
  const [query, setQuery] = useState('');
  const [targetSlot, setTargetSlot] = useState<SpeakerSlotNumber>(1);

  const filteredSpeakers = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return speakers;
    return speakers
      .map((speaker) => {
        const speakerMatches = speaker.name.toLowerCase().includes(q);
        const matchingStyles = speaker.styles.filter(
          (st) =>
            st.name.toLowerCase().includes(q) || String(st.id).includes(q)
        );
        if (speakerMatches) return speaker;
        if (matchingStyles.length > 0) {
          return { ...speaker, styles: matchingStyles };
        }
        return null;
      })
      .filter((item): item is Speaker => item !== null);
  }, [speakers, query]);

  const totalStyles = useMemo(
    () => speakers.reduce((sum, s) => sum + s.styles.length, 0),
    [speakers]
  );

  const getAssignedSlots = (uuid: string, styleId: number): number[] =>
    speakerSlots
      .filter((slot) => slot.speakerUuid === uuid && slot.styleId === styleId)
      .map((slot) => slot.slotNumber);

  return (
    <div className="max-w-[1120px] mx-auto px-6 py-8 space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold text-[#111827] tracking-tight">
            話者・スタイル一覧
          </h1>
          <p className="text-xs text-[#6B7280] tabular-nums">
            <code className="font-mono text-[#374151]">/speakers</code> から取得
            <span aria-hidden="true"> · </span>
            {speakers.length}話者 / {totalStyles}スタイル
          </p>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
          {/* Target Slot Selector */}
          <div
            role="group"
            aria-label="割り当て先スロット選択"
            className="inline-flex items-center p-1 bg-[#F3F4F6] rounded-lg"
          >
            {([1, 2, 3, 4] as const).map((num) => (
              <button
                key={num}
                type="button"
                onClick={() => setTargetSlot(num)}
                className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  targetSlot === num
                    ? 'bg-[#0F8A5F] text-white'
                    : 'text-[#6B7280] hover:text-[#111827]'
                }`}
              >
                話者 {num} に設定
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search
              className="w-4 h-4 text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="話者名・スタイル名・IDで検索"
              aria-label="話者とスタイルを検索"
              className="w-full h-9 pl-9 pr-3 text-sm bg-white border border-[#D1D5DB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:border-[#0F8A5F] focus:outline-none transition-colors"
            />
          </div>
        </div>
      </div>

      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        {connectionState === 'connecting' ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4].map((n) => (
              <div
                key={n}
                className="h-11 bg-[#F3F4F6] rounded-md animate-pulse"
              />
            ))}
          </div>
        ) : filteredSpeakers.length === 0 ? (
          <div className="px-6 py-14 text-center space-y-1">
            <p className="text-sm font-medium text-[#374151]">
              {speakers.length === 0
                ? '話者一覧が取得されていません'
                : '条件に一致する話者・スタイルがありません'}
            </p>
            <p className="text-xs text-[#6B7280]">
              {speakers.length === 0
                ? 'VOICEVOX Engine を起動した状態で再接続してください。'
                : '検索キーワードを変更してお試しください。'}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-[#E5E7EB]">
            {filteredSpeakers.map((speaker) => (
              <div
                key={speaker.speaker_uuid}
                className="p-5 flex flex-col md:flex-row md:items-start gap-4"
              >
                <div className="md:w-56 shrink-0 space-y-0.5">
                  <h2 className="text-sm font-semibold text-[#111827]">
                    {speaker.name}
                  </h2>
                  <p className="text-xs text-[#6B7280] tabular-nums">
                    {speaker.styles.length}スタイル
                    {speaker.version && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span className="font-mono">v{speaker.version}</span>
                      </>
                    )}
                  </p>
                </div>

                <div className="flex-1 flex flex-wrap gap-2">
                  {speaker.styles.map((style) => {
                    const assignedNums = getAssignedSlots(
                      speaker.speaker_uuid,
                      style.id
                    );
                    const isAssignedToTarget = assignedNums.includes(targetSlot);
                    return (
                      <button
                        key={style.id}
                        type="button"
                        onClick={() =>
                          onSelectSpeakerStyleForSlot(
                            targetSlot,
                            speaker.speaker_uuid,
                            style.id
                          )
                        }
                        className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
                          isAssignedToTarget
                            ? 'bg-[#0F8A5F] text-white border-[#0F8A5F]'
                            : assignedNums.length > 0
                              ? 'bg-[#0F8A5F]/5 text-[#0B6E4B] border-[#0F8A5F]/40 hover:border-[#0F8A5F]'
                              : 'bg-white text-[#374151] border-[#D1D5DB] hover:border-[#0F8A5F] hover:text-[#0B6E4B]'
                        }`}
                      >
                        {isAssignedToTarget && (
                          <Check className="w-3.5 h-3.5" aria-hidden="true" />
                        )}
                        <span>{style.name}</span>
                        <span
                          className={`font-mono tabular-nums ${
                            isAssignedToTarget ? 'text-white/80' : 'text-[#6B7280]'
                          }`}
                        >
                          {style.id}
                        </span>
                        {assignedNums.length > 0 && (
                          <span
                            className={`text-[11px] tabular-nums ${
                              isAssignedToTarget
                                ? 'text-white/90'
                                : 'text-[#0B6E4B]'
                            }`}
                          >
                            ({assignedNums.map((n) => `話者${n}`).join('/')})
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

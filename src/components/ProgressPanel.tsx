import { Loader2 } from 'lucide-react';

interface ProgressPanelProps {
  percent: number;
  stage: string;
  detail?: string;
}

export function ProgressPanel({ percent, stage, detail }: ProgressPanelProps) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));

  return (
    <div
      className="rounded-xl border border-[#E5E7EB] bg-[#F9FAFB] px-4 py-3 space-y-2"
      aria-live="polite"
    >
      <div className="flex items-center justify-between gap-3 text-xs">
        <div className="flex items-center gap-2 min-w-0">
          <Loader2
            className="w-3.5 h-3.5 animate-spin text-[#0F8A5F] shrink-0"
            aria-hidden="true"
          />
          <span className="font-medium text-[#111827] truncate">{stage}</span>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          {detail && (
            <span className="text-[11px] font-mono tabular-nums text-[#6B7280] whitespace-nowrap">
              {detail}
            </span>
          )}
          <span className="text-xs font-bold font-mono tabular-nums text-[#0F8A5F] min-w-[3ch] text-right">
            {clamped}%
          </span>
        </div>
      </div>

      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={clamped}
        aria-label={stage}
        className="w-full h-2 rounded-full bg-[#E5E7EB] overflow-hidden"
      >
        <div
          className="h-full rounded-full bg-[#0F8A5F] transition-[width] duration-300 ease-out"
          style={{ width: `${clamped}%` }}
        />
      </div>
    </div>
  );
}

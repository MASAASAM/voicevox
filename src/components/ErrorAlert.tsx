import { useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
} from 'lucide-react';

export interface ApiErrorDetails {
  stage?: string;
  command?: string;
  exitCode?: number | null;
  httpStatus?: number;
  stderr?: string;
  rawMessage?: string;
}

interface ErrorAlertProps {
  message: string;
  details?: ApiErrorDetails | null;
}

export function formatErrorDetailsText(
  message: string,
  details?: ApiErrorDetails | null
): string {
  const lines: string[] = [`概要: ${message}`];
  if (!details) return lines.join('\n');
  if (details.stage) lines.push(`発生箇所: ${details.stage}`);
  if (details.httpStatus !== undefined) {
    lines.push(`HTTP ステータス: ${details.httpStatus}`);
  }
  if (details.exitCode !== undefined && details.exitCode !== null) {
    lines.push(`終了コード: ${details.exitCode}`);
  }
  if (details.command) lines.push(`実行コマンド: ${details.command}`);
  if (details.rawMessage && details.rawMessage !== message) {
    lines.push(`詳細メッセージ: ${details.rawMessage}`);
  }
  if (details.stderr) {
    lines.push(`標準エラー出力 (stderr):\n${details.stderr}`);
  }
  return lines.join('\n');
}

export function ErrorAlert({ message, details }: ErrorAlertProps) {
  const [expanded, setExpanded] = useState(true);
  const [copied, setCopied] = useState(false);

  const hasDetails = Boolean(
    details &&
      (details.stage ||
        details.command ||
        details.stderr ||
        details.httpStatus !== undefined ||
        (details.exitCode !== undefined && details.exitCode !== null) ||
        (details.rawMessage && details.rawMessage !== message))
  );

  const handleCopyDetails = async () => {
    try {
      await navigator.clipboard.writeText(
        formatErrorDetailsText(message, details)
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  return (
    <div
      role="alert"
      className="rounded-lg bg-[#FEF2F2] border border-[#FECACA] p-3.5 text-xs text-[#991B1B] space-y-2.5"
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle
          className="w-4 h-4 text-[#DC2626] shrink-0 mt-0.5"
          aria-hidden="true"
        />
        <p className="leading-relaxed break-words whitespace-pre-wrap font-medium flex-1">
          {message}
        </p>
      </div>

      {hasDetails && details && (
        <div className="pl-6 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setExpanded((prev) => !prev)}
              className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#991B1B] hover:text-[#7F1D1D]"
            >
              {expanded ? (
                <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              <span>エラー詳細{expanded ? 'を隠す' : 'を表示'}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleCopyDetails()}
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium text-[#7F1D1D] bg-white/80 border border-[#FCA5A5] rounded hover:bg-white transition-colors"
            >
              {copied ? (
                <>
                  <Check className="w-3 h-3 text-[#0F8A5F]" aria-hidden="true" />
                  <span>コピー済み</span>
                </>
              ) : (
                <>
                  <Copy className="w-3 h-3" aria-hidden="true" />
                  <span>詳細をコピー</span>
                </>
              )}
            </button>
          </div>

          {expanded && (
            <div className="rounded-md bg-white border border-[#FECACA] p-3 space-y-2 text-[11px] text-[#374151]">
              <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono">
                {details.stage && (
                  <span>
                    <strong className="text-[#991B1B]">発生箇所:</strong>{' '}
                    {details.stage}
                  </span>
                )}
                {details.httpStatus !== undefined && (
                  <span>
                    <strong className="text-[#991B1B]">HTTP:</strong>{' '}
                    {details.httpStatus}
                  </span>
                )}
                {details.exitCode !== undefined && details.exitCode !== null && (
                  <span>
                    <strong className="text-[#991B1B]">終了コード:</strong>{' '}
                    {details.exitCode}
                  </span>
                )}
              </div>

              {details.command && (
                <div className="space-y-0.5">
                  <div className="font-semibold text-[#991B1B]">実行コマンド:</div>
                  <pre className="p-2 rounded bg-[#F9FAFB] border border-[#E5E7EB] font-mono text-[11px] text-[#111827] overflow-x-auto whitespace-pre-wrap break-all">
                    {details.command}
                  </pre>
                </div>
              )}

              {details.rawMessage && details.rawMessage !== message && (
                <div className="space-y-0.5">
                  <div className="font-semibold text-[#991B1B]">詳細メッセージ:</div>
                  <pre className="p-2 rounded bg-[#F9FAFB] border border-[#E5E7EB] font-mono text-[11px] text-[#111827] max-h-32 overflow-auto whitespace-pre-wrap break-words">
                    {details.rawMessage}
                  </pre>
                </div>
              )}

              {details.stderr && (
                <div className="space-y-0.5">
                  <div className="font-semibold text-[#991B1B]">
                    標準エラー出力 (stderr):
                  </div>
                  <pre className="p-2 rounded bg-[#111827] text-[#F9FAFB] font-mono text-[11px] max-h-48 overflow-auto whitespace-pre-wrap break-words leading-relaxed">
                    {details.stderr}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

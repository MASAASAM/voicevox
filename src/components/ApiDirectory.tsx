import { useMemo, useState } from 'react';
import { Search, ExternalLink } from 'lucide-react';
import type {
  ApiEndpoint,
  ConnectionState,
  ResolvedEndpoints,
} from '../types/voicevox';
import { getDocsUrl } from '../services/voicevoxApi';

interface ApiDirectoryProps {
  endpoints: ApiEndpoint[];
  connectionState: ConnectionState;
  baseUrl: string;
  resolvedEndpoints: ResolvedEndpoints;
}

const METHOD_FILTERS = ['ALL', 'GET', 'POST', 'PUT', 'DELETE'] as const;
type MethodFilter = (typeof METHOD_FILTERS)[number];

export function ApiDirectory({
  endpoints,
  connectionState,
  baseUrl,
  resolvedEndpoints,
}: ApiDirectoryProps) {
  const [query, setQuery] = useState('');
  const [methodFilter, setMethodFilter] = useState<MethodFilter>('ALL');

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return endpoints.filter((ep) => {
      if (methodFilter !== 'ALL' && ep.method !== methodFilter) return false;
      if (!q) return true;
      return (
        ep.path.toLowerCase().includes(q) ||
        ep.summary.toLowerCase().includes(q) ||
        ep.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [endpoints, query, methodFilter]);

  const activePaths = new Set([
    resolvedEndpoints.speakersPath,
    resolvedEndpoints.audioQueryPath,
    resolvedEndpoints.synthesisPath,
  ]);

  const docsHref = getDocsUrl(baseUrl);

  return (
    <div className="max-w-[1120px] mx-auto px-6 py-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl font-semibold text-[#111827] tracking-tight">
            利用可能なAPI一覧
          </h1>
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#6B7280] tabular-nums">
            <span>取得元:</span>
            <a
              href={docsHref}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-mono text-[#0F8A5F] hover:underline"
            >
              <span>{docsHref}</span>
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </a>
            <span aria-hidden="true">·</span>
            <span>全{endpoints.length}エンドポイント</span>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
          {/* Interactive Method Filter */}
          <div
            role="group"
            aria-label="HTTPメソッド絞り込み"
            className="inline-flex items-center p-1 bg-[#F3F4F6] rounded-lg"
          >
            {METHOD_FILTERS.map((method) => (
              <button
                key={method}
                type="button"
                onClick={() => setMethodFilter(method)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  methodFilter === method
                    ? 'bg-white text-[#111827] shadow-xs'
                    : 'text-[#6B7280] hover:text-[#111827]'
                }`}
              >
                {method === 'ALL' ? 'すべて' : method}
              </button>
            ))}
          </div>

          {/* Search */}
          <div className="relative w-full sm:w-64">
            <Search
              className="w-4 h-4 text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="パスや説明で検索"
              aria-label="APIを検索"
              className="w-full h-9 pl-9 pr-3 text-sm bg-white border border-[#D1D5DB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:border-[#0F8A5F] focus:outline-none transition-colors"
            />
          </div>
        </div>
      </div>

      <section className="bg-white border border-[#E5E7EB] rounded-xl overflow-hidden">
        {connectionState === 'connecting' ? (
          <div className="p-6 space-y-3">
            {[1, 2, 3, 4, 5].map((n) => (
              <div
                key={n}
                className="h-10 bg-[#F3F4F6] rounded-md animate-pulse"
              />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-6 py-14 text-center space-y-1">
            <p className="text-sm font-medium text-[#374151]">
              {endpoints.length === 0
                ? 'API一覧が取得されていません'
                : '条件に一致するAPIがありません'}
            </p>
            <p className="text-xs text-[#6B7280]">
              {endpoints.length === 0
                ? 'VOICEVOX Engine を起動して「再接続・再取得」を実行してください。'
                : '検索条件またはメソッドフィルタを変更してください。'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#E5E7EB] bg-[#F8F9FA] text-xs font-medium text-[#6B7280]">
                  <th className="py-2.5 pl-6 pr-3 w-24">メソッド</th>
                  <th className="py-2.5 px-3">エンドポイント</th>
                  <th className="py-2.5 px-3">カテゴリ</th>
                  <th className="py-2.5 pl-3 pr-6">概要</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F3F4F6] text-sm">
                {filtered.map((ep) => {
                  const isUsedByApp = activePaths.has(ep.path);
                  return (
                    <tr
                      key={`${ep.method}-${ep.path}`}
                      className="hover:bg-[#F9FAFB] transition-colors"
                    >
                      <td className="py-2.5 pl-6 pr-3 font-mono text-xs font-semibold">
                        <span className={getMethodTextColor(ep.method)}>
                          {ep.method}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-xs text-[#111827] whitespace-nowrap">
                        <span>{ep.path}</span>
                        {isUsedByApp && (
                          <span className="ml-2 font-sans text-[#0F8A5F] font-medium">
                            · 本アプリで使用
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-xs text-[#6B7280] whitespace-nowrap">
                        {ep.tags.length > 0 ? ep.tags.join(' / ') : '—'}
                      </td>
                      <td className="py-2.5 pl-3 pr-6 text-xs text-[#4B5563]">
                        {ep.summary || '—'}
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

function getMethodTextColor(method: string): string {
  switch (method) {
    case 'GET':
      return 'text-[#0284C7]';
    case 'POST':
      return 'text-[#0F8A5F]';
    case 'PUT':
      return 'text-[#D97706]';
    case 'DELETE':
      return 'text-[#DC2626]';
    default:
      return 'text-[#4B5563]';
  }
}

import { useEffect, useState, type FormEvent } from 'react';
import {
  AudioWaveform,
  Users,
  Code2,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  Loader2,
} from 'lucide-react';
import type { ActiveTab, ConnectionState } from '../types/voicevox';

interface SidebarProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  baseUrl: string;
  onReconnect: (nextUrl: string) => void;
  connectionState: ConnectionState;
  viaProxy: boolean;
  apiCount: number;
  speakerCount: number;
  styleCount: number;
  engineVersion: string;
}

export function Sidebar({
  activeTab,
  onSelectTab,
  baseUrl,
  onReconnect,
  connectionState,
  viaProxy,
  apiCount,
  speakerCount,
  styleCount,
  engineVersion,
}: SidebarProps) {
  const [urlInput, setUrlInput] = useState(baseUrl);

  useEffect(() => {
    setUrlInput(baseUrl);
  }, [baseUrl]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onReconnect(urlInput);
  };

  const navItems: {
    id: ActiveTab;
    label: string;
    count?: number;
    icon: typeof AudioWaveform;
  }[] = [
    { id: 'synthesis', label: '音声作成', icon: AudioWaveform },
    { id: 'speakers', label: '話者・スタイル', count: speakerCount, icon: Users },
    { id: 'apis', label: '利用可能なAPI', count: apiCount, icon: Code2 },
  ];

  return (
    <aside className="w-full lg:w-[272px] shrink-0 bg-white border-b lg:border-b-0 lg:border-r border-[#E5E7EB] flex flex-col justify-between">
      <div>
        {/* Brand Zone */}
        <div className="h-16 px-6 flex items-center border-b border-[#E5E7EB]">
          <span className="text-[17px] font-bold tracking-tight text-[#111827] whitespace-nowrap">
            VOICEVOX Studio
          </span>
        </div>

        {/* Navigation */}
        <nav aria-label="メインナビゲーション" className="p-4 space-y-1">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                className={`w-full flex items-center justify-between px-3 py-2.5 rounded-lg text-sm font-medium transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-[#0F8A5F]/10 text-[#0B6E4B]'
                    : 'text-[#4B5563] hover:bg-[#F3F4F6] hover:text-[#111827]'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{item.label}</span>
                </span>
                {typeof item.count === 'number' && item.count > 0 && (
                  <span
                    className={`text-xs font-mono tabular-nums ${
                      isActive ? 'text-[#0B6E4B]' : 'text-[#6B7280]'
                    }`}
                  >
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      {/* Engine Connection Panel */}
      <div className="p-4 border-t border-[#E5E7EB] space-y-4">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-[#4B5563]">エンジン接続</span>
            <span className="inline-flex items-center gap-1.5 font-medium">
              {connectionState === 'connected' && (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 text-[#16A34A]" aria-hidden="true" />
                  <span className="text-[#16A34A]">
                    {viaProxy ? '接続済み (プロキシ)' : '接続済み'}
                  </span>
                </>
              )}
              {connectionState === 'connecting' && (
                <>
                  <Loader2 className="w-3.5 h-3.5 text-[#4B5563] animate-spin" aria-hidden="true" />
                  <span className="text-[#4B5563]">接続中</span>
                </>
              )}
              {connectionState === 'error' && (
                <>
                  <AlertCircle className="w-3.5 h-3.5 text-[#DC2626]" aria-hidden="true" />
                  <span className="text-[#DC2626]">未接続</span>
                </>
              )}
              {connectionState === 'idle' && (
                <span className="text-[#6B7280]">待機中</span>
              )}
            </span>
          </div>

          <form onSubmit={handleSubmit} className="space-y-2">
            <label htmlFor="engine-url-input" className="sr-only">
              VOICEVOX Engine URL
            </label>
            <input
              id="engine-url-input"
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="http://127.0.0.1:50021 または https://...trycloudflare.com"
              className="w-full px-3 py-2 text-xs font-mono bg-[#F8F9FA] border border-[#E5E7EB] rounded-lg text-[#111827] placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#0F8A5F] focus:outline-none transition-colors"
            />
            <button
              type="submit"
              disabled={connectionState === 'connecting'}
              className="w-full flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium text-[#374151] bg-white border border-[#D1D5DB] rounded-lg hover:bg-[#F9FAFB] disabled:opacity-50 transition-colors whitespace-nowrap"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${connectionState === 'connecting' ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>再接続・再取得</span>
            </button>
          </form>
        </div>

        {/* Clean Unboxed Real Counts */}
        <div className="pt-3 border-t border-[#F3F4F6] text-xs text-[#6B7280] space-y-1">
          <div className="flex items-center justify-between">
            <span>取得済みAPI</span>
            <span className="font-mono tabular-nums text-[#111827]">{apiCount}</span>
          </div>
          <div className="flex items-center justify-between">
            <span>話者 / スタイル</span>
            <span className="font-mono tabular-nums text-[#111827]">
              {speakerCount} / {styleCount}
            </span>
          </div>
          {engineVersion && (
            <div className="flex items-center justify-between">
              <span>エンジンバージョン</span>
              <span className="font-mono tabular-nums text-[#111827]">{engineVersion}</span>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}

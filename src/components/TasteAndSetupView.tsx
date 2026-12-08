import {Activity, Ban, Eraser, Loader2, Plus, Sparkles, Trash2} from 'lucide-react';
import {useState} from 'react';
import {api} from '../api/client';
import type {ExclusionRule, ProviderDiagnosticsReport, TasteSignal, WorkspaceSessionInfo} from '../shared/types';

interface TasteAndSetupViewProps {
  signals: TasteSignal[];
  forgottenCount: number;
  exclusions: ExclusionRule[];
  workspace: WorkspaceSessionInfo | null;
  onUpsertSignal: (dimension: TasteSignal['dimension'], value: string, weight: number) => Promise<void>;
  onForgetSignal: (payload: {signalId?: string; forgetAllLearned?: boolean}) => Promise<void>;
  onAddExclusion: (kind: ExclusionRule['kind'], value: string, reason?: string) => Promise<void>;
  onRemoveExclusion: (id: string) => Promise<void>;
}

export function TasteAndSetupView({
  signals,
  forgottenCount,
  exclusions,
  workspace,
  onUpsertSignal,
  onForgetSignal,
  onAddExclusion,
  onRemoveExclusion,
}: TasteAndSetupViewProps) {
  const [dim, setDim] = useState<TasteSignal['dimension']>('genre');
  const [val, setVal] = useState('');
  const [weight, setWeight] = useState(2);

  const [exKind, setExKind] = useState<ExclusionRule['kind']>('topic');
  const [exValue, setExValue] = useState('');
  const [exReason, setExReason] = useState('');

  const [checkingProviders, setCheckingProviders] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [probeReport, setProbeReport] = useState<ProviderDiagnosticsReport | null>(null);

  return (
    <div className="mx-auto max-w-6xl px-6 py-10 space-y-10">
      <div className="space-y-2 max-w-2xl">
        <h1 className="font-display text-3xl font-medium text-[#F3F1EC]">
          Taste Profile, Exclusions &amp; Runtime Sources
        </h1>
        <p className="text-sm leading-relaxed text-[#9C9890]">
          Inspect and edit how the platform learns from your likes and ratings. Keep{' '}
          <strong className="text-[#F3F1EC]">Forget</strong> (clears learned bias without blocking) strictly separate
          from <strong className="text-[#F3F1EC]">Exclude</strong> (hard-filters titles, genres, franchises, creators,
          and topics across every mode).
        </p>
      </div>

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
        {/* Editable Taste Profile */}
        <section className="rounded-xl border border-white/10 bg-[#16181D] p-6 space-y-5">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h2 className="font-display text-xl font-medium text-[#F3F1EC]">Learned &amp; Manual Taste Profile</h2>
              <p className="text-xs text-[#9C9890] mt-1">
                Forgetting a preference removes its influence from future personalization without banning the subject.
                {forgottenCount > 0 ? ` (${forgottenCount} forgotten)` : ''}
              </p>
            </div>
            {signals.some((s) => s.source === 'learned') && (
              <button
                type="button"
                onClick={() => onForgetSignal({forgetAllLearned: true})}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0E0F12] px-3 py-1.5 text-xs text-[#D7D4CC] hover:border-[#E5A93C] shrink-0 cursor-pointer"
              >
                <Eraser className="h-3.5 w-3.5" />
                <span>Forget All Learned</span>
              </button>
            )}
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!val.trim()) return;
              await onUpsertSignal(dim, val.trim(), weight);
              setVal('');
            }}
            className="grid grid-cols-1 gap-2 sm:grid-cols-4"
          >
            <select
              value={dim}
              onChange={(e) => setDim(e.target.value as TasteSignal['dimension'])}
              className="rounded-lg border border-white/10 bg-[#0E0F12] px-2.5 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
            >
              <option value="genre">Genre</option>
              <option value="mood">Mood</option>
              <option value="theme">Theme</option>
              <option value="style">Style / Format</option>
              <option value="era">Era</option>
              <option value="language">Language</option>
              <option value="creator">Creator</option>
              <option value="obscurity">Obscurity</option>
              <option value="runtime">Runtime</option>
            </select>
            <input
              type="text"
              value={val}
              onChange={(e) => setVal(e.target.value)}
              placeholder="Preference (e.g. Dry humor)"
              className="sm:col-span-2 rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
            />
            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1 rounded-lg bg-[#E5A93C] px-3 py-2 text-xs font-semibold text-[#0E0F12] hover:bg-[#ebb754] cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>Add</span>
            </button>
          </form>

          <div className="flex items-center gap-3 text-xs text-[#9C9890]">
            <span>Affinity weight:</span>
            <input
              type="range"
              min={-5}
              max={5}
              step={0.5}
              value={weight}
              onChange={(e) => setWeight(parseFloat(e.target.value))}
              className="accent-[#E5A93C]"
            />
            <span className="font-mono-tabular text-[#F3F1EC]">{weight > 0 ? `+${weight}` : weight}</span>
          </div>

          <div className="space-y-2 border-t border-white/10 pt-4">
            {signals.length === 0 ? (
              <p className="text-xs text-[#9C9890]">
                No active taste signals yet. Like, favorite, or rate titles—or add preferences manually above.
              </p>
            ) : (
              signals.map((sig) => (
                <div
                  key={sig.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-[#0E0F12] px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <span className="capitalize text-[#9C9890]">{sig.dimension}: </span>
                    <span className="font-medium text-[#F3F1EC]">{sig.value}</span>
                    <span className="ml-2 text-[11px] text-[#6B6860]">
                      (
                      {sig.source === 'learned' && sig.supportingItemsCount
                        ? `learned from ${sig.supportingItemsCount} ${sig.supportingItemsCount === 1 ? 'item' : 'items'}`
                        : sig.source}
                      )
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onUpsertSignal(sig.dimension, sig.value, Math.max(-5, sig.weight - 1))}
                      className="rounded border border-white/10 px-1.5 py-0.5 font-mono-tabular text-[#9C9890] hover:text-[#F3F1EC] cursor-pointer"
                    >
                      −
                    </button>
                    <span
                      className={`font-mono-tabular w-9 text-center ${
                        sig.weight >= 0 ? 'text-[#E5A93C]' : 'text-red-300'
                      }`}
                    >
                      {sig.weight > 0 ? `+${sig.weight.toFixed(1)}` : sig.weight.toFixed(1)}
                    </span>
                    <button
                      type="button"
                      onClick={() => onUpsertSignal(sig.dimension, sig.value, Math.min(5, sig.weight + 1))}
                      className="rounded border border-white/10 px-1.5 py-0.5 font-mono-tabular text-[#9C9890] hover:text-[#F3F1EC] cursor-pointer"
                    >
                      +
                    </button>
                    <button
                      type="button"
                      onClick={() => onForgetSignal({signalId: sig.id})}
                      className="ml-1 rounded border border-white/10 px-2 py-0.5 text-[11px] text-[#D7D4CC] hover:border-[#E5A93C] hover:text-[#E5A93C] cursor-pointer"
                    >
                      Forget
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Hard Exclusions Manager */}
        <section className="rounded-xl border border-white/10 bg-[#16181D] p-6 space-y-5">
          <div>
            <h2 className="font-display text-xl font-medium text-[#F3F1EC]">Hard Exclusions</h2>
            <p className="text-xs text-[#9C9890] mt-1">
              Explicitly filters out matching titles, genres, franchises, creators, and topics from all 7 discovery
              modes.
            </p>
          </div>

          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!exValue.trim()) return;
              await onAddExclusion(exKind, exValue.trim(), exReason.trim() || undefined);
              setExValue('');
              setExReason('');
            }}
            className="space-y-2.5"
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <select
                value={exKind}
                onChange={(e) => setExKind(e.target.value as ExclusionRule['kind'])}
                className="rounded-lg border border-white/10 bg-[#0E0F12] px-2.5 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
              >
                <option value="title">Title</option>
                <option value="franchise">Franchise</option>
                <option value="genre">Genre</option>
                <option value="creator">Creator</option>
                <option value="topic">Topic / Trope</option>
              </select>
              <input
                type="text"
                value={exValue}
                onChange={(e) => setExValue(e.target.value)}
                placeholder="e.g. Marvel, jump scares, romance subplot"
                className="sm:col-span-2 rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
              />
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={exReason}
                onChange={(e) => setExReason(e.target.value)}
                placeholder="Optional note (e.g. Not in the mood for superhero franchises)"
                className="flex-1 rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-400/40 bg-red-500/15 px-4 py-2 text-xs font-medium text-red-200 hover:bg-red-500/25 cursor-pointer"
              >
                <Ban className="h-3.5 w-3.5" />
                <span>Exclude</span>
              </button>
            </div>
          </form>

          <div className="space-y-2 border-t border-white/10 pt-4">
            {exclusions.length === 0 ? (
              <p className="text-xs text-[#9C9890]">No active hard exclusions.</p>
            ) : (
              exclusions.map((ex) => (
                <div
                  key={ex.id}
                  className="flex items-center justify-between gap-3 rounded-lg border border-white/10 bg-[#0E0F12] px-3.5 py-2.5 text-xs"
                >
                  <div className="min-w-0">
                    <span className="capitalize text-[#9C9890]">{ex.kind}: </span>
                    <span className="font-medium text-[#F3F1EC]">{ex.value}</span>
                    {ex.reason && <span className="ml-2 text-[#9C9890]">— {ex.reason}</span>}
                  </div>
                  <button
                    type="button"
                    aria-label={`Remove exclusion ${ex.value}`}
                    onClick={() => onRemoveExclusion(ex.id)}
                    className="p-1 text-[#9C9890] hover:text-red-300 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
      </div>

      {/* Runtime Capabilities, Provider Diagnostics & Optional Deployment Reference */}
      <section className="rounded-xl border border-white/10 bg-[#16181D] p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-[#E5A93C]" />
            <h2 className="font-display text-xl font-medium text-[#F3F1EC]">
              Runtime Capabilities &amp; Provider Diagnostics
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono-tabular text-xs text-[#9C9890]">
              NIM: {workspace?.nimConfigured ? `${workspace.nimModel} (${workspace.nimConfigSource || 'configured'})` : 'Unconfigured (deterministic fallback active)'}
            </span>
            <button
              type="button"
              disabled={checkingProviders}
              onClick={async () => {
                setCheckingProviders(true);
                setProbeError(null);
                try {
                  const report = await api.checkProviders();
                  setProbeReport(report);
                } catch (err) {
                  setProbeError(err instanceof Error ? err.message : 'Unable to probe live providers.');
                } finally {
                  setCheckingProviders(false);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0E0F12] px-3 py-1.5 text-xs font-medium text-[#F3F1EC] hover:border-[#E5A93C] disabled:opacity-60 cursor-pointer"
            >
              {checkingProviders ? <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E5A93C]" /> : <Activity className="h-3.5 w-3.5 text-[#E5A93C]" />}
              <span>{checkingProviders ? 'Probing Providers...' : 'Check Live Provider Connectivity'}</span>
            </button>
          </div>
        </div>

        {probeError && (
          <div className="rounded-lg border border-red-400/30 bg-red-500/10 px-3.5 py-2 text-xs text-red-200">
            {probeError}
          </div>
        )}

        {probeReport && (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 rounded-lg border border-white/10 bg-[#0E0F12] p-4 text-xs">
            {[probeReport.nim, probeReport.serper].map((item) => (
              <div key={item.provider} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-[#F3F1EC]">
                    {item.provider === 'nvidia_nim' ? 'NVIDIA NIM' : 'Serper Web Search'}
                  </span>
                  <span
                    className={`font-mono-tabular ${
                      item.reachable
                        ? 'text-emerald-300'
                        : item.visibleToRuntime
                          ? 'text-amber-300'
                          : 'text-red-300'
                    }`}
                  >
                    {item.statusCategory}
                    {item.httpStatus ? ` (HTTP ${item.httpStatus})` : ''}
                    {item.latencyMs !== undefined ? ` · ${item.latencyMs}ms` : ''}
                  </span>
                </div>
                <p className="text-[#9C9890]">
                  Source: <span className="font-mono-tabular text-[#D7D4CC]">{item.configSource}</span>
                  {item.model ? ` · Model: ${item.model}` : ''}
                </p>
                <p className="text-[#D7D4CC]">{item.detail}</p>
              </div>
            ))}
          </div>
        )}

        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 text-xs leading-relaxed text-[#D7D4CC]">
          <div className="space-y-2">
            <div className="font-medium text-[#F3F1EC]">1. Active Catalogs, AI &amp; Web Search</div>
            <p className="text-[#9C9890]">
              Keyless Open Sources active by default: Wikipedia, Wikidata, TVMaze, Jikan (MAL), Internet Archive,
              DuckDuckGo Web, Community Index, and HN Algolia.
            </p>
            <p className="text-[#9C9890]">
              Server Secrets Status: NVIDIA NIM ({workspace?.nimConfigured ? `configured via ${workspace.nimConfigSource || 'runtime'}` : 'unset'}),{' '}
              Serper ({workspace?.optionalSources.serper ? `configured via ${workspace.serperConfigSource || 'runtime'}` : 'unset'}),{' '}
              TMDB ({workspace?.optionalSources.tmdb ? 'configured' : 'unset'}), YouTube (
              {workspace?.optionalSources.youtube ? 'configured' : 'unset'}), Brave Search (
              {workspace?.optionalSources.braveSearch ? 'configured' : 'unset'}), Tavily (
              {workspace?.optionalSources.tavily ? 'configured' : 'unset'}), Better Auth Sync (
              {workspace?.authEnabled ? 'enabled' : 'guest-only until BETTER_AUTH_SECRET is set'}).
            </p>
          </div>

          <div className="space-y-2">
            <div className="font-medium text-[#F3F1EC]">2. Runtime Environment Reference</div>
            <p className="text-[#9C9890]">
              Server-side secrets are resolved from Worker environment bindings first and host server environment
              variables second—never exposed to browser JavaScript. Optional Cloudflare Workers deployment commands:
            </p>
            <pre className="overflow-x-auto rounded-lg border border-white/10 bg-[#0E0F12] p-3 font-mono-tabular text-[11px] text-[#D7D4CC]">
{`npx wrangler d1 migrations apply DB --remote
npx wrangler secret put NVIDIA_NIM_API_KEY
npx wrangler secret put SERPER_API_KEY
npm run build && npx wrangler deploy`}
            </pre>
          </div>
        </div>
      </section>
    </div>
  );
}

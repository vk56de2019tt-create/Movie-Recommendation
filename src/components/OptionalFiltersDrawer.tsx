import {RotateCcw, SlidersHorizontal} from 'lucide-react';
import type {CategoryDefinition, DiscoveryFilters, TemporaryOverrides} from '../shared/types';

interface OptionalFiltersDrawerProps {
  open: boolean;
  onToggleOpen: () => void;
  categories: CategoryDefinition[];
  filters: DiscoveryFilters;
  onChangeFilters: (next: DiscoveryFilters) => void;
  overrides: TemporaryOverrides;
  onChangeOverrides: (next: TemporaryOverrides) => void;
}

export function OptionalFiltersDrawer({
  open,
  onToggleOpen,
  categories,
  filters,
  onChangeFilters,
  overrides,
  onChangeOverrides,
}: OptionalFiltersDrawerProps) {
  const activeFilterCount = [
    filters.genre,
    filters.mood,
    filters.runtime && filters.runtime !== 'any' ? filters.runtime : null,
    filters.releasePeriod,
    filters.country,
    filters.language,
    filters.animationStyle && filters.animationStyle !== 'any' ? filters.animationStyle : null,
    filters.contentRating,
    filters.popularity && filters.popularity !== 'any' ? filters.popularity : null,
    filters.streamingService,
    filters.excludedFranchises?.length ? 'ef' : null,
    filters.excludedTopics?.length ? 'et' : null,
    overrides.ignoreTasteProfile ? 'itp' : null,
    overrides.ignoreWatchedHistory ? 'iwh' : null,
    overrides.temporaryMood ? 'tm' : null,
    overrides.temporaryObscurity && overrides.temporaryObscurity !== 'any' ? 'to' : null,
    overrides.suspendedDimensions?.length ? 'sd' : null,
  ].filter(Boolean).length;

  const updateField = <K extends keyof DiscoveryFilters>(key: K, val: DiscoveryFilters[K]) => {
    onChangeFilters({...filters, [key]: val});
  };

  const toggleSuspendedDim = (dim: string) => {
    const current = new Set(overrides.suspendedDimensions || []);
    if (current.has(dim)) {
      current.delete(dim);
    } else {
      current.add(dim);
    }
    onChangeOverrides({...overrides, suspendedDimensions: Array.from(current)});
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={onToggleOpen}
          className="inline-flex items-center gap-2 text-xs font-medium text-[#D7D4CC] transition-colors hover:text-[#E5A93C] cursor-pointer"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          <span>
            {open ? 'Hide Optional Filters & Temporary Overrides' : 'Optional Filters & Temporary Overrides'}
            {activeFilterCount > 0 ? ` (${activeFilterCount} active)` : ''}
          </span>
        </button>

        {activeFilterCount > 0 && (
          <button
            type="button"
            onClick={() => {
              onChangeFilters({category: filters.category, customCategoryDetail: filters.customCategoryDetail});
              onChangeOverrides({});
            }}
            className="inline-flex items-center gap-1.5 text-xs text-[#9C9890] hover:text-[#F3F1EC] cursor-pointer"
          >
            <RotateCcw className="h-3 w-3" />
            <span>Reset filters</span>
          </button>
        )}
      </div>

      {open && (
        <div className="rounded-xl border border-white/10 bg-[#16181D] p-5 space-y-6">
          {/* Structured Optional Discovery Filters */}
          <div className="space-y-3">
            <div className="text-xs font-medium text-[#F3F1EC]">
              Optional Discovery Filters (Combine freely with natural language)
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Content Category</span>
                <select
                  value={filters.category}
                  onChange={(e) => updateField('category', e.target.value)}
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
                >
                  {categories.map((cat) => (
                    <option key={cat.slug} value={cat.slug}>
                      {cat.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Genre</span>
                <input
                  type="text"
                  value={filters.genre || ''}
                  onChange={(e) => updateField('genre', e.target.value || undefined)}
                  placeholder="e.g. Mystery, Folk Horror, Essay"
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Mood</span>
                <input
                  type="text"
                  value={filters.mood || ''}
                  onChange={(e) => updateField('mood', e.target.value || undefined)}
                  placeholder="e.g. Eerie, Dry humor, Cozy"
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Runtime</span>
                <select
                  value={filters.runtime || 'any'}
                  onChange={(e) => updateField('runtime', e.target.value as DiscoveryFilters['runtime'])}
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
                >
                  <option value="any">Any runtime</option>
                  <option value="short_under_30">Short (under 30m)</option>
                  <option value="under_90">Under 90 minutes</option>
                  <option value="under_120">Under 2 hours</option>
                  <option value="feature_120_plus">Long feature (2h+)</option>
                  <option value="series_compact">Compact series</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Release Period</span>
                <select
                  value={filters.releasePeriod || ''}
                  onChange={(e) => updateField('releasePeriod', e.target.value || undefined)}
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
                >
                  <option value="">Any era</option>
                  <option value="pre_1980">Pre-1980 / Archival</option>
                  <option value="1980s_1990s">1980s – 1990s</option>
                  <option value="2000s_2010s">2000s – 2010s</option>
                  <option value="2020s">2020s – Present</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Country</span>
                <input
                  type="text"
                  value={filters.country || ''}
                  onChange={(e) => updateField('country', e.target.value || undefined)}
                  placeholder="e.g. Japan, Czechia, France"
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Language</span>
                <input
                  type="text"
                  value={filters.language || ''}
                  onChange={(e) => updateField('language', e.target.value || undefined)}
                  placeholder="e.g. English, Japanese, French"
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Animation vs. Live Action</span>
                <select
                  value={filters.animationStyle || 'any'}
                  onChange={(e) => updateField('animationStyle', e.target.value as DiscoveryFilters['animationStyle'])}
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
                >
                  <option value="any">Either medium</option>
                  <option value="animation">Animation / Stop-Motion / Anime</option>
                  <option value="live_action">Live Action</option>
                  <option value="hybrid">Hybrid</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Popularity / Obscurity</span>
                <select
                  value={filters.popularity || 'any'}
                  onChange={(e) => updateField('popularity', e.target.value as DiscoveryFilters['popularity'])}
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
                >
                  <option value="any">Balanced</option>
                  <option value="mainstream">Mainstream / Well-known</option>
                  <option value="cult_indie">Cult &amp; Independent</option>
                  <option value="obscure_deep_cut">Obscure Deep Cuts &amp; Forgotten</option>
                </select>
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Content Rating</span>
                <input
                  type="text"
                  value={filters.contentRating || ''}
                  onChange={(e) => updateField('contentRating', e.target.value || undefined)}
                  placeholder="e.g. PG, TV-14, Mature"
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Streaming / Platform</span>
                <input
                  type="text"
                  value={filters.streamingService || ''}
                  onChange={(e) => updateField('streamingService', e.target.value || undefined)}
                  placeholder="e.g. YouTube, Archive.org, Criterion"
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Exclude Topics / Franchises</span>
                <input
                  type="text"
                  value={[...(filters.excludedFranchises || []), ...(filters.excludedTopics || [])].join(', ')}
                  onChange={(e) => {
                    const list = e.target.value
                      .split(',')
                      .map((s) => s.trim())
                      .filter(Boolean);
                    updateField('excludedTopics', list.length ? list : undefined);
                  }}
                  placeholder="Comma-separated (e.g. Marvel, romance)"
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>
            </div>
          </div>

          {/* Temporary Session Overrides */}
          <div className="border-t border-white/10 pt-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-[#F3F1EC]">
                Temporary Preference Overrides (Applies only to this search — leaves saved taste profile untouched)
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs text-[#D7D4CC]">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(overrides.ignoreTasteProfile)}
                  onChange={(e) => onChangeOverrides({...overrides, ignoreTasteProfile: e.target.checked})}
                  className="accent-[#E5A93C]"
                />
                <span>Ignore my learned taste profile for this search</span>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(overrides.ignoreWatchedHistory)}
                  onChange={(e) => onChangeOverrides({...overrides, ignoreWatchedHistory: e.target.checked})}
                  className="accent-[#E5A93C]"
                />
                <span>Allow titles already in Watched History</span>
              </label>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Temporary Mood Override</span>
                <input
                  type="text"
                  value={overrides.temporaryMood || ''}
                  onChange={(e) => onChangeOverrides({...overrides, temporaryMood: e.target.value || undefined})}
                  placeholder="e.g. Lighthearted only tonight"
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                />
              </label>

              <label className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Temporary Obscurity Override</span>
                <select
                  value={overrides.temporaryObscurity || 'any'}
                  onChange={(e) =>
                    onChangeOverrides({
                      ...overrides,
                      temporaryObscurity:
                        e.target.value === 'any'
                          ? undefined
                          : (e.target.value as TemporaryOverrides['temporaryObscurity']),
                    })
                  }
                  className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
                >
                  <option value="any">Use normal obscurity</option>
                  <option value="mainstream">Mainstream tonight</option>
                  <option value="cult_indie">Cult / Indie tonight</option>
                  <option value="obscure_deep_cut">Deepest obscure cuts only</option>
                </select>
              </label>

              <div className="space-y-1 text-xs">
                <span className="block text-[#9C9890]">Temporarily Suspend Learned Dimensions</span>
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {['genre', 'mood', 'era', 'style', 'creator'].map((dim) => {
                    const active = overrides.suspendedDimensions?.includes(dim);
                    return (
                      <button
                        key={dim}
                        type="button"
                        onClick={() => toggleSuspendedDim(dim)}
                        className={`rounded border px-2 py-1 text-[11px] capitalize transition-colors cursor-pointer ${
                          active
                            ? 'border-[#E5A93C] bg-[#E5A93C]/15 text-[#E5A93C]'
                            : 'border-white/10 bg-[#0E0F12] text-[#9C9890] hover:text-[#F3F1EC]'
                        }`}
                      >
                        {dim}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

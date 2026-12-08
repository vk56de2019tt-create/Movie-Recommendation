import {Compass, Loader2} from 'lucide-react';
import {useState} from 'react';
import type {CustomCollection, DiscoveredTitle, DiscoveryResponse, LibraryItem} from '../shared/types';
import {partitionDiscoveryResults} from '../shared/discoveryResults';
import {MediaConstraintConflictNotice} from './MediaConstraintConflictNotice';
import {ResultCard} from './ResultCard';

const ARCHIVAL_IMAGE = '/src/assets/images/explore_archival_animation_1796412409030.jpg';
const DOCUMENTARY_IMAGE = '/src/assets/images/explore_documentary_expedition_1796412408456.jpg';

const EXPLORE_THREADS = [
  {
    id: 'forgotten_cartoons',
    title: 'Forgotten & Cult Cartoons',
    subtitle: 'Short-lived Saturday mornings, experimental cel animation, and strange TV runs.',
    category: 'cartoons',
    image: ARCHIVAL_IMAGE,
  },
  {
    id: 'unusual_docs',
    title: 'Unusual & Observational Documentaries',
    subtitle: 'Subcultures, forgotten histories, and singular non-fiction investigations.',
    category: 'documentaries',
    image: DOCUMENTARY_IMAGE,
  },
  {
    id: 'indie_animation',
    title: 'Independent & Stop-Motion Animation',
    subtitle: 'Festival shorts, Czech/Eastern European stop-motion, and hand-painted features.',
    category: 'animated_series',
    image: null,
  },
  {
    id: 'international_mystery',
    title: 'International Mystery Miniseries',
    subtitle: 'Compact, atmospheric limited series from Europe, East Asia, and Latin America.',
    category: 'miniseries',
    image: null,
  },
  {
    id: 'creator_essays',
    title: 'Long-Form Video Essays & Web Series',
    subtitle: 'Independent online creators, deep-dive educational essays, and digital series.',
    category: 'youtube_videos',
    image: null,
  },
  {
    id: 'archival_cinema',
    title: 'Archival & Public-Domain Curiosities',
    subtitle: 'Preserved vintage shorts, odd instructional reels, and early avant-garde cinema.',
    category: 'short_films',
    image: null,
  },
];

interface ExploreViewProps {
  loading: boolean;
  response: DiscoveryResponse | null;
  libraryByKey: Map<string, LibraryItem>;
  collections: CustomCollection[];
  onRunExplore: (presetId: string, category: string, customLabel: string) => Promise<void>;
  onSaveUpdate: (
    item: DiscoveredTitle,
    patch: {
      inWatchlist?: boolean;
      watched?: boolean;
      isFavorite?: boolean;
      sentiment?: 'like' | 'dislike' | null;
      rating?: number | null;
      notes?: string | null;
      isHidden?: boolean;
    },
  ) => Promise<void>;
  onToggleCollection: (collectionId: string, item: DiscoveredTitle, isMember: boolean) => Promise<void>;
  onExcludeTitle: (title: string) => Promise<void>;
  onExploreSimilar: (title: string) => void;
}

export function ExploreView({
  loading,
  response,
  libraryByKey,
  collections,
  onRunExplore,
  onSaveUpdate,
  onToggleCollection,
  onExcludeTitle,
  onExploreSimilar,
}: ExploreViewProps) {
  const [activePreset, setActivePreset] = useState<string>('forgotten_cartoons');
  const [countryFacet, setCountryFacet] = useState('');
  const [eraFacet, setEraFacet] = useState('');
  const resultGroups = partitionDiscoveryResults(response?.results || []);

  return (
    <div className="mx-auto max-w-6xl px-6 py-10 space-y-10">
      <div className="space-y-2 max-w-2xl">
        <h1 className="font-display text-3xl font-medium text-[#F3F1EC] text-balance">
          Explore Curated Rabbit Holes
        </h1>
        <p className="text-sm leading-relaxed text-[#9C9890]">
          Browse independent catalogs, archival collections, and niche web series without typing a prompt.
          Pick an editorial thread or narrow by era and country.
        </p>
      </div>

      {/* Facet bar */}
      <div className="flex flex-wrap items-end gap-4 rounded-xl border border-white/10 bg-[#16181D] p-4 text-xs">
        <label className="space-y-1">
          <span className="block text-[#9C9890]">Optional Country Facet</span>
          <input
            type="text"
            value={countryFacet}
            onChange={(e) => setCountryFacet(e.target.value)}
            placeholder="e.g. Japan, Poland, Canada"
            className="w-48 rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
          />
        </label>
        <label className="space-y-1">
          <span className="block text-[#9C9890]">Optional Era Facet</span>
          <select
            value={eraFacet}
            onChange={(e) => setEraFacet(e.target.value)}
            className="w-44 rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2 text-xs text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
          >
            <option value="">Any era</option>
            <option value="pre_1980">Pre-1980</option>
            <option value="1980s_1990s">1980s – 1990s</option>
            <option value="2000s_2010s">2000s – 2010s</option>
            <option value="2020s">2020s</option>
          </select>
        </label>
        <button
          type="button"
          disabled={loading}
          onClick={() => {
            const thread = EXPLORE_THREADS.find((t) => t.id === activePreset) || EXPLORE_THREADS[0];
            const query = [thread.title, countryFacet, eraFacet.replace(/_/g, ' ')].filter(Boolean).join(' · ');
            onRunExplore(thread.id, thread.category, query);
          }}
          className="inline-flex items-center gap-2 rounded-lg bg-[#E5A93C] px-4 py-2 font-semibold text-[#0E0F12] hover:bg-[#ebb754] disabled:opacity-60 cursor-pointer"
        >
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Compass className="h-3.5 w-3.5" />}
          <span>Browse Selected Thread</span>
        </button>
      </div>

      {/* Editorial Thread Cards */}
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
        {EXPLORE_THREADS.map((thread) => {
          const isSelected = activePreset === thread.id;
          return (
            <button
              key={thread.id}
              type="button"
              onClick={() => {
                setActivePreset(thread.id);
                const query = [thread.title, countryFacet, eraFacet.replace(/_/g, ' ')].filter(Boolean).join(' · ');
                onRunExplore(thread.id, thread.category, query);
              }}
              className={`group overflow-hidden rounded-xl border text-left transition-colors cursor-pointer ${
                isSelected
                  ? 'border-[#E5A93C] bg-[#16181D]'
                  : 'border-white/10 bg-[#16181D] hover:border-white/25'
              }`}
            >
              {thread.image && (
                <div className="relative h-36 w-full overflow-hidden bg-[#0E0F12]">
                  <img
                    src={thread.image}
                    alt={thread.title}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                    onError={(e) => {
                      e.currentTarget.style.display = 'none';
                    }}
                  />
                  <div className="absolute inset-0 bg-gradient-to-t from-[#16181D] via-transparent to-transparent" />
                </div>
              )}
              <div className="p-5 space-y-1.5">
                <div className="text-xs capitalize text-[#9C9890]">{thread.category.replace(/_/g, ' ')}</div>
                <h2 className="font-display text-lg font-medium text-[#F3F1EC] group-hover:text-[#E5A93C]">
                  {thread.title}
                </h2>
                <p className="text-xs leading-relaxed text-[#9C9890]">{thread.subtitle}</p>
              </div>
            </button>
          );
        })}
      </div>

      {loading && (
        <div className="flex items-center gap-3 rounded-xl border border-white/10 bg-[#16181D] p-6 text-sm text-[#D7D4CC]">
          <Loader2 className="h-4 w-4 animate-spin text-[#E5A93C]" />
          <span>Gathering live records across independent catalogs and web indices...</span>
        </div>
      )}

      {!loading && response && response.mode === 'explore' && (
        <div className="space-y-4">
          {response.mediaConstraintConflict && (
            <MediaConstraintConflictNotice conflict={response.mediaConstraintConflict} />
          )}
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="font-display text-2xl font-medium text-[#F3F1EC]">
              {response.query}
            </h2>
            <span className="font-mono-tabular text-xs text-[#9C9890]">
              {resultGroups.verified.length} verified · {resultGroups.discoveryLeads.length} leads
            </span>
          </div>
          <div className="rounded-xl border border-white/10 bg-[#16181D] p-4 text-xs text-[#9C9890]">
            <p>
              Discovery provider: {response.diagnostics?.activeProvider || response.aiProviderUsed}
              {response.diagnostics?.serperStatusCategory
                ? ` · Web search: ${response.diagnostics.serperStatusCategory}`
                : ''}
            </p>
            {response.diagnostics?.pipelineCounts && (
              <p className="mt-1 font-mono-tabular text-[11px] text-[#9C9890]">
                Pipeline: {response.diagnostics.pipelineCounts.rawRetrieved} raw → {response.diagnostics.pipelineCounts.dedupedUnique} unique → {response.diagnostics.pipelineCounts.passedValidation} passed filters → {response.diagnostics.pipelineCounts.submittedToNim} sent to NIM → {response.diagnostics.pipelineCounts.verifiedCount} verified · {response.diagnostics.pipelineCounts.discoveryLeadCount} leads
              </p>
            )}
            {response.fallbackUsed && (
              <p className="mt-2 rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-amber-200">
                Deterministic fallback active: {response.fallbackReason || response.diagnostics?.fallbackReason || 'AI interpretation or ranking was unavailable.'}
              </p>
            )}
            {response.editorialNote && !response.mediaConstraintConflict && (
              <p className="mt-2 text-[#D7D4CC]">{response.editorialNote}</p>
            )}
          </div>
          {resultGroups.verified.length === 0 && resultGroups.discoveryLeads.length === 0 ? (
            <div className="rounded-xl border border-white/10 bg-[#16181D] p-6 space-y-1.5">
              <p className="text-sm text-[#F3F1EC]">
                {response.mediaConstraintConflict
                  ? 'No search was run because the category constraints conflict. Resolve the category conflict above and retry.'
                  : response.diagnostics?.pipelineCounts?.rawRetrieved === 0
                    ? 'No catalog candidates were retrieved for those facets.'
                    : response.diagnostics?.pipelineCounts?.passedValidation === 0
                      ? 'Retrieved candidates failed category, validation, or exclusion filters.'
                      : 'No candidates met minimum verification and evidence thresholds.'}
              </p>
              {!response.mediaConstraintConflict && (
                <p className="text-xs text-[#9C9890]">
                  {response.fallbackReason ||
                    response.editorialNote ||
                    'Clear the country or era filter to broaden the thread.'}
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-6">
              {resultGroups.verified.length === 0 && resultGroups.discoveryLeads.length > 0 && (
                <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-xs text-amber-100 space-y-1">
                  <p className="font-medium text-amber-200">
                    0 candidates passed full multi-source and constraint verification.
                  </p>
                  <p className="text-amber-100/80">
                    {response.fallbackReason ||
                      response.editorialNote ||
                      'Unverified leads are listed separately below.'}
                  </p>
                </div>
              )}
              {resultGroups.verified.length > 0 && (
                <section className="space-y-3">
                  <h3 className="font-display text-lg text-[#F3F1EC]">
                    Verified discoveries ({resultGroups.verified.length})
                  </h3>
                  {resultGroups.verified.map((item) => (
                    <ResultCard
                      key={item.itemKey}
                      item={item}
                      libraryEntry={libraryByKey.get(item.itemKey)}
                      collections={collections}
                      onSaveUpdate={onSaveUpdate}
                      onToggleCollection={onToggleCollection}
                      onExcludeTitle={onExcludeTitle}
                      onExploreSimilar={onExploreSimilar}
                    />
                  ))}
                </section>
              )}
              {resultGroups.discoveryLeads.length > 0 && (
                <section className="space-y-3">
                  <div>
                    <h3 className="font-display text-lg text-amber-200">
                      Discovery leads ({resultGroups.discoveryLeads.length})
                    </h3>
                    <p className="text-xs text-[#9C9890]">
                      These candidates have not been independently corroborated and are not counted as verified discoveries.
                    </p>
                  </div>
                  {resultGroups.discoveryLeads.map((item) => (
                    <ResultCard
                      key={item.itemKey}
                      item={item}
                      libraryEntry={libraryByKey.get(item.itemKey)}
                      collections={collections}
                      onSaveUpdate={onSaveUpdate}
                      onToggleCollection={onToggleCollection}
                      onExcludeTitle={onExcludeTitle}
                      onExploreSimilar={onExploreSimilar}
                    />
                  ))}
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

import {ArrowRight, Loader2, Search, Sparkles} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {api} from './api/client';
import {AccountSyncModal} from './components/AccountSyncModal';
import {ApiKeysView} from './components/ApiKeysView';
import {DeepResearchPanel} from './components/DeepResearchPanel';
import {ExploreView} from './components/ExploreView';
import {MediaConstraintConflictNotice} from './components/MediaConstraintConflictNotice';
import {LibraryView, libraryItemToDiscovered} from './components/LibraryView';
import {OptionalFiltersDrawer} from './components/OptionalFiltersDrawer';
import {ResultCard} from './components/ResultCard';
import {TasteAndSetupView} from './components/TasteAndSetupView';
import {TopNav, type ActiveTab} from './components/TopNav';
import {DEFAULT_CATEGORIES, DISCOVERY_MODE_META, EXAMPLE_PROMPTS} from './shared/categories';
import {partitionDiscoveryResults} from './shared/discoveryResults';
import type {
  CategoryDefinition,
  CustomCollection,
  DiscoveredTitle,
  DiscoveryFilters,
  DiscoveryMode,
  DiscoveryResponse,
  DiscoveryRunSummary,
  ExclusionRule,
  LibraryItem,
  ResearchSessionView,
  TasteSignal,
  TemporaryOverrides,
  WorkspaceSessionInfo,
} from './shared/types';

const HERO_IMAGE = '/src/assets/images/hero_screening_room_1796412407998.jpg';

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('discover');
  const [workspace, setWorkspace] = useState<WorkspaceSessionInfo | null>(null);
  const [categories, setCategories] = useState<CategoryDefinition[]>(DEFAULT_CATEGORIES);

  // Discovery controls
  const [mode, setMode] = useState<DiscoveryMode>('quick_picks');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<DiscoveryFilters>({category: 'everything'});
  const [overrides, setOverrides] = useState<TemporaryOverrides>({});
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Discovery outputs
  const [loadingDiscovery, setLoadingDiscovery] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [discoveryResponse, setDiscoveryResponse] = useState<DiscoveryResponse | null>(null);

  // Deep Research live state
  const [researchSession, setResearchSession] = useState<ResearchSessionView | null>(null);
  const [researchStepping, setResearchStepping] = useState(false);
  const stopLoopRef = useRef(false);

  // Personal library & taste profile state
  const [libraryItems, setLibraryItems] = useState<LibraryItem[]>([]);
  const [collections, setCollections] = useState<CustomCollection[]>([]);
  const [history, setHistory] = useState<DiscoveryRunSummary[]>([]);
  const [researchSessionsList, setResearchSessionsList] = useState<
    Array<{
      id: string;
      status: string;
      current_stage: number;
      stage_label: string;
      query: string;
      category: string;
      created_at: string;
      updated_at: string;
    }>
  >([]);
  const [tasteSignals, setTasteSignals] = useState<TasteSignal[]>([]);
  const [forgottenCount, setForgottenCount] = useState(0);
  const [exclusions, setExclusions] = useState<ExclusionRule[]>([]);
  const [accountModalOpen, setAccountModalOpen] = useState(false);

  const refreshWorkspaceData = useCallback(async () => {
    const [libRes, tasteRes] = await Promise.all([api.getLibrary(), api.getTasteProfile()]);
    setLibraryItems(libRes.items);
    setCollections(libRes.collections);
    setHistory(libRes.history);
    setResearchSessionsList(libRes.researchSessions);
    setTasteSignals(tasteRes.signals);
    setForgottenCount(tasteRes.forgottenCount);
    setExclusions(tasteRes.exclusions);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [ws, catRes] = await Promise.all([api.initWorkspace(), api.getCategories()]);
        if (cancelled) return;
        setWorkspace(ws);
        if (catRes.categories?.length) {
          setCategories(catRes.categories);
        }
        await refreshWorkspaceData();
      } catch (err) {
        if (!cancelled) {
          setDiscoveryError(err instanceof Error ? err.message : 'Unable to initialize workspace.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshWorkspaceData]);

  const libraryByKey = useMemo(() => {
    const map = new Map<string, LibraryItem>();
    for (const item of libraryItems) {
      map.set(item.itemKey, item);
    }
    return map;
  }, [libraryItems]);

  const driveResearchToCompletion = useCallback(
    async (initialSession: ResearchSessionView) => {
      stopLoopRef.current = false;
      setResearchSession(initialSession);
      setResearchStepping(true);

      let current = initialSession;
      try {
        while (current.status === 'in_progress' && current.currentStage < current.totalStages && !stopLoopRef.current) {
          const next = await api.stepResearch(current.id);
          if (stopLoopRef.current) {
            setResearchSession(next);
            break;
          }
          current = next;
          setResearchSession(next);
        }
        await refreshWorkspaceData();
      } catch (err) {
        setDiscoveryError(err instanceof Error ? err.message : 'Deep Research encountered an error.');
      } finally {
        setResearchStepping(false);
      }
    },
    [refreshWorkspaceData],
  );

  const handleRunDiscovery = async (
    overrideMode?: DiscoveryMode,
    overrideQuery?: string,
    overrideCategory?: string,
  ) => {
    const activeMode = overrideMode || mode;
    const activeQuery = overrideQuery !== undefined ? overrideQuery : query;
    const activeFilters: DiscoveryFilters = overrideCategory
      ? {...filters, category: overrideCategory}
      : filters;

    if (activeMode === 'explore') {
      setActiveTab('explore');
      return;
    }

    if (activeMode !== 'surprise_me' && !activeQuery.trim()) {
      setDiscoveryError('Enter what you are looking for in the search box above.');
      return;
    }

    setDiscoveryError(null);
    if (activeMode === 'deep_research') {
      setDiscoveryResponse(null);
      setLoadingDiscovery(true);
      try {
        const started = await api.startResearch({
          query: activeQuery.trim(),
          filters: activeFilters,
          overrides,
        });
        setLoadingDiscovery(false);
        await driveResearchToCompletion(started);
      } catch (err) {
        setLoadingDiscovery(false);
        setDiscoveryError(err instanceof Error ? err.message : 'Unable to start Deep Research.');
      }
      return;
    }

    setResearchSession(null);
    setLoadingDiscovery(true);
    try {
      const res = await api.discover({
        mode: activeMode,
        query: activeQuery.trim(),
        filters: activeFilters,
        overrides,
      });
      setDiscoveryResponse(res);
      await refreshWorkspaceData();
    } catch (err) {
      setDiscoveryError(err instanceof Error ? err.message : 'Discovery failed.');
    } finally {
      setLoadingDiscovery(false);
    }
  };

  const handleSaveUpdate = async (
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
  ) => {
    await api.saveLibraryItem({
      itemKey: item.itemKey,
      title: item.title,
      category: item.category,
      year: item.year,
      runtimeMinutes: item.runtimeMinutes,
      country: item.country,
      language: item.language,
      creators: item.creators,
      summary: item.summary,
      sourceUrl: item.sources[0]?.url || null,
      sourceName: item.sources[0]?.source || null,
      posterUrl: item.posterUrl,
      metadata: {
        genres: item.genres,
        moods: item.moods,
        themes: item.themes,
        sources: item.sources,
      },
      ...patch,
    });
    await refreshWorkspaceData();
  };

  const handleToggleCollection = async (collectionId: string, item: DiscoveredTitle, isMember: boolean) => {
    let libItem = libraryByKey.get(item.itemKey);
    if (!libItem) {
      await handleSaveUpdate(item, {inWatchlist: true});
      const freshLib = await api.getLibrary();
      setLibraryItems(freshLib.items);
      setCollections(freshLib.collections);
      libItem = freshLib.items.find((i) => i.itemKey === item.itemKey);
    }
    if (!libItem) return;
    await api.toggleCollectionItem(collectionId, libItem.id, isMember ? 'remove' : 'add');
    await refreshWorkspaceData();
  };

  const handleExcludeTitle = async (title: string) => {
    await api.addExclusion('title', title, 'Hidden from recommendations');
    await refreshWorkspaceData();
  };

  const handleExploreSimilar = (title: string) => {
    setActiveTab('discover');
    setMode('similar_to');
    setQuery(title);
    void handleRunDiscovery('similar_to', title);
  };

  const placeholderByMode: Record<DiscoveryMode, string> = {
    quick_picks: 'Describe what you want to watch (mood, style, length, obscurity, or things to avoid)...',
    deep_research: 'Ask for an exhaustive multi-source search (obscure web series, unusual docs, forgotten cartoons)...',
    surprise_me: 'Optional twist (or leave blank for pure cross-category serendipity)...',
    similar_to: 'Name 1–3 titles you loved and what you want kept or changed (e.g. "Gravity Falls, but more mature")...',
    mood_finder: 'Describe the atmosphere, pacing, or emotional tone you want tonight...',
    hidden_gems: 'Describe what kind of overlooked, indie, archival, or international gem you want to uncover...',
    explore: 'Switch to Explore to browse curated threads without typing a query.',
  };

  const activeCategoryObj = categories.find((c) => c.slug === filters.category);
  const discoveryResultGroups = partitionDiscoveryResults(discoveryResponse?.results || []);

  return (
    <div className="min-h-screen bg-[#0E0F12] text-[#F3F1EC] flex flex-col">
      <TopNav
        activeTab={activeTab}
        onSelectTab={(t) => setActiveTab(t)}
        onOpenAccountModal={() => setAccountModalOpen(true)}
        accountLabel={workspace?.user ? workspace.user.name : 'Account & Sync'}
      />

      <main className="flex-1">
        {activeTab === 'discover' && (
          <>
            {/* Hero Screening Room Input Canvas */}
            <section className="relative border-b border-white/10">
              <div className="pointer-events-none absolute inset-0 overflow-hidden opacity-25">
                <img
                  src={HERO_IMAGE}
                  alt=""
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none';
                  }}
                />
                <div className="absolute inset-0 bg-gradient-to-b from-[#0E0F12]/55 via-[#0E0F12]/90 to-[#0E0F12]" />
              </div>

              <div className="relative mx-auto max-w-5xl px-6 py-12 space-y-7">


                {/* 7 Distinct Discovery Modes */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-white/10 bg-[#16181D]/90 p-1.5 backdrop-blur-sm">
                    {DISCOVERY_MODE_META.map((m) => {
                      const isActive = mode === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            if (m.id === 'explore') {
                              setActiveTab('explore');
                              return;
                            }
                            setMode(m.id);
                          }}
                          className={`rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                            isActive
                              ? 'bg-[#E5A93C] text-[#0E0F12] font-semibold'
                              : 'text-[#9C9890] hover:text-[#F3F1EC]'
                          }`}
                        >
                          {m.label}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-xs text-[#9C9890]">
                    {DISCOVERY_MODE_META.find((m) => m.id === mode)?.shortDesc}
                  </p>
                </div>

                {/* Primary Natural-Language Input + Category Dropdown */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleRunDiscovery();
                  }}
                  className="rounded-xl border border-white/15 bg-[#16181D]/95 p-4 space-y-3"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                    <div className="sm:w-64 shrink-0">
                      <label htmlFor="category-select" className="sr-only">
                        Content Category
                      </label>
                      <select
                        id="category-select"
                        value={filters.category}
                        onChange={(e) => setFilters({...filters, category: e.target.value})}
                        className="w-full rounded-lg border border-white/10 bg-[#0E0F12] px-3 py-2.5 text-xs font-medium text-[#F3F1EC] focus:border-[#E5A93C] focus:outline-none"
                      >
                        {categories.map((cat) => (
                          <option key={cat.slug} value={cat.slug}>
                            {cat.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    {activeCategoryObj?.isCustom && (
                      <input
                        type="text"
                        value={filters.customCategoryDetail || ''}
                        onChange={(e) => setFilters({...filters, customCategoryDetail: e.target.value})}
                        placeholder="Describe your custom format (e.g. Polish claymation, 90s VHS oddities)..."
                        className="flex-1 rounded-lg border border-[#E5A93C]/40 bg-[#0E0F12] px-3 py-2.5 text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                      />
                    )}
                  </div>

                  <div className="flex flex-col gap-3 sm:flex-row">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute top-3.5 left-3.5 h-4 w-4 text-[#9C9890]" />
                      <textarea
                        rows={2}
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            void handleRunDiscovery();
                          }
                        }}
                        placeholder={placeholderByMode[mode]}
                        className="w-full resize-none rounded-lg border border-white/10 bg-[#0E0F12] py-2.5 pr-4 pl-10 text-sm text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={loadingDiscovery || researchStepping}
                      className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#E5A93C] px-6 py-3 text-sm font-semibold text-[#0E0F12] transition-colors hover:bg-[#ebb754] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      {loadingDiscovery || researchStepping ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ArrowRight className="h-4 w-4" />
                      )}
                      <span>
                        {mode === 'deep_research'
                          ? 'Start Deep Research'
                          : mode === 'surprise_me'
                            ? 'Surprise Me'
                            : 'Discover'}
                      </span>
                    </button>
                  </div>

                  <OptionalFiltersDrawer
                    open={filtersOpen}
                    onToggleOpen={() => setFiltersOpen((v) => !v)}
                    categories={categories}
                    filters={filters}
                    onChangeFilters={setFilters}
                    overrides={overrides}
                    onChangeOverrides={setOverrides}
                  />
                </form>

                {/* Example Natural-Language Prompts */}
                <div className="space-y-2">
                  <div className="text-xs text-[#9C9890]">Try a nuanced request:</div>
                  <div className="flex flex-wrap gap-2">
                    {EXAMPLE_PROMPTS.map((ex, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => {
                          setMode(ex.mode);
                          setFilters((prev) => ({...prev, category: ex.category}));
                          setQuery(ex.prompt);
                          void handleRunDiscovery(ex.mode, ex.prompt, ex.category);
                        }}
                        className="rounded-lg border border-white/10 bg-[#16181D]/80 px-3 py-1.5 text-left text-xs text-[#D7D4CC] transition-colors hover:border-[#E5A93C]/50 hover:text-[#F3F1EC] cursor-pointer"
                      >
                        “{ex.prompt}”
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </section>

            {/* Results & Deep Research Canvas */}
            <div className="mx-auto max-w-5xl px-6 py-10 space-y-8">
              {discoveryError && (
                <div className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">
                  {discoveryError}
                </div>
              )}

              {loadingDiscovery && (
                <div className="space-y-4">
                  <div className="flex items-center gap-2.5 text-sm text-[#D7D4CC]">
                    <Loader2 className="h-4 w-4 animate-spin text-[#E5A93C]" />
                    <span>Querying independent sources and verifying candidates...</span>
                  </div>
                  {[1, 2, 3].map((n) => (
                    <div
                      key={n}
                      className="h-36 animate-pulse rounded-xl border border-white/10 bg-[#16181D]/60"
                    />
                  ))}
                </div>
              )}

              {researchSession && (
                <DeepResearchPanel
                  session={researchSession}
                  running={researchStepping}
                  libraryByKey={libraryByKey}
                  collections={collections}
                  onPause={async () => {
                    stopLoopRef.current = true;
                    const updated = await api.pauseResearch(researchSession.id);
                    setResearchSession(updated);
                    await refreshWorkspaceData();
                  }}
                  onResume={async () => {
                    const resumed = await api.resumeResearch(researchSession.id);
                    await driveResearchToCompletion(resumed);
                  }}
                  onCancel={async () => {
                    stopLoopRef.current = true;
                    const cancelled = await api.cancelResearch(researchSession.id);
                    setResearchSession(cancelled);
                    await refreshWorkspaceData();
                  }}
                  onSaveUpdate={handleSaveUpdate}
                  onToggleCollection={handleToggleCollection}
                  onExcludeTitle={handleExcludeTitle}
                  onExploreSimilar={handleExploreSimilar}
                />
              )}

              {!loadingDiscovery && discoveryResponse && (
                <section className="space-y-6">
                  <div className="rounded-xl border border-white/10 bg-[#16181D] p-5 space-y-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9C9890]">
                      <span className="capitalize">
                        {discoveryResponse.mode.replace(/_/g, ' ')} · {discoveryResultGroups.verified.length} verified picks
                        {discoveryResultGroups.discoveryLeads.length > 0
                          ? ` · ${discoveryResultGroups.discoveryLeads.length} discovery leads`
                          : ''}
                      </span>
                      <span className="font-mono-tabular">
                        {discoveryResponse.diagnostics?.activeProvider || discoveryResponse.aiProviderUsed}
                        {discoveryResponse.diagnostics?.nimLatencyMs
                          ? ` · ${discoveryResponse.diagnostics.nimLatencyMs}ms`
                          : ''}
                        {discoveryResponse.diagnostics?.serperStatusCategory &&
                        discoveryResponse.diagnostics.serperStatusCategory !== 'unconfigured'
                          ? ` · Serper: ${discoveryResponse.diagnostics.serperStatusCategory}`
                          : ''}
                        {discoveryResponse.diagnostics?.toolsInvoked?.length
                          ? ` · Tools: ${discoveryResponse.diagnostics.toolsInvoked.join(', ')}`
                          : ''}
                      </span>
                    </div>

                    {discoveryResponse.fallbackUsed && (
                      <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
                        <strong>
                          {discoveryResponse.diagnostics?.analysisStageSuccess || discoveryResponse.diagnostics?.rankingStageSuccess
                            ? 'Partial AI Fallback:'
                            : 'Deterministic Fallback Active:'}
                        </strong>{' '}
                        {discoveryResponse.fallbackReason ||
                          discoveryResponse.diagnostics?.fallbackReason ||
                          'NVIDIA NIM semantic evaluation was unavailable; scores reflect deterministic multi-source evidence.'}
                      </div>
                    )}

                    {discoveryResponse.editorialNote && !discoveryResponse.mediaConstraintConflict && (
                      <p className="text-sm text-[#F3F1EC]">{discoveryResponse.editorialNote}</p>
                    )}
                    {discoveryResponse.mediaConstraintConflict && (
                      <MediaConstraintConflictNotice conflict={discoveryResponse.mediaConstraintConflict} />
                    )}

                    {discoveryResponse.similarityProfile && (
                      <div className="border-t border-white/10 pt-3.5 space-y-2.5 text-xs">
                        <div className="font-medium text-[#E5A93C]">
                          Resolved Reference Works &amp; Similarity Profile
                        </div>
                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          {discoveryResponse.similarityProfile.references.map((ref, idx) => (
                            <div
                              key={`${ref.requestedTitle}-${idx}`}
                              className="rounded-lg border border-white/10 bg-[#0E0F12] p-3 space-y-1"
                            >
                              <div className="flex items-baseline justify-between gap-2">
                                <span className="font-medium text-[#F3F1EC]">
                                  {ref.resolvedTitle}
                                  {ref.year ? ` (${ref.year})` : ''}
                                </span>
                                <span className="font-mono-tabular text-[11px] capitalize text-[#9C9890]">
                                  {ref.resolved
                                    ? `${ref.mediaType.replace(/_/g, ' ')} · ${ref.corroboratedBy?.length ? ref.corroboratedBy.join(' + ') : ref.sourceName}`
                                    : 'Unresolved'}
                                </span>
                              </div>
                              {ref.genres.length > 0 && (
                                <div className="text-[11px] text-[#9C9890]">{ref.genres.join(' · ')}</div>
                              )}
                              {ref.synopsis ? (
                                <p className="line-clamp-2 text-[11px] leading-relaxed text-[#D7D4CC]">
                                  {ref.synopsis}
                                </p>
                              ) : ref.unresolvedReason ? (
                                <p className="text-[11px] text-amber-300/80">{ref.unresolvedReason}</p>
                              ) : null}
                            </div>
                          ))}
                        </div>
                        <div className="space-y-1 text-[#9C9890]">
                          {discoveryResponse.similarityProfile.sharedGenres.length > 0 && (
                            <p>
                              <span className="text-[#D7D4CC]">Shared genres:</span>{' '}
                              {discoveryResponse.similarityProfile.sharedGenres.join(' · ')}
                            </p>
                          )}
                          {discoveryResponse.similarityProfile.partiallySharedGenres &&
                            discoveryResponse.similarityProfile.partiallySharedGenres.length > 0 && (
                              <p>
                                <span className="text-[#D7D4CC]">Partially shared genres:</span>{' '}
                                {discoveryResponse.similarityProfile.partiallySharedGenres.join(' · ')}
                              </p>
                            )}
                          {discoveryResponse.similarityProfile.sharedPremiseTraits.length > 0 && (
                            <p>
                              <span className="text-[#D7D4CC]">Shared premise &amp; narrative DNA:</span>{' '}
                              {discoveryResponse.similarityProfile.sharedPremiseTraits.join(' · ')}
                            </p>
                          )}
                          {discoveryResponse.similarityProfile.uniqueReferenceTraits &&
                            discoveryResponse.similarityProfile.uniqueReferenceTraits.some(
                              (u) => u.distinctiveTraits.length > 0 || u.distinctiveGenres.length > 0,
                            ) && (
                              <p>
                                <span className="text-[#D7D4CC]">Distinctive per reference:</span>{' '}
                                {discoveryResponse.similarityProfile.uniqueReferenceTraits
                                  .filter((u) => u.distinctiveTraits.length > 0 || u.distinctiveGenres.length > 0)
                                  .map(
                                    (u) =>
                                      `${u.title}: ${[...u.distinctiveGenres, ...u.distinctiveTraits].slice(0, 3).join(', ')}`,
                                  )
                                  .join(' | ')}
                              </p>
                            )}
                          {discoveryResponse.similarityProfile.protagonistArchetypes.length > 0 && (
                            <p>
                              <span className="text-[#D7D4CC]">Protagonist archetypes:</span>{' '}
                              {discoveryResponse.similarityProfile.protagonistArchetypes.join(' · ')}
                            </p>
                          )}
                          {discoveryResponse.similarityProfile.searchAngles.length > 0 && (
                            <p className="font-mono-tabular text-[11px]">
                              <span className="text-[#D7D4CC]">Search angles executed:</span>{' '}
                              {discoveryResponse.similarityProfile.searchAngles
                                .map((a) => `${a.angle} ("${a.query}")`)
                                .join(' · ')}
                            </p>
                          )}
                        </div>
                      </div>
                    )}

                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-[#9C9890]">
                      <span>Sources checked:</span>
                      {discoveryResponse.sourcesConsulted.map((s, idx) => (
                        <span key={`${s.provider}-${idx}`} title={s.detail || undefined}>
                          {s.provider} (
                          {s.status === 'ok'
                            ? `${s.resultCount} hits${s.latencyMs ? `, ${s.latencyMs}ms` : ''}`
                            : s.statusCategory || s.status}
                          )
                        </span>
                      ))}
                    </div>

                    {discoveryResponse.diagnostics?.pipelineCounts && (() => {
                      const pc = discoveryResponse.diagnostics.pipelineCounts;
                      const filteredOut =
                        pc.hardConstraintViolations + pc.validationRejected + pc.excludedByWorkspaceOrFilter;
                      return (
                        <p className="font-mono-tabular text-[11px] text-[#9C9890]">
                          Pipeline: {pc.rawRetrieved} raw → {pc.dedupedUnique} unique → {pc.passedValidation} passed filters
                          {filteredOut > 0
                            ? ` (${pc.hardConstraintViolations} constraint · ${pc.validationRejected} validation · ${pc.excludedByWorkspaceOrFilter} excluded)`
                            : ''}{' '}
                          → {pc.submittedToNim} sent to NIM → {pc.verifiedCount} verified · {pc.discoveryLeadCount} leads
                        </p>
                      );
                    })()}
                  </div>

                  {discoveryResultGroups.verified.length === 0 && discoveryResultGroups.discoveryLeads.length === 0 ? (
                    <div className="rounded-xl border border-white/10 bg-[#16181D] p-8 text-center space-y-2">
                      <p className="text-sm text-[#F3F1EC]">
                        {discoveryResponse.mediaConstraintConflict
                          ? 'No search was run because the category constraints conflict.'
                          : discoveryResponse.diagnostics?.pipelineCounts?.rawRetrieved === 0
                            ? 'No catalog candidates were retrieved from configured providers.'
                            : discoveryResponse.diagnostics?.pipelineCounts?.passedValidation === 0
                              ? 'Retrieved candidates failed category, validation, or exclusion constraints.'
                              : discoveryResponse.diagnostics?.rankingStatusCategory === 'zero_results'
                                ? 'NVIDIA NIM found no candidate matching the request premise.'
                                : discoveryResponse.diagnostics?.rankingStatusCategory ===
                                    'valid_model_response_all_candidates_rejected_by_evidence_gate'
                                  ? 'Model recommendations did not meet minimum retrieved-evidence thresholds.'
                                  : 'No candidates met minimum verification and evidence thresholds.'}
                      </p>
                      <p className="text-xs text-[#9C9890]">
                        {discoveryResponse.mediaConstraintConflict
                          ? 'Resolve the category conflict above, then submit the request again.'
                          : discoveryResponse.fallbackReason ||
                            discoveryResponse.editorialNote ||
                            'Try loosening runtime, country, or exclusion constraints—or run Deep Research to search more broadly.'}
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-6">
                      {discoveryResultGroups.verified.length === 0 && discoveryResultGroups.discoveryLeads.length > 0 && (
                        <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-xs text-amber-100 space-y-1">
                          <p className="font-medium text-amber-200">
                            0 candidates passed full multi-source and constraint verification.
                          </p>
                          <p className="text-amber-100/80">
                            {discoveryResponse.fallbackReason ||
                              discoveryResponse.editorialNote ||
                              'Unverified leads are preserved below so you can inspect promising matches separately without counting them as verified picks.'}
                          </p>
                        </div>
                      )}
                      {discoveryResultGroups.verified.length > 0 && (
                        <section className="space-y-3">
                          <h3 className="font-display text-lg text-[#F3F1EC]">
                            Verified recommendations ({discoveryResultGroups.verified.length})
                          </h3>
                          {discoveryResultGroups.verified.map((item) => (
                            <ResultCard
                              key={item.itemKey}
                              item={item}
                              libraryEntry={libraryByKey.get(item.itemKey)}
                              collections={collections}
                              onSaveUpdate={handleSaveUpdate}
                              onToggleCollection={handleToggleCollection}
                              onExcludeTitle={handleExcludeTitle}
                              onExploreSimilar={handleExploreSimilar}
                            />
                          ))}
                        </section>
                      )}
                      {discoveryResultGroups.discoveryLeads.length > 0 && (
                        <section className="space-y-3">
                          <div>
                            <h3 className="font-display text-lg text-amber-200">
                              Discovery leads ({discoveryResultGroups.discoveryLeads.length})
                            </h3>
                            <p className="text-xs text-[#9C9890]">
                              These candidates have not been independently corroborated. Treat them as leads, not verified picks.
                            </p>
                          </div>
                          {discoveryResultGroups.discoveryLeads.map((item) => (
                            <ResultCard
                              key={item.itemKey}
                              item={item}
                              libraryEntry={libraryByKey.get(item.itemKey)}
                              collections={collections}
                              onSaveUpdate={handleSaveUpdate}
                              onToggleCollection={handleToggleCollection}
                              onExcludeTitle={handleExcludeTitle}
                              onExploreSimilar={handleExploreSimilar}
                            />
                          ))}
                        </section>
                      )}
                    </div>
                  )}
                </section>
              )}


            </div>
          </>
        )}

        {activeTab === 'explore' && (
          <ExploreView
            loading={loadingDiscovery}
            response={discoveryResponse}
            libraryByKey={libraryByKey}
            collections={collections}
            onRunExplore={async (presetId, category, label) => {
              setLoadingDiscovery(true);
              setDiscoveryError(null);
              try {
                const res = await api.discover({
                  mode: 'explore',
                  query: label,
                  filters: {...filters, category},
                  overrides,
                  explorePreset: presetId,
                });
                setDiscoveryResponse(res);
                await refreshWorkspaceData();
              } catch (err) {
                setDiscoveryError(err instanceof Error ? err.message : 'Explore failed.');
              } finally {
                setLoadingDiscovery(false);
              }
            }}
            onSaveUpdate={handleSaveUpdate}
            onToggleCollection={handleToggleCollection}
            onExcludeTitle={handleExcludeTitle}
            onExploreSimilar={handleExploreSimilar}
          />
        )}

        {activeTab === 'library' && (
          <LibraryView
            items={libraryItems}
            collections={collections}
            history={history}
            researchSessions={researchSessionsList}
            onUpdateItem={async (item, patch) => {
              await handleSaveUpdate(libraryItemToDiscovered(item), patch);
            }}
            onDeleteItem={async (itemKey) => {
              await api.deleteLibraryItem(itemKey);
              await refreshWorkspaceData();
            }}
            onCreateCollection={async (name, description) => {
              await api.createCollection(name, description);
              await refreshWorkspaceData();
            }}
            onDeleteCollection={async (id) => {
              await api.deleteCollection(id);
              await refreshWorkspaceData();
            }}
            onToggleCollectionItem={async (collectionId, libraryItemId, action) => {
              await api.toggleCollectionItem(collectionId, libraryItemId, action);
              await refreshWorkspaceData();
            }}
            onOpenResearchSession={async (sessionId) => {
              setActiveTab('discover');
              setMode('deep_research');
              setDiscoveryResponse(null);
              const existing = await api.getResearch(sessionId);
              if (existing.status === 'paused') {
                const resumed = await api.resumeResearch(sessionId);
                await driveResearchToCompletion(resumed);
              } else if (existing.status === 'in_progress') {
                await driveResearchToCompletion(existing);
              } else {
                setResearchSession(existing);
              }
            }}
            onReopenDiscoveryRun={(run) => {
              setActiveTab('discover');
              setMode(run.mode);
              setQuery(run.query);
              setResearchSession(null);
              setDiscoveryResponse({
                runId: run.id,
                mode: run.mode,
                query: run.query,
                interpretedIntent: {
                  moods: [],
                  genres: [],
                  themes: [],
                  narrativeStyle: [],
                  characterArchetypes: [],
                  obscurityTarget: 'any',
                  avoid: [],
                  anchorTitles: [],
                  searchQueries: [],
                },
                aiProviderUsed: run.aiProviderUsed,
                fallbackUsed: run.aiProviderUsed.includes('fallback'),
                sourcesConsulted: [],
                results: run.results,
                editorialNote: run.summary || undefined,
                createdAt: run.createdAt,
              });
            }}
          />
        )}

        {activeTab === 'taste' && (
          <TasteAndSetupView
            signals={tasteSignals}
            forgottenCount={forgottenCount}
            exclusions={exclusions}
            workspace={workspace}
            onUpsertSignal={async (dim, val, w) => {
              await api.upsertTasteSignal(dim, val, w);
              await refreshWorkspaceData();
            }}
            onForgetSignal={async (payload) => {
              await api.forgetTaste(payload);
              await refreshWorkspaceData();
            }}
            onAddExclusion={async (kind, value, reason) => {
              await api.addExclusion(kind, value, reason);
              await refreshWorkspaceData();
            }}
            onRemoveExclusion={async (id) => {
              await api.removeExclusion(id);
              await refreshWorkspaceData();
            }}
          />
        )}

        {activeTab === 'api_keys' && (
          <ApiKeysView
            onKeysChanged={async () => {
              const ws = await api.initWorkspace();
              setWorkspace(ws);
            }}
          />
        )}
      </main>

      <footer className="border-t border-white/10 bg-[#0E0F12] px-6 py-6 text-xs text-[#9C9890]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4">
          <span>Entertainment Discovery &amp; Research</span>
          <span className="font-mono-tabular">
            Workspace: {workspace?.workspaceId ? workspace.workspaceId.slice(0, 8) : 'initializing'}
          </span>
        </div>
      </footer>

      <AccountSyncModal
        open={accountModalOpen}
        onClose={() => setAccountModalOpen(false)}
        workspace={workspace}
        onWorkspaceUpdated={async (next) => {
          setWorkspace(next);
          await refreshWorkspaceData();
        }}
      />
    </div>
  );
}

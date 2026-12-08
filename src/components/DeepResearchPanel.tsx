import {CheckCircle2, Circle, Loader2, Pause, Play, Square, XCircle} from 'lucide-react';
import type {
  CustomCollection,
  DiscoveredTitle,
  LibraryItem,
  ResearchCandidateView,
  ResearchSessionView,
} from '../shared/types';
import {partitionDiscoveryResults} from '../shared/discoveryResults';
import {MediaConstraintConflictNotice} from './MediaConstraintConflictNotice';
import {ResultCard} from './ResultCard';

interface DeepResearchPanelProps {
  session: ResearchSessionView;
  running: boolean;
  libraryByKey: Map<string, LibraryItem>;
  collections: CustomCollection[];
  onPause: () => Promise<void>;
  onResume: () => Promise<void>;
  onCancel: () => Promise<void>;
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

const PROGRESS_MILESTONES = [
  {stage: 1, label: 'Understanding request & developing search strategy'},
  {stage: 2, label: 'Searching sources & discovering candidates'},
  {stage: 3, label: 'Investigating candidates'},
  {stage: 4, label: 'Verifying information & checking exclusions'},
  {stage: 5, label: 'Comparing results & ranking recommendations'},
];

function toDiscoveredTitle(c: ResearchCandidateView, fallbackCategory: string): DiscoveredTitle {
  const score = Math.round(c.matchScore || 0);
  const hasPersistedVerification =
    c.verificationStatus !== undefined || c.catalogVerified !== undefined;
  const legacyUnverifiedNotes = c.fitFactors.some((f) =>
    /remains unverified|not confirmed in retrieved metadata/i.test(f),
  );
  const catalogVerified = hasPersistedVerification
    ? Boolean(c.catalogVerified ?? c.verified)
    : c.verified;
  const constraintsVerified = hasPersistedVerification
    ? (c.constraintsVerified ?? (c.verified ? true : null))
    : legacyUnverifiedNotes
      ? null
      : c.verified
        ? true
        : null;
  const unverifiedConstraints = c.unverifiedConstraints || [];
  const verificationStatus =
    c.verificationStatus ||
    (catalogVerified && constraintsVerified === true
      ? 'fully_verified'
      : catalogVerified
        ? 'catalog_verified_partial_constraints'
        : constraintsVerified === true
          ? 'constraints_verified_discovery_lead'
          : 'discovery_lead');
  const verifiedBySources = catalogVerified && constraintsVerified === true;

  return {
    itemKey: c.normalizedKey,
    title: c.title,
    category: c.category || fallbackCategory,
    year: c.year,
    runtimeMinutes: c.runtimeMinutes,
    country: c.country,
    language: c.language,
    creators: c.creators,
    format: c.format || 'unknown',
    genres: c.genres || [],
    moods: c.moods || [],
    themes: c.themes || [],
    summary: c.description || 'Investigated across independent entertainment records.',
    rationale:
      c.matchRationale ||
      (verifiedBySources
        ? 'Verified match identified during multi-stage Deep Research.'
        : catalogVerified
          ? 'Catalog-verified title awaiting confirmation on one or more explicit constraints.'
          : 'Discovery lead awaiting independent source corroboration.'),
    fitFactors: c.fitFactors.length
      ? c.fitFactors
      : verifiedBySources
        ? ['Multi-source verified']
        : catalogVerified
          ? ['Catalog record verified; check remaining constraint notes']
          : ['Independent catalog corroboration still needed'],
    obscurityLabel: 'Deep Cut',
    sources: c.sources,
    matchScore: score,
    verifiedBySources,
    catalogVerified,
    constraintsVerified,
    verificationStatus,
    unverifiedConstraints,
  };
}

export function DeepResearchPanel({
  session,
  running,
  libraryByKey,
  collections,
  onPause,
  onResume,
  onCancel,
  onSaveUpdate,
  onToggleCollection,
  onExcludeTitle,
  onExploreSimilar,
}: DeepResearchPanelProps) {
  const rankedSurvivors = session.candidates
    .filter((c) => !c.excludedReason && (c.rankOrder !== null || session.status !== 'completed'))
    .sort((a, b) => (a.rankOrder ?? 999) - (b.rankOrder ?? 999));
  const verificationComplete = session.currentStage >= 4 || session.status === 'completed';
  const resultGroups = partitionDiscoveryResults(rankedSurvivors);

  const excludedCandidates = session.candidates.filter((c) => Boolean(c.excludedReason));

  return (
    <section className="space-y-6">
      <div className="rounded-xl border border-white/10 bg-[#16181D] p-6 space-y-5">
        {session.mediaConstraintConflict && (
          <MediaConstraintConflictNotice conflict={session.mediaConstraintConflict} />
        )}
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-3 text-xs text-[#9C9890]">
              <span className="font-mono-tabular text-[#E5A93C]">
                Stage {session.currentStage}/{session.totalStages}
              </span>
              <span aria-hidden="true">·</span>
              <span className="capitalize">{session.status.replace('_', ' ')}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">{session.subrequestsUsed} external fetches</span>
            </div>
            <h2 className="font-display text-2xl font-medium text-[#F3F1EC]">{session.stageLabel}</h2>
            <p className="text-xs text-[#9C9890]">Investigating: “{session.query}”</p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {session.status === 'in_progress' && (
              <button
                type="button"
                onClick={onPause}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0E0F12] px-3.5 py-2 text-xs font-medium text-[#F3F1EC] hover:border-white/30 cursor-pointer"
              >
                <Pause className="h-3.5 w-3.5" />
                <span>Pause</span>
              </button>
            )}
            {session.status === 'paused' && (
              <button
                type="button"
                onClick={onResume}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#E5A93C] px-3.5 py-2 text-xs font-semibold text-[#0E0F12] hover:bg-[#ebb754] cursor-pointer"
              >
                <Play className="h-3.5 w-3.5" />
                <span>Resume Research</span>
              </button>
            )}
            {(session.status === 'in_progress' || session.status === 'paused') && (
              <button
                type="button"
                onClick={onCancel}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-400/30 bg-red-500/10 px-3.5 py-2 text-xs font-medium text-red-200 hover:bg-red-500/20 cursor-pointer"
              >
                <Square className="h-3.5 w-3.5" />
                <span>Cancel Research</span>
              </button>
            )}
          </div>
        </div>

        {/* 5-Stage Progress Checklist */}
        <ol className="grid grid-cols-1 gap-2.5 sm:grid-cols-5">
          {PROGRESS_MILESTONES.map((m) => {
            const done = session.currentStage >= m.stage && session.status !== 'failed';
            const active =
              session.status === 'in_progress' && session.currentStage + 1 === m.stage && running;
            const cancelledHere = session.status === 'cancelled' && session.currentStage < m.stage;
            return (
              <li
                key={m.stage}
                className={`rounded-lg border p-3 text-xs transition-colors ${
                  done
                    ? 'border-[#E5A93C]/40 bg-[#E5A93C]/10 text-[#F3F1EC]'
                    : active
                      ? 'border-white/25 bg-[#0E0F12] text-[#F3F1EC]'
                      : 'border-white/10 bg-[#0E0F12]/60 text-[#9C9890]'
                }`}
              >
                <div className="mb-1.5 flex items-center gap-2">
                  {done ? (
                    <CheckCircle2 className="h-4 w-4 text-[#E5A93C] shrink-0" />
                  ) : active ? (
                    <Loader2 className="h-4 w-4 animate-spin text-[#E5A93C] shrink-0" />
                  ) : cancelledHere ? (
                    <XCircle className="h-4 w-4 text-red-300/70 shrink-0" />
                  ) : (
                    <Circle className="h-4 w-4 text-[#57544E] shrink-0" />
                  )}
                  <span className="font-mono-tabular text-[11px]">0{m.stage}</span>
                </div>
                <p className="leading-snug">{m.label}</p>
              </li>
            );
          })}
        </ol>

        {/* Search Plan & Query Expansion */}
        {session.searchPlan && (
          <div className="border-t border-white/10 pt-4 grid grid-cols-1 gap-4 md:grid-cols-2 text-xs">
            <div className="space-y-1.5">
              <div className="font-medium text-[#F3F1EC]">Generated Search Strategies</div>
              <ul className="space-y-1 text-[#D7D4CC]">
                {session.searchPlan.strategies.map((s, idx) => (
                  <li key={`${s}-${idx}`} className="font-mono-tabular text-[11px] text-[#9C9890]">
                    {idx + 1}. {s}
                  </li>
                ))}
              </ul>
            </div>
            <div className="space-y-1.5">
              <div className="font-medium text-[#F3F1EC]">Concept Expansions &amp; Signals</div>
              <p className="text-[#9C9890]">
                {session.searchPlan.expandedConcepts.join(' · ') || 'Standard expansion'}
              </p>
              {session.interpretedIntent?.avoid?.length ? (
                <p className="text-red-300/80">
                  Avoiding: {session.interpretedIntent.avoid.join(' · ')}
                </p>
              ) : null}
            </div>
          </div>
        )}

        {/* Independent Sources Consulted (Catalog + WebSearchAdapter) */}
        {session.sourcesStatus.length > 0 && (
          <div className="border-t border-white/10 pt-4 space-y-2 text-xs">
            <div className="font-medium text-[#F3F1EC]">Independent Sources &amp; Web Search Status</div>
            <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[#9C9890]">
              {session.sourcesStatus.map((st, idx) => (
                <span key={`${st.provider}-${idx}`}>
                  {st.provider}:{' '}
                  <span
                    className={
                      st.status === 'ok'
                        ? 'text-[#E5A93C]'
                        : st.status === 'unavailable'
                          ? 'text-red-300'
                          : 'text-[#6B6860]'
                    }
                  >
                    {st.status === 'ok'
                      ? `${st.resultCount} hits${st.latencyMs ? ` (${st.latencyMs}ms)` : ''}`
                      : st.statusCategory || st.status}
                  </span>
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Stage-by-stage audit log */}
        {session.steps.length > 0 && (
          <div className="border-t border-white/10 pt-4 space-y-1.5 text-xs">
            <div className="font-medium text-[#F3F1EC]">Investigation Log</div>
            {session.steps.map((step) => (
              <div key={step.id} className="flex items-start justify-between gap-4 text-[#9C9890]">
                <span>
                  <span className="font-mono-tabular text-[#D7D4CC]">{step.stageName}:</span> {step.detail}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Final Synthesis Summary */}
      {session.finalSynthesis && (
        <div className="rounded-xl border border-[#E5A93C]/30 bg-[#16181D] p-5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#9C9890]">
            <span>Deep Research Synthesis</span>
            <span className="font-mono-tabular">{session.finalSynthesis.aiProviderUsed}</span>
          </div>
          {session.finalSynthesis.fallbackUsed && session.finalSynthesis.fallbackReason && (
            <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
              AI Fallback Active: {session.finalSynthesis.fallbackReason}
            </div>
          )}
          <p className="text-sm leading-relaxed text-[#F3F1EC]">{session.finalSynthesis.executiveSummary}</p>
          {session.finalSynthesis.diagnostics?.pipelineCounts && (
            <p className="font-mono-tabular text-[11px] text-[#9C9890]">
              Pipeline: {session.finalSynthesis.diagnostics.pipelineCounts.rawRetrieved} raw → {session.finalSynthesis.diagnostics.pipelineCounts.dedupedUnique} unique → {session.finalSynthesis.diagnostics.pipelineCounts.passedValidation} passed filters → {session.finalSynthesis.diagnostics.pipelineCounts.submittedToNim} sent to NIM → {session.finalSynthesis.diagnostics.pipelineCounts.verifiedCount} verified · {session.finalSynthesis.diagnostics.pipelineCounts.discoveryLeadCount} leads
            </p>
          )}
          {session.finalSynthesis.crossCheckNotes.length > 0 && (
            <p className="text-xs text-[#9C9890]">
              {session.finalSynthesis.crossCheckNotes.join(' · ')}
            </p>
          )}
        </div>
      )}

      {/* Ranked / Discovered Candidates */}
      {rankedSurvivors.length > 0 && (
        <div className="space-y-4">
          <div className="flex items-baseline justify-between">
            <h3 className="font-display text-xl font-medium text-[#F3F1EC]">
              {verificationComplete
                ? `Verified Recommendations (${resultGroups.verified.length}) · Discovery Leads (${resultGroups.discoveryLeads.length})`
                : `Candidates Under Investigation (${rankedSurvivors.length})`}
            </h3>
            {excludedCandidates.length > 0 && (
              <span className="text-xs text-[#9C9890]">
                {excludedCandidates.length} filtered by exclusions/constraints
              </span>
            )}
          </div>

          {verificationComplete ? (
            <div className="space-y-6">
              {resultGroups.verified.length === 0 && (
                <div className="rounded-xl border border-amber-400/30 bg-amber-500/10 p-4 text-xs text-amber-100 space-y-1">
                  <p className="font-medium text-amber-200">
                    No candidates met full multi-source and constraint verification.
                  </p>
                  <p className="text-amber-100/80">
                    {session.finalSynthesis?.fallbackReason ||
                      (resultGroups.discoveryLeads.length > 0
                        ? 'Promising unverified discovery leads are preserved separately below and are not counted as verified recommendations.'
                        : 'Try loosening constraints or broadening the query.')}
                  </p>
                </div>
              )}
              {resultGroups.verified.length > 0 && (
                <section className="space-y-3">
                  <h4 className="font-display text-lg text-[#F3F1EC]">
                    Verified Recommendations ({resultGroups.verified.length})
                  </h4>
                  {resultGroups.verified.slice(0, 12).map((cand) => {
                    const titleObj = toDiscoveredTitle(cand, session.category);
                    return (
                      <ResultCard
                        key={cand.id}
                        item={titleObj}
                        libraryEntry={libraryByKey.get(titleObj.itemKey)}
                        collections={collections}
                        onSaveUpdate={onSaveUpdate}
                        onToggleCollection={onToggleCollection}
                        onExcludeTitle={onExcludeTitle}
                        onExploreSimilar={onExploreSimilar}
                      />
                    );
                  })}
                </section>
              )}
              {resultGroups.discoveryLeads.length > 0 && (
                <section className="space-y-3">
                  <div>
                    <h4 className="font-display text-lg text-amber-200">
                      Discovery Leads ({resultGroups.discoveryLeads.length})
                    </h4>
                    <p className="text-xs text-[#9C9890]">
                      These candidates have not passed independent source verification and are not counted as verified recommendations.
                    </p>
                  </div>
                  {resultGroups.discoveryLeads.slice(0, 12).map((cand) => {
                    const titleObj = toDiscoveredTitle(cand, session.category);
                    return (
                      <ResultCard
                        key={cand.id}
                        item={titleObj}
                        libraryEntry={libraryByKey.get(titleObj.itemKey)}
                        collections={collections}
                        onSaveUpdate={onSaveUpdate}
                        onToggleCollection={onToggleCollection}
                        onExcludeTitle={onExcludeTitle}
                        onExploreSimilar={onExploreSimilar}
                      />
                    );
                  })}
                </section>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              {rankedSurvivors.slice(0, 12).map((cand) => {
                const titleObj = toDiscoveredTitle(cand, session.category);
                return (
                  <ResultCard
                    key={cand.id}
                    item={titleObj}
                    libraryEntry={libraryByKey.get(titleObj.itemKey)}
                    collections={collections}
                    onSaveUpdate={onSaveUpdate}
                    onToggleCollection={onToggleCollection}
                    onExcludeTitle={onExcludeTitle}
                    onExploreSimilar={onExploreSimilar}
                  />
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

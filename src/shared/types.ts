export type DiscoveryMode =
  | 'quick_picks'
  | 'deep_research'
  | 'surprise_me'
  | 'similar_to'
  | 'mood_finder'
  | 'hidden_gems'
  | 'explore';

export type MediaFamily = 'watchable' | 'playable';

export interface CategoryDefinition {
  slug: string;
  label: string;
  description: string;
  mediaFamily: MediaFamily;
  isCustom?: boolean;
  sortOrder: number;
  enabled: boolean;
}

export interface DiscoveryFilters {
  category: string;
  customCategoryDetail?: string;
  genre?: string;
  mood?: string;
  runtime?: 'any' | 'short_under_30' | 'under_90' | 'under_120' | 'feature_120_plus' | 'series_compact' | 'series_long';
  releasePeriod?: string;
  country?: string;
  language?: string;
  animationStyle?: 'any' | 'animation' | 'live_action' | 'hybrid';
  contentRating?: string;
  popularity?: 'any' | 'mainstream' | 'cult_indie' | 'obscure_deep_cut';
  streamingService?: string;
  excludedFranchises?: string[];
  excludedTopics?: string[];
}

export interface TemporaryOverrides {
  ignoreTasteProfile?: boolean;
  ignoreWatchedHistory?: boolean;
  suspendedDimensions?: string[];
  temporaryMood?: string;
  temporaryObscurity?: 'any' | 'mainstream' | 'cult_indie' | 'obscure_deep_cut';
}

export interface SourceLink {
  source: string;
  url: string;
  title?: string;
  snippet?: string;
  verified: boolean;
}

export interface MatchScoreBreakdown {
  premiseSimilarity: number;
  genreAlignment: number;
  narrativeSimilarity: number;
  characterSimilarity: number;
  moodAtmosphere: number;
  userPreferences: number;
  confidence: 'high' | 'medium' | 'low' | 'insufficient';
  evidenceCount: number;
  evidenceDetails?: MatchEvidenceDetail[];
}

export interface MatchEvidenceDetail {
  dimension: 'premise' | 'genre' | 'narrative' | 'character' | 'mood';
  source: 'synopsis' | 'genres' | 'themes' | 'moods';
  field: string;
  excerpt: string;
  provider: string;
  sourceUrl: string;
}

export type VerificationStatus =
  | 'fully_verified'
  | 'catalog_verified_partial_constraints'
  | 'constraints_verified_discovery_lead'
  | 'discovery_lead';

export type CandidateKind =
  | 'film'
  | 'television_series'
  | 'miniseries'
  | 'documentary'
  | 'anime'
  | 'animated_series'
  | 'short_film'
  | 'web_series'
  | 'creator_content'
  | 'social_media_post'
  | 'news_article'
  | 'trade_announcement'
  | 'listicle'
  | 'review_recap'
  | 'retail_book_listing'
  | 'comic_or_novel'
  | 'video_game_listing'
  | 'fan_wiki_page'
  | 'individual_episode'
  | 'person_biography'
  | 'encyclopedia_concept'
  | 'search_directory_page'
  | 'raw_video_upload'
  | 'unknown';

export interface DiscoveredTitle {
  itemKey: string;
  title: string;
  category: string;
  candidateKind?: CandidateKind;
  year?: number | null;
  runtimeMinutes?: number | null;
  country?: string | null;
  language?: string | null;
  creators?: string | null;
  format?: 'animation' | 'live_action' | 'hybrid' | 'unknown';
  genres: string[];
  moods: string[];
  themes: string[];
  summary: string;
  rationale: string;
  fitFactors: string[];
  obscurityLabel?: 'Mainstream' | 'Cult / Indie' | 'Deep Cut' | 'Archival / Niche';
  availabilityHint?: string | null;
  posterUrl?: string | null;
  sources: SourceLink[];
  matchScore: number;
  confidence?: 'high' | 'medium' | 'low' | 'insufficient';
  scoreBreakdown?: MatchScoreBreakdown;
  verifiedBySources: boolean;
  /** True when matched to a title-specific record in a trusted structured entertainment catalog. */
  catalogVerified?: boolean;
  /** True when all explicit hard constraints were confirmed; null when constraint metadata is missing. */
  constraintsVerified?: boolean | null;
  verificationStatus?: VerificationStatus;
  unverifiedConstraints?: string[];
}

export interface ResolvedReferenceWork {
  requestedTitle: string;
  resolvedTitle: string;
  mediaType: string;
  year?: number | null;
  genres: string[];
  creators?: string | null;
  synopsis: string;
  sourceName: string;
  sourceUrl: string;
  corroboratedBy?: string[];
  resolved: boolean;
  unresolvedReason?: string;
}

export interface UniqueReferenceTrait {
  title: string;
  distinctiveGenres: string[];
  distinctiveTraits: string[];
}

export interface SimilarityProfile {
  references: ResolvedReferenceWork[];
  sharedGenres: string[];
  partiallySharedGenres?: string[];
  sharedPremiseTraits: string[];
  partiallySharedTraits?: string[];
  uniqueReferenceTraits?: UniqueReferenceTrait[];
  incidentalTraits?: string[];
  narrativeEngine?: string;
  protagonistArchetypes: string[];
  characterMotivations?: string[];
  characterDynamics: string[];
  episodicVsSerialized?: string;
  stakes?: string;
  tone?: string[];
  distinctiveSignature?: string;
  writingStyle: string[];
  themes: string[];
  atmosphere: string[];
  pacing: string;
  storyStructure: string[];
  visualStyle: string[];
  searchAngles: Array<{
    angle: string;
    query: string;
    rationale: string;
  }>;
  analysisSource: 'nim_tool_agent' | 'nim_analysis' | 'deterministic_metadata_analysis';
  /** Natural-language modifiers explicitly requested (e.g. "darker", "British"). */
  modifiers?: string[];
  referenceResolutionStatus?:
    | 'explicit_standalone'
    | 'extracted_references'
    | 'ambiguous_query'
    | 'extraction_failed'
    | 'none';
  referenceResolutionMessage?: string;
  uncertaintyNotes?: string[];
}

export type ProviderStatusCategory =
  | 'ok'
  | 'zero_results'
  | 'unconfigured'
  | 'unauthorized'
  | 'rate_limited'
  | 'timeout'
  | 'unreachable'
  | 'aborted'
  | 'server_error'
  | 'invalid_response'
  | 'valid_model_response_all_candidates_rejected_by_evidence_gate'
  | 'budget_skipped'
  /** Provider was deliberately not consulted this request (e.g. free providers already sufficed). */
  | 'not_run';

export interface NimRoleAttemptDiagnostic {
  role: 'analysis' | 'ranking' | 'deep_research' | 'verification';
  primaryModel: string;
  modelUsed?: string;
  fallbackModelUsed?: boolean;
  statusCategory: ProviderStatusCategory;
  latencyMs?: number;
  attemptCount: number;
  ok: boolean;
  reasoningEnabled?: boolean;
  reasoningBudget?: number;
  maxTokens?: number;
  finishReason?: string;
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

export interface StageTimingsMs {
  contextLoad?: number;
  intentInterpretation?: number;
  providerFetch?: number;
  candidateEnrichment?: number;
  dedupNormalization?: number;
  constraintFiltering?: number;
  deterministicScoring?: number;
  nimAnalysis?: number;
  nimRanking?: number;
  persistence?: number;
  totalRequestMs?: number;
}

export interface ExclusionDiagnosticCounts {
  totalCandidatesConsidered: number;
  hardConstraintViolations: number;
  insufficientMetadataExcluded: number;
  validationRejected: number;
  otherExcluded: number;
}

export interface PipelineStageCounts {
  rawRetrieved: number;
  dedupedUnique: number;
  excludedByWorkspaceOrFilter: number;
  hardConstraintViolations: number;
  validationRejected: number;
  passedValidation: number;
  submittedToNim: number;
  verifiedCount: number;
  discoveryLeadCount: number;
}

export interface AiDiagnostics {
  configuredModel: string;
  activeProvider: string;
  nimConfigured: boolean;
  nimStatusCategory?: ProviderStatusCategory;
  nimLatencyMs?: number;
  serperConfigured?: boolean;
  serperStatusCategory?: ProviderStatusCategory;
  serperLatencyMs?: number;
  analysisStageSuccess?: boolean;
  rankingStageSuccess?: boolean;
  analysisStatusCategory?: ProviderStatusCategory;
  rankingStatusCategory?: ProviderStatusCategory;
  configSource?: 'worker_binding' | 'process_env' | 'unset';
  fallbackUsed: boolean;
  fallbackReason?: string;
  nimErrorType?: string;
  toolsInvoked: string[];
  stageTimingsMs?: StageTimingsMs;
  nimRoleAttempts?: NimRoleAttemptDiagnostic[];
  exclusionCounts?: ExclusionDiagnosticCounts;
  pipelineCounts?: PipelineStageCounts;
  rubricVersion?: string;
}

export interface DiscoveryResponse {
  runId: string;
  mode: DiscoveryMode;
  query: string;
  interpretedIntent: InterpretedIntent;
  aiProviderUsed: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
  diagnostics?: AiDiagnostics;
  similarityProfile?: SimilarityProfile;
  sourcesConsulted: SourceProviderStatus[];
  results: DiscoveredTitle[];
  mediaConstraintConflict?: MediaConstraintConflict;
  editorialNote?: string;
  createdAt: string;
}

export interface MediaConstraintConflict {
  selectedCategory: string;
  queryCategory: string;
  message: string;
}

export interface InterpretedIntent {
  moods: string[];
  genres: string[];
  themes: string[];
  narrativeStyle: string[];
  pacing?: string;
  atmosphere?: string;
  animationStyle?: string;
  setting?: string;
  characterArchetypes: string[];
  preferredLength?: string;
  releasePeriod?: string;
  language?: string;
  obscurityTarget: 'any' | 'mainstream' | 'cult_indie' | 'obscure_deep_cut';
  avoid: string[];
  anchorTitles: string[];
  searchQueries: string[];
}

export interface SourceProviderStatus {
  provider: string;
  category: 'structured_catalog' | 'web_search' | 'optional_api';
  status: 'ok' | 'empty' | 'unavailable' | 'unconfigured' | 'budget_skipped' | 'not_run';
  statusCategory?: ProviderStatusCategory;
  resultCount: number;
  latencyMs?: number;
  httpStatus?: number;
  detail?: string;
}

export type ResearchStatus =
  | 'pending'
  | 'in_progress'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface ResearchStepLog {
  id: string;
  stageNumber: number;
  stageName: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'failed';
  detail: string;
  metrics?: Record<string, string | number>;
  createdAt: string;
}

export interface ResearchCandidateView {
  id: string;
  normalizedKey: string;
  title: string;
  category: string;
  year?: number | null;
  runtimeMinutes?: number | null;
  country?: string | null;
  language?: string | null;
  creators?: string | null;
  format?: 'animation' | 'live_action' | 'hybrid' | 'unknown';
  genres: string[];
  moods: string[];
  themes: string[];
  description?: string | null;
  sources: SourceLink[];
  investigated: boolean;
  verified: boolean;
  catalogVerified?: boolean;
  constraintsVerified?: boolean | null;
  verificationStatus?: VerificationStatus;
  unverifiedConstraints?: string[];
  excludedReason?: string | null;
  matchScore: number;
  matchRationale?: string | null;
  fitFactors: string[];
  rankOrder?: number | null;
}

export interface ResearchSessionView {
  id: string;
  status: ResearchStatus;
  currentStage: number;
  totalStages: number;
  stageLabel: string;
  query: string;
  category: string;
  mediaConstraintConflict?: MediaConstraintConflict;
  customCategoryDetail?: string | null;
  interpretedIntent?: InterpretedIntent | null;
  searchPlan?: {
    strategies: string[];
    expandedConcepts: string[];
    anchorTitles: string[];
  } | null;
  sourcesStatus: SourceProviderStatus[];
  finalSynthesis?: {
    executiveSummary: string;
    aiProviderUsed: string;
    fallbackUsed: boolean;
    fallbackReason?: string;
    diagnostics?: AiDiagnostics;
    crossCheckNotes: string[];
  } | null;
  steps: ResearchStepLog[];
  candidates: ResearchCandidateView[];
  subrequestsUsed: number;
  errorMessage?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LibraryItem {
  id: string;
  itemKey: string;
  title: string;
  category: string;
  year?: number | null;
  runtimeMinutes?: number | null;
  country?: string | null;
  language?: string | null;
  creators?: string | null;
  summary?: string | null;
  sourceUrl?: string | null;
  sourceName?: string | null;
  posterUrl?: string | null;
  metadata?: {
    genres?: string[];
    moods?: string[];
    themes?: string[];
    sources?: SourceLink[];
  };
  inWatchlist: boolean;
  watched: boolean;
  watchedAt?: string | null;
  isFavorite: boolean;
  sentiment: 'like' | 'dislike' | null;
  rating: number | null;
  notes: string | null;
  isHidden: boolean;
  collectionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CustomCollection {
  id: string;
  name: string;
  description?: string | null;
  itemCount: number;
  createdAt: string;
}

export interface TasteSignal {
  id: string;
  dimension:
    | 'genre'
    | 'mood'
    | 'theme'
    | 'style'
    | 'era'
    | 'language'
    | 'obscurity'
    | 'runtime'
    | 'creator';
  value: string;
  weight: number;
  source: 'learned' | 'manual';
  sourceItemKey?: string | null;
  supportingItemsCount?: number;
  forgotten: boolean;
  updatedAt: string;
}

export interface ExclusionRule {
  id: string;
  kind: 'title' | 'genre' | 'franchise' | 'creator' | 'topic';
  value: string;
  reason?: string | null;
  createdAt: string;
}

export interface DiscoveryRunSummary {
  id: string;
  mode: DiscoveryMode;
  query: string;
  category: string;
  customCategoryDetail?: string | null;
  summary?: string | null;
  aiProviderUsed: string;
  results: DiscoveredTitle[];
  createdAt: string;
}

export type WorkspaceProviderId =
  | 'nvidia_nim'
  | 'serper'
  | 'tavily'
  | 'brave_search'
  | 'searxng'
  | 'tmdb'
  | 'youtube';

export type WorkspaceKeySource = 'workspace' | 'environment' | 'unset';

export type WorkspaceKeyTestStatus =
  | 'valid'
  | 'invalid_or_unauthorized'
  | 'rate_limited'
  | 'unavailable'
  | 'timeout'
  | 'unconfigured'
  | 'unsupported';

export interface WorkspaceProviderKeyStatus {
  provider: WorkspaceProviderId;
  label: string;
  envVar: string;
  inputKind: 'api_key' | 'url';
  optional: boolean;
  purpose: string;
  source: WorkspaceKeySource;
  configured: boolean;
  hasWorkspaceSecret: boolean;
  hasEnvironmentSecret: boolean;
  maskedPreview: string | null;
  updatedAt: string | null;
  lastTestedAt: string | null;
  lastTestStatus: WorkspaceKeyTestStatus | null;
  lastTestDetail: string | null;
}

export interface WorkspaceKeysListResponse {
  encryptionConfigured: boolean;
  encryptionSetupHint: string;
  keylessSourcesActive: string[];
  providers: WorkspaceProviderKeyStatus[];
}

export interface WorkspaceKeyTestResponse {
  provider: WorkspaceProviderId;
  status: WorkspaceKeyTestStatus;
  ok: boolean;
  httpStatus?: number;
  latencyMs?: number;
  detail: string;
  testedAt: string;
  source: WorkspaceKeySource;
}

export interface WorkspaceSessionInfo {
  workspaceId: string;
  label: string;
  recoveryKey?: string;
  user?: {
    id: string;
    name: string;
    email: string;
  } | null;
  authEnabled: boolean;
  nimConfigured: boolean;
  nimModel: string;
  nimConfigSource?: 'workspace' | 'worker_binding' | 'process_env' | 'unset';
  serperConfigSource?: 'workspace' | 'worker_binding' | 'process_env' | 'unset';
  optionalSources: {
    tmdb: boolean;
    youtube: boolean;
    braveSearch: boolean;
    tavily: boolean;
    serper: boolean;
    searxng: boolean;
  };
}

export interface LiveProviderDiagnosticItem {
  provider: 'nvidia_nim' | 'serper';
  visibleToRuntime: boolean;
  configSource: 'workspace' | 'worker_binding' | 'process_env' | 'unset';
  model?: string;
  statusCategory: ProviderStatusCategory;
  reachable: boolean;
  httpStatus?: number;
  latencyMs?: number;
  detail: string;
}

export interface ProviderDiagnosticsReport {
  checkedAt: string;
  runtimeEnvironment: string;
  nim: LiveProviderDiagnosticItem;
  serper: LiveProviderDiagnosticItem;
}

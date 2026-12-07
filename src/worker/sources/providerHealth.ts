import type {ProviderStatusCategory} from '../../shared/types';

export interface ProviderHealthState {
  provider: string;
  consecutiveFailures: number;
  recentTimeoutCount: number;
  recentUnreachableCount: number;
  rateLimitCount: number;
  recentSuccessCount: number;
  lastFailureAt: number | null;
  cooldownUntil: number | null;
  available: boolean;
}

const MAX_TRACKED_PROVIDERS = 32;
const providerHealthMap = new Map<string, ProviderHealthState>();

function isFailureCategory(statusCategory: ProviderStatusCategory | undefined): boolean {
  return (
    statusCategory === 'timeout' ||
    statusCategory === 'unreachable' ||
    statusCategory === 'rate_limited' ||
    statusCategory === 'server_error' ||
    statusCategory === 'unauthorized'
  );
}

function getOrCreateState(provider: string): ProviderHealthState {
  const existing = providerHealthMap.get(provider);
  if (existing) return existing;

  if (providerHealthMap.size >= MAX_TRACKED_PROVIDERS) {
    const oldestKey = providerHealthMap.keys().next().value;
    if (oldestKey) {
      providerHealthMap.delete(oldestKey);
    }
  }

  const created: ProviderHealthState = {
    provider,
    consecutiveFailures: 0,
    recentTimeoutCount: 0,
    recentUnreachableCount: 0,
    rateLimitCount: 0,
    recentSuccessCount: 0,
    lastFailureAt: null,
    cooldownUntil: null,
    available: true,
  };
  providerHealthMap.set(provider, created);
  return created;
}

function computeCooldownMs(provider: string, statusCategory: ProviderStatusCategory, consecutiveFailures: number): number {
  if (statusCategory === 'unauthorized') {
    return 300_000;
  }
  if (statusCategory === 'rate_limited') {
    const step = Math.max(0, consecutiveFailures - 1);
    return Math.min(300_000, 45_000 * Math.pow(2, step));
  }
  // Open quickly for chronically failing public web scraping endpoints (DDG / Reddit),
  // slightly higher tolerance for structured catalogs.
  const threshold = /DuckDuckGo|Reddit|Algolia|SearXNG/i.test(provider) ? 2 : 3;
  if (consecutiveFailures < threshold) {
    return 0;
  }
  const exponent = Math.max(0, consecutiveFailures - threshold);
  return Math.min(300_000, 60_000 * Math.pow(2, exponent));
}

export function recordProviderOutcome(
  provider: string,
  statusCategory: ProviderStatusCategory | undefined,
  nowMs = Date.now(),
): ProviderHealthState {
  const state = getOrCreateState(provider);
  if (!statusCategory) return {...state};

  // Legitimate zero-result, unconfigured, skipped, or aborted calls must NOT trip failure breakers.
  if (
    statusCategory === 'unconfigured' ||
    statusCategory === 'not_run' ||
    statusCategory === 'budget_skipped' ||
    statusCategory === 'aborted'
  ) {
    return {...state};
  }

  if (statusCategory === 'ok' || statusCategory === 'zero_results') {
    state.consecutiveFailures = 0;
    if (statusCategory === 'ok') {
      state.recentSuccessCount += 1;
    }
    state.cooldownUntil = null;
    state.available = true;
    return {...state};
  }

  if (isFailureCategory(statusCategory)) {
    state.consecutiveFailures += 1;
    state.lastFailureAt = nowMs;
    if (statusCategory === 'timeout') state.recentTimeoutCount += 1;
    if (statusCategory === 'unreachable') state.recentUnreachableCount += 1;
    if (statusCategory === 'rate_limited') state.rateLimitCount += 1;

    const cooldownMs = computeCooldownMs(provider, statusCategory, state.consecutiveFailures);
    if (cooldownMs > 0) {
      state.cooldownUntil = nowMs + cooldownMs;
      state.available = false;
    }
  }

  return {...state};
}

export function shouldSkipProvider(
  provider: string,
  nowMs = Date.now(),
): {skip: boolean; cooldownRemainingMs: number; state: ProviderHealthState} {
  const state = getOrCreateState(provider);
  if (state.cooldownUntil !== null) {
    if (nowMs < state.cooldownUntil) {
      state.available = false;
      return {
        skip: true,
        cooldownRemainingMs: state.cooldownUntil - nowMs,
        state: {...state},
      };
    }
    // Cooldown expired: allow a recovery probe without permanent disabling.
    state.available = true;
  }
  return {
    skip: false,
    cooldownRemainingMs: 0,
    state: {...state},
  };
}

export function getProviderHealthSnapshot(provider?: string): ProviderHealthState[] {
  if (provider) {
    const existing = providerHealthMap.get(provider);
    return existing ? [{...existing}] : [];
  }
  return Array.from(providerHealthMap.values()).map((entry) => ({...entry}));
}

export function resetProviderHealthState(): void {
  providerHealthMap.clear();
}

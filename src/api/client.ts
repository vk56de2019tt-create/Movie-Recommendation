import type {
  CategoryDefinition,
  CustomCollection,
  DiscoveryFilters,
  DiscoveryMode,
  DiscoveryResponse,
  DiscoveryRunSummary,
  ExclusionRule,
  LibraryItem,
  ProviderDiagnosticsReport,
  ResearchSessionView,
  TasteSignal,
  TemporaryOverrides,
  WorkspaceKeysListResponse,
  WorkspaceKeyTestResponse,
  WorkspaceProviderId,
  WorkspaceProviderKeyStatus,
  WorkspaceSessionInfo,
} from '../shared/types';

let inMemoryCredential: string | null = null;

export function setInMemoryCredential(cred: string | null) {
  inMemoryCredential = cred;
}

async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  headers.set('X-Requested-With', 'fetch');
  if (inMemoryCredential) {
    headers.set('X-Reelmark-Credential', inMemoryCredential);
  }
  const resp = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  });
  const text = await resp.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Unexpected response from server (${resp.status})`);
  }
  if (!resp.ok) {
    const errObj = data as {error?: string; message?: string};
    throw new Error(errObj.error || errObj.message || `Request failed (${resp.status})`);
  }
  return data as T;
}

export const api = {
  async initWorkspace(): Promise<WorkspaceSessionInfo> {
    const res = await apiFetch<WorkspaceSessionInfo>('/api/workspace/init', {method: 'POST'});
    if (res.recoveryKey) {
      inMemoryCredential = res.recoveryKey;
    }
    return res;
  },

  async recoverWorkspace(recoveryKey: string): Promise<WorkspaceSessionInfo> {
    const res = await apiFetch<WorkspaceSessionInfo>('/api/workspace/recover', {
      method: 'POST',
      body: JSON.stringify({recoveryKey}),
    });
    if (res.recoveryKey) {
      inMemoryCredential = res.recoveryKey;
    }
    return res;
  },

  async getCategories(): Promise<{categories: CategoryDefinition[]}> {
    return apiFetch('/api/categories');
  },

  async discover(payload: {
    mode: Exclude<DiscoveryMode, 'deep_research'>;
    query: string;
    filters: DiscoveryFilters;
    overrides?: TemporaryOverrides;
    explorePreset?: string;
  }): Promise<DiscoveryResponse> {
    return apiFetch('/api/discover', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async startResearch(payload: {
    query: string;
    filters: DiscoveryFilters;
    overrides?: TemporaryOverrides;
  }): Promise<ResearchSessionView> {
    return apiFetch('/api/research/start', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async stepResearch(id: string): Promise<ResearchSessionView> {
    return apiFetch(`/api/research/${encodeURIComponent(id)}/step`, {method: 'POST'});
  },

  async getResearch(id: string): Promise<ResearchSessionView> {
    return apiFetch(`/api/research/${encodeURIComponent(id)}`);
  },

  async pauseResearch(id: string): Promise<ResearchSessionView> {
    return apiFetch(`/api/research/${encodeURIComponent(id)}/pause`, {method: 'POST'});
  },

  async resumeResearch(id: string): Promise<ResearchSessionView> {
    return apiFetch(`/api/research/${encodeURIComponent(id)}/resume`, {method: 'POST'});
  },

  async cancelResearch(id: string): Promise<ResearchSessionView> {
    return apiFetch(`/api/research/${encodeURIComponent(id)}/cancel`, {method: 'POST'});
  },

  async getLibrary(): Promise<{
    items: LibraryItem[];
    collections: CustomCollection[];
    history: DiscoveryRunSummary[];
    researchSessions: Array<{
      id: string;
      status: string;
      current_stage: number;
      stage_label: string;
      query: string;
      category: string;
      created_at: string;
      updated_at: string;
    }>;
  }> {
    return apiFetch('/api/library');
  },

  async saveLibraryItem(payload: {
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
    metadata?: {genres?: string[]; moods?: string[]; themes?: string[]; sources?: unknown[]};
    inWatchlist?: boolean;
    watched?: boolean;
    isFavorite?: boolean;
    sentiment?: 'like' | 'dislike' | null;
    rating?: number | null;
    notes?: string | null;
    isHidden?: boolean;
  }): Promise<{ok: boolean; id: string}> {
    return apiFetch('/api/library/item', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async deleteLibraryItem(itemKey: string): Promise<{ok: boolean}> {
    return apiFetch(`/api/library/item/${encodeURIComponent(itemKey)}`, {method: 'DELETE'});
  },

  async createCollection(name: string, description?: string): Promise<CustomCollection> {
    return apiFetch('/api/collections', {
      method: 'POST',
      body: JSON.stringify({name, description}),
    });
  },

  async deleteCollection(id: string): Promise<{ok: boolean}> {
    return apiFetch(`/api/collections/${encodeURIComponent(id)}`, {method: 'DELETE'});
  },

  async toggleCollectionItem(collectionId: string, libraryItemId: string, action: 'add' | 'remove'): Promise<{ok: boolean}> {
    return apiFetch(`/api/collections/${encodeURIComponent(collectionId)}/items`, {
      method: 'POST',
      body: JSON.stringify({libraryItemId, action}),
    });
  },

  async getTasteProfile(): Promise<{
    signals: TasteSignal[];
    forgottenCount: number;
    exclusions: ExclusionRule[];
  }> {
    return apiFetch('/api/taste');
  },

  async upsertTasteSignal(dimension: TasteSignal['dimension'], value: string, weight: number): Promise<{ok: boolean}> {
    return apiFetch('/api/taste/signal', {
      method: 'POST',
      body: JSON.stringify({dimension, value, weight}),
    });
  },

  async forgetTaste(payload: {signalId?: string; sourceItemKey?: string; forgetAllLearned?: boolean}): Promise<{ok: boolean}> {
    return apiFetch('/api/taste/forget', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  async addExclusion(kind: ExclusionRule['kind'], value: string, reason?: string): Promise<{ok: boolean; id: string}> {
    return apiFetch('/api/taste/exclusion', {
      method: 'POST',
      body: JSON.stringify({kind, value, reason}),
    });
  },

  async removeExclusion(id: string): Promise<{ok: boolean}> {
    return apiFetch(`/api/taste/exclusion/${encodeURIComponent(id)}`, {method: 'DELETE'});
  },

  // Stage 2 Better Auth endpoints
  async authSignUp(name: string, email: string, password: string): Promise<unknown> {
    return apiFetch('/api/auth/sign-up/email', {
      method: 'POST',
      body: JSON.stringify({name, email, password}),
    });
  },

  async authSignIn(email: string, password: string): Promise<unknown> {
    return apiFetch('/api/auth/sign-in/email', {
      method: 'POST',
      body: JSON.stringify({email, password}),
    });
  },

  async authSignOut(): Promise<unknown> {
    return apiFetch('/api/auth/sign-out', {method: 'POST'});
  },

  async syncWorkspaceToAccount(): Promise<{ok: boolean; user: {id: string; name: string; email: string}}> {
    return apiFetch('/api/account/sync-workspace', {method: 'POST'});
  },

  async checkProviders(): Promise<ProviderDiagnosticsReport> {
    return apiFetch('/api/diagnostics/check', {method: 'POST'});
  },

  async getApiKeys(): Promise<WorkspaceKeysListResponse> {
    return apiFetch('/api/keys');
  },

  async saveApiKey(
    provider: WorkspaceProviderId,
    value: string,
  ): Promise<{provider: WorkspaceProviderKeyStatus}> {
    return apiFetch(`/api/keys/${encodeURIComponent(provider)}`, {
      method: 'PUT',
      body: JSON.stringify({value}),
    });
  },

  async deleteApiKey(provider: WorkspaceProviderId): Promise<{ok: boolean; provider: WorkspaceProviderId}> {
    return apiFetch(`/api/keys/${encodeURIComponent(provider)}`, {
      method: 'DELETE',
    });
  },

  async testApiKey(
    provider: WorkspaceProviderId,
    value?: string,
  ): Promise<WorkspaceKeyTestResponse> {
    return apiFetch(`/api/keys/${encodeURIComponent(provider)}/test`, {
      method: 'POST',
      body: value !== undefined && value.trim() ? JSON.stringify({value}) : undefined,
    });
  },
};

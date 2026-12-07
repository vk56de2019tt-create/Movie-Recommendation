import {CheckCircle2, Eye, EyeOff, KeyRound, Loader2, ShieldAlert, ShieldCheck, Trash2, Zap} from 'lucide-react';
import {useCallback, useEffect, useState} from 'react';
import {api} from '../api/client';
import type {
  WorkspaceKeyTestResponse,
  WorkspaceKeysListResponse,
  WorkspaceProviderId,
  WorkspaceProviderKeyStatus,
} from '../shared/types';

interface ApiKeysViewProps {
  onKeysChanged?: () => Promise<void> | void;
}

function formatSourceLabel(source: WorkspaceProviderKeyStatus['source']): string {
  switch (source) {
    case 'workspace':
      return 'Workspace encrypted';
    case 'environment':
      return 'Server environment';
    default:
      return 'Not configured';
  }
}

function formatTestStatus(status: WorkspaceKeyTestResponse['status'] | null): string {
  switch (status) {
    case 'valid':
      return 'Connected';
    case 'invalid_or_unauthorized':
      return 'Unauthorized';
    case 'rate_limited':
      return 'Rate limited';
    case 'timeout':
      return 'Timed out';
    case 'unconfigured':
      return 'Not configured';
    case 'unavailable':
      return 'Unavailable';
    case 'unsupported':
      return 'Unsupported';
    default:
      return '';
  }
}

export function ApiKeysView({onKeysChanged}: ApiKeysViewProps) {
  const [data, setData] = useState<WorkspaceKeysListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [busyProvider, setBusyProvider] = useState<string | null>(null);
  const [feedbackByProvider, setFeedbackByProvider] = useState<
    Record<string, {kind: 'ok' | 'error' | 'info'; message: string}>
  >({});

  const loadKeys = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.getApiKeys();
      setData(res);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load API key configuration.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  const handleSave = async (provider: WorkspaceProviderKeyStatus) => {
    const draft = (drafts[provider.provider] || '').trim();
    if (!draft) {
      setFeedbackByProvider((prev) => ({
        ...prev,
        [provider.provider]: {
          kind: 'error',
          message: `Enter a ${provider.inputKind === 'url' ? 'valid HTTPS URL' : 'key value'} before saving.`,
        },
      }));
      return;
    }

    setBusyProvider(provider.provider);
    try {
      await api.saveApiKey(provider.provider, draft);
      setDrafts((prev) => ({...prev, [provider.provider]: ''}));
      setRevealed((prev) => ({...prev, [provider.provider]: false}));
      setFeedbackByProvider((prev) => ({
        ...prev,
        [provider.provider]: {
          kind: 'ok',
          message: `Saved encrypted ${provider.label} credential for this workspace.`,
        },
      }));
      await loadKeys();
      await onKeysChanged?.();
    } catch (err) {
      setFeedbackByProvider((prev) => ({
        ...prev,
        [provider.provider]: {
          kind: 'error',
          message: err instanceof Error ? err.message : `Unable to save ${provider.label}.`,
        },
      }));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleDelete = async (provider: WorkspaceProviderKeyStatus) => {
    setBusyProvider(provider.provider);
    try {
      await api.deleteApiKey(provider.provider);
      setDrafts((prev) => ({...prev, [provider.provider]: ''}));
      setFeedbackByProvider((prev) => ({
        ...prev,
        [provider.provider]: {
          kind: 'info',
          message: `Removed workspace ${provider.label} key.${
            provider.hasEnvironmentSecret
              ? ' Server environment fallback remains active.'
              : ' Built-in keyless open sources remain active.'
          }`,
        },
      }));
      await loadKeys();
      await onKeysChanged?.();
    } catch (err) {
      setFeedbackByProvider((prev) => ({
        ...prev,
        [provider.provider]: {
          kind: 'error',
          message: err instanceof Error ? err.message : `Unable to remove ${provider.label}.`,
        },
      }));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleTest = async (provider: WorkspaceProviderKeyStatus) => {
    const draft = (drafts[provider.provider] || '').trim();
    setBusyProvider(provider.provider);
    try {
      const result = await api.testApiKey(provider.provider, draft || undefined);
      setFeedbackByProvider((prev) => ({
        ...prev,
        [provider.provider]: {
          kind: result.ok ? 'ok' : 'error',
          message: `${formatTestStatus(result.status)}: ${result.detail}`,
        },
      }));
      if (!draft) {
        await loadKeys();
      }
    } catch (err) {
      setFeedbackByProvider((prev) => ({
        ...prev,
        [provider.provider]: {
          kind: 'error',
          message: err instanceof Error ? err.message : `Connection check failed for ${provider.label}.`,
        },
      }));
    } finally {
      setBusyProvider(null);
    }
  };

  const renderProviderRow = (provider: WorkspaceProviderKeyStatus) => {
    const isBusy = busyProvider === provider.provider;
    const isRevealed = Boolean(revealed[provider.provider]);
    const draft = drafts[provider.provider] || '';
    const feedback = feedbackByProvider[provider.provider];
    const disableSave = isBusy || !data?.encryptionConfigured;

    return (
      <article
        key={provider.provider}
        className="rounded-xl border border-white/10 bg-[#16181D] p-5 space-y-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1 max-w-2xl">
            <div className="flex flex-wrap items-baseline gap-2.5">
              <h3 className="font-display text-lg font-medium text-[#F3F1EC]">{provider.label}</h3>
              <span className="font-mono-tabular text-[11px] text-[#9C9890]">
                {provider.envVar} · Optional enhancement
              </span>
            </div>
            <p className="text-xs leading-relaxed text-[#9C9890]">{provider.purpose}</p>
          </div>

          <div className="text-right font-mono-tabular text-xs space-y-0.5 shrink-0">
            <div className={provider.configured ? 'text-emerald-300' : 'text-[#9C9890]'}>
              {formatSourceLabel(provider.source)}
            </div>
            {provider.maskedPreview && (
              <div className="text-[11px] text-[#D7D4CC]">{provider.maskedPreview}</div>
            )}
          </div>
        </div>

        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <input
              type={provider.inputKind === 'url' || isRevealed ? 'text' : 'password'}
              value={draft}
              onChange={(e) =>
                setDrafts((prev) => ({...prev, [provider.provider]: e.target.value}))
              }
              autoComplete="off"
              spellCheck={false}
              aria-label={`${provider.label} ${provider.inputKind === 'url' ? 'URL' : 'API Key'}`}
              placeholder={
                provider.inputKind === 'url'
                  ? 'https://search.example.org'
                  : provider.hasWorkspaceSecret
                    ? `Stored (${provider.maskedPreview || 'encrypted'}) — paste new key to replace`
                    : `Optional ${provider.label} key`
              }
              className="w-full rounded-lg border border-white/10 bg-[#0E0F12] py-2 pr-10 pl-3 font-mono-tabular text-xs text-[#F3F1EC] placeholder:text-[#6B6860] focus:border-[#E5A93C] focus:outline-none"
            />
            {provider.inputKind === 'api_key' && (
              <button
                type="button"
                aria-label={isRevealed ? `Hide ${provider.label} input` : `Show ${provider.label} input`}
                onClick={() =>
                  setRevealed((prev) => ({...prev, [provider.provider]: !isRevealed}))
                }
                className="absolute top-1/2 right-2.5 -translate-y-1/2 text-[#9C9890] hover:text-[#F3F1EC] cursor-pointer"
              >
                {isRevealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={disableSave}
              onClick={() => void handleSave(provider)}
              className="rounded-lg bg-[#E5A93C] px-3.5 py-2 text-xs font-semibold text-[#0E0F12] transition-colors hover:bg-[#ebb754] disabled:opacity-50 cursor-pointer"
            >
              {provider.hasWorkspaceSecret ? 'Update Key' : 'Save Key'}
            </button>

            <button
              type="button"
              disabled={isBusy || (!provider.configured && !draft.trim())}
              onClick={() => void handleTest(provider)}
              title="Makes a live external HTTP check to verify connectivity"
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#0E0F12] px-3 py-2 text-xs font-medium text-[#F3F1EC] transition-colors hover:border-[#E5A93C] disabled:opacity-50 cursor-pointer"
            >
              {isBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#E5A93C]" />
              ) : (
                <Zap className="h-3.5 w-3.5 text-[#E5A93C]" />
              )}
              <span>Test Connection</span>
            </button>

            {provider.hasWorkspaceSecret && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleDelete(provider)}
                aria-label={`Remove stored ${provider.label} key`}
                className="inline-flex items-center gap-1 rounded-lg border border-red-400/30 bg-red-500/10 px-3 py-2 text-xs text-red-200 transition-colors hover:bg-red-500/20 disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Remove</span>
              </button>
            )}
          </div>
        </div>

        {(feedback || provider.lastTestStatus) && (
          <div className="border-t border-white/5 pt-2.5 text-xs space-y-1">
            {feedback && (
              <p
                className={
                  feedback.kind === 'ok'
                    ? 'text-emerald-300'
                    : feedback.kind === 'error'
                      ? 'text-red-300'
                      : 'text-[#D7D4CC]'
                }
              >
                {feedback.message}
              </p>
            )}
            {provider.lastTestStatus && provider.lastTestedAt && (
              <p className="font-mono-tabular text-[11px] text-[#9C9890]">
                Last saved test: {formatTestStatus(provider.lastTestStatus)} ·{' '}
                {provider.lastTestDetail || 'Checked'} · {new Date(provider.lastTestedAt).toLocaleString()}
              </p>
            )}
          </div>
        )}
      </article>
    );
  };

  const providers = data?.providers || [];
  const nimProvider = providers.filter((p) => p.provider === 'nvidia_nim');
  const optionalSearchProviders = providers.filter(
    (p) => p.provider !== 'nvidia_nim' && (['serper', 'tavily', 'brave_search', 'searxng'] as WorkspaceProviderId[]).includes(p.provider),
  );
  const optionalCatalogProviders = providers.filter(
    (p) => p.provider === 'tmdb' || p.provider === 'youtube',
  );

  return (
    <div className="mx-auto max-w-5xl px-6 py-10 space-y-8">
      <div className="space-y-2 max-w-3xl">
        <div className="flex items-center gap-2 text-xs font-medium text-[#E5A93C]">
          <KeyRound className="h-3.5 w-3.5" />
          <span>Encrypted Workspace Credentials</span>
        </div>
        <h1 className="font-display text-3xl font-medium text-[#F3F1EC]">
          API Keys &amp; Keyless Open Sources
        </h1>
        <p className="text-sm leading-relaxed text-[#9C9890]">
          Ms. Carter's App does not require search or catalog API keys to work. Built-in open sources handle structured catalogs
          and web discovery out of the box; optional keys below are strictly additive and stored encrypted at rest
          with AES-256-GCM per workspace.
        </p>
      </div>

      {/* Keyless-first callout */}
      <section className="rounded-xl border border-emerald-400/25 bg-emerald-500/5 p-5 space-y-2.5">
        <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
          <CheckCircle2 className="h-4 w-4" />
          <span>Built-in Keyless Discovery Active by Default (Zero Keys Required)</span>
        </div>
        <p className="text-xs leading-relaxed text-[#D7D4CC]">
          Active open catalogs &amp; web channels:{' '}
          <span className="text-[#F3F1EC]">
            {(data?.keylessSourcesActive || [
              'Wikipedia',
              'Wikidata',
              'TVMaze',
              'Jikan (MAL)',
              'Internet Archive',
              'DuckDuckGo Web',
              'Community Web Index (Reddit)',
              'HN Web Index (Algolia)',
            ]).join(' · ')}
          </span>
          . Optional search APIs (Serper, Tavily, Brave Search, SearXNG) are never required and only supplement open
          channels when configured.
        </p>
      </section>

      {/* Encryption status */}
      {data && !data.encryptionConfigured && (
        <section className="rounded-xl border border-amber-400/35 bg-amber-500/10 p-5 space-y-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
            <ShieldAlert className="h-4 w-4" />
            <span>Server Encryption Key Not Configured — Saving Disabled (Fail-Closed)</span>
          </div>
          <p className="text-xs leading-relaxed text-amber-100/90">{data.encryptionSetupHint}</p>
        </section>
      )}

      {data && data.encryptionConfigured && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/10 bg-[#16181D] px-5 py-3.5 text-xs">
          <div className="flex items-center gap-2 text-[#D7D4CC]">
            <ShieldCheck className="h-4 w-4 text-emerald-300" />
            <span>
              Server-side AES-256-GCM workspace encryption active. Keys are never returned in plaintext or exposed to
              browser JavaScript after saving.
            </span>
          </div>
          <span className="font-mono-tabular text-[11px] text-[#9C9890]">
            Test Connection performs a live external request
          </span>
        </section>
      )}

      {loadError && (
        <div className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-xs text-red-200">
          {loadError}
        </div>
      )}

      {loading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-32 animate-pulse rounded-xl border border-white/10 bg-[#16181D]/60" />
          ))}
        </div>
      ) : (
        <div className="space-y-8">
          <section className="space-y-3">
            <h2 className="font-display text-xl font-medium text-[#F3F1EC]">
              Optional AI Semantic Ranking
            </h2>
            <div className="space-y-3">{nimProvider.map(renderProviderRow)}</div>
          </section>

          <section className="space-y-3">
            <div className="space-y-1">
              <h2 className="font-display text-xl font-medium text-[#F3F1EC]">
                Optional Catalog Enrichment
              </h2>
              <p className="text-xs text-[#9C9890]">
                Keyless Wikipedia, Wikidata, TVMaze, Jikan, and Internet Archive remain primary even when these are unset.
              </p>
            </div>
            <div className="space-y-3">{optionalCatalogProviders.map(renderProviderRow)}</div>
          </section>

          <section className="space-y-3">
            <div className="space-y-1">
              <h2 className="font-display text-xl font-medium text-[#F3F1EC]">
                Optional Search Supplements (Not Required)
              </h2>
              <p className="text-xs text-[#9C9890]">
                Built-in DuckDuckGo, Community Index, and HN Algolia handle web leads automatically. Add these only if
                you want supplemental search breadth.
              </p>
            </div>
            <div className="space-y-3">{optionalSearchProviders.map(renderProviderRow)}</div>
          </section>
        </div>
      )}
    </div>
  );
}

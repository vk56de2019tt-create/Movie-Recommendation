import type {D1Database} from '@cloudflare/workers-types';
import type {
  WorkspaceKeySource,
  WorkspaceKeyTestResponse,
  WorkspaceKeyTestStatus,
  WorkspaceKeysListResponse,
  WorkspaceProviderId,
  WorkspaceProviderKeyStatus,
} from '../shared/types';
import {
  DEFAULT_NIM_BASE_URL,
  DEFAULT_NIM_MODEL,
  resolveRuntimeConfig,
  resolveServerConfigValue,
  sanitizeDiagnosticDetail,
} from './config';
import type {WorkerEnv} from './env';

export const WORKSPACE_SECRETS_KEY_VERSION = 1;

export const KEYLESS_BUILT_IN_SOURCES = [
  'Wikipedia',
  'Wikidata',
  'TVMaze',
  'Jikan (MAL)',
  'Internet Archive',
  'DuckDuckGo Web',
  'Community Web Index (Reddit)',
  'HN Web Index (Algolia)',
] as const;

export const ENCRYPTION_SETUP_HINT =
  'Set WORKSPACE_SECRETS_ENCRYPTION_KEY (32-byte base64, e.g. `openssl rand -base64 32`) in local .dev.vars or Cloudflare Worker secrets (`npx wrangler secret put WORKSPACE_SECRETS_ENCRYPTION_KEY`) to save encrypted per-workspace keys.';

export interface ProviderDefinition {
  id: WorkspaceProviderId;
  label: string;
  envVar: keyof Pick<
    WorkerEnv,
    | 'NVIDIA_NIM_API_KEY'
    | 'SERPER_API_KEY'
    | 'TAVILY_API_KEY'
    | 'BRAVE_SEARCH_API_KEY'
    | 'SEARXNG_BASE_URL'
    | 'TMDB_API_KEY'
    | 'YOUTUBE_API_KEY'
  >;
  inputKind: 'api_key' | 'url';
  optional: boolean;
  purpose: string;
}

export const PROVIDER_DEFINITIONS: readonly ProviderDefinition[] = [
  {
    id: 'nvidia_nim',
    label: 'NVIDIA NIM',
    envVar: 'NVIDIA_NIM_API_KEY',
    inputKind: 'api_key',
    optional: true,
    purpose: 'Optional AI semantic query analysis, similarity DNA synthesis, and grounded ranking (deterministic fallback stays active when unset).',
  },
  {
    id: 'serper',
    label: 'Serper',
    envVar: 'SERPER_API_KEY',
    inputKind: 'api_key',
    optional: true,
    purpose: 'Optional last-resort web search supplement when keyless DuckDuckGo, Community Index, and HN Algolia return fewer than 3 clean leads.',
  },
  {
    id: 'tavily',
    label: 'Tavily',
    envVar: 'TAVILY_API_KEY',
    inputKind: 'api_key',
    optional: true,
    purpose: 'Optional web discovery supplement running alongside built-in keyless web channels.',
  },
  {
    id: 'brave_search',
    label: 'Brave Search',
    envVar: 'BRAVE_SEARCH_API_KEY',
    inputKind: 'api_key',
    optional: true,
    purpose: 'Optional independent web index supplement alongside built-in keyless web channels.',
  },
  {
    id: 'searxng',
    label: 'SearXNG',
    envVar: 'SEARXNG_BASE_URL',
    inputKind: 'url',
    optional: true,
    purpose: 'Optional self-hosted HTTPS SearXNG instance URL for metasearch leads.',
  },
  {
    id: 'tmdb',
    label: 'TMDB',
    envVar: 'TMDB_API_KEY',
    inputKind: 'api_key',
    optional: true,
    purpose: 'Optional structured film/TV metadata enrichment alongside keyless Wikipedia, Wikidata, TVMaze, and Jikan.',
  },
  {
    id: 'youtube',
    label: 'YouTube',
    envVar: 'YOUTUBE_API_KEY',
    inputKind: 'api_key',
    optional: true,
    purpose: 'Optional video and creator-series metadata lookup for online video categories.',
  },
] as const;

const PROVIDER_BY_ID = new Map<string, ProviderDefinition>(
  PROVIDER_DEFINITIONS.map((def) => [def.id, def]),
);

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'MY_NVIDIA_NIM_API_KEY',
  'MY_SERPER_API_KEY',
  'MY_TMDB_API_KEY',
  'MY_YOUTUBE_API_KEY',
  'MY_BRAVE_SEARCH_API_KEY',
  'MY_TAVILY_API_KEY',
  'MY_APP_URL',
  'YOUR_API_KEY',
  'REPLACE_ME',
]);

export class WorkspaceSecretsConfigError extends Error {
  readonly statusCode = 503;
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceSecretsConfigError';
  }
}

export class WorkspaceSecretsValidationError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceSecretsValidationError';
  }
}

export class WorkspaceSecretsDecryptionError extends Error {
  readonly statusCode = 500;
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceSecretsDecryptionError';
  }
}

function readProcessEnv(): Record<string, string | undefined> | undefined {
  try {
    const g = globalThis as unknown as {process?: {env?: Record<string, string | undefined>}};
    return g.process?.env;
  } catch {
    return undefined;
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const clean = encoded.trim();
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new Error('Malformed base64 string');
  }
  const binary = atob(clean);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

export function getProviderDefinition(provider: string): ProviderDefinition {
  const def = PROVIDER_BY_ID.get(provider);
  if (!def) {
    throw new WorkspaceSecretsValidationError(`Unsupported provider "${provider}".`);
  }
  return def;
}

/**
 * Resolves the 32-byte server master key from WORKSPACE_SECRETS_ENCRYPTION_KEY.
 * Returns null if unset; throws WorkspaceSecretsConfigError if malformed.
 */
export function inspectMasterEncryptionKey(env: Partial<WorkerEnv> | undefined): {
  configured: boolean;
  keyBytes: Uint8Array | null;
  error?: string;
} {
  const raw =
    (typeof env?.WORKSPACE_SECRETS_ENCRYPTION_KEY === 'string'
      ? env.WORKSPACE_SECRETS_ENCRYPTION_KEY.trim()
      : '') ||
    (typeof readProcessEnv()?.WORKSPACE_SECRETS_ENCRYPTION_KEY === 'string'
      ? readProcessEnv()!.WORKSPACE_SECRETS_ENCRYPTION_KEY!.trim()
      : '');

  if (!raw) {
    return {configured: false, keyBytes: null};
  }
  try {
    const decoded = base64ToBytes(raw);
    if (decoded.length !== 32) {
      return {
        configured: false,
        keyBytes: null,
        error: `WORKSPACE_SECRETS_ENCRYPTION_KEY must decode to exactly 32 bytes (got ${decoded.length}).`,
      };
    }
    return {configured: true, keyBytes: decoded};
  } catch {
    return {
      configured: false,
      keyBytes: null,
      error: 'WORKSPACE_SECRETS_ENCRYPTION_KEY is not valid base64.',
    };
  }
}

export function requireMasterEncryptionKey(env: Partial<WorkerEnv> | undefined): Uint8Array {
  const check = inspectMasterEncryptionKey(env);
  if (!check.configured || !check.keyBytes) {
    throw new WorkspaceSecretsConfigError(
      check.error ||
        'Workspace secret encryption is not configured on the server. Configure WORKSPACE_SECRETS_ENCRYPTION_KEY (32-byte base64) to store encrypted API keys.',
    );
  }
  return check.keyBytes;
}

export function maskSecretPreview(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length >= 8) {
    return `••••${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 4) {
    return `••••${trimmed.slice(-2)}`;
  }
  return '••••';
}

function isDisallowedIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map((n) => Number.parseInt(n, 10));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true; // unspecified, RFC1918, loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 169 && b === 254) return true; // link-local / metadata 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return true; // RFC1918 192.168.0.0/16
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isDisallowedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host.includes(':')) return false;
  if (host === '::' || host === '::1') return true;
  if (host.startsWith('fc') || host.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab][0-9a-f]:/i.test(host) || host.startsWith('fe80:')) return true; // link-local fe80::/10
  if (host.startsWith('::ffff:')) {
    const mapped = host.slice(7);
    if (isDisallowedIpv4(mapped) || /^[0-9a-f]{1,4}:[0-9a-f]{1,4}$/i.test(mapped)) {
      return true;
    }
  }
  return false;
}

export function validateSearxngUrl(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new WorkspaceSecretsValidationError('SearXNG URL must be a non-empty HTTPS URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new WorkspaceSecretsValidationError('SearXNG URL is not a valid URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new WorkspaceSecretsValidationError('SearXNG URL must use https://.');
  }
  if (parsed.username || parsed.password) {
    throw new WorkspaceSecretsValidationError('SearXNG URL must not embed credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new WorkspaceSecretsValidationError('SearXNG URL must include a hostname.');
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    /^(?:\d+|0x[0-9a-f]+)$/i.test(host) ||
    isDisallowedIpv4(host) ||
    isDisallowedIpv6(host)
  ) {
    throw new WorkspaceSecretsValidationError(
      'SearXNG URL cannot point to loopback, private network, or link-local addresses.',
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function validateProviderSecretValue(provider: WorkspaceProviderId, rawValue: unknown): string {
  const def = getProviderDefinition(provider);
  if (typeof rawValue !== 'string') {
    throw new WorkspaceSecretsValidationError(`${def.label} value must be a string.`);
  }
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new WorkspaceSecretsValidationError(`${def.label} value cannot be empty.`);
  }
  if (trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) {
    throw new WorkspaceSecretsValidationError(`${def.label} value contains invalid characters or exceeds maximum length.`);
  }
  if (KNOWN_PLACEHOLDER_SECRETS.has(trimmed)) {
    throw new WorkspaceSecretsValidationError(`${def.label} value appears to be a placeholder rather than a real credential.`);
  }
  if (def.inputKind === 'url') {
    return validateSearxngUrl(trimmed);
  }
  if (trimmed.length < 8) {
    throw new WorkspaceSecretsValidationError(`${def.label} API key appears too short (minimum 8 characters).`);
  }
  return trimmed;
}

export async function encryptWorkspaceSecret(
  masterKeyBytes: Uint8Array,
  params: {
    workspaceId: string;
    provider: WorkspaceProviderId;
    plaintext: string;
    keyVersion?: number;
  },
): Promise<{encryptedValue: string; iv: string; keyVersion: number; lastFour: string}> {
  const keyVersion = params.keyVersion ?? WORKSPACE_SECRETS_KEY_VERSION;
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aad = toArrayBufferBytes(new TextEncoder().encode(`${params.workspaceId}|${params.provider}|${keyVersion}`));
  const plainBytes = toArrayBufferBytes(new TextEncoder().encode(params.plaintext));

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBufferBytes(masterKeyBytes),
    {name: 'AES-GCM'},
    false,
    ['encrypt'],
  );
  const cipherBuf = await crypto.subtle.encrypt(
    {name: 'AES-GCM', iv, additionalData: aad},
    cryptoKey,
    plainBytes,
  );

  return {
    encryptedValue: bytesToBase64(new Uint8Array(cipherBuf)),
    iv: bytesToBase64(iv),
    keyVersion,
    lastFour: maskSecretPreview(params.plaintext),
  };
}

export async function decryptWorkspaceSecret(
  masterKeyBytes: Uint8Array,
  params: {
    workspaceId: string;
    provider: WorkspaceProviderId;
    encryptedValue: string;
    iv: string;
    keyVersion?: number;
  },
): Promise<string> {
  const keyVersion = params.keyVersion ?? WORKSPACE_SECRETS_KEY_VERSION;
  const aad = toArrayBufferBytes(new TextEncoder().encode(`${params.workspaceId}|${params.provider}|${keyVersion}`));
  let ivBytes: Uint8Array<ArrayBuffer>;
  let cipherBytes: Uint8Array<ArrayBuffer>;
  try {
    ivBytes = base64ToBytes(params.iv);
    cipherBytes = base64ToBytes(params.encryptedValue);
    if (ivBytes.length !== 12) {
      throw new Error('Invalid IV length');
    }
  } catch {
    throw new WorkspaceSecretsDecryptionError('Stored encrypted credential has invalid encoding.');
  }

  try {
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      toArrayBufferBytes(masterKeyBytes),
      {name: 'AES-GCM'},
      false,
      ['decrypt'],
    );
    const plainBuf = await crypto.subtle.decrypt(
      {name: 'AES-GCM', iv: ivBytes, additionalData: aad},
      cryptoKey,
      cipherBytes,
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    throw new WorkspaceSecretsDecryptionError(
      'Unable to decrypt stored workspace credential. Verify WORKSPACE_SECRETS_ENCRYPTION_KEY matches the key used to encrypt it.',
    );
  }
}

interface StoredSecretRow {
  provider: string;
  encrypted_value: string;
  iv: string;
  key_version: number;
  last_four: string;
  last_tested_at: string | null;
  last_test_status: string | null;
  last_test_detail: string | null;
  updated_at: string;
}

export async function listWorkspaceProviderStatuses(
  env: WorkerEnv,
  db: D1Database,
  workspaceId: string,
): Promise<WorkspaceKeysListResponse> {
  const keyStatus = inspectMasterEncryptionKey(env);
  const rowsRes = await db
    .prepare(
      `SELECT provider, last_four, last_tested_at, last_test_status, last_test_detail, updated_at
       FROM workspace_provider_secrets WHERE workspace_id = ?`,
    )
    .bind(workspaceId)
    .all<Omit<StoredSecretRow, 'encrypted_value' | 'iv' | 'key_version'>>();

  const byProvider = new Map<string, Omit<StoredSecretRow, 'encrypted_value' | 'iv' | 'key_version'>>();
  for (const row of rowsRes.results || []) {
    if (PROVIDER_BY_ID.has(row.provider)) {
      byProvider.set(row.provider, row);
    }
  }

  const providers: WorkspaceProviderKeyStatus[] = PROVIDER_DEFINITIONS.map((def) => {
    const wsRow = byProvider.get(def.id);
    const envVal = resolveServerConfigValue(env, def.envVar);
    const hasEnvironmentSecret = Boolean(envVal.value);
    const hasWorkspaceSecret = Boolean(wsRow);
    const source: WorkspaceKeySource = hasWorkspaceSecret
      ? 'workspace'
      : hasEnvironmentSecret
        ? 'environment'
        : 'unset';

    return {
      provider: def.id,
      label: def.label,
      envVar: def.envVar,
      inputKind: def.inputKind,
      optional: def.optional,
      purpose: def.purpose,
      source,
      configured: hasWorkspaceSecret || hasEnvironmentSecret,
      hasWorkspaceSecret,
      hasEnvironmentSecret,
      maskedPreview: wsRow?.last_four || (hasEnvironmentSecret ? 'Environment configured' : null),
      updatedAt: wsRow?.updated_at || null,
      lastTestedAt: wsRow?.last_tested_at || null,
      lastTestStatus: (wsRow?.last_test_status as WorkspaceKeyTestStatus | null) || null,
      lastTestDetail: wsRow?.last_test_detail || null,
    };
  });

  return {
    encryptionConfigured: keyStatus.configured,
    encryptionSetupHint: keyStatus.error || ENCRYPTION_SETUP_HINT,
    keylessSourcesActive: [...KEYLESS_BUILT_IN_SOURCES],
    providers,
  };
}

export async function upsertWorkspaceProviderSecret(
  env: WorkerEnv,
  db: D1Database,
  workspaceId: string,
  providerInput: string,
  rawValue: unknown,
): Promise<WorkspaceProviderKeyStatus> {
  const def = getProviderDefinition(providerInput);
  const validated = validateProviderSecretValue(def.id, rawValue);
  const masterKeyBytes = requireMasterEncryptionKey(env);
  const sealed = await encryptWorkspaceSecret(masterKeyBytes, {
    workspaceId,
    provider: def.id,
    plaintext: validated,
  });

  const now = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO workspace_provider_secrets (
         id, workspace_id, provider, encrypted_value, iv, key_version,
         last_four, last_tested_at, last_test_status, last_test_detail,
         created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?)
       ON CONFLICT(workspace_id, provider) DO UPDATE SET
         encrypted_value = excluded.encrypted_value,
         iv = excluded.iv,
         key_version = excluded.key_version,
         last_four = excluded.last_four,
         last_tested_at = NULL,
         last_test_status = NULL,
         last_test_detail = NULL,
         updated_at = excluded.updated_at`,
    )
    .bind(
      crypto.randomUUID(),
      workspaceId,
      def.id,
      sealed.encryptedValue,
      sealed.iv,
      sealed.keyVersion,
      sealed.lastFour,
      now,
      now,
    )
    .run();

  const list = await listWorkspaceProviderStatuses(env, db, workspaceId);
  const updated = list.providers.find((p) => p.provider === def.id);
  if (!updated) {
    throw new Error('Failed to load updated provider status.');
  }
  return updated;
}

export async function deleteWorkspaceProviderSecret(
  env: WorkerEnv,
  db: D1Database,
  workspaceId: string,
  providerInput: string,
): Promise<{deleted: boolean; provider: WorkspaceProviderId}> {
  const def = getProviderDefinition(providerInput);
  await db
    .prepare(`DELETE FROM workspace_provider_secrets WHERE workspace_id = ? AND provider = ?`)
    .bind(workspaceId, def.id)
    .run();
  return {deleted: true, provider: def.id};
}

export interface ResolvedWorkspaceEnvironment {
  env: WorkerEnv;
  sourceByProvider: Record<WorkspaceProviderId, WorkspaceKeySource>;
}

/**
 * Builds a fresh, isolated per-request WorkerEnv clone combining optional per-workspace
 * encrypted secrets (highest priority) with Worker bindings / process.env fallbacks.
 * Never mutates the shared base WorkerEnv or caches decrypted secrets across workspaces.
 */
export async function resolveEnvForWorkspace(
  baseEnv: WorkerEnv,
  db: D1Database,
  workspaceId: string | null | undefined,
): Promise<ResolvedWorkspaceEnvironment> {
  const clonedEnv: WorkerEnv = {...baseEnv};
  const sourceByProvider = Object.fromEntries(
    PROVIDER_DEFINITIONS.map((def) => [
      def.id,
      resolveServerConfigValue(baseEnv, def.envVar).value ? 'environment' : 'unset',
    ]),
  ) as Record<WorkspaceProviderId, WorkspaceKeySource>;

  if (!workspaceId) {
    return {env: clonedEnv, sourceByProvider};
  }

  const rowsRes = await db
    .prepare(
      `SELECT provider, encrypted_value, iv, key_version
       FROM workspace_provider_secrets WHERE workspace_id = ?`,
    )
    .bind(workspaceId)
    .all<Pick<StoredSecretRow, 'provider' | 'encrypted_value' | 'iv' | 'key_version'>>();

  const rows = (rowsRes.results || []).filter((r) => PROVIDER_BY_ID.has(r.provider));
  if (rows.length === 0) {
    return {env: clonedEnv, sourceByProvider};
  }

  // Fail closed when stored encrypted rows exist but master encryption key is absent/invalid.
  const masterKeyBytes = requireMasterEncryptionKey(baseEnv);

  for (const row of rows) {
    const def = PROVIDER_BY_ID.get(row.provider);
    if (!def) continue;
    const decrypted = await decryptWorkspaceSecret(masterKeyBytes, {
      workspaceId,
      provider: def.id,
      encryptedValue: row.encrypted_value,
      iv: row.iv,
      keyVersion: row.key_version,
    });
    if (decrypted.trim()) {
      clonedEnv[def.envVar] = decrypted.trim();
      sourceByProvider[def.id] = 'workspace';
    }
  }

  return {env: clonedEnv, sourceByProvider};
}

function mapHttpStatusToTestStatus(status: number): WorkspaceKeyTestStatus {
  if (status === 401 || status === 403) return 'invalid_or_unauthorized';
  if (status === 429) return 'rate_limited';
  if (status >= 500 || status >= 400) return 'unavailable';
  return 'valid';
}

export async function testWorkspaceProviderConnection(
  baseEnv: WorkerEnv,
  db: D1Database,
  workspaceId: string,
  providerInput: string,
  overrideRawValue?: unknown,
): Promise<WorkspaceKeyTestResponse> {
  const def = getProviderDefinition(providerInput);
  const testedAt = new Date().toISOString();
  const hasOverride = typeof overrideRawValue === 'string' && overrideRawValue.trim().length > 0;

  const resolved = await resolveEnvForWorkspace(baseEnv, db, workspaceId);
  const effectiveEnv: WorkerEnv = {...resolved.env};
  let source: WorkspaceKeySource = resolved.sourceByProvider[def.id];

  if (hasOverride) {
    const validatedOverride = validateProviderSecretValue(def.id, overrideRawValue);
    effectiveEnv[def.envVar] = validatedOverride;
    source = 'workspace';
  }

  const runtimeCfg = resolveRuntimeConfig(effectiveEnv);
  const secretValue =
    def.id === 'nvidia_nim'
      ? runtimeCfg.nim.apiKey
      : def.id === 'serper'
        ? runtimeCfg.serper.apiKey
        : def.id === 'tavily'
          ? runtimeCfg.tavily.apiKey
          : def.id === 'brave_search'
            ? runtimeCfg.braveSearch.apiKey
            : def.id === 'searxng'
              ? runtimeCfg.searxng.baseUrl
              : def.id === 'tmdb'
                ? runtimeCfg.tmdb.apiKey
                : runtimeCfg.youtube.apiKey;

  if (!secretValue) {
    return {
      provider: def.id,
      status: 'unconfigured',
      ok: false,
      detail: `${def.label} is not configured. Keyless open sources remain active.`,
      testedAt,
      source: 'unset',
    };
  }

  if (def.id === 'searxng') {
    validateSearxngUrl(secretValue);
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8500);
  let status: WorkspaceKeyTestStatus = 'unavailable';
  let httpStatus: number | undefined;
  let detail = '';

  try {
    let resp: Response;
    if (def.id === 'nvidia_nim') {
      const baseUrl = (runtimeCfg.nim.baseUrl || DEFAULT_NIM_BASE_URL).replace(/\/+$/, '');
      const model = runtimeCfg.nim.model || DEFAULT_NIM_MODEL;
      const isNemotronReasoning = model.includes('nemotron') && model.includes('reasoning');
      const body: Record<string, unknown> = {
        model,
        messages: [{role: 'user', content: 'Return JSON: {"ok":true}'}],
        max_tokens: 16,
        temperature: 0,
        stream: false,
      };
      if (isNemotronReasoning) {
        body.chat_template_kwargs = {enable_thinking: false};
      }
      resp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${secretValue}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } else if (def.id === 'serper') {
      resp = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-KEY': secretValue,
        },
        body: JSON.stringify({q: 'Dark television series', num: 1}),
        signal: controller.signal,
      });
    } else if (def.id === 'tavily') {
      resp = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          api_key: secretValue,
          query: 'Dark television series',
          max_results: 1,
        }),
        signal: controller.signal,
      });
    } else if (def.id === 'brave_search') {
      resp = await fetch(
        `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent('Dark television series')}&count=1`,
        {
          headers: {
            Accept: 'application/json',
            'X-Subscription-Token': secretValue,
          },
          signal: controller.signal,
        },
      );
    } else if (def.id === 'searxng') {
      resp = await fetch(
        `${secretValue}/search?q=${encodeURIComponent('Dark television series')}&format=json`,
        {
          headers: {Accept: 'application/json'},
          redirect: 'manual',
          signal: controller.signal,
        },
      );
      if (resp.status >= 300 && resp.status < 400) {
        return {
          provider: def.id,
          status: 'unavailable',
          ok: false,
          httpStatus: resp.status,
          latencyMs: Date.now() - started,
          detail: 'SearXNG returned an HTTP redirect; redirects are blocked for safety.',
          testedAt,
          source,
        };
      }
    } else if (def.id === 'tmdb') {
      resp = await fetch(
        `https://api.themoviedb.org/3/configuration?api_key=${encodeURIComponent(secretValue)}`,
        {signal: controller.signal},
      );
    } else {
      resp = await fetch(
        `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=1&q=${encodeURIComponent('animated short film')}&key=${encodeURIComponent(secretValue)}`,
        {signal: controller.signal},
      );
    }

    const latencyMs = Date.now() - started;
    httpStatus = resp.status;
    status = mapHttpStatusToTestStatus(resp.status);

    if (status === 'valid') {
      detail = `${def.label} responded successfully (${latencyMs}ms).`;
    } else if (status === 'invalid_or_unauthorized') {
      detail = `${def.label} rejected credentials (HTTP ${resp.status}).`;
    } else if (status === 'rate_limited') {
      detail = `${def.label} rate limit reached (HTTP 429).`;
    } else {
      detail = `${def.label} returned HTTP ${resp.status}.`;
    }

    detail = sanitizeDiagnosticDetail(detail, effectiveEnv);

    if (!hasOverride && resolved.sourceByProvider[def.id] === 'workspace') {
      await db
        .prepare(
          `UPDATE workspace_provider_secrets
           SET last_tested_at = ?, last_test_status = ?, last_test_detail = ?
           WHERE workspace_id = ? AND provider = ?`,
        )
        .bind(testedAt, status, detail, workspaceId, def.id)
        .run();
    }

    return {
      provider: def.id,
      status,
      ok: status === 'valid',
      httpStatus,
      latencyMs,
      detail,
      testedAt,
      source,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    const isTimeout = err instanceof Error && err.name === 'AbortError';
    status = isTimeout ? 'timeout' : 'unavailable';
    detail = sanitizeDiagnosticDetail(
      isTimeout
        ? `${def.label} connection check timed out.`
        : `${def.label} endpoint is unreachable from the server runtime.`,
      effectiveEnv,
    );

    if (!hasOverride && resolved.sourceByProvider[def.id] === 'workspace') {
      await db
        .prepare(
          `UPDATE workspace_provider_secrets
           SET last_tested_at = ?, last_test_status = ?, last_test_detail = ?
           WHERE workspace_id = ? AND provider = ?`,
        )
        .bind(testedAt, status, detail, workspaceId, def.id)
        .run();
    }

    return {
      provider: def.id,
      status,
      ok: false,
      latencyMs,
      detail,
      testedAt,
      source,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifies same-origin or custom-header presence for state-changing API key routes
 * to defend against cross-site request forgery when authenticating via cookies.
 */
export function verifyApiKeyMutationOrigin(request: Request): boolean {
  if (request.headers.get('X-Requested-With') === 'fetch') {
    return true;
  }
  if (request.headers.get('X-Reelmark-Credential')) {
    return true;
  }
  const expectedHost =
    request.headers.get('X-Forwarded-Host') ||
    request.headers.get('Host') ||
    (() => {
      try {
        return new URL(request.url).host;
      } catch {
        return '';
      }
    })();

  const originHeader = request.headers.get('Origin') || request.headers.get('Referer');
  if (!originHeader || !expectedHost) {
    return false;
  }
  try {
    return new URL(originHeader).host.toLowerCase() === expectedHost.toLowerCase();
  } catch {
    return false;
  }
}

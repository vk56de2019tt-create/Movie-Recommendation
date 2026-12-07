import {Hono} from 'hono';
import {DEFAULT_CATEGORIES} from '../shared/categories';
import type {DiscoveryFilters, DiscoveryMode, TemporaryOverrides, WorkspaceSessionInfo} from '../shared/types';
import {createAuth, isAuthConfigured} from './auth';
import {
  buildWorkspaceCookie,
  checkRateLimit,
  createGuestWorkspace,
  ensureSchema,
  extractCredentialFromRequest,
  verifyWorkspaceCredential,
} from './db';
import {
  cancelDeepResearch,
  getResearchSessionView,
  pauseDeepResearch,
  resumeDeepResearch,
  startDeepResearch,
  stepDeepResearch,
} from './discovery/deepResearch';
import {executeDiscoveryMode} from './discovery/modes';
import {probeProviderConnectivity, resolveRuntimeConfig} from './config';
import type {WorkerEnv} from './env';
import {createLibraryRouter, type AppVariables} from './libraryRoutes';
import {
  deleteWorkspaceProviderSecret,
  listWorkspaceProviderStatuses,
  resolveEnvForWorkspace,
  testWorkspaceProviderConnection,
  upsertWorkspaceProviderSecret,
  verifyApiKeyMutationOrigin,
  WorkspaceSecretsConfigError,
  WorkspaceSecretsDecryptionError,
  WorkspaceSecretsValidationError,
} from './workspaceSecrets';
import type {WorkspaceKeySource, WorkspaceProviderId} from '../shared/types';

const app = new Hono<{Bindings: WorkerEnv; Variables: AppVariables}>();

// Ensure D1 tables and default categories exist on cold isolate start
app.use('/api/*', async (c, next) => {
  await ensureSchema(c.env.DB);
  await next();
});

// Stage 2 Optional Better Auth endpoints (/api/auth/*)
app.all('/api/auth/*', async (c) => {
  const auth = createAuth(c.env, c.req.url);
  if (!auth) {
    return c.json(
      {
        error: 'Optional cross-device accounts require BETTER_AUTH_SECRET in Worker secrets.',
        authEnabled: false,
      },
      503,
    );
  }
  return auth.handler(c.req.raw);
});

function buildCapabilities(
  env: WorkerEnv,
  sourceByProvider?: Record<WorkspaceProviderId, WorkspaceKeySource>,
) {
  const cfg = resolveRuntimeConfig(env);
  return {
    authEnabled: isAuthConfigured(env),
    nimConfigured: cfg.nim.configured,
    nimModel: cfg.nim.configured ? cfg.nim.model : 'Not configured (using deterministic metadata ranking)',
    nimConfigSource:
      sourceByProvider?.nvidia_nim === 'workspace' ? ('workspace' as const) : cfg.nim.source,
    serperConfigSource:
      sourceByProvider?.serper === 'workspace' ? ('workspace' as const) : cfg.serper.source,
    optionalSources: {
      tmdb: cfg.tmdb.configured,
      youtube: cfg.youtube.configured,
      braveSearch: cfg.braveSearch.configured,
      tavily: cfg.tavily.configured,
      serper: cfg.serper.configured,
      searxng: cfg.searxng.configured,
    },
  };
}

function handleWorkspaceSecretsError(
  c: {json: (d: unknown, s?: number) => Response},
  err: unknown,
): Response | null {
  if (err instanceof WorkspaceSecretsValidationError) {
    return c.json({error: err.message}, 400);
  }
  if (err instanceof WorkspaceSecretsConfigError) {
    return c.json({error: err.message, encryptionConfigured: false}, 503);
  }
  if (err instanceof WorkspaceSecretsDecryptionError) {
    return c.json({error: err.message}, 500);
  }
  return null;
}

// Initialize or verify cryptographically secured guest workspace
app.post('/api/workspace/init', async (c) => {
  const existingCred = extractCredentialFromRequest(c.req.raw);
  const verified = await verifyWorkspaceCredential(c.env.DB, existingCred);

  let effectiveEnv = c.env;
  let sourceByProvider: Record<WorkspaceProviderId, WorkspaceKeySource> | undefined;
  if (verified) {
    try {
      const resolved = await resolveEnvForWorkspace(c.env, c.env.DB, verified.workspaceId);
      effectiveEnv = resolved.env;
      sourceByProvider = resolved.sourceByProvider;
    } catch {
      // Allow workspace shell to initialize even if master encryption key needs attention
    }
  }
  const caps = buildCapabilities(effectiveEnv, sourceByProvider);

  let userInfo: WorkspaceSessionInfo['user'] = null;
  const auth = createAuth(c.env, c.req.url);
  if (auth) {
    try {
      const sess = await auth.api.getSession({headers: c.req.raw.headers});
      if (sess?.user) {
        userInfo = {id: sess.user.id, name: sess.user.name, email: sess.user.email};
      }
    } catch {
      // ignore invalid auth session
    }
  }

  if (verified) {
    return c.json<WorkspaceSessionInfo>({
      workspaceId: verified.workspaceId,
      label: verified.label,
      recoveryKey: existingCred || undefined,
      user: userInfo,
      ...caps,
    });
  }

  const {workspace, credential} = await createGuestWorkspace(c.env.DB);
  c.header('Set-Cookie', buildWorkspaceCookie(c.req.url, credential));

  return c.json<WorkspaceSessionInfo>({
    workspaceId: workspace.workspaceId,
    label: workspace.label,
    recoveryKey: credential,
    user: userInfo,
    ...caps,
  });
});

app.post('/api/workspace/recover', async (c) => {
  const body = await c.req.json<{recoveryKey?: string}>();
  const key = (body.recoveryKey || '').trim();
  const verified = await verifyWorkspaceCredential(c.env.DB, key);
  if (!verified) {
    return c.json({error: 'Invalid or unrecognized workspace recovery key.'}, 401);
  }
  let effectiveEnv = c.env;
  let sourceByProvider: Record<WorkspaceProviderId, WorkspaceKeySource> | undefined;
  try {
    const resolved = await resolveEnvForWorkspace(c.env, c.env.DB, verified.workspaceId);
    effectiveEnv = resolved.env;
    sourceByProvider = resolved.sourceByProvider;
  } catch {
    // Allow recovery even if WORKSPACE_SECRETS_ENCRYPTION_KEY is temporarily unset
  }
  c.header('Set-Cookie', buildWorkspaceCookie(c.req.url, key));
  return c.json<WorkspaceSessionInfo>({
    workspaceId: verified.workspaceId,
    label: verified.label,
    recoveryKey: key,
    user: null,
    ...buildCapabilities(effectiveEnv, sourceByProvider),
  });
});

// Middleware enforcing cryptographic workspace verification for all workspace-scoped routes
const requireVerifiedWorkspace = async (
  c: {
    req: {raw: Request};
    env: WorkerEnv;
    set: (k: keyof AppVariables, v: AppVariables[keyof AppVariables]) => void;
    json: (d: unknown, s?: number) => Response;
  },
  next: () => Promise<void>,
) => {
  const cred = extractCredentialFromRequest(c.req.raw);
  const verified = await verifyWorkspaceCredential(c.env.DB, cred);
  if (!verified) {
    return c.json({error: 'Valid workspace credential required.'}, 401);
  }
  c.set('workspaceId', verified.workspaceId);
  c.set('userId', verified.userId);
  await next();
};

// Public extensible category registry
app.get('/api/categories', async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT slug, label, description, media_family, is_custom, sort_order, enabled
     FROM category_definitions WHERE enabled = 1 ORDER BY sort_order ASC`,
  ).all<{
    slug: string;
    label: string;
    description: string;
    media_family: 'watchable' | 'playable';
    is_custom: number;
    sort_order: number;
    enabled: number;
  }>();

  const categories =
    rows.results && rows.results.length > 0
      ? rows.results.map((r) => ({
          slug: r.slug,
          label: r.label,
          description: r.description,
          mediaFamily: r.media_family,
          isCustom: Boolean(r.is_custom),
          sortOrder: r.sort_order,
          enabled: Boolean(r.enabled),
        }))
      : DEFAULT_CATEGORIES;

  return c.json({categories});
});

// Stage 2 Account link/sync: links verified guest workspace to signed-in Better Auth user
app.post('/api/account/sync-workspace', requireVerifiedWorkspace, async (c) => {
  const auth = createAuth(c.env, c.req.url);
  if (!auth) {
    return c.json({error: 'Optional account sync is not configured yet.'}, 503);
  }
  const sess = await auth.api.getSession({headers: c.req.raw.headers});
  if (!sess?.user) {
    return c.json({error: 'Sign in required to sync workspace.'}, 401);
  }

  const workspaceId = c.get('workspaceId');
  // Check if user already has a primary synced workspace
  const existingUserWs = await c.env.DB.prepare(
    `SELECT id FROM workspaces WHERE user_id = ? AND id != ? LIMIT 1`,
  )
    .bind(sess.user.id, workspaceId)
    .first<{id: string}>();

  await c.env.DB.prepare(`UPDATE workspaces SET user_id = ? WHERE id = ?`).bind(sess.user.id, workspaceId).run();

  return c.json({
    ok: true,
    syncedWorkspaceId: workspaceId,
    existingSyncedWorkspaceId: existingUserWs?.id || null,
    user: {id: sess.user.id, name: sess.user.name, email: sess.user.email},
  });
});

// Discovery modes (Quick Picks, Surprise Me, Similar To, Mood Finder, Hidden Gems, Explore)
const handleDiscover = async (c: {
  req: {json: <T>() => Promise<T>; header: (n: string) => string | undefined};
  env: WorkerEnv;
  get: (k: 'workspaceId') => string;
  json: (d: unknown, s?: number) => Response;
}) => {
  const workspaceId = c.get('workspaceId');
  const ip = c.req.header('cf-connecting-ip') || workspaceId;
  const rl = await checkRateLimit(c.env, `disc:${ip}`, 25, 60);
  if (!rl.allowed) {
    return c.json({error: 'Discovery rate limit reached. Please wait a moment and try again.'}, 429);
  }

  let effectiveEnv: WorkerEnv;
  try {
    const resolved = await resolveEnvForWorkspace(c.env, c.env.DB, workspaceId);
    effectiveEnv = resolved.env;
  } catch (err) {
    const handled = handleWorkspaceSecretsError(c, err);
    if (handled) return handled;
    throw err;
  }

  const body = await c.req.json<{
    mode?: Exclude<DiscoveryMode, 'deep_research'>;
    query?: string;
    filters?: DiscoveryFilters;
    overrides?: TemporaryOverrides;
    explorePreset?: string;
  }>();

  const mode = body.mode || 'quick_picks';
  const filters: DiscoveryFilters = body.filters || {category: 'everything'};
  const result = await executeDiscoveryMode(effectiveEnv, workspaceId, {
    mode,
    query: body.query || '',
    filters,
    overrides: body.overrides,
    explorePreset: body.explorePreset,
  });

  return c.json(result);
};

app.post('/api/discover', requireVerifiedWorkspace, handleDiscover);
app.post('/api/recommend', requireVerifiedWorkspace, handleDiscover);

// Deep Research resumable & cancellable endpoints
app.post('/api/research/start', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  const ip = c.req.header('cf-connecting-ip') || workspaceId;
  const rl = await checkRateLimit(c.env, `res:${ip}`, 15, 60);
  if (!rl.allowed) {
    return c.json({error: 'Research rate limit reached. Please wait briefly.'}, 429);
  }
  const body = await c.req.json<{
    query: string;
    filters?: DiscoveryFilters;
    overrides?: TemporaryOverrides;
  }>();
  if (!body.query || !body.query.trim()) {
    return c.json({error: 'Please describe what you want to investigate.'}, 400);
  }
  let effectiveEnv: WorkerEnv;
  try {
    effectiveEnv = (await resolveEnvForWorkspace(c.env, c.env.DB, workspaceId)).env;
  } catch (err) {
    const handled = handleWorkspaceSecretsError(c, err);
    if (handled) return handled;
    throw err;
  }
  const sessionView = await startDeepResearch(effectiveEnv, workspaceId, {
    query: body.query,
    filters: body.filters || {category: 'everything'},
    overrides: body.overrides,
  });
  return c.json(sessionView);
});

app.post('/api/research', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  const body = await c.req.json<{query: string; filters?: DiscoveryFilters; overrides?: TemporaryOverrides}>();
  if (!body.query || !body.query.trim()) {
    return c.json({error: 'Query is required.'}, 400);
  }
  let effectiveEnv: WorkerEnv;
  try {
    effectiveEnv = (await resolveEnvForWorkspace(c.env, c.env.DB, workspaceId)).env;
  } catch (err) {
    const handled = handleWorkspaceSecretsError(c, err);
    if (handled) return handled;
    throw err;
  }
  const sessionView = await startDeepResearch(effectiveEnv, workspaceId, {
    query: body.query,
    filters: body.filters || {category: 'everything'},
    overrides: body.overrides,
  });
  return c.json(sessionView);
});

app.get('/api/research/:id', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  const session = await getResearchSessionView(c.env, workspaceId, c.req.param('id'));
  if (!session) {
    return c.json({error: 'Research session not found.'}, 404);
  }
  return c.json(session);
});

app.post('/api/research/:id/step', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  let effectiveEnv: WorkerEnv;
  try {
    effectiveEnv = (await resolveEnvForWorkspace(c.env, c.env.DB, workspaceId)).env;
  } catch (err) {
    const handled = handleWorkspaceSecretsError(c, err);
    if (handled) return handled;
    throw err;
  }
  const session = await stepDeepResearch(effectiveEnv, workspaceId, c.req.param('id'));
  if (!session) {
    return c.json({error: 'Research session not found.'}, 404);
  }
  return c.json(session);
});

app.post('/api/research/:id/pause', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  const session = await pauseDeepResearch(c.env, workspaceId, c.req.param('id'));
  if (!session) {
    return c.json({error: 'Research session not found.'}, 404);
  }
  return c.json(session);
});

app.post('/api/research/:id/resume', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  const session = await resumeDeepResearch(c.env, workspaceId, c.req.param('id'));
  if (!session) {
    return c.json({error: 'Research session not found.'}, 404);
  }
  return c.json(session);
});

app.post('/api/research/:id/cancel', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  const session = await cancelDeepResearch(c.env, workspaceId, c.req.param('id'));
  if (!session) {
    return c.json({error: 'Research session not found.'}, 404);
  }
  return c.json(session);
});

// Encrypted Per-Workspace Optional API Key Management
app.use('/api/keys/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});
app.use('/api/keys', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

app.get('/api/keys', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  c.header('Cache-Control', 'no-store');
  const data = await listWorkspaceProviderStatuses(c.env, c.env.DB, workspaceId);
  return c.json(data);
});

app.put('/api/keys/:provider', requireVerifiedWorkspace, async (c) => {
  c.header('Cache-Control', 'no-store');
  if (!verifyApiKeyMutationOrigin(c.req.raw)) {
    return c.json({error: 'Origin verification failed for API key mutation.'}, 403);
  }
  const workspaceId = c.get('workspaceId');
  const rl = await checkRateLimit(c.env, `keys_mut:${workspaceId}`, 20, 60);
  if (!rl.allowed) {
    return c.json({error: 'Too many API key updates. Please wait briefly.'}, 429);
  }

  let body: {value?: string};
  try {
    body = await c.req.json<{value?: string}>();
  } catch {
    return c.json({error: 'Invalid JSON request body.'}, 400);
  }

  try {
    const updated = await upsertWorkspaceProviderSecret(
      c.env,
      c.env.DB,
      workspaceId,
      c.req.param('provider'),
      body.value,
    );
    return c.json({provider: updated});
  } catch (err) {
    const handled = handleWorkspaceSecretsError(c, err);
    if (handled) return handled;
    throw err;
  }
});

app.delete('/api/keys/:provider', requireVerifiedWorkspace, async (c) => {
  c.header('Cache-Control', 'no-store');
  if (!verifyApiKeyMutationOrigin(c.req.raw)) {
    return c.json({error: 'Origin verification failed for API key mutation.'}, 403);
  }
  const workspaceId = c.get('workspaceId');
  const rl = await checkRateLimit(c.env, `keys_mut:${workspaceId}`, 20, 60);
  if (!rl.allowed) {
    return c.json({error: 'Too many API key updates. Please wait briefly.'}, 429);
  }

  try {
    const res = await deleteWorkspaceProviderSecret(
      c.env,
      c.env.DB,
      workspaceId,
      c.req.param('provider'),
    );
    return c.json({ok: res.deleted, provider: res.provider});
  } catch (err) {
    const handled = handleWorkspaceSecretsError(c, err);
    if (handled) return handled;
    throw err;
  }
});

app.post('/api/keys/:provider/test', requireVerifiedWorkspace, async (c) => {
  c.header('Cache-Control', 'no-store');
  if (!verifyApiKeyMutationOrigin(c.req.raw)) {
    return c.json({error: 'Origin verification failed for API key probe.'}, 403);
  }
  const workspaceId = c.get('workspaceId');
  const rl = await checkRateLimit(c.env, `keys_test:${workspaceId}`, 10, 60);
  if (!rl.allowed) {
    return c.json({error: 'Provider test rate limit reached. Please wait briefly.'}, 429);
  }

  let body: {value?: string} = {};
  try {
    const rawText = await c.req.text();
    if (rawText.trim()) {
      body = JSON.parse(rawText) as {value?: string};
    }
  } catch {
    return c.json({error: 'Invalid JSON request body.'}, 400);
  }

  try {
    const result = await testWorkspaceProviderConnection(
      c.env,
      c.env.DB,
      workspaceId,
      c.req.param('provider'),
      body.value,
    );
    return c.json(result);
  } catch (err) {
    const handled = handleWorkspaceSecretsError(c, err);
    if (handled) return handled;
    throw err;
  }
});

// Personal Library, Collections, Taste Profile & Exclusions
const libraryRouter = createLibraryRouter();
app.use('/api/library/*', requireVerifiedWorkspace);
app.use('/api/library', requireVerifiedWorkspace);
app.use('/api/collections/*', requireVerifiedWorkspace);
app.use('/api/collections', requireVerifiedWorkspace);
app.use('/api/taste/*', requireVerifiedWorkspace);
app.use('/api/taste', requireVerifiedWorkspace);
app.route('/api', libraryRouter);

// Explicit on-demand provider connectivity verification (never leaks secrets)
app.post('/api/diagnostics/check', requireVerifiedWorkspace, async (c) => {
  const workspaceId = c.get('workspaceId');
  const rl = await checkRateLimit(c.env, `diag:${workspaceId}`, 10, 60);
  if (!rl.allowed) {
    return c.json({error: 'Diagnostics rate limit reached. Wait briefly before retrying.'}, 429);
  }
  let resolved: Awaited<ReturnType<typeof resolveEnvForWorkspace>>;
  try {
    resolved = await resolveEnvForWorkspace(c.env, c.env.DB, workspaceId);
  } catch (err) {
    const handled = handleWorkspaceSecretsError(c, err);
    if (handled) return handled;
    throw err;
  }
  const report = await probeProviderConnectivity(resolved.env);
  if (resolved.sourceByProvider.nvidia_nim === 'workspace') {
    report.nim.configSource = 'workspace' as typeof report.nim.configSource;
  }
  if (resolved.sourceByProvider.serper === 'workspace') {
    report.serper.configSource = 'workspace' as typeof report.serper.configSource;
  }
  return c.json(report);
});

// Health check
app.get('/api/health', (c) => {
  return c.json({status: 'ok', runtime: 'cloudflare-workers'});
});

// Fallback to Cloudflare Static Assets for SPA routes
app.all('*', async (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.notFound();
});

export default app;

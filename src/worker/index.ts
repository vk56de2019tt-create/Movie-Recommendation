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

function buildCapabilities(env: WorkerEnv) {
  const cfg = resolveRuntimeConfig(env);
  return {
    authEnabled: isAuthConfigured(env),
    nimConfigured: cfg.nim.configured,
    nimModel: cfg.nim.configured ? cfg.nim.model : 'Not configured (using deterministic metadata ranking)',
    nimConfigSource: cfg.nim.source,
    serperConfigSource: cfg.serper.source,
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

// Initialize or verify cryptographically secured guest workspace
app.post('/api/workspace/init', async (c) => {
  const existingCred = extractCredentialFromRequest(c.req.raw);
  const verified = await verifyWorkspaceCredential(c.env.DB, existingCred);
  const caps = buildCapabilities(c.env);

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
  c.header('Set-Cookie', buildWorkspaceCookie(c.req.url, key));
  return c.json<WorkspaceSessionInfo>({
    workspaceId: verified.workspaceId,
    label: verified.label,
    recoveryKey: key,
    user: null,
    ...buildCapabilities(c.env),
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

  const body = await c.req.json<{
    mode?: Exclude<DiscoveryMode, 'deep_research'>;
    query?: string;
    filters?: DiscoveryFilters;
    overrides?: TemporaryOverrides;
    explorePreset?: string;
  }>();

  const mode = body.mode || 'quick_picks';
  const filters: DiscoveryFilters = body.filters || {category: 'everything'};
  const result = await executeDiscoveryMode(c.env, workspaceId, {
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
  const sessionView = await startDeepResearch(c.env, workspaceId, {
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
  const sessionView = await startDeepResearch(c.env, workspaceId, {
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
  const session = await stepDeepResearch(c.env, workspaceId, c.req.param('id'));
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
  const report = await probeProviderConnectivity(c.env);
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

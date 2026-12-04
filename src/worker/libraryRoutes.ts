import type {D1Database} from '@cloudflare/workers-types';
import {Hono} from 'hono';
import type {
  CustomCollection,
  DiscoveryRunSummary,
  ExclusionRule,
  LibraryItem,
  TasteSignal,
} from '../shared/types';
import type {WorkerEnv} from './env';
import {sanitizeHttpUrl} from './sources/types';

export interface AppVariables {
  workspaceId: string;
  userId: string | null;
}

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function applyTasteLearningFromItem(
  db: D1Database,
  workspaceId: string,
  itemKey: string,
  metadata: {genres?: string[]; moods?: string[]; category?: string; creators?: string | null; year?: number | null},
  sentiment: 'like' | 'dislike' | null,
  isFavorite: boolean,
  rating: number | null,
): Promise<void> {
  const now = new Date().toISOString();
  // Determine delta based on user feedback
  let delta = 0;
  if (sentiment === 'like' || isFavorite || (rating !== null && rating >= 4)) {
    delta = isFavorite || rating === 5 ? 1.5 : 1.0;
  } else if (sentiment === 'dislike' || (rating !== null && rating <= 2)) {
    delta = -1.2;
  }
  if (delta === 0) {
    return;
  }

  const candidates: Array<{dimension: TasteSignal['dimension']; value: string}> = [];
  for (const g of (metadata.genres || []).slice(0, 4)) {
    if (g.trim()) candidates.push({dimension: 'genre', value: g.trim()});
  }
  for (const m of (metadata.moods || []).slice(0, 3)) {
    if (m.trim()) candidates.push({dimension: 'mood', value: m.trim()});
  }
  if (metadata.category && metadata.category !== 'everything') {
    candidates.push({dimension: 'style', value: metadata.category.replace(/_/g, ' ')});
  }
  if (metadata.creators) {
    const firstCreator = metadata.creators.split(',')[0]?.trim();
    if (firstCreator && firstCreator.length >= 2) {
      candidates.push({dimension: 'creator', value: firstCreator});
    }
  }
  if (metadata.year) {
    const decade = `${Math.floor(metadata.year / 10) * 10}s`;
    candidates.push({dimension: 'era', value: decade});
  }

  const stmts = candidates.map((sig) =>
    db
      .prepare(
        `INSERT INTO taste_signals (id, workspace_id, dimension, value, weight, source, source_item_key, forgotten, updated_at)
         VALUES (?, ?, ?, ?, ?, 'learned', ?, 0, ?)
         ON CONFLICT(workspace_id, dimension, value) DO UPDATE SET
           weight = CASE WHEN taste_signals.forgotten = 1 THEN taste_signals.weight ELSE MAX(-5.0, MIN(5.0, taste_signals.weight + excluded.weight)) END,
           updated_at = excluded.updated_at`,
      )
      .bind(crypto.randomUUID(), workspaceId, sig.dimension, sig.value, delta, itemKey, now),
  );

  if (stmts.length > 0) {
    await db.batch(stmts);
  }
}

export function createLibraryRouter() {
  const router = new Hono<{Bindings: WorkerEnv; Variables: AppVariables}>();

  router.get('/library', async (c) => {
    const workspaceId = c.get('workspaceId');
    const [itemRows, collectionRows, joinRows, runRows, researchRows] = await Promise.all([
      c.env.DB.prepare(`SELECT * FROM library_items WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 200`)
        .bind(workspaceId)
        .all<Record<string, unknown>>(),
      c.env.DB.prepare(
        `SELECT c.id, c.name, c.description, c.created_at, COUNT(ci.library_item_id) as item_count
         FROM collections c
         LEFT JOIN collection_items ci ON ci.collection_id = c.id
         WHERE c.workspace_id = ?
         GROUP BY c.id
         ORDER BY c.created_at DESC`,
      )
        .bind(workspaceId)
        .all<{id: string; name: string; description: string | null; created_at: string; item_count: number}>(),
      c.env.DB.prepare(
        `SELECT ci.collection_id, ci.library_item_id
         FROM collection_items ci
         JOIN collections c ON c.id = ci.collection_id
         WHERE c.workspace_id = ?`,
      )
        .bind(workspaceId)
        .all<{collection_id: string; library_item_id: string}>(),
      c.env.DB.prepare(
        `SELECT id, mode, query, category, custom_category_detail, summary, results_json, ai_provider_used, created_at
         FROM discovery_runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 30`,
      )
        .bind(workspaceId)
        .all<{
          id: string;
          mode: DiscoveryRunSummary['mode'];
          query: string;
          category: string;
          custom_category_detail: string | null;
          summary: string | null;
          results_json: string;
          ai_provider_used: string;
          created_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT id, status, current_stage, stage_label, query, category, created_at, updated_at
         FROM research_sessions WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT 20`,
      )
        .bind(workspaceId)
        .all<{
          id: string;
          status: string;
          current_stage: number;
          stage_label: string;
          query: string;
          category: string;
          created_at: string;
          updated_at: string;
        }>(),
    ]);

    const itemToCollections = new Map<string, string[]>();
    for (const j of joinRows.results || []) {
      const list = itemToCollections.get(j.library_item_id) || [];
      list.push(j.collection_id);
      itemToCollections.set(j.library_item_id, list);
    }

    const items: LibraryItem[] = (itemRows.results || []).map((r) => ({
      id: String(r.id),
      itemKey: String(r.item_key),
      title: String(r.title),
      category: String(r.category),
      year: (r.year as number | null) ?? null,
      runtimeMinutes: (r.runtime_minutes as number | null) ?? null,
      country: (r.country as string | null) ?? null,
      language: (r.language as string | null) ?? null,
      creators: (r.creators as string | null) ?? null,
      summary: (r.summary as string | null) ?? null,
      sourceUrl: (r.source_url as string | null) ?? null,
      sourceName: (r.source_name as string | null) ?? null,
      posterUrl: (r.poster_url as string | null) ?? null,
      metadata: safeJson(r.metadata_json as string | null, {}),
      inWatchlist: Boolean(r.in_watchlist),
      watched: Boolean(r.watched),
      watchedAt: (r.watched_at as string | null) ?? null,
      isFavorite: Boolean(r.is_favorite),
      sentiment: (r.sentiment as 'like' | 'dislike' | null) ?? null,
      rating: (r.rating as number | null) ?? null,
      notes: (r.notes as string | null) ?? null,
      isHidden: Boolean(r.is_hidden),
      collectionIds: itemToCollections.get(String(r.id)) || [],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));

    const collections: CustomCollection[] = (collectionRows.results || []).map((col) => ({
      id: col.id,
      name: col.name,
      description: col.description,
      itemCount: Number(col.item_count || 0),
      createdAt: col.created_at,
    }));

    const history: DiscoveryRunSummary[] = (runRows.results || []).map((run) => ({
      id: run.id,
      mode: run.mode,
      query: run.query || '',
      category: run.category,
      customCategoryDetail: run.custom_category_detail,
      summary: run.summary,
      aiProviderUsed: run.ai_provider_used,
      results: safeJson(run.results_json, []),
      createdAt: run.created_at,
    }));

    return c.json({
      items,
      collections,
      history,
      researchSessions: researchRows.results || [],
    });
  });

  router.post('/library/item', async (c) => {
    const workspaceId = c.get('workspaceId');
    const body = await c.req.json<{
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
    }>();

    if (!body.itemKey || !body.title) {
      return c.json({error: 'itemKey and title are required'}, 400);
    }

    const existing = await c.env.DB.prepare(
      `SELECT * FROM library_items WHERE workspace_id = ? AND item_key = ?`,
    )
      .bind(workspaceId, body.itemKey)
      .first<Record<string, unknown>>();

    const now = new Date().toISOString();
    const id = existing ? String(existing.id) : crypto.randomUUID();
    const inWatchlist = body.inWatchlist !== undefined ? (body.inWatchlist ? 1 : 0) : Number(existing?.in_watchlist || 0);
    const watched = body.watched !== undefined ? (body.watched ? 1 : 0) : Number(existing?.watched || 0);
    const watchedAt =
      watched === 1 ? (existing?.watched_at ? String(existing.watched_at) : now) : null;
    const isFavorite = body.isFavorite !== undefined ? (body.isFavorite ? 1 : 0) : Number(existing?.is_favorite || 0);
    const sentiment = body.sentiment !== undefined ? body.sentiment : ((existing?.sentiment as 'like' | 'dislike' | null) ?? null);
    const rating =
      body.rating !== undefined
        ? body.rating !== null
          ? Math.max(1, Math.min(5, Math.round(body.rating)))
          : null
        : ((existing?.rating as number | null) ?? null);
    const notes = body.notes !== undefined ? body.notes : ((existing?.notes as string | null) ?? null);
    const isHidden = body.isHidden !== undefined ? (body.isHidden ? 1 : 0) : Number(existing?.is_hidden || 0);

    const safeSourceUrl = sanitizeHttpUrl(body.sourceUrl ?? (existing?.source_url as string | null));
    const safePosterUrl = sanitizeHttpUrl(body.posterUrl ?? (existing?.poster_url as string | null));
    const mergedMetadata =
      body.metadata ||
      safeJson<{genres?: string[]; moods?: string[]; themes?: string[]; sources?: unknown[]}>(
        existing?.metadata_json as string | null,
        {},
      );

    await c.env.DB.prepare(
      `INSERT INTO library_items
       (id, workspace_id, item_key, title, category, year, runtime_minutes, country, language, creators, summary, source_url, source_name, poster_url, metadata_json, in_watchlist, watched, watched_at, is_favorite, sentiment, rating, notes, is_hidden, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, item_key) DO UPDATE SET
         in_watchlist = excluded.in_watchlist,
         watched = excluded.watched,
         watched_at = excluded.watched_at,
         is_favorite = excluded.is_favorite,
         sentiment = excluded.sentiment,
         rating = excluded.rating,
         notes = excluded.notes,
         is_hidden = excluded.is_hidden,
         updated_at = excluded.updated_at`,
    )
      .bind(
        id,
        workspaceId,
        body.itemKey,
        body.title.slice(0, 240),
        body.category || 'everything',
        body.year ?? null,
        body.runtimeMinutes ?? null,
        body.country ?? null,
        body.language ?? null,
        body.creators ?? null,
        body.summary ?? null,
        safeSourceUrl,
        body.sourceName ?? null,
        safePosterUrl,
        JSON.stringify(mergedMetadata),
        inWatchlist,
        watched,
        watchedAt,
        isFavorite,
        sentiment,
        rating,
        notes,
        isHidden,
        existing ? String(existing.created_at) : now,
        now,
      )
      .run();

    // Update taste learning if user expressed explicit sentiment/favorite/rating
    if (body.sentiment !== undefined || body.isFavorite !== undefined || body.rating !== undefined) {
      await applyTasteLearningFromItem(
        c.env.DB,
        workspaceId,
        body.itemKey,
        {
          genres: mergedMetadata.genres,
          moods: mergedMetadata.moods,
          category: body.category,
          creators: body.creators,
          year: body.year,
        },
        sentiment,
        Boolean(isFavorite),
        rating,
      );
    }

    return c.json({ok: true, id});
  });

  router.delete('/library/item/:itemKey', async (c) => {
    const workspaceId = c.get('workspaceId');
    const itemKey = decodeURIComponent(c.req.param('itemKey'));
    await c.env.DB.prepare(`DELETE FROM library_items WHERE workspace_id = ? AND item_key = ?`)
      .bind(workspaceId, itemKey)
      .run();
    return c.json({ok: true});
  });

  router.post('/collections', async (c) => {
    const workspaceId = c.get('workspaceId');
    const body = await c.req.json<{name: string; description?: string}>();
    const name = (body.name || '').trim().slice(0, 80);
    if (!name) {
      return c.json({error: 'Collection name is required'}, 400);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO collections (id, workspace_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(id, workspaceId, name, body.description?.trim().slice(0, 240) || null, now)
      .run();
    return c.json({id, name, description: body.description || null, itemCount: 0, createdAt: now});
  });

  router.delete('/collections/:id', async (c) => {
    const workspaceId = c.get('workspaceId');
    const id = c.req.param('id');
    await c.env.DB.prepare(`DELETE FROM collections WHERE id = ? AND workspace_id = ?`)
      .bind(id, workspaceId)
      .run();
    return c.json({ok: true});
  });

  router.post('/collections/:id/items', async (c) => {
    const workspaceId = c.get('workspaceId');
    const collectionId = c.req.param('id');
    const body = await c.req.json<{libraryItemId: string; action: 'add' | 'remove'}>();

    const ownedCol = await c.env.DB.prepare(`SELECT id FROM collections WHERE id = ? AND workspace_id = ?`)
      .bind(collectionId, workspaceId)
      .first();
    const ownedItem = await c.env.DB.prepare(`SELECT id FROM library_items WHERE id = ? AND workspace_id = ?`)
      .bind(body.libraryItemId, workspaceId)
      .first();
    if (!ownedCol || !ownedItem) {
      return c.json({error: 'Collection or library item not found in workspace'}, 404);
    }

    if (body.action === 'remove') {
      await c.env.DB.prepare(`DELETE FROM collection_items WHERE collection_id = ? AND library_item_id = ?`)
        .bind(collectionId, body.libraryItemId)
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT OR IGNORE INTO collection_items (collection_id, library_item_id, added_at) VALUES (?, ?, ?)`,
      )
        .bind(collectionId, body.libraryItemId, new Date().toISOString())
        .run();
    }
    return c.json({ok: true});
  });

  // Taste profile + Forget + Exclude routes
  router.get('/taste', async (c) => {
    const workspaceId = c.get('workspaceId');
    const [signals, forgottenRow, exclusions] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, dimension, value, weight, source, source_item_key, forgotten, updated_at
         FROM taste_signals WHERE workspace_id = ? AND forgotten = 0
         ORDER BY ABS(weight) DESC, updated_at DESC LIMIT 80`,
      )
        .bind(workspaceId)
        .all<{
          id: string;
          dimension: TasteSignal['dimension'];
          value: string;
          weight: number;
          source: 'learned' | 'manual';
          source_item_key: string | null;
          forgotten: number;
          updated_at: string;
        }>(),
      c.env.DB.prepare(`SELECT COUNT(*) as cnt FROM taste_signals WHERE workspace_id = ? AND forgotten = 1`)
        .bind(workspaceId)
        .first<{cnt: number}>(),
      c.env.DB.prepare(
        `SELECT id, kind, value, reason, created_at FROM exclusions WHERE workspace_id = ? ORDER BY created_at DESC`,
      )
        .bind(workspaceId)
        .all<{
          id: string;
          kind: ExclusionRule['kind'];
          value: string;
          reason: string | null;
          created_at: string;
        }>(),
    ]);

    return c.json({
      signals: (signals.results || []).map((s) => ({
        id: s.id,
        dimension: s.dimension,
        value: s.value,
        weight: s.weight,
        source: s.source,
        sourceItemKey: s.source_item_key,
        forgotten: Boolean(s.forgotten),
        updatedAt: s.updated_at,
      })),
      forgottenCount: Number(forgottenRow?.cnt || 0),
      exclusions: (exclusions.results || []).map((e) => ({
        id: e.id,
        kind: e.kind,
        value: e.value,
        reason: e.reason,
        createdAt: e.created_at,
      })),
    });
  });

  router.post('/taste/signal', async (c) => {
    const workspaceId = c.get('workspaceId');
    const body = await c.req.json<{
      dimension: TasteSignal['dimension'];
      value: string;
      weight: number;
    }>();
    const cleanVal = (body.value || '').trim().slice(0, 80);
    if (!cleanVal) {
      return c.json({error: 'Signal value is required'}, 400);
    }
    const clampedWeight = Math.max(-5, Math.min(5, Number(body.weight) || 1));
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO taste_signals (id, workspace_id, dimension, value, weight, source, forgotten, updated_at)
       VALUES (?, ?, ?, ?, ?, 'manual', 0, ?)
       ON CONFLICT(workspace_id, dimension, value) DO UPDATE SET
         weight = excluded.weight,
         source = 'manual',
         forgotten = 0,
         updated_at = excluded.updated_at`,
    )
      .bind(crypto.randomUUID(), workspaceId, body.dimension, cleanVal, clampedWeight, now)
      .run();
    return c.json({ok: true});
  });

  router.post('/taste/forget', async (c) => {
    const workspaceId = c.get('workspaceId');
    const body = await c.req.json<{signalId?: string; sourceItemKey?: string; forgetAllLearned?: boolean}>();
    const now = new Date().toISOString();

    if (body.forgetAllLearned) {
      await c.env.DB.prepare(
        `UPDATE taste_signals SET forgotten = 1, updated_at = ? WHERE workspace_id = ? AND source = 'learned'`,
      )
        .bind(now, workspaceId)
        .run();
    } else if (body.signalId) {
      await c.env.DB.prepare(
        `UPDATE taste_signals SET forgotten = 1, updated_at = ? WHERE id = ? AND workspace_id = ?`,
      )
        .bind(now, body.signalId, workspaceId)
        .run();
    } else if (body.sourceItemKey) {
      await c.env.DB.prepare(
        `UPDATE taste_signals SET forgotten = 1, updated_at = ? WHERE workspace_id = ? AND source_item_key = ?`,
      )
        .bind(now, workspaceId, body.sourceItemKey)
        .run();
    } else {
      return c.json({error: 'Provide signalId, sourceItemKey, or forgetAllLearned'}, 400);
    }
    return c.json({ok: true});
  });

  router.post('/taste/exclusion', async (c) => {
    const workspaceId = c.get('workspaceId');
    const body = await c.req.json<{kind: ExclusionRule['kind']; value: string; reason?: string}>();
    const cleanVal = (body.value || '').trim().slice(0, 120);
    if (!cleanVal) {
      return c.json({error: 'Exclusion value is required'}, 400);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO exclusions (id, workspace_id, kind, value, normalized_value, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(id, workspaceId, body.kind, cleanVal, cleanVal.toLowerCase(), body.reason?.trim() || null, now)
      .run();
    return c.json({ok: true, id});
  });

  router.delete('/taste/exclusion/:id', async (c) => {
    const workspaceId = c.get('workspaceId');
    const id = c.req.param('id');
    await c.env.DB.prepare(`DELETE FROM exclusions WHERE id = ? AND workspace_id = ?`)
      .bind(id, workspaceId)
      .run();
    return c.json({ok: true});
  });

  return router;
}

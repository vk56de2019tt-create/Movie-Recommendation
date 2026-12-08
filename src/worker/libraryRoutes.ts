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

export function normalizeSignalValue(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function computeFeedbackContributionWeight(
  sentiment: 'like' | 'dislike' | null,
  isFavorite: boolean,
  rating: number | null,
): number {
  if (sentiment === 'dislike') {
    return rating !== null && rating <= 2 ? -1.6 : -1.2;
  }
  if (rating !== null && rating <= 2 && sentiment !== 'like' && !isFavorite) {
    return -1.2;
  }
  if (sentiment === 'like' || isFavorite || (rating !== null && rating >= 4)) {
    if (rating === 5 && isFavorite && sentiment === 'like') {
      return 1.8;
    }
    if (rating === 5 || (isFavorite && sentiment === 'like') || (isFavorite && rating !== null && rating >= 4)) {
      return 1.5;
    }
    return 1.0;
  }
  return 0;
}

export interface ItemTasteMetadata {
  genres?: string[];
  moods?: string[];
  themes?: string[];
  category?: string | null;
  creators?: string | null;
  year?: number | null;
  language?: string | null;
}

export function extractTasteSignalAttributes(
  metadata: ItemTasteMetadata,
): Array<{dimension: TasteSignal['dimension']; value: string; normalizedValue: string}> {
  const raw: Array<{dimension: TasteSignal['dimension']; value: string}> = [];
  for (const g of (metadata.genres || []).slice(0, 4)) {
    if (g.trim()) raw.push({dimension: 'genre', value: g.trim()});
  }
  for (const m of (metadata.moods || []).slice(0, 3)) {
    if (m.trim()) raw.push({dimension: 'mood', value: m.trim()});
  }
  for (const t of (metadata.themes || []).slice(0, 3)) {
    if (t.trim()) raw.push({dimension: 'theme', value: t.trim()});
  }
  if (metadata.category && metadata.category !== 'everything') {
    raw.push({dimension: 'style', value: metadata.category.replace(/_/g, ' ')});
  }
  if (metadata.creators) {
    const firstCreator = metadata.creators.split(',')[0]?.trim();
    if (firstCreator && firstCreator.length >= 2) {
      raw.push({dimension: 'creator', value: firstCreator});
    }
  }
  if (metadata.year && Number.isFinite(metadata.year)) {
    const decade = `${Math.floor(metadata.year / 10) * 10}s`;
    raw.push({dimension: 'era', value: decade});
  }
  if (metadata.language && metadata.language.trim()) {
    raw.push({dimension: 'language', value: metadata.language.trim()});
  }

  const deduped = new Map<string, {dimension: TasteSignal['dimension']; value: string; normalizedValue: string}>();
  for (const entry of raw) {
    const normalizedValue = normalizeSignalValue(entry.value);
    if (!normalizedValue) continue;
    const key = `${entry.dimension}::${normalizedValue}`;
    if (!deduped.has(key)) {
      deduped.set(key, {
        dimension: entry.dimension,
        value: entry.value.slice(0, 80),
        normalizedValue: normalizedValue.slice(0, 80),
      });
    }
  }
  return Array.from(deduped.values());
}

export async function recomputeLearnedSignalsForKeys(
  db: D1Database,
  workspaceId: string,
  keys: Array<{dimension: string; normalizedValue: string}>,
  now = new Date().toISOString(),
): Promise<void> {
  const uniqueKeys = new Map<string, {dimension: string; normalizedValue: string}>();
  for (const key of keys) {
    const norm = normalizeSignalValue(key.normalizedValue);
    if (!norm) continue;
    uniqueKeys.set(`${key.dimension}::${norm}`, {dimension: key.dimension, normalizedValue: norm});
  }

  for (const {dimension, normalizedValue} of uniqueKeys.values()) {
    const activeRows = await db
      .prepare(
        `SELECT value, contribution_weight, source_item_key, updated_at
         FROM taste_signal_contributions
         WHERE workspace_id = ? AND dimension = ? AND normalized_value = ? AND forgotten = 0
         ORDER BY updated_at DESC`,
      )
      .bind(workspaceId, dimension, normalizedValue)
      .all<{value: string; contribution_weight: number; source_item_key: string; updated_at: string}>();

    const rows = activeRows.results || [];
    if (rows.length === 0) {
      const forgottenRow = await db
        .prepare(
          `SELECT COUNT(*) as cnt
           FROM taste_signal_contributions
           WHERE workspace_id = ? AND dimension = ? AND normalized_value = ? AND forgotten = 1`,
        )
        .bind(workspaceId, dimension, normalizedValue)
        .first<{cnt: number}>();
      if (Number(forgottenRow?.cnt || 0) > 0) {
        await db
          .prepare(
            `UPDATE taste_signals
             SET forgotten = 1, updated_at = ?
             WHERE workspace_id = ? AND dimension = ? AND normalized_value = ? AND source = 'learned'`,
          )
          .bind(now, workspaceId, dimension, normalizedValue)
          .run();
      } else {
        await db
          .prepare(
            `DELETE FROM taste_signals
             WHERE workspace_id = ? AND dimension = ? AND normalized_value = ? AND source = 'learned'`,
          )
          .bind(workspaceId, dimension, normalizedValue)
          .run();
      }
      continue;
    }

    const rawSum = rows.reduce((sum, row) => sum + Number(row.contribution_weight || 0), 0);
    const clampedWeight = Math.max(-5.0, Math.min(5.0, Math.round(rawSum * 100) / 100));
    const displayValue = rows[0].value;
    const latestItemKey = rows[0].source_item_key;

    await db
      .prepare(
        `INSERT INTO taste_signals (id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'learned', ?, 0, ?)
         ON CONFLICT(workspace_id, dimension, normalized_value, source) DO UPDATE SET
           value = excluded.value,
           weight = excluded.weight,
           source_item_key = excluded.source_item_key,
           forgotten = 0,
           updated_at = excluded.updated_at`,
      )
      .bind(
        crypto.randomUUID(),
        workspaceId,
        dimension,
        displayValue,
        normalizedValue,
        clampedWeight,
        latestItemKey,
        now,
      )
      .run();
  }
}

export async function syncItemTasteContributions(
  db: D1Database,
  workspaceId: string,
  itemKey: string,
  metadata: ItemTasteMetadata,
  contributionWeight: number,
  now = new Date().toISOString(),
): Promise<void> {
  const existingRows = await db
    .prepare(
      `SELECT dimension, normalized_value
       FROM taste_signal_contributions
       WHERE workspace_id = ? AND source_item_key = ?`,
    )
    .bind(workspaceId, itemKey)
    .all<{dimension: string; normalized_value: string}>();

  await db
    .prepare(`DELETE FROM taste_signal_contributions WHERE workspace_id = ? AND source_item_key = ?`)
    .bind(workspaceId, itemKey)
    .run();

  const affectedKeys: Array<{dimension: string; normalizedValue: string}> = (existingRows.results || []).map((r) => ({
    dimension: r.dimension,
    normalizedValue: r.normalized_value,
  }));

  if (contributionWeight !== 0) {
    const attrs = extractTasteSignalAttributes(metadata);
    const insertStmts = attrs.map((attr) => {
      affectedKeys.push({dimension: attr.dimension, normalizedValue: attr.normalizedValue});
      return db
        .prepare(
          `INSERT INTO taste_signal_contributions (
             id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
           ON CONFLICT(workspace_id, source_item_key, dimension, normalized_value) DO UPDATE SET
             value = excluded.value,
             contribution_weight = excluded.contribution_weight,
             forgotten = 0,
             updated_at = excluded.updated_at`,
        )
        .bind(
          crypto.randomUUID(),
          workspaceId,
          itemKey,
          attr.dimension,
          attr.value,
          attr.normalizedValue,
          contributionWeight,
          now,
        );
    });
    if (insertStmts.length > 0) {
      await db.batch(insertStmts);
    }
  }

  await recomputeLearnedSignalsForKeys(db, workspaceId, affectedKeys, now);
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
    const existingMeta = safeJson<{
      genres?: string[];
      moods?: string[];
      themes?: string[];
      sources?: unknown[];
    }>(existing?.metadata_json as string | null, {});
    const mergedMetadata = body.metadata
      ? {
          genres: body.metadata.genres ?? existingMeta.genres,
          moods: body.metadata.moods ?? existingMeta.moods,
          themes: body.metadata.themes ?? existingMeta.themes,
          sources: body.metadata.sources ?? existingMeta.sources,
        }
      : existingMeta;

    const effectiveCategory = body.category || (existing?.category as string | undefined) || 'everything';
    const effectiveYear = body.year !== undefined ? body.year : ((existing?.year as number | null) ?? null);
    const effectiveRuntimeMinutes =
      body.runtimeMinutes !== undefined ? body.runtimeMinutes : ((existing?.runtime_minutes as number | null) ?? null);
    const effectiveCountry = body.country !== undefined ? body.country : ((existing?.country as string | null) ?? null);
    const effectiveLanguage = body.language !== undefined ? body.language : ((existing?.language as string | null) ?? null);
    const effectiveCreators = body.creators !== undefined ? body.creators : ((existing?.creators as string | null) ?? null);
    const effectiveSummary = body.summary !== undefined ? body.summary : ((existing?.summary as string | null) ?? null);
    const effectiveSourceName =
      body.sourceName !== undefined ? body.sourceName : ((existing?.source_name as string | null) ?? null);

    await c.env.DB.prepare(
      `INSERT INTO library_items
       (id, workspace_id, item_key, title, category, year, runtime_minutes, country, language, creators, summary, source_url, source_name, poster_url, metadata_json, in_watchlist, watched, watched_at, is_favorite, sentiment, rating, notes, is_hidden, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, item_key) DO UPDATE SET
         title = excluded.title,
         category = excluded.category,
         year = COALESCE(excluded.year, library_items.year),
         runtime_minutes = COALESCE(excluded.runtime_minutes, library_items.runtime_minutes),
         country = COALESCE(excluded.country, library_items.country),
         language = COALESCE(excluded.language, library_items.language),
         creators = COALESCE(excluded.creators, library_items.creators),
         summary = COALESCE(excluded.summary, library_items.summary),
         source_url = COALESCE(excluded.source_url, library_items.source_url),
         source_name = COALESCE(excluded.source_name, library_items.source_name),
         poster_url = COALESCE(excluded.poster_url, library_items.poster_url),
         metadata_json = excluded.metadata_json,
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
        effectiveCategory,
        effectiveYear,
        effectiveRuntimeMinutes,
        effectiveCountry,
        effectiveLanguage,
        effectiveCreators,
        effectiveSummary,
        safeSourceUrl,
        effectiveSourceName,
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

    const contributionWeight = computeFeedbackContributionWeight(sentiment, Boolean(isFavorite), rating);
    const feedbackTouched =
      body.sentiment !== undefined || body.isFavorite !== undefined || body.rating !== undefined;
    const metadataTouchedWithFeedback =
      contributionWeight !== 0 &&
      (body.metadata !== undefined ||
        body.category !== undefined ||
        body.creators !== undefined ||
        body.year !== undefined ||
        body.language !== undefined);

    if (feedbackTouched || metadataTouchedWithFeedback) {
      await syncItemTasteContributions(
        c.env.DB,
        workspaceId,
        body.itemKey,
        {
          genres: mergedMetadata.genres,
          moods: mergedMetadata.moods,
          themes: mergedMetadata.themes,
          category: effectiveCategory,
          creators: effectiveCreators,
          year: effectiveYear,
          language: effectiveLanguage,
        },
        contributionWeight,
        now,
      );
    }

    return c.json({ok: true, id});
  });

  router.delete('/library/item/:itemKey', async (c) => {
    const workspaceId = c.get('workspaceId');
    const itemKey = decodeURIComponent(c.req.param('itemKey'));
    const now = new Date().toISOString();

    const existingContribs = await c.env.DB.prepare(
      `SELECT dimension, normalized_value
       FROM taste_signal_contributions
       WHERE workspace_id = ? AND source_item_key = ?`,
    )
      .bind(workspaceId, itemKey)
      .all<{dimension: string; normalized_value: string}>();

    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM library_items WHERE workspace_id = ? AND item_key = ?`).bind(workspaceId, itemKey),
      c.env.DB.prepare(`DELETE FROM taste_signal_contributions WHERE workspace_id = ? AND source_item_key = ?`).bind(
        workspaceId,
        itemKey,
      ),
    ]);

    const affected = (existingContribs.results || []).map((r) => ({
      dimension: r.dimension,
      normalizedValue: r.normalized_value,
    }));
    await recomputeLearnedSignalsForKeys(c.env.DB, workspaceId, affected, now);

    // Also clear any legacy learned taste row linked directly without a ledger row
    await c.env.DB.prepare(
      `DELETE FROM taste_signals
       WHERE workspace_id = ? AND source = 'learned' AND source_item_key = ?
         AND NOT EXISTS (
           SELECT 1 FROM taste_signal_contributions c
           WHERE c.workspace_id = taste_signals.workspace_id
             AND c.dimension = taste_signals.dimension
             AND c.normalized_value = taste_signals.normalized_value
             AND c.forgotten = 0
         )`,
    )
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
    const [signals, contribCounts, forgottenRow, exclusions] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at
         FROM taste_signals WHERE workspace_id = ? AND forgotten = 0
         ORDER BY ABS(weight) DESC, updated_at DESC LIMIT 80`,
      )
        .bind(workspaceId)
        .all<{
          id: string;
          dimension: TasteSignal['dimension'];
          value: string;
          normalized_value?: string;
          weight: number;
          source: 'learned' | 'manual';
          source_item_key: string | null;
          forgotten: number;
          updated_at: string;
        }>(),
      c.env.DB.prepare(
        `SELECT dimension, normalized_value, COUNT(*) as cnt
         FROM taste_signal_contributions
         WHERE workspace_id = ? AND forgotten = 0
         GROUP BY dimension, normalized_value`,
      )
        .bind(workspaceId)
        .all<{dimension: string; normalized_value: string; cnt: number}>(),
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

    const supportMap = new Map<string, number>();
    for (const row of contribCounts.results || []) {
      supportMap.set(`${row.dimension}::${row.normalized_value}`, Number(row.cnt || 0));
    }

    return c.json({
      signals: (signals.results || []).map((s) => {
        const norm = s.normalized_value || normalizeSignalValue(s.value);
        const supportingItemsCount =
          s.source === 'learned' ? supportMap.get(`${s.dimension}::${norm}`) ?? (s.source_item_key ? 1 : 0) : undefined;
        return {
          id: s.id,
          dimension: s.dimension,
          value: s.value,
          weight: s.weight,
          source: s.source,
          sourceItemKey: s.source_item_key,
          supportingItemsCount,
          forgotten: Boolean(s.forgotten),
          updatedAt: s.updated_at,
        };
      }),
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
    const normalizedVal = normalizeSignalValue(cleanVal);
    const parsedWeight = Number(body.weight);
    const clampedWeight = Number.isFinite(parsedWeight) ? Math.max(-5, Math.min(5, parsedWeight)) : 1;
    const now = new Date().toISOString();
    await c.env.DB.prepare(
      `INSERT INTO taste_signals (id, workspace_id, dimension, value, normalized_value, weight, source, forgotten, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'manual', 0, ?)
       ON CONFLICT(workspace_id, dimension, normalized_value, source) DO UPDATE SET
         value = excluded.value,
         weight = excluded.weight,
         forgotten = 0,
         updated_at = excluded.updated_at`,
    )
      .bind(crypto.randomUUID(), workspaceId, body.dimension, cleanVal, normalizedVal, clampedWeight, now)
      .run();
    return c.json({ok: true});
  });

  router.post('/taste/forget', async (c) => {
    const workspaceId = c.get('workspaceId');
    const body = await c.req.json<{signalId?: string; sourceItemKey?: string; forgetAllLearned?: boolean}>();
    const now = new Date().toISOString();

    if (body.forgetAllLearned) {
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE taste_signals SET forgotten = 1, updated_at = ? WHERE workspace_id = ? AND source = 'learned'`,
        ).bind(now, workspaceId),
        c.env.DB.prepare(
          `UPDATE taste_signal_contributions SET forgotten = 1, updated_at = ? WHERE workspace_id = ?`,
        ).bind(now, workspaceId),
      ]);
    } else if (body.signalId) {
      const target = await c.env.DB.prepare(
        `SELECT dimension, normalized_value, value, source
         FROM taste_signals
         WHERE id = ? AND workspace_id = ?`,
      )
        .bind(body.signalId, workspaceId)
        .first<{dimension: string; normalized_value?: string; value: string; source: string}>();

      await c.env.DB.prepare(
        `UPDATE taste_signals SET forgotten = 1, updated_at = ? WHERE id = ? AND workspace_id = ?`,
      )
        .bind(now, body.signalId, workspaceId)
        .run();

      if (target && target.source === 'learned') {
        const norm = target.normalized_value || normalizeSignalValue(target.value);
        await c.env.DB.prepare(
          `UPDATE taste_signal_contributions
           SET forgotten = 1, updated_at = ?
           WHERE workspace_id = ? AND dimension = ? AND normalized_value = ?`,
        )
          .bind(now, workspaceId, target.dimension, norm)
          .run();
      }
    } else if (body.sourceItemKey) {
      const itemContribs = await c.env.DB.prepare(
        `SELECT dimension, normalized_value
         FROM taste_signal_contributions
         WHERE workspace_id = ? AND source_item_key = ?`,
      )
        .bind(workspaceId, body.sourceItemKey)
        .all<{dimension: string; normalized_value: string}>();

      await c.env.DB.prepare(
        `UPDATE taste_signal_contributions
         SET forgotten = 1, updated_at = ?
         WHERE workspace_id = ? AND source_item_key = ?`,
      )
        .bind(now, workspaceId, body.sourceItemKey)
        .run();

      const affected = (itemContribs.results || []).map((r) => ({
        dimension: r.dimension,
        normalizedValue: r.normalized_value,
      }));
      if (affected.length > 0) {
        await recomputeLearnedSignalsForKeys(c.env.DB, workspaceId, affected, now);
      } else {
        await c.env.DB.prepare(
          `UPDATE taste_signals
           SET forgotten = 1, updated_at = ?
           WHERE workspace_id = ? AND source = 'learned' AND source_item_key = ?`,
        )
          .bind(now, workspaceId, body.sourceItemKey)
          .run();
      }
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

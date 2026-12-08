import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import type {D1Database} from '@cloudflare/workers-types';
import {Hono} from 'hono';
import {ensureSchema} from '../src/worker/db.ts';
import {
  computeEvidenceScore,
  deterministicInterpretPrompt,
  loadWorkspaceDiscoveryContext,
} from '../src/worker/discovery/contextBuilder.ts';
import type {WorkerEnv} from '../src/worker/env.ts';
import {createLibraryRouter, type AppVariables} from '../src/worker/libraryRoutes.ts';
import type {RawCandidate} from '../src/worker/sources/types.ts';

function createSqliteD1(): D1Database {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    sqlite.exec(sql);
  }

  const now = new Date().toISOString();
  sqlite
    .prepare(`INSERT INTO workspaces (id, token_hash, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`)
    .run('ws-test', 'hash-test', 'Test Room', now, now);

  const makeStmt = (sql: string, boundArgs: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return makeStmt(sql, args);
    },
    async all<T = Record<string, unknown>>() {
      const stmt = sqlite.prepare(sql);
      const results = stmt.all(...(boundArgs as never[])) as T[];
      return {results, success: true, meta: {}};
    },
    async first<T = Record<string, unknown>>() {
      const stmt = sqlite.prepare(sql);
      const row = stmt.get(...(boundArgs as never[])) as T | undefined;
      return row ?? null;
    },
    async run() {
      const stmt = sqlite.prepare(sql);
      stmt.run(...(boundArgs as never[]));
      return {success: true, meta: {}};
    },
    _exec() {
      const stmt = sqlite.prepare(sql);
      stmt.run(...(boundArgs as never[]));
    },
  });

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(statements: Array<{_exec?: () => void; run?: () => Promise<unknown>}>) {
      sqlite.exec('BEGIN;');
      try {
        for (const s of statements) {
          if (typeof s._exec === 'function') {
            s._exec();
          } else if (typeof s.run === 'function') {
            await s.run();
          }
        }
        sqlite.exec('COMMIT;');
      } catch (err) {
        sqlite.exec('ROLLBACK;');
        throw err;
      }
      return [];
    },
  } as unknown as D1Database;
}

function createTestApp(db: D1Database) {
  const app = new Hono<{Bindings: WorkerEnv; Variables: AppVariables}>();
  app.use('*', async (c, next) => {
    c.set('workspaceId', 'ws-test');
    c.set('userId', null);
    await next();
  });
  app.route('/', createLibraryRouter());
  return {
    async request(method: string, routePath: string, body?: unknown) {
      const res = await app.fetch(
        new Request(`http://localhost${routePath}`, {
          method,
          headers: body !== undefined ? {'Content-Type': 'application/json'} : undefined,
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
        {DB: db} as unknown as WorkerEnv,
      );
      return {status: res.status, json: (await res.json()) as Record<string, unknown>};
    },
  };
}

interface TastePayload {
  signals: Array<{
    id: string;
    dimension: string;
    value: string;
    weight: number;
    source: 'learned' | 'manual';
    sourceItemKey: string | null;
    supportingItemsCount?: number;
  }>;
  forgottenCount: number;
}

test('Per-item feedback ledger handles idempotency, rating replacement, reversal, and watchlist neutrality', async () => {
  const db = createSqliteD1();
  await ensureSchema(db);
  const api = createTestApp(db);

  // 1. Watchlist + watched alone contributes ZERO taste signals
  const watchRes = await api.request('POST', '/library/item', {
    itemKey: 'film-a::2020',
    title: 'Film A',
    category: 'movies',
    year: 2020,
    language: 'Korean',
    creators: 'Director Kim',
    metadata: {genres: ['Thriller'], moods: ['tense'], themes: ['memory loss']},
    inWatchlist: true,
    watched: true,
  });
  assert.equal(watchRes.status, 200);
  let taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.length, 0);

  // 2. Repeated identical like feedback is strictly idempotent (no additive inflation)
  for (let i = 0; i < 3; i += 1) {
    await api.request('POST', '/library/item', {
      itemKey: 'film-a::2020',
      title: 'Film A',
      category: 'movies',
      sentiment: 'like',
    });
  }
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  const thrillerSig = taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Thriller');
  assert.ok(thrillerSig, 'preserved genre Thriller should produce learned signal when liked');
  assert.equal(thrillerSig.weight, 1.0);
  assert.equal(thrillerSig.supportingItemsCount, 1);

  // 3. Partial metadata update preserved existing creators/year/language too
  const eraSig = taste.signals.find((s) => s.dimension === 'era' && s.value === '2020s');
  const creatorSig = taste.signals.find((s) => s.dimension === 'creator' && s.value === 'Director Kim');
  assert.ok(eraSig && creatorSig, 'existing metadata must survive partial feedback-only update');

  // 4. Changing rating 5 -> 1 replaces previous contribution (+1.5 -> -1.6) rather than stacking
  await api.request('POST', '/library/item', {
    itemKey: 'film-a::2020',
    title: 'Film A',
    category: 'movies',
    sentiment: 'like',
    rating: 5,
  });
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Thriller')?.weight, 1.5);

  await api.request('POST', '/library/item', {
    itemKey: 'film-a::2020',
    title: 'Film A',
    category: 'movies',
    sentiment: 'dislike',
    rating: 1,
  });
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Thriller')?.weight, -1.6);

  // 5. Neutralizing sentiment + unrating + unfavoriting reverses contribution completely
  await api.request('POST', '/library/item', {
    itemKey: 'film-a::2020',
    title: 'Film A',
    category: 'movies',
    sentiment: null,
    rating: null,
    isFavorite: false,
  });
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.length, 0);
});

test('Multi-item shared preferences isolate per-item deletion, manual rules, and partial forgetting', async () => {
  const db = createSqliteD1();
  const api = createTestApp(db);

  // Add manual signal for genre = Mystery (must stay isolated from learned Mystery!)
  await api.request('POST', '/taste/signal', {
    dimension: 'genre',
    value: 'Mystery',
    weight: 3.0,
  });

  // Two items independently support Mystery
  await api.request('POST', '/library/item', {
    itemKey: 'item-1::2018',
    title: 'Item 1',
    category: 'movies',
    metadata: {genres: ['Mystery']},
    sentiment: 'like',
    rating: 5, // +1.5
  });
  await api.request('POST', '/library/item', {
    itemKey: 'item-2::2021',
    title: 'Item 2',
    category: 'movies',
    metadata: {genres: ['Mystery']},
    sentiment: 'like', // +1.0
  });

  let taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  const manualMystery = taste.signals.find((s) => s.dimension === 'genre' && s.source === 'manual');
  let learnedMystery = taste.signals.find((s) => s.dimension === 'genre' && s.source === 'learned');
  assert.equal(manualMystery?.weight, 3.0);
  assert.equal(learnedMystery?.weight, 2.5);
  assert.equal(learnedMystery?.supportingItemsCount, 2);

  // Forgetting Item 1 removes only Item 1's contribution (+1.5), preserving Item 2 (+1.0) and manual (3.0)
  await api.request('POST', '/taste/forget', {sourceItemKey: 'item-1::2018'});
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  learnedMystery = taste.signals.find((s) => s.dimension === 'genre' && s.source === 'learned');
  assert.equal(learnedMystery?.weight, 1.0);
  assert.equal(learnedMystery?.supportingItemsCount, 1);
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.source === 'manual')?.weight, 3.0);

  // Deleting Item 2 removes the remaining learned signal while keeping manual signal intact
  await api.request('DELETE', `/library/item/${encodeURIComponent('item-2::2021')}`);
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.source === 'learned'), undefined);
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.source === 'manual')?.weight, 3.0);
});

test('Dimension-aware preference scoring respects zero weights and proportional negative scaling', async () => {
  const db = createSqliteD1();
  const api = createTestApp(db);

  // Add manual preferences across creator, era, language, zero-weight theme, and negative genre
  await api.request('POST', '/taste/signal', {dimension: 'creator', value: 'Bong Joon-ho', weight: 2.0});
  await api.request('POST', '/taste/signal', {dimension: 'era', value: '1990s', weight: 2.0});
  await api.request('POST', '/taste/signal', {dimension: 'language', value: 'Korean', weight: 2.0});
  await api.request('POST', '/taste/signal', {dimension: 'theme', value: 'heist', weight: 0});
  await api.request('POST', '/taste/signal', {dimension: 'genre', value: 'Slasher', weight: -4.0});
  await api.request('POST', '/taste/signal', {dimension: 'genre', value: 'Western', weight: -1.0});

  const ctx = await loadWorkspaceDiscoveryContext(db, 'ws-test');
  // Zero-weight signal must never be placed in positiveSignals or negativeSignals
  assert.equal(ctx.positiveSignals.some((s) => s.value === 'heist'), false);
  assert.equal(ctx.negativeSignals.some((s) => s.value === 'heist'), false);

  const intent = deterministicInterpretPrompt('investigative drama', 'movies', {category: 'movies'}, {});

  const falsePosCandidate: RawCandidate = {
    normalizedKey: 'english-modern::2022',
    title: 'Modern Caper',
    categoryHint: 'movies',
    year: 2022,
    language: 'English',
    creators: 'Jane Doe',
    genres: ['Drama'],
    moods: [],
    themes: ['heist'],
    // Mentions "1990s" and "Korean" in description text, NOT structured era/language fields!
    description: 'A heist set in an archive about 1990s Korean pop culture and Bong art.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Modern_Caper', verified: true}],
  };

  const falsePosScore = computeEvidenceScore(
    falsePosCandidate,
    'investigative drama',
    intent,
    ctx,
    {category: 'movies'},
  );
  assert.equal(
    falsePosScore.userPreferences,
    0,
    'zero-weight theme and unmatching creator/era/language must contribute 0',
  );

  const matchedCandidate: RawCandidate = {
    normalizedKey: 'korean-90s::1998',
    title: 'Korean 90s Mystery',
    categoryHint: 'movies',
    year: 1998,
    language: 'Korean',
    creators: 'Bong Joon-ho',
    genres: ['Drama', 'Mystery'],
    moods: [],
    themes: [],
    description: 'An investigative drama.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Korean_90s', verified: true}],
  };
  const matchedScore = computeEvidenceScore(
    matchedCandidate,
    'investigative drama',
    intent,
    ctx,
    {category: 'movies'},
  );
  assert.ok(matchedScore.userPreferences > 0, 'creator + era + language signals should boost matching candidate');

  const heavyNegCandidate: RawCandidate = {
    ...falsePosCandidate,
    normalizedKey: 'neg-heavy::2022',
    genres: ['Slasher'],
    description: 'A dramatic film.',
  };
  const lightNegCandidate: RawCandidate = {
    ...falsePosCandidate,
    normalizedKey: 'neg-light::2022',
    genres: ['Western'],
    description: 'A dramatic film.',
  };
  const heavyNegScore = computeEvidenceScore(heavyNegCandidate, 'investigative drama', intent, ctx, {category: 'movies'});
  const lightNegScore = computeEvidenceScore(lightNegCandidate, 'investigative drama', intent, ctx, {category: 'movies'});
  assert.ok(
    heavyNegScore.userPreferences < lightNegScore.userPreferences,
    'negative preference penalty must scale proportionally with signal weight',
  );
});

test('Explicit metadata clearing, forget-all preserving manual rules, and reapplying feedback after forgetting', async () => {
  const db = createSqliteD1();
  const api = createTestApp(db);

  // Manual signal must survive learn/forget operations
  await api.request('POST', '/taste/signal', {dimension: 'genre', value: 'Noir', weight: 2.5});

  // Save item with creators + genres + like
  await api.request('POST', '/library/item', {
    itemKey: 'meta-clear::2021',
    title: 'Clear Test',
    category: 'movies',
    creators: 'Director Original',
    metadata: {genres: ['Thriller', 'Mystery'], moods: ['tense'], themes: []},
    sentiment: 'like',
  });

  let taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.ok(taste.signals.some((s) => s.dimension === 'creator' && s.value === 'Director Original' && s.source === 'learned'));
  assert.ok(taste.signals.some((s) => s.dimension === 'genre' && s.value === 'Mystery' && s.source === 'learned'));

  // Update metadata with creators: null and Mystery removed -> stale signals must clear immediately
  await api.request('POST', '/library/item', {
    itemKey: 'meta-clear::2021',
    title: 'Clear Test',
    category: 'movies',
    creators: null,
    metadata: {genres: ['Thriller'], moods: [], themes: []},
  });
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.some((s) => s.dimension === 'creator' && s.source === 'learned'), false);
  assert.equal(taste.signals.some((s) => s.dimension === 'genre' && s.value === 'Mystery' && s.source === 'learned'), false);
  assert.ok(taste.signals.some((s) => s.dimension === 'genre' && s.value === 'Thriller' && s.source === 'learned'));

  // Dislike -> like -> favorite -> unfavorite sequence
  await api.request('POST', '/library/item', {itemKey: 'meta-clear::2021', title: 'Clear Test', category: 'movies', sentiment: 'dislike'});
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Thriller')?.weight, -1.2);

  await api.request('POST', '/library/item', {itemKey: 'meta-clear::2021', title: 'Clear Test', category: 'movies', sentiment: 'like', isFavorite: true});
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Thriller')?.weight, 1.5);

  await api.request('POST', '/library/item', {itemKey: 'meta-clear::2021', title: 'Clear Test', category: 'movies', isFavorite: false});
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Thriller')?.weight, 1.0);

  // Forget only this item -> Thriller removed, Noir manual untouched, forgottenCount == 1
  await api.request('POST', '/taste/forget', {sourceItemKey: 'meta-clear::2021'});
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.some((s) => s.source === 'learned'), false);
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Noir' && s.source === 'manual')?.weight, 2.5);
  assert.equal(taste.forgottenCount, 2, 'both genre:Thriller and style:movies learned signals for this item should be marked forgotten');

  // Reapplying fresh feedback to a previously forgotten item restores its learned signals cleanly
  await api.request('POST', '/library/item', {
    itemKey: 'meta-clear::2021',
    title: 'Clear Test',
    category: 'movies',
    sentiment: 'like',
    rating: 5,
  });
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Thriller' && s.source === 'learned')?.weight, 1.5);
  assert.equal(taste.forgottenCount, 0);

  // Forget ALL learned signals -> clears learned signals while preserving manual signal
  await api.request('POST', '/library/item', {
    itemKey: 'second::2022',
    title: 'Second',
    category: 'movies',
    metadata: {genres: ['Sci-Fi'], moods: [], themes: []},
    sentiment: 'like',
  });
  const forgetAllRes = await api.request('POST', '/taste/forget', {forgetAllLearned: true});
  assert.equal(forgetAllRes.status, 200);
  taste = (await api.request('GET', '/taste')).json as unknown as TastePayload;
  assert.equal(taste.signals.some((s) => s.source === 'learned'), false);
  assert.equal(taste.signals.find((s) => s.dimension === 'genre' && s.value === 'Noir' && s.source === 'manual')?.weight, 2.5);
});

function wrapRawSqliteAsD1(sqlite: DatabaseSync): D1Database {
  const makeStmt = (sql: string, boundArgs: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return makeStmt(sql, args);
    },
    async all<T = Record<string, unknown>>() {
      const stmt = sqlite.prepare(sql);
      return {results: stmt.all(...(boundArgs as never[])) as T[], success: true, meta: {}};
    },
    async first<T = Record<string, unknown>>() {
      const stmt = sqlite.prepare(sql);
      return (stmt.get(...(boundArgs as never[])) as T | undefined) ?? null;
    },
    async run() {
      const stmt = sqlite.prepare(sql);
      stmt.run(...(boundArgs as never[]));
      return {success: true, meta: {}};
    },
    _exec() {
      const stmt = sqlite.prepare(sql);
      stmt.run(...(boundArgs as never[]));
    },
  });
  return {
    prepare: (sql: string) => makeStmt(sql),
    async batch(statements: Array<{_exec?: () => void; run?: () => Promise<unknown>}>) {
      sqlite.exec('BEGIN;');
      try {
        for (const s of statements) {
          if (typeof s._exec === 'function') s._exec();
          else if (typeof s.run === 'function') await s.run();
        }
        sqlite.exec('COMMIT;');
      } catch (err) {
        sqlite.exec('ROLLBACK;');
        throw err;
      }
      return [];
    },
  } as unknown as D1Database;
}

test('Migration 0006 and ensureSchema normalize legacy/mixed whitespace duplicates and preserve multi-item history', async () => {
  const migrationsDir = path.resolve(process.cwd(), 'migrations');
  const pre0005Files = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^000[1-4]_.*\.sql$/.test(f))
    .sort();
  assert.equal(pre0005Files.length, 4);
  const now = new Date().toISOString();

  // Case A: Pre-0005 legacy database with whitespace-variant duplicate signals across multiple items & manual rules
  const legacySqlite = new DatabaseSync(':memory:');
  legacySqlite.exec('PRAGMA foreign_keys = ON;');
  for (const f of pre0005Files) {
    legacySqlite.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }
  legacySqlite.prepare(`INSERT INTO workspaces (id, token_hash, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`).run('ws-legacy', 'h-legacy', 'Legacy', now, now);
  legacySqlite.prepare(
    `INSERT INTO library_items (id, workspace_id, item_key, title, category, metadata_json, in_watchlist, watched, is_favorite, sentiment, rating, notes, is_hidden, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 1, 0, 'like', 5, NULL, 0, ?, ?)`,
  ).run('li-1', 'ws-legacy', 'film-1::2019', 'Film One', 'movies', JSON.stringify({genres: ['Dark  Comedy'], moods: [], themes: []}), now, now);
  legacySqlite.prepare(
    `INSERT INTO library_items (id, workspace_id, item_key, title, category, metadata_json, in_watchlist, watched, is_favorite, sentiment, rating, notes, is_hidden, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 0, 1, 0, 'like', NULL, NULL, 0, ?, ?)`,
  ).run('li-2', 'ws-legacy', 'film-2::2020', 'Film Two', 'movies', JSON.stringify({genres: ['DARK COMEDY'], moods: [], themes: []}), now, now);
  legacySqlite.prepare(
    `INSERT INTO taste_signals (id, workspace_id, dimension, value, weight, source, source_item_key, forgotten, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  ).run('sig-1', 'ws-legacy', 'genre', 'Dark  Comedy', 1.5, 'learned', 'film-1::2019', now);
  legacySqlite.prepare(
    `INSERT INTO taste_signals (id, workspace_id, dimension, value, weight, source, source_item_key, forgotten, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  ).run('sig-2', 'ws-legacy', 'genre', 'DARK COMEDY', 1.0, 'learned', 'film-2::2020', now);
  legacySqlite.prepare(
    `INSERT INTO taste_signals (id, workspace_id, dimension, value, weight, source, source_item_key, forgotten, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  ).run('sig-m', 'ws-legacy', 'genre', '  Dark   Comedy  ', 3.0, 'manual', null, now);

  const legacyDb = wrapRawSqliteAsD1(legacySqlite);
  await ensureSchema(legacyDb);

  const legacyRows = legacySqlite
    .prepare(`SELECT dimension, normalized_value, source, weight FROM taste_signals WHERE workspace_id = 'ws-legacy'`)
    .all() as Array<{dimension: string; normalized_value: string; source: string; weight: number}>;
  const learnedRow = legacyRows.find((r) => r.source === 'learned');
  const manualRow = legacyRows.find((r) => r.source === 'manual');
  assert.equal(learnedRow?.normalized_value, 'dark comedy');
  assert.equal(learnedRow?.weight, 2.5, 'both whitespace-variant item contributions (1.5 + 1.0) must be preserved');
  assert.equal(manualRow?.normalized_value, 'dark comedy');
  assert.equal(manualRow?.weight, 3.0);

  const legacyContribs = legacySqlite
    .prepare(`SELECT source_item_key, normalized_value, contribution_weight FROM taste_signal_contributions WHERE workspace_id = 'ws-legacy'`)
    .all() as Array<{source_item_key: string; normalized_value: string; contribution_weight: number}>;
  assert.equal(legacyContribs.length, 2);
  assert.equal(legacyContribs.every((c) => c.normalized_value === 'dark comedy'), true);

  // Case B: Forward SQL migration 0005 -> 0006 normalizes mixed whitespace and keeps forgotten flags intact
  const sql0005Db = new DatabaseSync(':memory:');
  sql0005Db.exec('PRAGMA foreign_keys = ON;');
  for (const f of [...pre0005Files, '0005_taste_feedback_ledger.sql']) {
    sql0005Db.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }
  sql0005Db.prepare(`INSERT INTO workspaces (id, token_hash, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)`).run('ws-m6', 'h-m6', 'M6', now, now);
  sql0005Db.prepare(
    `INSERT INTO taste_signal_contributions (id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('ev-a', 'ws-m6', 'item-a::2020', 'genre', 'Dark\t Comedy', 'dark\t comedy', 1.5, 0, now);
  sql0005Db.prepare(
    `INSERT INTO taste_signal_contributions (id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('ev-b', 'ws-m6', 'item-b::2021', 'genre', 'Dark   Comedy', 'dark   comedy', 1.0, 0, now);
  sql0005Db.prepare(
    `INSERT INTO taste_signal_contributions (id, workspace_id, source_item_key, dimension, value, normalized_value, contribution_weight, forgotten, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('ev-f', 'ws-m6', 'item-f::2022', 'genre', 'Dark Comedy', 'dark comedy', 1.0, 1, now);
  sql0005Db.prepare(
    `INSERT INTO taste_signals (id, workspace_id, dimension, value, normalized_value, weight, source, source_item_key, forgotten, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'manual', NULL, 0, ?)`,
  ).run('sig-man', 'ws-m6', 'genre', 'Dark  Comedy', 'dark  comedy', 2.0, now);

  sql0005Db.exec(fs.readFileSync(path.join(migrationsDir, '0006_taste_ledger_normalization_repair.sql'), 'utf8'));

  const m6Signals = sql0005Db
    .prepare(`SELECT normalized_value, source, weight, forgotten FROM taste_signals WHERE workspace_id = 'ws-m6'`)
    .all() as Array<{normalized_value: string; source: string; weight: number; forgotten: number}>;
  assert.equal(m6Signals.find((r) => r.source === 'learned')?.normalized_value, 'dark comedy');
  assert.equal(m6Signals.find((r) => r.source === 'learned')?.weight, 2.5, 'forgotten ev-f stays excluded while active ev-a + ev-b sum to 2.5');
  assert.equal(m6Signals.find((r) => r.source === 'learned')?.forgotten, 0);
  assert.equal(m6Signals.find((r) => r.source === 'manual')?.normalized_value, 'dark comedy');
  assert.equal(m6Signals.find((r) => r.source === 'manual')?.weight, 2.0);

  const m6Contribs = sql0005Db
    .prepare(`SELECT id, normalized_value, forgotten FROM taste_signal_contributions WHERE workspace_id = 'ws-m6'`)
    .all() as Array<{id: string; normalized_value: string; forgotten: number}>;
  assert.equal(m6Contribs.length, 3);
  assert.equal(m6Contribs.every((c) => c.normalized_value === 'dark comedy'), true);
  assert.equal(m6Contribs.find((c) => c.id === 'ev-f')?.forgotten, 1);
});

test('ensureSchema surfaces genuine SQL migration errors instead of swallowing them', async () => {
  const brokenSqlite = new DatabaseSync(':memory:');
  // Create workspaces + taste_signals with a missing required column (`weight`) to trigger real SQL error
  brokenSqlite.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY);
    CREATE TABLE taste_signals (id TEXT PRIMARY KEY, workspace_id TEXT, dimension TEXT, value TEXT);
  `);
  const brokenDb = wrapRawSqliteAsD1(brokenSqlite);
  await assert.rejects(() => ensureSchema(brokenDb));
});


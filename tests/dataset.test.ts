import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';
import {resolveHardConstraints} from '../src/worker/discovery/contextBuilder.ts';
import {resolveMediaConstraint} from '../src/worker/discovery/similarityEngine.ts';
import type {DiscoveryFilters} from '../src/shared/types.ts';

interface BenchmarkCase {
  id: string;
  categoryGroup: string;
  baselineSubset: boolean;
  query: string;
  mode: string;
  filters: Record<string, unknown>;
  explorePreset?: string;
  expect: Record<string, unknown>;
}

interface BenchmarkDataset {
  schemaVersion: string;
  totalCases: number;
  baselineSubsetCount: number;
  categoryCounts: Record<string, number>;
  baselineCategoryCounts: Record<string, number>;
  cases: BenchmarkCase[];
}

const VALID_MODES = new Set(['quick_picks', 'similar_to', 'hidden_gems', 'mood_finder', 'surprise_me', 'explore']);
const EXPECTED_CATEGORY_COUNTS: Record<string, number> = {
  plot_genre_taste: 200,
  similar_to: 150,
  single_constraints: 150,
  multi_constraint: 150,
  casual_vague: 125,
  contradictory_adversarial: 125,
  media_categories_formats: 100,
  multi_ref_complex_similar: 100,
  explore_mood_hidden_gems: 100,
};

function canonicalFilters(filters: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(filters).sort()) {
    const val = filters[key];
    if (val === undefined || val === null || val === '') continue;
    sorted[key] = Array.isArray(val) ? [...val].map(String).sort() : val;
  }
  if (!sorted.category) sorted.category = 'everything';
  return JSON.stringify(sorted);
}

test('benchmark-dataset-v2.json contains 1,200 distinct cases with exact category counts and valid schema', () => {
  const datasetPath = resolve(process.cwd(), 'tests/fixtures/benchmark-dataset-v2.json');
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as BenchmarkDataset;

  assert.equal(dataset.schemaVersion, 'benchmark_dataset_v2');
  assert.equal(dataset.totalCases, 1200);
  assert.equal(dataset.cases.length, 1200);
  assert.equal(dataset.baselineSubsetCount, 120);

  const ids = new Set<string>();
  const signatures = new Set<string>();
  const counts: Record<string, number> = {};
  let baselineCount = 0;

  for (const item of dataset.cases) {
    assert.ok(typeof item.id === 'string' && item.id.length > 0, 'each case must have non-empty id');
    assert.ok(!ids.has(item.id), `duplicate case id: ${item.id}`);
    ids.add(item.id);

    assert.ok(item.categoryGroup in EXPECTED_CATEGORY_COUNTS, `unexpected categoryGroup: ${item.categoryGroup}`);
    counts[item.categoryGroup] = (counts[item.categoryGroup] || 0) + 1;

    assert.ok(VALID_MODES.has(item.mode), `invalid mode ${item.mode} on ${item.id}`);
    assert.equal(typeof item.query, 'string', `query must be string on ${item.id}`);
    assert.equal(typeof item.filters, 'object', `filters must be object on ${item.id}`);
    assert.equal(typeof item.expect, 'object', `expect must be object on ${item.id}`);
    assert.equal(typeof item.baselineSubset, 'boolean', `baselineSubset must be boolean on ${item.id}`);
    if (item.baselineSubset) baselineCount += 1;

    const sig = `${item.mode}|${item.query.trim().toLowerCase().replace(/\s+/g, ' ')}|${canonicalFilters(item.filters)}|${item.explorePreset || ''}`;
    assert.ok(!signatures.has(sig), `duplicate case signature on ${item.id}: ${sig}`);
    signatures.add(sig);

    if (item.expect.runtimeLt !== undefined) {
      assert.equal(typeof item.expect.runtimeLt, 'number');
    }
    if (item.expect.runtimeMin !== undefined) {
      assert.equal(typeof item.expect.runtimeMin, 'number');
    }
    if (item.expect.yearMin !== undefined && item.expect.yearMax !== undefined) {
      assert.ok(
        Number(item.expect.yearMin) <= Number(item.expect.yearMax),
        `yearMin > yearMax on ${item.id}`,
      );
    }
  }

  assert.equal(baselineCount, 120);
  for (const [group, expected] of Object.entries(EXPECTED_CATEGORY_COUNTS)) {
    assert.equal(counts[group], expected, `expected ${expected} cases in ${group}, got ${counts[group]}`);
  }
});

test('benchmark-dataset-v2.json conflict expectations stay consistent with Reelmark subtype & constraint semantics', () => {
  const datasetPath = resolve(process.cwd(), 'tests/fixtures/benchmark-dataset-v2.json');
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as BenchmarkDataset;

  const ca047 = dataset.cases.find((item) => item.id === 'CA047');
  assert.ok(ca047, 'CA047 must exist');
  assert.equal(ca047.expect.expectConflict, false, 'CA047 documentaries under movies must not expect a conflict');
  assert.deepEqual(ca047.expect.allowedCategories, ['documentaries']);

  for (const item of dataset.cases) {
    const filters = item.filters as unknown as DiscoveryFilters;
    const category = typeof filters.category === 'string' ? filters.category : 'everything';
    const mediaResolution = resolveMediaConstraint(item.query, category);
    const hardResolution = resolveHardConstraints(item.query, {
      ...filters,
      category,
    });
    const hasEngineConflict = Boolean(mediaResolution.conflict || hardResolution.conflict);

    if (item.expect.expectConflict === true) {
      assert.equal(
        hasEngineConflict,
        true,
        `${item.id} expects a conflict ("${item.query}", filters=${JSON.stringify(item.filters)}), but the constraint resolver accepted it cleanly`,
      );
    } else if (item.expect.expectConflict === false) {
      assert.equal(
        hasEngineConflict,
        false,
        `${item.id} expects NO conflict ("${item.query}", filters=${JSON.stringify(item.filters)}), but got conflict: ${mediaResolution.conflict?.message || hardResolution.conflict}`,
      );
    }

    if (
      item.expect.runtimeMin !== undefined &&
      item.expect.runtimeMaxExclusive !== undefined &&
      !item.expect.expectConflict
    ) {
      assert.ok(
        Number(item.expect.runtimeMin) < Number(item.expect.runtimeMaxExclusive),
        `runtimeMin >= runtimeMaxExclusive on non-conflict case ${item.id}`,
      );
    }
  }
});

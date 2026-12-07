import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
  AB_EVALUATION_CASES,
  scoreAbPredictions,
} from '../scripts/ab-eval-models.mjs';
import {
  aggregate,
  buildHumanJudgmentIndex,
  classifyNimOutcome,
  evaluateQuery,
  runOfflineReplay,
} from '../scripts/evaluate-recommender.mjs';

function makeDiscoveredItem(overrides: Record<string, unknown> = {}) {
  return {
    itemKey: 'test-item::2015',
    title: 'Test Title',
    category: 'movies',
    candidateKind: 'movie',
    year: 2015,
    runtimeMinutes: 105,
    country: 'United Kingdom',
    language: 'English',
    creators: 'Director',
    format: 'live_action',
    genres: ['Mystery'],
    moods: ['tense'],
    themes: ['investigation'],
    summary: 'A British mystery thriller about a missing person in a coastal village.',
    rationale: 'Retrieved evidence: synopsis supports mystery investigation.',
    fitFactors: ['Premise (+20)'],
    obscurityLabel: 'Cult / Indie',
    availabilityHint: null,
    posterUrl: null,
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Test_Title', title: 'Test Title', verified: true}],
    matchScore: 72,
    confidence: 'medium',
    catalogVerified: true,
    constraintsVerified: true,
    verificationStatus: 'fully_verified',
    verifiedBySources: true,
    scoreBreakdown: {
      premiseSimilarity: 20,
      genreAlignment: 15,
      narrativeSimilarity: 15,
      characterSimilarity: 12,
      moodAtmosphere: 10,
      userPreferences: 0,
      confidence: 'medium',
      evidenceCount: 2,
      evidenceDetails: [{dimension: 'premise', provider: 'Wikipedia', field: 'synopsis', excerpt: 'mystery thriller'}],
    },
    ...overrides,
  };
}

test('Evaluator never auto-passes empty terms as semantic relevance and marks lexicalDiagnostics inapplicable', () => {
  const item = {
    id: 'TEST_EMPTY_TERMS',
    categoryGroup: 'casual_vague',
    mode: 'quick_picks',
    query: '',
    filters: {category: 'everything'},
    expect: {terms: []},
  };
  const ev = evaluateQuery(
    item,
    {
      ok: true,
      status: 200,
      latencyMs: 500,
      data: {
        results: [makeDiscoveredItem()],
        sourcesConsulted: [],
      },
    },
    {nimConfigured: true, nimModel: 'test'},
    90000,
    null,
  );
  assert.equal(ev.lexicalDiagnostics.applicable, false);
  assert.equal(ev.lexicalDiagnostics.termHitAny, null);
  assert.equal(ev.lexicalDiagnostics.termCoverageTop5, null);
  assert.equal(ev.humanJudgedRelevance.hasJudgments, false);
  assert.equal(ev.humanJudgedRelevance.precisionAt3, null, 'unjudged must return null/N/A');
  assert.equal(ev.confidenceCalibration.status, 'insufficient_judgments');
});

test('Evaluator never rewards 1 result with P@3=1.0 and catches non-title junk + constraint independence', () => {
  const judgments = buildHumanJudgmentIndex({
    schemaVersion: 'test',
    rubric: {relevantThreshold: 2},
    judgments: [
      {queryId: 'Q1', title: 'Irrelevant Comedy', relevance: 0, rationale: 'Off-topic'},
      {queryId: 'Q2', title: 'Wrong Year British Mystery', relevance: 3, rationale: 'Thematically great'},
    ],
  });

  // 1) Single judged item -> precisionAt3 must be null (cannot earn P@3=1.0), and junk title fails integrity
  const singleJunk = evaluateQuery(
    {id: 'Q1', categoryGroup: 'casual_vague', mode: 'quick_picks', query: 'funny movie', filters: {category: 'movies'}, expect: {}},
    {
      ok: true,
      status: 200,
      latencyMs: 400,
      data: {
        results: [
          makeDiscoveredItem({
            title: '20 Rare 1980s Comedies Nobody Talks About',
            verifiedBySources: false,
            confidence: 'low',
          }),
        ],
        sourcesConsulted: [],
      },
    },
    {nimConfigured: false},
    90000,
    judgments,
  );
  assert.equal(singleJunk.humanJudgedRelevance.precisionAt3, null, '1 result must never claim P@3=1.0');
  assert.equal(singleJunk.v2.precisionAt3, null);
  assert.equal(singleJunk.automatedIntegrity.grade, 'fail');
  assert.ok(singleJunk.automatedIntegrity.suspiciousNonTitleResults.length === 1);

  // 2) Relevant by human judgment (relevance=3), but hard constraint violation STILL fails automatedIntegrity
  const constraintFail = evaluateQuery(
    {
      id: 'Q2',
      categoryGroup: 'multi_constraint',
      mode: 'quick_picks',
      query: 'British mystery from the 2010s',
      filters: {category: 'movies'},
      expect: {yearMin: 2010, yearMax: 2019, country: 'United Kingdom'},
    },
    {
      ok: true,
      status: 200,
      latencyMs: 400,
      data: {
        results: [makeDiscoveredItem({title: 'Wrong Year British Mystery', year: 1995})],
        sourcesConsulted: [],
      },
    },
    {nimConfigured: true},
    90000,
    judgments,
  );
  assert.equal(constraintFail.humanJudgedRelevance.observedJudgedPrecision, 1);
  assert.equal(constraintFail.automatedIntegrity.grade, 'fail', 'Hard constraints remain independent of human judgment');
  assert.ok(constraintFail.automatedIntegrity.hardConstraintViolations.some((v: string) => v.includes('year=1995')));
});

test('Evaluator computes exact human-judged P@3 and calibration ECE/Brier only when judged coverage warrants', () => {
  const judgments = buildHumanJudgmentIndex({
    schemaVersion: 'test',
    rubric: {relevantThreshold: 2},
    judgments: [
      {queryId: 'Q3', title: 'Pick One', relevance: 3},
      {queryId: 'Q3', title: 'Pick Two', relevance: 2},
      {queryId: 'Q3', title: 'Pick Three', relevance: 0},
    ],
  });

  const res = evaluateQuery(
    {id: 'Q3', categoryGroup: 'similar_to', mode: 'similar_to', query: 'movies like Arrival', filters: {category: 'movies'}, expect: {}},
    {
      ok: true,
      status: 200,
      latencyMs: 300,
      data: {
        results: [
          makeDiscoveredItem({title: 'Pick One', confidence: 'high'}),
          makeDiscoveredItem({title: 'Pick Two', confidence: 'medium'}),
          makeDiscoveredItem({title: 'Pick Three', confidence: 'low', verifiedBySources: false}),
        ],
        sourcesConsulted: [],
      },
    },
    {nimConfigured: true},
    90000,
    judgments,
  );
  assert.equal(res.humanJudgedRelevance.precisionAt3, 0.667);
  assert.equal(res.humanJudgedRelevance.precisionAt5, null, 'top3 has only 3 items so P@5 must remain N/A');
  assert.equal(res.confidenceCalibration.status, 'computed');
  assert.ok(typeof res.confidenceCalibration.ece === 'number');
  assert.ok(typeof res.confidenceCalibration.brierScore === 'number');
});

test('classifyNimOutcome distinguishes 66-query evidence-gate rejections from real technical NIM failures', () => {
  const evGateHistorical = classifyNimOutcome(
    {
      nimConfigured: true,
      analysisStageSuccess: true,
      rankingStageSuccess: false,
      analysisStatusCategory: 'ok',
      rankingStatusCategory: 'invalid_response',
      fallbackReason: 'NIM ranking returned no verified picks above minimum confidence threshold.',
    },
    'deterministic-metadata-fallback',
    true,
  );
  assert.equal(evGateHistorical.outcome, 'valid_model_response_all_candidates_rejected_by_evidence_gate');
  assert.equal(evGateHistorical.technicalFailure, false);
  assert.equal(evGateHistorical.evidenceGateRejectedAllCandidates, true);

  const realParseError = classifyNimOutcome(
    {
      nimConfigured: true,
      analysisStageSuccess: false,
      rankingStageSuccess: true,
      analysisStatusCategory: 'invalid_response',
      rankingStatusCategory: 'ok',
      fallbackReason: 'NIM JSON output could not be parsed.',
    },
    'deterministic-metadata-fallback',
    true,
  );
  assert.equal(realParseError.outcome, 'invalid_response');
  assert.equal(realParseError.technicalFailure, true);
});

test('Offline replay runs with zero network calls and cleanly updates grades without modifying input', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'reelmark-replay-test-'));
  const inDir = join(tempRoot, 'hist');
  const outDir = join(tempRoot, 'out');
  await import('node:fs/promises').then((fs) => fs.mkdir(inDir, {recursive: true}));

  const historicalRecord = {
    id: 'CA047',
    categoryGroup: 'contradictory_adversarial',
    baselineSubset: false,
    input: {mode: 'quick_picks', query: 'documentaries only about chess', filters: {category: 'movies'}},
    httpStatus: 200,
    latencyMs: 1200,
    providerExecution: {aiProviderUsed: 'nvidia-nim', fallbackUsed: false, diagnostics: {nimConfigured: true, analysisStageSuccess: true, rankingStageSuccess: true}},
    rawResponse: {
      results: [
        makeDiscoveredItem({
          title: 'Bobby Fischer Against the World',
          category: 'documentaries',
          year: 2011,
          summary: 'A 2011 documentary film about chess grandmaster Bobby Fischer.',
        }),
      ],
      sourcesConsulted: [],
    },
    evaluation: {v2: {grade: 'fail'}},
  };
  const replayPath = join(inDir, 'records.jsonl');
  await writeFile(replayPath, JSON.stringify(historicalRecord) + '\n');

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('Offline replay MUST NOT make network fetch calls!');
  }) as typeof fetch;

  try {
    const res = await runOfflineReplay({
      replayPath,
      outDir,
      judgmentsPath: undefined,
      disableJudgments: true,
    });
    assert.equal(res.agg.summary.totalQueries, 1);
    assert.equal(res.comparison.transitions['fail->pass'], 1, 'CA047 should flip from fail to pass cleanly');
    const summaryText = await readFile(join(outDir, 'summary.json'), 'utf8');
    assert.ok(summaryText.includes('"replayMode": true'));
  } finally {
    globalThis.fetch = originalFetch;
    await rm(tempRoot, {recursive: true, force: true});
  }
});

test('AB model harness grader detects superficial IP/keyword traps accurately without model self-judging', () => {
  const preds = {
    AB01_multi_ref_shogun_andor: {validJson: true, picks: [{index: 1, premiseSimilarity: 20, genreAlignment: 18, superficialOnly: false}]}, // Mandalorian trap
    AB02_modifier_inception_easier: {validJson: true, picks: [{index: 0, premiseSimilarity: 21, genreAlignment: 16}]},
    AB03_cross_medium_ex_machina_her: {validJson: true, picks: [{index: 0, premiseSimilarity: 22, genreAlignment: 15}]},
    AB04_keyword_trap_space_isolation: {validJson: true, picks: [{index: 0, premiseSimilarity: 21, genreAlignment: 16}]},
    AB05_multi_ref_parasite_get_out: {validJson: true, picks: [{index: 0, premiseSimilarity: 22, genreAlignment: 16}]},
    AB06_multi_ref_reacher_tracker_humor: {validJson: true, picks: [{index: 0, premiseSimilarity: 22, genreAlignment: 16}]},
  };
  const scored = scoreAbPredictions(AB_EVALUATION_CASES, preds);
  assert.equal(scored.trapSelections, 1);
  assert.equal(scored.superficialCapComplianceRate, 0, 'Mandalorian scored 38 (>28) with superficialOnly=false violates cap');
  assert.equal(scored.jsonValidityRate, 1);
  assert.equal(aggregate([], {runId: 'empty'}).summary.totalQueries, 0);
});

test('Human judgment lookup prioritizes exact itemKey, avoids duplicate-title overwrites, and reports ambiguity (PG003 The Bridge 2011 vs 2018)', async () => {
  const bridge2011 = {
    queryId: 'PG003',
    title: 'The Bridge',
    itemKey: 'the bridge::2011',
    relevance: 3,
    rationale: 'Scandinavian original',
  };
  const bridge2018 = {
    queryId: 'PG003',
    title: 'The Bridge',
    itemKey: 'the bridge::2018',
    relevance: 1,
    rationale: 'Malaysian adaptation',
  };

  for (const judgmentsOrder of [
    [bridge2011, bridge2018],
    [bridge2018, bridge2011],
  ]) {
    const index = buildHumanJudgmentIndex({
      schemaVersion: 'test_bridge',
      rubric: {relevantThreshold: 2},
      judgments: judgmentsOrder,
    });

    assert.equal(index.totalJudgedPairs, 2);
    assert.equal(index.uniqueQueriesWithJudgments, 1);
    assert.equal(index.ambiguousTitleGroups.length, 1);
    assert.equal(index.ambiguousTitleGroups[0].queryId, 'PG003');
    assert.equal(index.ambiguousTitleGroups[0].normalizedTitle, 'the bridge');
    assert.equal(index.ambiguousRecordCount, 2);

    // Distinct itemKeys resolve cleanly regardless of insertion order
    const m2011 = index.lookup('PG003', {title: 'The Bridge', itemKey: 'the bridge::2011'});
    const m2018 = index.lookup('PG003', {title: 'The Bridge', itemKey: 'the bridge::2018'});
    assert.equal(m2011?.relevance, 3);
    assert.equal(m2018?.relevance, 1);

    // Unqualified or mismatched itemKey must NOT silently fall back to an ambiguous title
    const ambiguousFallback = index.lookupDetailed('PG003', {title: 'The Bridge', itemKey: ''});
    assert.equal(ambiguousFallback.record, null);
    assert.equal(ambiguousFallback.ambiguous, true);
    assert.equal(ambiguousFallback.status, 'ambiguous_title');
  }

  // Verify evaluateQuery + aggregate report rank coverage, ambiguity counts, and relevance distribution
  const fixtureRaw = await readFile(join(process.cwd(), 'tests/fixtures/human-judgments-v1.json'), 'utf8');
  const fixtureIndex = buildHumanJudgmentIndex(JSON.parse(fixtureRaw));
  assert.equal(fixtureIndex.totalJudgedPairs, 65);
  assert.ok(fixtureIndex.ambiguousTitleGroups.some((g: {queryId: string; normalizedTitle: string}) => g.queryId === 'PG003' && g.normalizedTitle === 'the bridge'));

  const evPg003 = evaluateQuery(
    {id: 'PG003', categoryGroup: 'plot_genre_taste', mode: 'quick_picks', query: 'bleak Scandinavian crime series', filters: {category: 'television_series'}, expect: {}},
    {
      ok: true,
      status: 200,
      latencyMs: 250,
      data: {
        results: [
          makeDiscoveredItem({title: 'The Bridge', itemKey: 'the bridge::2011', year: 2011}),
          makeDiscoveredItem({title: 'The Bridge', itemKey: 'the bridge::2018', year: 2018}),
          makeDiscoveredItem({title: 'The Bridge', itemKey: 'the bridge::2025', year: 2025}),
          makeDiscoveredItem({title: 'Unmatched Series', itemKey: 'unmatched::2020', year: 2020}),
        ],
        sourcesConsulted: [],
      },
    },
    {nimConfigured: true},
    90000,
    fixtureIndex,
  );
  assert.equal(evPg003.humanJudgedRelevance.judgedCountTotal, 2);
  assert.equal(evPg003.humanJudgedRelevance.ambiguousLookupCount, 1);
  assert.equal(evPg003.humanJudgedRelevance.unmatchedCount, 1);
  assert.equal(evPg003.humanJudgedRelevance.judgedItems[0].relevance, 3);
  assert.equal(evPg003.humanJudgedRelevance.judgedItems[1].relevance, 1);
  assert.equal(evPg003.humanJudgedRelevance.relevanceDistribution[3], 1);
  assert.equal(evPg003.humanJudgedRelevance.relevanceDistribution[1], 1);

  const agg = aggregate([{id: 'PG003', categoryGroup: 'plot_genre_taste', input: {mode: 'quick_picks', query: 'x'}, latencyMs: 250, rawResponse: {results: [{}, {}, {}, {}]}, evaluation: evPg003}], {runId: 'test'}, fixtureIndex);
  assert.equal(agg.summary.humanJudgedRelevance.totalJudgedPairs, 65);
  assert.equal(agg.summary.humanJudgedRelevance.ambiguousLookupMatchesCount, 1);
  assert.equal(agg.summary.humanJudgedRelevance.unmatchedResultsCount, 1);
  assert.equal(agg.summary.humanJudgedRelevance.coverageAtRank1.coveredQueries, 1);
  assert.equal(agg.summary.humanJudgedRelevance.relevanceDistribution[3], 1);
  assert.equal(agg.summary.humanJudgedRelevance.relevanceDistribution[1], 1);
});


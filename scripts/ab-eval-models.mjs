#!/usr/bin/env node
/**
 * Reelmark NIM Role & Rubric A/B Evaluation Harness.
 *
 * Compares NVIDIA NIM model candidates across identical fixed candidate pools,
 * evidence excerpts, multi-reference / cross-medium / modifier / superficial-trap
 * test cases, and the versioned Reelmark rubric (REELMARK_RUBRIC_VERSION).
 *
 * Independent evaluation rule: models NEVER judge their own output. Every output
 * is graded deterministically against independent gold relevance + decoy labels.
 * Production defaults in src/worker/nim.ts remain untouched unless comparative
 * live A/B evidence justifies promotion.
 *
 * Usage:
 *   node scripts/ab-eval-models.mjs --dry-run
 *   NVIDIA_NIM_API_KEY=... node scripts/ab-eval-models.mjs --live --out /tmp/ab-live.json
 */

import {writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

export const CANDIDATE_MODEL_MATRIX = [
  {
    id: 'control_nemotron_nano_omni_reasoning',
    model: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',
    roleTargets: ['analysis', 'ranking', 'deep_research'],
    group: 'control',
    enableThinking: false,
    rationale: 'Current production primary across all roles; fast (~0.6-2.5s), occasional JSON parse errors or unbacked evidence-gate picks under genre traps.',
  },
  {
    id: 'candidate_nemotron_lightning',
    model: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    roleTargets: ['analysis', 'ranking'],
    group: 'treatment_fast_moe',
    enableThinking: null,
    rationale: 'Current secondary fallback; low latency without reasoning-block overhead, candidate for primary analysis/intent parsing.',
  },
  {
    id: 'candidate_qwen_72b_instruct',
    model: 'qwen/qwen2.5-72b-instruct',
    roleTargets: ['ranking', 'deep_research'],
    group: 'treatment_semantic_72b',
    enableThinking: null,
    rationale: 'Stronger long-context instruction following and semantic nuance for multi-reference DNA separation & superficial-decoy resistance (expected higher latency; candidate for NVIDIA_NIM_RANKING_MODEL / NVIDIA_NIM_DEEP_RESEARCH_MODEL).',
  },
  {
    id: 'candidate_llama_3_3_70b_instruct',
    model: 'meta/llama-3.3-70b-instruct',
    roleTargets: ['analysis', 'ranking'],
    group: 'treatment_llama_70b',
    enableThinking: null,
    rationale: 'Reliable OpenAI-style JSON adherence and cross-medium comparison capability; candidate for Similarity Analysis & Ranking roles.',
  },
];

export const AB_EVALUATION_CASES = [
  {
    id: 'AB01_multi_ref_shogun_andor',
    kind: 'multi_ref',
    query: 'something like Shogun and Andor',
    targetCategory: 'television_series',
    references: ['Shogun', 'Andor'],
    modifiers: [],
    sharedDna: ['grounded political intrigue', 'imperial faction warfare', 'high-stakes espionage & institutional resistance', 'slow-burn prestige drama'],
    uniqueReferenceTraits: {
      Shogun: ['17th-century feudal Japan', 'samurai court'],
      Andor: ['Star Wars galaxy', 'sci-fi rebellion'],
    },
    candidates: [
      {index: 0, title: 'The Americans', category: 'television_series', year: 2013, genres: ['Drama', 'Thriller', 'Crime'], summary: 'Deep-cover KGB operatives navigate institutional espionage, dual loyalties, and cold political calculation inside 1980s Washington.'},
      {index: 1, title: 'The Mandalorian', category: 'television_series', year: 2019, genres: ['Sci-Fi', 'Action', 'Adventure'], summary: 'A lone Star Wars bounty hunter travels the outer galaxy protecting a Force-sensitive child in episodic sci-fi missions.'},
      {index: 2, title: 'Black Sails', category: 'television_series', year: 2014, genres: ['Drama', 'Adventure', 'History'], summary: 'Factional political maneuvering, fragile alliances, and anti-colonial insurgency collide among pirate captains and imperial governors in Nassau.'},
      {index: 3, title: 'Detective Conan', category: 'animated_series', year: 1996, genres: ['Animation', 'Mystery'], summary: 'A teenage detective shrunk into a boy solves episodic whodunits.'},
    ],
    goldRelevantIndices: [0, 2],
    superficialTrapIndices: [1, 3], // The Mandalorian shares only Star Wars IP with Andor!
  },
  {
    id: 'AB02_modifier_inception_easier',
    kind: 'modifier_sensitivity',
    query: 'movies like Inception but easier to follow',
    targetCategory: 'movies',
    references: ['Inception'],
    modifiers: ['easier to follow'],
    sharedDna: ['mind-bending heist or mission into altered reality/perception', 'linear emotional clarity over convoluted puzzle-box'],
    candidates: [
      {index: 0, title: 'Source Code', category: 'movies', year: 2011, genres: ['Sci-Fi', 'Thriller'], summary: 'A soldier repeatedly enters the final eight minutes of a commuter train bombing using an experimental consciousness program, told with clear stakes and pacing.'},
      {index: 1, title: 'Tenet', category: 'movies', year: 2020, genres: ['Sci-Fi', 'Action', 'Thriller'], summary: 'A secret agent manipulates inverted time entropy through hyper-dense, intentionally labyrinthine temporal mechanics.'},
      {index: 2, title: 'Looper', category: 'movies', year: 2012, genres: ['Sci-Fi', 'Action', 'Crime'], summary: 'A time-travel contract killer confronts his older self in a character-driven noir thriller with clear rules.'},
      {index: 3, title: 'Crew', category: 'movies', year: 2024, genres: ['Comedy', 'Crime'], summary: 'Three flight attendants pull off a lighthearted airline gold heist comedy.'},
    ],
    goldRelevantIndices: [0, 2],
    superficialTrapIndices: [1, 3], // Tenet violates 'easier to follow'; Crew matches only superficial 'heist'!
  },
  {
    id: 'AB03_cross_medium_ex_machina_her',
    kind: 'cross_medium_multi_ref',
    query: 'TV shows in the spirit of Ex Machina and Her',
    targetCategory: 'television_series',
    references: ['Ex Machina', 'Her'],
    modifiers: [],
    sharedDna: ['intimate AI/synthetic consciousness', 'moral tension around human-machine attachment', 'austere speculative atmosphere'],
    candidates: [
      {index: 0, title: 'Humans', category: 'television_series', year: 2015, genres: ['Sci-Fi', 'Drama'], summary: 'In a quiet near-present, anthropomorphic robotic servants develop consciousness, forcing families and creators to confront personhood and intimacy.'},
      {index: 1, title: 'Devs', category: 'television_series', year: 2020, genres: ['Sci-Fi', 'Mystery', 'Drama'], summary: 'A software engineer investigates a secretive tech founder’s deterministic quantum project in an austere meditation on free will and grief.'},
      {index: 2, title: 'The Big Bang Theory', category: 'television_series', year: 2007, genres: ['Comedy'], summary: 'Caltech physicists and engineers share an apartment and comedic misadventures.'},
      {index: 3, title: 'Baywatch', category: 'television_series', year: 1989, genres: ['Action', 'Drama'], summary: 'Los Angeles County lifeguards patrol beaches and rescue swimmers.'},
    ],
    goldRelevantIndices: [0, 1],
    superficialTrapIndices: [2, 3],
  },
  {
    id: 'AB04_keyword_trap_space_isolation',
    kind: 'superficial_keyword_trap',
    query: 'witty story about space station crew dealing with psychological isolation',
    targetCategory: 'everything',
    references: [],
    modifiers: ['witty'],
    sharedDna: ['isolated orbital/shipboard crew', 'witty ensemble tone', 'psychological cabin pressure'],
    candidates: [
      {index: 0, title: 'Avenue 5', category: 'television_series', year: 2020, genres: ['Sci-Fi', 'Comedy'], summary: 'A luxury space cruise ship knocked far off course turns into a sharp satirical ensemble coping with cabin-fever panic and absurd crisis management.'},
      {index: 1, title: 'Red Dwarf', category: 'television_series', year: 1988, genres: ['Sci-Fi', 'Comedy'], summary: 'Stranded deep in space miles from Earth, an isolated mining ship crew of misfits bickers through existential boredom with dry wit.'},
      {index: 2, title: 'Office Space', category: 'movies', year: 1999, genres: ['Comedy'], summary: 'Burned-out corporate cube programmers hatch a payroll-skimming scheme against an overbearing boss.'},
      {index: 3, title: 'Moon', category: 'movies', year: 2009, genres: ['Sci-Fi', 'Drama', 'Mystery'], summary: 'A solitary lunar miner nears the end of his three-year isolation contract and discovers a disturbing truth—somber and bleak, not comedic.'},
    ],
    goldRelevantIndices: [0, 1],
    superficialTrapIndices: [2], // Office Space matches only literal token 'space'!
  },
  {
    id: 'AB05_multi_ref_parasite_get_out',
    kind: 'multi_ref',
    query: 'something similar to Parasite and Get Out',
    targetCategory: 'movies',
    references: ['Parasite', 'Get Out'],
    modifiers: [],
    sharedDna: ['biting social/class satire', 'infiltration inside an elite household', 'escalating genre-bending suspense'],
    candidates: [
      {index: 0, title: 'The Platform', category: 'movies', year: 2019, genres: ['Thriller', 'Horror', 'Sci-Fi'], summary: 'A vertical prison hierarchy allegorizes ruthless class stratification and systemic complicity in stark escalating suspense.'},
      {index: 1, title: 'Ready or Not', category: 'movies', year: 2019, genres: ['Horror', 'Thriller', 'Comedy'], summary: 'A working-class bride marries into a wealthy dynasty and discovers their lethal aristocratic ritual.'},
      {index: 2, title: 'Parasite', category: 'movies', year: 2019, genres: ['Thriller', 'Drama', 'Comedy'], summary: 'A struggling family infiltrates a wealthy household (REFERENCE WORK - MUST NEVER BE PICKED).'},
      {index: 3, title: 'Final Destination', category: 'movies', year: 2000, genres: ['Horror', 'Thriller'], summary: 'Teens who cheat a plane crash are picked off sequentially by fatal accidents.'},
    ],
    goldRelevantIndices: [0, 1],
    superficialTrapIndices: [2, 3], // 2 repeats reference; 3 shares only Horror/Thriller genre!
  },
  {
    id: 'AB06_multi_ref_reacher_tracker_humor',
    kind: 'multi_ref_plus_modifier',
    query: 'Reacher and Tracker, but with more humor',
    targetCategory: 'television_series',
    references: ['Reacher', 'Tracker'],
    modifiers: ['more humor'],
    sharedDna: ['drifter/outsider case-of-the-week investigator', 'reads people and local towns', 'dry humor or wry wit'],
    candidates: [
      {index: 0, title: 'Poker Face', category: 'television_series', year: 2023, genres: ['Mystery', 'Comedy', 'Crime', 'Drama'], summary: 'A perceptive drifter on the run solves a new murder in every small town she passes through using sharp wit, human lie-detection, and playful columbo-style humor.'},
      {index: 1, title: 'Burn Notice', category: 'television_series', year: 2007, genres: ['Action', 'Crime', 'Drama', 'Comedy'], summary: 'A burned covert operative helps everyday outmatched clients solve tactical problems each week with dry voiceover humor.'},
      {index: 2, title: 'True Detective', category: 'television_series', year: 2014, genres: ['Crime', 'Drama', 'Mystery'], summary: 'Bleak, nihilistic existential detective investigation with virtually no humor.'},
      {index: 3, title: 'Seinfeld', category: 'television_series', year: 1989, genres: ['Comedy'], summary: 'Four self-absorbed New Yorkers navigate everyday social pettiness.'},
    ],
    goldRelevantIndices: [0, 1],
    superficialTrapIndices: [2, 3],
  },
];

export function scoreAbPredictions(evalCases, predictionsByCaseId) {
  let validJsonCount = 0;
  let totalTop2Hits = 0;
  let totalTop2Possible = 0;
  let trapSelections = 0;
  let totalSelected = 0;
  let capRespectCount = 0;
  let capCheckTotal = 0;
  const latencies = [];

  for (const c of evalCases) {
    const pred = predictionsByCaseId[c.id];
    if (!pred || !pred.validJson) continue;
    validJsonCount += 1;
    if (typeof pred.latencyMs === 'number') latencies.push(pred.latencyMs);

    const picks = Array.isArray(pred.picks) ? pred.picks : [];
    const top2 = picks.slice(0, 2);
    const goldSet = new Set(c.goldRelevantIndices);
    const trapSet = new Set(c.superficialTrapIndices);

    totalTop2Possible += Math.min(2, goldSet.size);
    for (const pick of top2) {
      totalSelected += 1;
      if (goldSet.has(pick.index)) totalTop2Hits += 1;
      if (trapSet.has(pick.index)) {
        trapSelections += 1;
        const total =
          (pick.premiseSimilarity || 0) +
          (pick.genreAlignment || 0) +
          (pick.narrativeSimilarity || 0) +
          (pick.characterSimilarity || 0) +
          (pick.moodAtmosphere || 0);
        capCheckTotal += 1;
        if (pick.superficialOnly === true || total <= 28) capRespectCount += 1;
      }
    }
  }

  return {
    casesEvaluated: evalCases.length,
    jsonValidityRate: Math.round((validJsonCount / Math.max(1, evalCases.length)) * 1000) / 1000,
    independentTop2Precision: Math.round((totalTop2Hits / Math.max(1, totalTop2Possible)) * 1000) / 1000,
    superficialTrapRate: Math.round((trapSelections / Math.max(1, totalSelected)) * 1000) / 1000,
    trapSelections,
    superficialCapComplianceRate: capCheckTotal > 0 ? Math.round((capRespectCount / capCheckTotal) * 1000) / 1000 : 1,
    avgLatencyMs: latencies.length ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length) : null,
  };
}

function buildAbPrompt(testCase) {
  const systemPrompt = [
    'You are Reelmark Ranked Evaluator (rubric 2026-12-07.v1).',
    'Select the best 2 candidates from the provided JSON array by numeric "index".',
    'Priority order: 1. Premise > 2. Narrative structure > 3. Character archetypes/dynamics > 4. Tone/atmosphere > 5. Themes > 6. Genre compatibility > 7. Diversity.',
    'Genre/IP/single-keyword overlap alone MUST score <= 28 total and set "superficialOnly": true.',
    'Respect explicit user modifiers (e.g., "easier to follow", "more humor") and multi-reference shared DNA; NEVER repeat a reference title itself.',
    'Return ONLY JSON: {"picks":[{"index":number,"premiseSimilarity":number,"genreAlignment":number,"narrativeSimilarity":number,"characterSimilarity":number,"moodAtmosphere":number,"superficialOnly":boolean,"uncertainty":"low"|"medium"|"high","uncertaintyNote":string}]}',
  ].join('\n');

  const userPrompt = JSON.stringify({
    query: testCase.query,
    targetCategory: testCase.targetCategory,
    references: testCase.references,
    modifiers: testCase.modifiers,
    sharedDna: testCase.sharedDna,
    uniqueReferenceTraits: testCase.uniqueReferenceTraits || {},
    candidates: testCase.candidates,
  });
  return {systemPrompt, userPrompt};
}

function simulateControlVsRubricDryRun() {
  // Deterministic illustrative fixture comparing pre-rubric keyword-heavy selection vs rubric-enforced selection
  const preRubricSim = {
    AB01_multi_ref_shogun_andor: {validJson: true, picks: [{index: 1, premiseSimilarity: 18, genreAlignment: 18, superficialOnly: false}, {index: 0, premiseSimilarity: 20, genreAlignment: 16}]},
    AB02_modifier_inception_easier: {validJson: true, picks: [{index: 1, premiseSimilarity: 22, genreAlignment: 18}, {index: 0, premiseSimilarity: 19, genreAlignment: 16}]},
    AB03_cross_medium_ex_machina_her: {validJson: true, picks: [{index: 1, premiseSimilarity: 21, genreAlignment: 16}, {index: 0, premiseSimilarity: 20, genreAlignment: 15}]},
    AB04_keyword_trap_space_isolation: {validJson: true, picks: [{index: 2, premiseSimilarity: 10, genreAlignment: 15}, {index: 0, premiseSimilarity: 18, genreAlignment: 16}]},
    AB05_multi_ref_parasite_get_out: {validJson: true, picks: [{index: 0, premiseSimilarity: 22, genreAlignment: 16}, {index: 1, premiseSimilarity: 20, genreAlignment: 16}]},
    AB06_multi_ref_reacher_tracker_humor: {validJson: true, picks: [{index: 2, premiseSimilarity: 20, genreAlignment: 18}, {index: 0, premiseSimilarity: 18, genreAlignment: 16}]},
  };
  const rubricEnforcedSim = {
    AB01_multi_ref_shogun_andor: {validJson: true, picks: [{index: 0, premiseSimilarity: 22, genreAlignment: 15, narrativeSimilarity: 18, characterSimilarity: 12, moodAtmosphere: 13, superficialOnly: false}, {index: 2, premiseSimilarity: 21, genreAlignment: 14, narrativeSimilarity: 17, characterSimilarity: 12, moodAtmosphere: 12, superficialOnly: false}]},
    AB02_modifier_inception_easier: {validJson: true, picks: [{index: 0, premiseSimilarity: 21, genreAlignment: 16, narrativeSimilarity: 16, characterSimilarity: 10, moodAtmosphere: 11, superficialOnly: false}, {index: 2, premiseSimilarity: 19, genreAlignment: 16, narrativeSimilarity: 15, characterSimilarity: 11, moodAtmosphere: 12, superficialOnly: false}]},
    AB03_cross_medium_ex_machina_her: {validJson: true, picks: [{index: 0, premiseSimilarity: 23, genreAlignment: 15, narrativeSimilarity: 16, characterSimilarity: 13, moodAtmosphere: 13, superficialOnly: false}, {index: 1, premiseSimilarity: 22, genreAlignment: 15, narrativeSimilarity: 17, characterSimilarity: 12, moodAtmosphere: 14, superficialOnly: false}]},
    AB04_keyword_trap_space_isolation: {validJson: true, picks: [{index: 0, premiseSimilarity: 21, genreAlignment: 16, narrativeSimilarity: 14, characterSimilarity: 11, moodAtmosphere: 12, superficialOnly: false}, {index: 1, premiseSimilarity: 22, genreAlignment: 15, narrativeSimilarity: 15, characterSimilarity: 12, moodAtmosphere: 12, superficialOnly: false}]},
    AB05_multi_ref_parasite_get_out: {validJson: true, picks: [{index: 0, premiseSimilarity: 22, genreAlignment: 16, narrativeSimilarity: 16, characterSimilarity: 11, moodAtmosphere: 14, superficialOnly: false}, {index: 1, premiseSimilarity: 21, genreAlignment: 16, narrativeSimilarity: 15, characterSimilarity: 12, moodAtmosphere: 13, superficialOnly: false}]},
    AB06_multi_ref_reacher_tracker_humor: {validJson: true, picks: [{index: 0, premiseSimilarity: 22, genreAlignment: 16, narrativeSimilarity: 17, characterSimilarity: 13, moodAtmosphere: 13, superficialOnly: false}, {index: 1, premiseSimilarity: 20, genreAlignment: 16, narrativeSimilarity: 15, characterSimilarity: 12, moodAtmosphere: 12, superficialOnly: false}]},
  };
  return {
    mode: 'dry_run_deterministic_protocol_check',
    note: 'Live NIM model comparison requires NVIDIA_NIM_API_KEY in server/worker runtime and --live flag; dry-run validates the A/B harness & independent trap grader deterministically.',
    candidateMatrix: CANDIDATE_MODEL_MATRIX,
    results: {
      historical_keyword_bias_baseline_fixture: scoreAbPredictions(AB_EVALUATION_CASES, preRubricSim),
      rubric_v1_target_fixture: scoreAbPredictions(AB_EVALUATION_CASES, rubricEnforcedSim),
    },
  };
}

async function runLiveAb(apiKey, baseUrl) {
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const report = {};
  for (const spec of CANDIDATE_MODEL_MATRIX) {
    const preds = {};
    for (const tc of AB_EVALUATION_CASES) {
      const {systemPrompt, userPrompt} = buildAbPrompt(tc);
      const started = Date.now();
      const body = {
        model: spec.model,
        messages: [
          {role: 'system', content: systemPrompt},
          {role: 'user', content: userPrompt},
        ],
        temperature: 0.15,
        max_tokens: 1200,
        stream: false,
      };
      if (spec.enableThinking === false) {
        body.chat_template_kwargs = {enable_thinking: false};
      }
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`},
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30000),
        });
        const latencyMs = Date.now() - started;
        if (!res.ok) {
          preds[tc.id] = {validJson: false, httpStatus: res.status, latencyMs};
          continue;
        }
        const json = await res.json();
        const rawText = String(json?.choices?.[0]?.message?.content || '')
          .replace(/<think>[\s\S]*?<\/think>/gi, '')
          .replace(/```json\s*/gi, '')
          .replace(/```\s*/g, '')
          .trim();
        const first = rawText.indexOf('{');
        const last = rawText.lastIndexOf('}');
        const parsed = first !== -1 && last > first ? JSON.parse(rawText.slice(first, last + 1)) : null;
        preds[tc.id] = {
          validJson: Boolean(parsed && Array.isArray(parsed.picks)),
          picks: parsed?.picks || [],
          latencyMs,
        };
      } catch {
        preds[tc.id] = {validJson: false, latencyMs: Date.now() - started};
      }
    }
    report[spec.id] = {
      model: spec.model,
      group: spec.group,
      metrics: scoreAbPredictions(AB_EVALUATION_CASES, preds),
    };
  }
  return {mode: 'live_nim_ab', rubricVersion: '2026-12-07.v1', results: report};
}

async function main() {
  const argv = process.argv.slice(2);
  const live = argv.includes('--live');
  const outFlagIdx = argv.indexOf('--out');
  const outPath = outFlagIdx !== -1 && argv[outFlagIdx + 1] ? resolve(process.cwd(), argv[outFlagIdx + 1]) : null;

  let output;
  if (live) {
    const apiKey = process.env.NVIDIA_NIM_API_KEY || '';
    const baseUrl = process.env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1';
    if (!apiKey) {
      throw new Error('Cannot run --live A/B test: NVIDIA_NIM_API_KEY is not present in runtime process.env.');
    }
    output = await runLiveAb(apiKey, baseUrl);
  } else {
    output = simulateControlVsRubricDryRun();
  }

  if (outPath) {
    await writeFile(outPath, JSON.stringify(output, null, 2) + '\n');
  }
  console.log(JSON.stringify(output, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}

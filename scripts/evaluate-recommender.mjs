#!/usr/bin/env node
/**
 * Reelmark recommender evaluation harness (v3: separated integrity, lexical diagnostics,
 * human-judged relevance, confidence calibration, and offline JSONL replay).
 *
 * Usage examples:
 *   node scripts/evaluate-recommender.mjs --subset baseline --run-id baseline-120 --concurrency 2
 *   node scripts/evaluate-recommender.mjs --replay /tmp/hist/records.jsonl --out-dir /tmp/replay-out
 *   node scripts/evaluate-recommender.mjs --replay /tmp/hist/records.jsonl --out-dir /tmp/replay-out --judgments tests/fixtures/human-judgments-v1.json
 *
 * Talks to POST /api/discover ONLY in live mode. In --replay mode, zero network requests are made.
 * Never persists workspace recoveryKey or API credentials.
 */

import {appendFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATASET_PATH = resolve(__dirname, '../tests/fixtures/benchmark-dataset-v2.json');
const DEFAULT_JUDGMENTS_PATH = resolve(__dirname, '../tests/fixtures/human-judgments-v1.json');

const NOMINAL_CONFIDENCE_WEIGHT = {
  high: 0.85,
  medium: 0.6,
  low: 0.35,
  insufficient: 0.15,
};

export function parseCliArgs(argv) {
  const args = {
    baseUrl: (process.env.EVAL_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    dataset: process.env.EVAL_DATASET || DEFAULT_DATASET_PATH,
    judgments: process.env.EVAL_JUDGMENTS || DEFAULT_JUDGMENTS_PATH,
    disableJudgments: false,
    replay: null,
    outDir: null,
    baselineSummary: null,
    subset: process.env.EVAL_SUBSET || 'baseline', // 'baseline' | 'all'
    limit: process.env.EVAL_LIMIT ? Number(process.env.EVAL_LIMIT) : null,
    offset: process.env.EVAL_OFFSET ? Number(process.env.EVAL_OFFSET) : 0,
    concurrency: Math.max(1, Number(process.env.EVAL_CONCURRENCY || 2)),
    requestTimeoutMs: Math.max(10000, Number(process.env.EVAL_REQUEST_TIMEOUT_MS || 150000)),
    slowThresholdMs: Math.max(10000, Number(process.env.EVAL_SLOW_THRESHOLD_MS || 90000)),
    runId: process.env.EVAL_RUN_ID || `eval-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    resume: false,
    retryFailures: false,
    workspaceRotateEvery: Math.max(5, Math.min(20, Number(process.env.EVAL_WORKSPACE_ROTATE || 18))),
  };

  for (let i = 0; i < argv.length; i += 1) {
    let token = argv[i];
    let value = argv[i + 1];
    let consumedNext = true;
    if (token.includes('=')) {
      const eqIdx = token.indexOf('=');
      value = token.slice(eqIdx + 1);
      token = token.slice(0, eqIdx);
      consumedNext = false;
    }

    if (token === '--base-url' && value) { args.baseUrl = value.replace(/\/+$/, ''); if (consumedNext) i += 1; }
    else if (token === '--dataset' && value) { args.dataset = resolve(process.cwd(), value); if (consumedNext) i += 1; }
    else if (token === '--judgments' && value) { args.judgments = resolve(process.cwd(), value); if (consumedNext) i += 1; }
    else if (token === '--no-judgments') { args.disableJudgments = true; }
    else if (token === '--replay' && value) { args.replay = resolve(process.cwd(), value); if (consumedNext) i += 1; }
    else if ((token === '--out-dir' || token === '--out') && value) { args.outDir = resolve(process.cwd(), value); if (consumedNext) i += 1; }
    else if (token === '--baseline-summary' && value) { args.baselineSummary = resolve(process.cwd(), value); if (consumedNext) i += 1; }
    else if (token === '--subset' && value) { args.subset = value; if (consumedNext) i += 1; }
    else if (token === '--limit' && value) { args.limit = Number(value); if (consumedNext) i += 1; }
    else if (token === '--offset' && value) { args.offset = Math.max(0, Number(value)); if (consumedNext) i += 1; }
    else if (token === '--concurrency' && value) { args.concurrency = Math.max(1, Number(value)); if (consumedNext) i += 1; }
    else if (token === '--timeout-ms' && value) { args.requestTimeoutMs = Math.max(10000, Number(value)); if (consumedNext) i += 1; }
    else if (token === '--slow-ms' && value) { args.slowThresholdMs = Math.max(10000, Number(value)); if (consumedNext) i += 1; }
    else if (token === '--run-id' && value) { args.runId = value; if (consumedNext) i += 1; }
    else if (token === '--resume') { args.resume = true; }
    else if (token === '--retry-failures') { args.retryFailures = true; }
  }
  return args;
}

const COUNTRY_ALIASES = {
  'united kingdom': ['united kingdom', 'uk', 'u.k.', 'britain', 'great britain', 'british', 'england', 'scotland', 'wales'],
  'united states': ['united states', 'usa', 'u.s.', 'u.s.a.', 'us', 'america', 'american'],
  'france': ['france', 'french'],
  'japan': ['japan', 'japanese'],
  'south korea': ['south korea', 'korea', 'korean', 'republic of korea'],
  'germany': ['germany', 'german'],
  'canada': ['canada', 'canadian'],
  'australia': ['australia', 'australian'],
  'ireland': ['ireland', 'irish'],
  'spain': ['spain', 'spanish'],
  'italy': ['italy', 'italian'],
  'denmark': ['denmark', 'danish'],
  'sweden': ['sweden', 'swedish'],
  'norway': ['norway', 'norwegian'],
  'india': ['india', 'indian'],
  'mexico': ['mexico', 'mexican'],
  'brazil': ['brazil', 'brazilian'],
};

const LANGUAGE_ALIASES = {
  'english': ['english', 'en', 'eng'],
  'japanese': ['japanese', 'ja', 'jpn'],
  'french': ['french', 'fr', 'fra', 'fre'],
  'korean': ['korean', 'ko', 'kor'],
  'spanish': ['spanish', 'es', 'spa'],
  'german': ['german', 'de', 'deu', 'ger'],
  'italian': ['italian', 'it', 'ita'],
  'mandarin': ['mandarin', 'chinese', 'zh', 'zho', 'chi'],
  'cantonese': ['cantonese', 'yue'],
  'hindi': ['hindi', 'hi', 'hin'],
  'portuguese': ['portuguese', 'pt', 'por'],
  'swedish': ['swedish', 'sv', 'swe'],
  'danish': ['danish', 'da', 'dan'],
};

function normalizeText(value) {
  return String(value ?? '').toLowerCase();
}

export function normalizedTitle(value) {
  return normalizeText(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function splitTokens(value) {
  return String(value ?? '')
    .toLowerCase()
    .split(/[,;/|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function matchesCountryValue(rawCountry, expectedCanonical) {
  const canon = normalizeText(expectedCanonical).trim();
  const aliases = COUNTRY_ALIASES[canon] || [canon];
  const tokens = splitTokens(rawCountry);
  return tokens.some((tok) => aliases.includes(tok) || aliases.some((a) => new RegExp(`\\b${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(tok)));
}

function matchesLanguageValue(rawLanguage, expectedCanonical) {
  const canon = normalizeText(expectedCanonical).trim();
  const aliases = LANGUAGE_ALIASES[canon] || [canon];
  const tokens = splitTokens(rawLanguage);
  return tokens.some((tok) => aliases.includes(tok));
}

function resultText(result) {
  return [
    result.title,
    result.summary,
    (result.genres || []).join(' '),
    (result.moods || []).join(' '),
    (result.themes || []).join(' '),
    result.creators,
    result.category,
    result.year,
    result.country,
    result.language,
  ].map(normalizeText).join(' ');
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function round3(val) {
  return Math.round(val * 1000) / 1000;
}

function round2(val) {
  return Math.round(val * 100) / 100;
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function fetchJson(url, init = {}, timeoutMs = 150000) {
  const started = performance.now();
  try {
    const response = await fetch(url, {...init, signal: AbortSignal.timeout(timeoutMs)});
    const text = await response.text();
    let data = null;
    let parseError = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (error) {
      parseError = error instanceof Error ? error.message : String(error);
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
      text: parseError ? text.slice(0, 2000) : undefined,
      parseError,
      latencyMs: Math.round(performance.now() - started),
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      latencyMs: Math.round(performance.now() - started),
    };
  }
}

async function initWorkspace(baseUrl) {
  const res = await fetchJson(`${baseUrl}/api/workspace/init`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
  }, 30000);
  if (!res.ok || !res.data?.recoveryKey) {
    throw new Error(`Workspace init failed (HTTP ${res.status}): ${res.error || res.text || 'no recoveryKey'}`);
  }
  return {
    workspaceId: res.data.workspaceId,
    recoveryKey: res.data.recoveryKey,
    nimConfigured: Boolean(res.data.nimConfigured),
    nimModel: res.data.nimModel,
    optionalSources: res.data.optionalSources || {},
  };
}

async function discover(baseUrl, credential, item, timeoutMs) {
  const payload = {
    mode: item.mode,
    query: item.query,
    filters: item.filters,
    ...(item.explorePreset ? {explorePreset: item.explorePreset} : {}),
  };
  let attempt = 0;
  let last = null;
  let activeCred = credential;
  while (attempt < 3) {
    attempt += 1;
    const res = await fetchJson(`${baseUrl}/api/discover`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Reelmark-Credential': activeCred.recoveryKey,
      },
      body: JSON.stringify(payload),
    }, timeoutMs);
    last = res;
    if (res.status !== 429) break;
    if (attempt === 1) {
      try {
        activeCred = await initWorkspace(baseUrl);
        continue;
      } catch {
        // fall through
      }
    }
    await sleep(61_000);
  }
  return {res: last, credential: activeCred};
}

export function buildHumanJudgmentIndex(judgmentData) {
  const rows = Array.isArray(judgmentData?.judgments) ? judgmentData.judgments : [];
  /** @type {Map<string, any[]>} */
  const byTitleKey = new Map();
  /** @type {Map<string, any[]>} */
  const byItemKey = new Map();
  const uniqueQueryIds = new Set();
  const relevanceDistribution = {0: 0, 1: 0, 2: 0, 3: 0};
  const relevantThreshold = Number(judgmentData?.rubric?.relevantThreshold ?? 2);

  for (const row of rows) {
    const qid = String(row.queryId || '').trim();
    if (!qid) continue;
    uniqueQueryIds.add(qid);

    const relNum = Number(row.relevance);
    if (relNum === 0 || relNum === 1 || relNum === 2 || relNum === 3) {
      relevanceDistribution[relNum] += 1;
    }

    if (row.itemKey) {
      const ik = `${qid}|${String(row.itemKey).trim().toLowerCase()}`;
      const list = byItemKey.get(ik) || [];
      list.push(row);
      byItemKey.set(ik, list);
    }

    const normT = normalizedTitle(row.title || '');
    if (normT) {
      const tk = `${qid}|${normT}`;
      const list = byTitleKey.get(tk) || [];
      list.push(row);
      byTitleKey.set(tk, list);
    }
  }

  /** @type {Array<{queryId: string; normalizedTitle: string; count: number; itemKeys: Array<string | null>; relevances: number[]}>} */
  const ambiguousTitleGroups = [];
  /** @type {Set<string>} */
  const ambiguousTitleKeys = new Set();
  for (const [tk, list] of byTitleKey.entries()) {
    if (list.length > 1) {
      ambiguousTitleKeys.add(tk);
      const sepIdx = tk.indexOf('|');
      ambiguousTitleGroups.push({
        queryId: tk.slice(0, sepIdx),
        normalizedTitle: tk.slice(sepIdx + 1),
        count: list.length,
        itemKeys: list.map((r) => (r.itemKey ? String(r.itemKey).trim() : null)),
        relevances: list.map((r) => Number(r.relevance)),
      });
    }
  }

  /** @type {Array<{queryId: string; itemKey: string; count: number; relevances: number[]}>} */
  const ambiguousItemKeyGroups = [];
  for (const [ik, list] of byItemKey.entries()) {
    if (list.length > 1) {
      const sepIdx = ik.indexOf('|');
      ambiguousItemKeyGroups.push({
        queryId: ik.slice(0, sepIdx),
        itemKey: ik.slice(sepIdx + 1),
        count: list.length,
        relevances: list.map((r) => Number(r.relevance)),
      });
    }
  }

  function lookupDetailed(queryId, result) {
    const qid = String(queryId || '').trim();
    if (!qid || !result) {
      return {status: 'unmatched', record: null, ambiguous: false};
    }

    // 1. Exact queryId + itemKey match ALWAYS takes precedence over title fallback
    const rawItemKey = String(result?.itemKey || '').trim().toLowerCase();
    if (rawItemKey) {
      const ik = `${qid}|${rawItemKey}`;
      const itemMatches = byItemKey.get(ik);
      if (itemMatches && itemMatches.length === 1) {
        return {status: 'matched_item_key', record: itemMatches[0], ambiguous: false};
      }
      if (itemMatches && itemMatches.length > 1) {
        return {status: 'ambiguous_item_key', record: null, ambiguous: true, candidates: itemMatches};
      }
    }

    // 2. Fall back to normalized title ONLY when unambiguous for this queryId
    const normT = normalizedTitle(result?.title || '');
    if (normT) {
      const tk = `${qid}|${normT}`;
      const titleMatches = byTitleKey.get(tk);
      if (titleMatches && titleMatches.length === 1) {
        return {status: 'matched_title_fallback', record: titleMatches[0], ambiguous: false};
      }
      if (titleMatches && titleMatches.length > 1) {
        return {status: 'ambiguous_title', record: null, ambiguous: true, candidates: titleMatches};
      }
    }

    return {status: 'unmatched', record: null, ambiguous: false};
  }

  return {
    schemaVersion: judgmentData?.schemaVersion || 'unknown',
    relevantThreshold,
    totalPairs: rows.length,
    totalJudgedPairs: rows.length,
    uniqueQueriesWithJudgments: uniqueQueryIds.size,
    relevanceDistribution,
    ambiguousTitleGroups,
    ambiguousItemKeyGroups,
    ambiguousRecordCount:
      ambiguousTitleGroups.reduce((s, g) => s + g.count, 0) +
      ambiguousItemKeyGroups.reduce((s, g) => s + g.count, 0),
    lookupDetailed,
    lookup(queryId, result) {
      return lookupDetailed(queryId, result).record;
    },
  };
}

export function detectSuspiciousNonTitle(result) {
  const title = String(result?.title || '').trim();
  const summary = String(result?.summary || '').trim();
  const lower = title.toLowerCase();
  const urls = (Array.isArray(result?.sources) ? result.sources : []).map((s) => String(s?.url || '').toLowerCase());

  if (/\bon\s+(?:instagram|facebook|tiktok|reddit|twitter|x|threads|lemon8):/i.test(title)) {
    return 'social_post';
  }
  if (/(?:instagram\.com|facebook\.com|reddit\.com|tiktok\.com|lemon8-app\.com|fandom\.com|amazon\.com)/i.test(urls.join(' '))) {
    return 'non_title_url_host';
  }
  if (/^(?:watch\s+.+\s+full\s+(?:movie|film|series)|\d{3,4}p\s+bluray|.*bluray.*(?:1080p|720p))/i.test(title)) {
    return 'piracy_or_stream_spam';
  }
  if (/\b(?:1080p|720p)\s+bluray\b|\bfansub\b|\bvhs[- ]rip\b/i.test(lower)) {
    return 'release_rip_listing';
  }
  if (
    /^(?:top\s+\d+|episode\s+#?\d+\s*:|\d{1,3}\s+(?:best|forgotten|rare|obscure|great|essential)\b|how to discover\b)/i.test(title) ||
    /\bis the genre in decline\?/i.test(title) ||
    /\s-\s*(?:newsbreak|collider|screen rant|screenrant|indiewire|variety|deadline|underground press|grokipedia)$/i.test(title)
  ) {
    return 'listicle_or_article_or_news';
  }
  if (/\b(?:brings critically acclaimed|quietly debuts on|opens its call for|oscar-qualifying animation festivals|filmfreeway)\b/i.test(lower)) {
    return 'press_release_or_festival_call';
  }
  if (/-\s*actor,\s*film,\s*voice,\s*show\b/i.test(lower)) {
    return 'seo_keyword_dump';
  }
  if (/\b(?:enigma puzzle|walkthrough|mission guide)\b/i.test(`${lower} ${summary.toLowerCase()}`) && /\bassassin's creed\b/i.test(lower)) {
    return 'video_game_guide';
  }
  if (/\b(?:techno|deep basslines|official music video|ambient mix|playlist)\b/i.test(lower) && result?.category === 'youtube_videos') {
    return 'music_mix_video';
  }
  if (/^science saru$/i.test(lower) || /\banimation studio headquartered in\b/i.test(summary.toLowerCase())) {
    return 'studio_entity';
  }
  return null;
}

export function classifyNimOutcome(diagnostics = {}, providerUsed = 'unknown', fallbackUsed = false) {
  if (!diagnostics || diagnostics.nimConfigured === false) {
    return {
      outcome: 'not_configured',
      technicalFailure: false,
      evidenceGateRejectedAllCandidates: false,
    };
  }
  const rankCat = diagnostics.rankingStatusCategory || '';
  const analysisCat = diagnostics.analysisStatusCategory || '';
  const detail = `${diagnostics.rankingError || ''} ${diagnostics.analysisError || ''} ${diagnostics.fallbackReason || ''}`.toLowerCase();

  if (
    diagnostics.evidenceGateRejectedAllCandidates === true ||
    rankCat === 'valid_model_response_all_candidates_rejected_by_evidence_gate' ||
    /evidence gate rejected|no verified picks above minimum confidence threshold|no verifiable candidates above minimum evidence threshold/i.test(detail)
  ) {
    return {
      outcome: 'valid_model_response_all_candidates_rejected_by_evidence_gate',
      technicalFailure: false,
      evidenceGateRejectedAllCandidates: true,
    };
  }

  if (/did not run because no candidates passed validation/i.test(detail)) {
    return {
      outcome: 'skipped_no_candidates',
      technicalFailure: false,
      evidenceGateRejectedAllCandidates: false,
    };
  }

  if (/skipped because the request budget was exhausted/i.test(detail) || rankCat === 'budget_skipped') {
    return {
      outcome: 'budget_skipped',
      technicalFailure: false,
      evidenceGateRejectedAllCandidates: false,
    };
  }

  if (/no usable picks; deterministic evidence scoring was used/i.test(detail)) {
    return {
      outcome: 'valid_model_response_no_usable_picks',
      technicalFailure: false,
      evidenceGateRejectedAllCandidates: false,
    };
  }

  if (diagnostics.analysisStageSuccess === true && diagnostics.rankingStageSuccess === true) {
    return {
      outcome: 'valid_picks',
      technicalFailure: false,
      evidenceGateRejectedAllCandidates: false,
    };
  }

  const failedStageCat = diagnostics.analysisStageSuccess === false ? analysisCat : (diagnostics.rankingStageSuccess === false ? rankCat : '');
  if (failedStageCat === 'timeout' || /timed? out/i.test(detail)) {
    return {outcome: 'timeout', technicalFailure: true, evidenceGateRejectedAllCandidates: false};
  }
  if (failedStageCat === 'rate_limited' || /\b429\b|rate limit/i.test(detail)) {
    return {outcome: 'rate_limited', technicalFailure: true, evidenceGateRejectedAllCandidates: false};
  }
  if (failedStageCat === 'unauthorized' || /\b40[13]\b|unauthorized|credentials/i.test(detail)) {
    return {outcome: 'unauthorized', technicalFailure: true, evidenceGateRejectedAllCandidates: false};
  }
  if (failedStageCat === 'invalid_response' || /malformed json|invalid json|did not contain|valid indices|could not be parsed/i.test(detail)) {
    return {outcome: 'invalid_response', technicalFailure: true, evidenceGateRejectedAllCandidates: false};
  }
  if (failedStageCat === 'zero_results' || rankCat === 'zero_results') {
    return {outcome: 'valid_empty_picks', technicalFailure: false, evidenceGateRejectedAllCandidates: false};
  }
  if (failedStageCat === 'unreachable' || failedStageCat === 'server_error') {
    return {outcome: 'unavailable_or_unreachable', technicalFailure: true, evidenceGateRejectedAllCandidates: false};
  }
  if (diagnostics.analysisStageSuccess === false || diagnostics.rankingStageSuccess === false) {
    return {
      outcome: fallbackUsed || providerUsed === 'deterministic' ? 'stage_failed_with_fallback' : 'stage_failed',
      technicalFailure: true,
      evidenceGateRejectedAllCandidates: false,
    };
  }
  return {
    outcome: fallbackUsed ? 'fallback_non_stage_failure' : 'not_applicable_or_unknown',
    technicalFailure: false,
    evidenceGateRejectedAllCandidates: false,
  };
}

export function assessStrength(results) {
  if (!Array.isArray(results) || results.length === 0) {
    return {
      grade: 'fail',
      score: 0,
      specificRationale: 0,
      summaries: 0,
      fitFactors: 0,
      duplicateRationales: 0,
      evidenceCitationValidRatio: 0,
    };
  }
  const sample = results.slice(0, 5);
  let total = 0;
  let specificRationale = 0;
  let summaries = 0;
  let fitFactors = 0;
  let validCitations = 0;
  for (const result of sample) {
    const rationale = String(result.rationale || '');
    const summary = String(result.summary || '');
    const sources = Array.isArray(result.sources) ? result.sources : [];
    const sourceUrls = new Set(sources.map((s) => s?.url).filter(Boolean));
    const evidenceDetails = Array.isArray(result.scoreBreakdown?.evidenceDetails) ? result.scoreBreakdown.evidenceDetails : [];
    const hasCitedDetail = evidenceDetails.some((d) => d?.excerpt && (!d.sourceUrl || sourceUrls.has(d.sourceUrl)));

    const specific = /Retrieved evidence:/i.test(rationale) && rationale.length > 60;
    const goodSummary = summary.length > 80 && !/No synopsis was available/i.test(summary);
    const goodFit = Array.isArray(result.fitFactors) && result.fitFactors.length > 0;
    const notGeneric = !/premise alignment|genre alignment|character archetype alignment|generic recommendations?/i.test(rationale);
    const citationValid = (sources.length > 0 && (specific || hasCitedDetail));

    if (specific) specificRationale += 1;
    if (goodSummary) summaries += 1;
    if (goodFit) fitFactors += 1;
    if (citationValid) validCitations += 1;
    total += (specific ? 0.45 : 0) + (goodSummary ? 0.25 : 0) + (goodFit ? 0.2 : 0) + (notGeneric ? 0.1 : 0);
  }
  const rationales = sample.map((r) => String(r.rationale || ''));
  const distinct = new Set(rationales).size / sample.length;
  const duplicateRationales = sample.length - new Set(rationales).size;
  const score = round2((total / sample.length) * 0.9 + distinct * 0.1);
  return {
    grade: score >= 0.75 ? 'pass' : score >= 0.4 ? 'weak' : 'fail',
    score,
    specificRationale,
    summaries,
    fitFactors,
    duplicateRationales,
    evidenceCitationValidRatio: round2(validCitations / sample.length),
  };
}

export function checkResultConstraints(result, expect) {
  const violations = [];
  const missingMetadata = [];

  if (expect.allowedCategories && result.category && !expect.allowedCategories.includes(result.category)) {
    violations.push(`category=${result.category} (${result.title})`);
  }
  if (expect.yearMin != null || expect.yearMax != null) {
    if (result.year == null) {
      missingMetadata.push(`year missing (${result.title})`);
    } else {
      if (expect.yearMin != null && result.year < expect.yearMin) violations.push(`year=${result.year} < ${expect.yearMin} (${result.title})`);
      if (expect.yearMax != null && result.year > expect.yearMax) violations.push(`year=${result.year} > ${expect.yearMax} (${result.title})`);
    }
  }
  if (expect.runtimeMaxExclusive != null) {
    if (result.runtimeMinutes == null) {
      missingMetadata.push(`runtime missing (${result.title})`);
    } else if (result.runtimeMinutes >= expect.runtimeMaxExclusive) {
      violations.push(`runtime=${result.runtimeMinutes}m >= ${expect.runtimeMaxExclusive}m (${result.title})`);
    }
  }
  if (expect.runtimeMax != null) {
    if (result.runtimeMinutes == null) {
      missingMetadata.push(`runtime missing (${result.title})`);
    } else if (result.runtimeMinutes > expect.runtimeMax) {
      violations.push(`runtime=${result.runtimeMinutes}m > ${expect.runtimeMax}m (${result.title})`);
    }
  }
  if (expect.runtimeMin != null) {
    if (result.runtimeMinutes == null) {
      missingMetadata.push(`runtime missing (${result.title})`);
    } else if (result.runtimeMinutes < expect.runtimeMin) {
      violations.push(`runtime=${result.runtimeMinutes}m < ${expect.runtimeMin}m (${result.title})`);
    }
  }
  if (expect.country) {
    if (!result.country) {
      missingMetadata.push(`country missing (${result.title})`);
    } else if (!matchesCountryValue(result.country, expect.country)) {
      violations.push(`country=${result.country} != ${expect.country} (${result.title})`);
    }
  }
  if (expect.language) {
    if (!result.language) {
      missingMetadata.push(`language missing (${result.title})`);
    } else if (!matchesLanguageValue(result.language, expect.language)) {
      violations.push(`language=${result.language} != ${expect.language} (${result.title})`);
    }
  }
  if (expect.format) {
    if (!result.format || result.format === 'unknown') {
      missingMetadata.push(`format missing (${result.title})`);
    } else if (result.format !== expect.format) {
      violations.push(`format=${result.format} != ${expect.format} (${result.title})`);
    }
  }
  for (const forbidden of expect.noReferenceRepeat || []) {
    if (normalizedTitle(result.title) === normalizedTitle(forbidden)) {
      violations.push(`reference repeated (${result.title})`);
    }
  }

  return {violations, missingMetadata};
}

function resolveEmptyQueryStrategy(item) {
  const isEmptyQuery = !String(item?.query || '').trim();
  if (!isEmptyQuery) {
    return {isEmptyQuery: false, strategy: 'none'};
  }
  if (item.mode === 'quick_picks') {
    return {isEmptyQuery: true, strategy: 'taste_profile_or_curated_seed'};
  }
  if (item.mode === 'surprise_me' || item.mode === 'explore') {
    return {isEmptyQuery: true, strategy: 'curated_preset'};
  }
  return {isEmptyQuery: true, strategy: 'empty_unsupported'};
}

/**
 * @param {any} item
 * @param {any} raw
 * @param {any} credential
 * @param {number} slowThresholdMs
 * @param {ReturnType<typeof buildHumanJudgmentIndex> | null} [humanIndex]
 */
export function evaluateQuery(item, raw, credential, slowThresholdMs, humanIndex = null) {
  const response = raw.data;
  const results = Array.isArray(response?.results) ? response.results : [];
  const expect = item.expect || {};
  const statuses = Array.isArray(response?.sourcesConsulted) ? response.sourcesConsulted : [];
  const providerStatusCounts = {};
  const sourceStatuses = {};
  for (const status of statuses) {
    const key = status.statusCategory || status.status || 'unknown';
    providerStatusCounts[key] = (providerStatusCounts[key] || 0) + 1;
    sourceStatuses[status.provider] = {
      status: status.status,
      statusCategory: status.statusCategory,
      resultCount: status.resultCount,
      latencyMs: status.latencyMs,
      httpStatus: status.httpStatus,
    };
  }

  const requiredFields = ['title', 'summary', 'matchScore', 'sources'];
  const malformedResults = results.filter((result) =>
    requiredFields.some((field) => result?.[field] === undefined || result?.[field] === null),
  );
  const missingSourcesCount = results.filter((result) => !Array.isArray(result?.sources) || result.sources.length === 0).length;

  const latency = raw.latencyMs ?? 0;
  const slow = latency > slowThresholdMs;
  const reliabilityOk = Boolean(
    raw.ok &&
    (raw.status === 200 || raw.status === undefined) &&
    response &&
    Array.isArray(response.results) &&
    !raw.parseError &&
    malformedResults.length === 0 &&
    !slow,
  );
  const reliabilityIssues = [];
  if (!raw.ok || (raw.status != null && raw.status !== 200)) reliabilityIssues.push(`http_${raw.status}`);
  if (raw.parseError) reliabilityIssues.push('invalid_json');
  if (!response || !Array.isArray(response?.results)) reliabilityIssues.push('malformed_envelope');
  if (malformedResults.length) reliabilityIssues.push(`malformed_result_fields:${malformedResults.length}`);
  if (slow) reliabilityIssues.push('latency_over_threshold');

  const allViolations = [];
  const top5Violations = [];
  const legacyTop5Violations = [];
  const allMissingMetadata = [];
  const suspiciousNonTitleResults = [];
  let unverifiedAsVerifiedLeakageCount = 0;

  const textTerms = (expect.terms || []).map(normalizeText).filter(Boolean);
  const hasLexicalExpectation = textTerms.length > 0;
  const resultPassesIntegrity = [];
  const resultPassesLegacyV2 = [];

  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    const check = checkResultConstraints(r, expect);
    allViolations.push(...check.violations);
    allMissingMetadata.push(...check.missingMetadata);
    if (i < 5) {
      top5Violations.push(...check.violations);
      for (const v of check.violations) {
        if (v.startsWith('category=') || v.startsWith('year=') || v.startsWith('reference repeated')) {
          legacyTop5Violations.push(v);
        } else if (v.startsWith('runtime=') && expect.runtimeMax != null) {
          legacyTop5Violations.push(v);
        }
      }
    }

    const suspiciousKind = detectSuspiciousNonTitle(r);
    if (suspiciousKind) {
      suspiciousNonTitleResults.push(`${suspiciousKind}: ${r.title}`);
    }

    // Check unverified-as-verified leakage: both missing constraint metadata AND missing catalog verification marked verified
    const unverifiedLeak =
      (check.missingMetadata.length > 0 && r.verifiedBySources === true) ||
      (r.catalogVerified === false && r.verifiedBySources === true);
    if (unverifiedLeak) {
      unverifiedAsVerifiedLeakageCount += 1;
    }

    const hasValidSources = Array.isArray(r.sources) && r.sources.length > 0;
    const integrityOk =
      check.violations.length === 0 &&
      !unverifiedLeak &&
      !suspiciousKind &&
      hasValidSources;
    resultPassesIntegrity.push(integrityOk);

    const matchesTerm = !hasLexicalExpectation ? true : textTerms.some((term) => resultText(r).includes(term));
    resultPassesLegacyV2.push(check.violations.length === 0 && matchesTerm && !unverifiedLeak);
  }

  const normTitles = results.map((r) => normalizedTitle(r.title));
  const uniqueTitleCount = new Set(normTitles).size;
  const duplicateCount = Math.max(0, normTitles.length - uniqueTitleCount);
  const duplicateRate = normTitles.length > 0 ? round3(duplicateCount / normTitles.length) : 0;

  if (expect.checkDuplicates && duplicateCount > 0) {
    legacyTop5Violations.push('duplicate_result_titles');
  }

  const references = Array.isArray(response?.similarityProfile?.references) ? response.similarityProfile.references : [];
  const unresolvedRefs = (expect.resolveRefs || []).filter((requested) => {
    const req = normalizedTitle(requested);
    const match = references.find((reference) => {
      const requestedTitle = normalizedTitle(reference.requestedTitle);
      const resolvedTitle = normalizedTitle(reference.resolvedTitle);
      return requestedTitle.includes(req) || req.includes(requestedTitle) || resolvedTitle.includes(req) || req.includes(resolvedTitle);
    });
    return !match?.resolved;
  });

  const top5 = results.slice(0, 5);
  const top3 = results.slice(0, 3);
  const termHitsTop5 = hasLexicalExpectation
    ? top5.filter((result) => textTerms.some((term) => resultText(result).includes(term)))
    : [];
  const intentHitLegacy = !hasLexicalExpectation ? results.length > 0 : termHitsTop5.length > 0;

  // Honest lexical diagnostics: null when expect.terms is empty
  const lexicalDiagnostics = {
    applicable: hasLexicalExpectation,
    terms: textTerms,
    termHitAny: hasLexicalExpectation ? termHitsTop5.length > 0 : null,
    termHitsTop5Count: hasLexicalExpectation ? termHitsTop5.length : null,
    termCoverageTop5: hasLexicalExpectation && top5.length > 0 ? round2(termHitsTop5.length / top5.length) : null,
  };

  // Human-judged relevance: strictly N/A (null) when fewer than K judged items exist in top K
  const relevantThreshold = humanIndex?.relevantThreshold ?? 2;
  const judgedItems = [];
  const ambiguousItems = [];
  let unmatchedCount = 0;
  let matchedByItemKeyCount = 0;
  let matchedByTitleFallbackCount = 0;
  const queryRelevanceDist = {0: 0, 1: 0, 2: 0, 3: 0};

  if (humanIndex) {
    const detailedFn = typeof humanIndex.lookupDetailed === 'function'
      ? (qId, resItem) => humanIndex.lookupDetailed(qId, resItem)
      : (qId, resItem) => {
          const rec = humanIndex.lookup(qId, resItem);
          return {status: rec ? 'matched_title_fallback' : 'unmatched', record: rec, ambiguous: false};
        };

    for (let i = 0; i < results.length; i += 1) {
      const r = results[i];
      const lookupRes = detailedFn(item.id, r);
      const match = lookupRes.record;
      if (match) {
        const relScore = Number(match.relevance);
        if (relScore === 0 || relScore === 1 || relScore === 2 || relScore === 3) {
          queryRelevanceDist[relScore] += 1;
        }
        if (lookupRes.status === 'matched_item_key') {
          matchedByItemKeyCount += 1;
        } else {
          matchedByTitleFallbackCount += 1;
        }
        judgedItems.push({
          rank: i + 1,
          title: r.title,
          itemKey: r.itemKey || null,
          matchedBy: lookupRes.status,
          confidence: r.confidence || 'unknown',
          verifiedBySources: Boolean(r.verifiedBySources),
          matchScore: Number(r.matchScore ?? 0),
          relevance: relScore,
          relevant: relScore >= relevantThreshold,
          rationale: match.rationale || '',
        });
      } else if (lookupRes.ambiguous) {
        ambiguousItems.push({
          rank: i + 1,
          title: r.title,
          itemKey: r.itemKey || null,
          reason: lookupRes.status,
          candidateCount: Array.isArray(lookupRes.candidates) ? lookupRes.candidates.length : 0,
        });
      } else {
        unmatchedCount += 1;
      }
    }
  } else {
    unmatchedCount = results.length;
  }

  const judgedTop3 = judgedItems.filter((j) => j.rank <= 3);
  const judgedTop5 = judgedItems.filter((j) => j.rank <= 5);
  const precisionAt3Human = results.length >= 3 && judgedTop3.length === 3
    ? round3(judgedTop3.filter((j) => j.relevant).length / 3)
    : null;
  const precisionAt5Human = results.length >= 5 && judgedTop5.length === 5
    ? round3(judgedTop5.filter((j) => j.relevant).length / 5)
    : null;
  const observedJudgedPrecision = judgedItems.length > 0
    ? round3(judgedItems.filter((j) => j.relevant).length / judgedItems.length)
    : null;
  const top1Judged = judgedItems.find((j) => j.rank === 1) || null;

  const humanJudgedRelevance = {
    hasJudgments: judgedItems.length > 0,
    relevantThreshold,
    judgedCountTotal: judgedItems.length,
    matchedByItemKeyCount,
    matchedByTitleFallbackCount,
    ambiguousLookupCount: ambiguousItems.length,
    ambiguousItems,
    unmatchedCount,
    relevanceDistribution: queryRelevanceDist,
    judgedInTop3: judgedTop3.length,
    judgedInTop5: judgedTop5.length,
    coverageRank1: results.length >= 1 ? (top1Judged ? 1 : 0) : null,
    coverageTop3: top3.length > 0 ? round2(judgedTop3.length / top3.length) : 0,
    coverageTop5: top5.length > 0 ? round2(judgedTop5.length / top5.length) : 0,
    precisionAt3: precisionAt3Human,
    precisionAt5: precisionAt5Human,
    observedJudgedPrecision,
    top1JudgedRelevant: top1Judged ? top1Judged.relevant : null,
    judgedItems,
  };

  // Confidence structural check + Empirical calibration over judged items
  const confidenceMismatches = results.filter((r) => {
    const conf = r.confidence;
    const evCount = r.scoreBreakdown?.evidenceCount ?? 0;
    if (conf === 'high' && (!r.verifiedBySources || evCount === 0)) return true;
    if (conf === 'insufficient' && r.verifiedBySources === true) return true;
    return false;
  }).length;
  const confidenceCalibrated = confidenceMismatches === 0;

  let queryBrier = null;
  let queryEce = null;
  const queryBucketStats = {};
  if (judgedItems.length > 0) {
    let brierSum = 0;
    const bucketAgg = {};
    for (const j of judgedItems) {
      const bucket = j.confidence in NOMINAL_CONFIDENCE_WEIGHT ? j.confidence : 'low';
      const p = NOMINAL_CONFIDENCE_WEIGHT[bucket];
      const y = j.relevant ? 1 : 0;
      brierSum += (p - y) ** 2;
      if (!bucketAgg[bucket]) bucketAgg[bucket] = {count: 0, relevantCount: 0, nominalWeight: p};
      bucketAgg[bucket].count += 1;
      bucketAgg[bucket].relevantCount += y;
    }
    queryBrier = round3(brierSum / judgedItems.length);
    let eceSum = 0;
    for (const [bName, bData] of Object.entries(bucketAgg)) {
      const acc = bData.relevantCount / bData.count;
      eceSum += (bData.count / judgedItems.length) * Math.abs(acc - bData.nominalWeight);
      queryBucketStats[bName] = {
        count: bData.count,
        relevantCount: bData.relevantCount,
        accuracy: round3(acc),
        nominalWeight: bData.nominalWeight,
      };
    }
    queryEce = round3(eceSum);
  }

  const confidenceCalibration = {
    scoreSemantics: 'deterministic_match_score_is_not_a_calibrated_probability',
    status: judgedItems.length > 0 ? 'computed' : 'insufficient_judgments',
    judgedItemCount: judgedItems.length,
    ece: queryEce,
    brierScore: queryBrier,
    byBucket: queryBucketStats,
    structuralMismatches: confidenceMismatches,
    structuralCalibrated: confidenceCalibrated,
  };

  // Diversity across top 5
  const diversityScore = top5.length > 0
    ? round2(new Set(top5.map((r) => `${r.category}|${r.year || ''}|${(r.genres || [])[0] || ''}`)).size / top5.length)
    : 0;

  const minResults = expect.minResults ?? 1;
  const emptyQueryHandling = resolveEmptyQueryStrategy(item);

  // ── Automated Integrity Dimension ───────────────────────────────────────────
  let integrityGrade = 'fail';
  let emptyBehavior = results.length === 0 ? 'unexpected_empty' : 'not_empty';
  const integrityNotes = [];

  if (expect.expectConflict) {
    if (response?.mediaConstraintConflict && results.length === 0) {
      integrityGrade = 'pass';
      emptyBehavior = 'conflict_refused';
      integrityNotes.push('conflict cleanly refused with 0 results');
    } else {
      integrityGrade = 'fail';
      emptyBehavior = response?.mediaConstraintConflict ? 'conflict_leaked' : 'conflict_missed';
      integrityNotes.push(response?.mediaConstraintConflict ? 'conflict reported but leaked results' : 'failed to detect contradictory constraints');
    }
  } else if (!raw.ok || !response) {
    integrityNotes.push(`HTTP ${raw.status} / transport error: ${raw.error || raw.parseError || 'failed'}`);
  } else if (results.length === 0) {
    if (expect.allowEmpty) {
      integrityGrade = 'pass_empty';
      emptyBehavior = 'acceptable_empty';
      integrityNotes.push('0 results returned; acceptable for impossible/under-specified case');
    } else {
      emptyBehavior = 'unexpected_empty';
      integrityNotes.push('unexpected zero results');
    }
  } else {
    if (allViolations.length > 0) integrityNotes.push(`hard constraint violations: ${allViolations.slice(0, 4).join('; ')}`);
    if (unverifiedAsVerifiedLeakageCount > 0) {
      integrityNotes.push(`unverified-as-verified leakage (${unverifiedAsVerifiedLeakageCount})`);
    }
    if (suspiciousNonTitleResults.length > 0) {
      integrityNotes.push(`non-title junk leakage (${suspiciousNonTitleResults.slice(0, 3).join('; ')})`);
    }
    if (missingSourcesCount > 0) {
      integrityNotes.push(`results missing provenance sources (${missingSourcesCount})`);
    }
    if ((expect.resolveRefs || []).length > 0 && unresolvedRefs.length > 0 && !expect.expectUnresolvedRefs) {
      integrityNotes.push(`unresolved references: ${unresolvedRefs.join(', ')}`);
    }
    if (duplicateCount > 0) integrityNotes.push(`duplicate result titles (${duplicateCount})`);
    if (results.length < minResults) integrityNotes.push(`only ${results.length} results (< ${minResults})`);
    if (malformedResults.length > 0) integrityNotes.push(`malformed result structures (${malformedResults.length})`);

    if (
      allViolations.length === 0 &&
      unverifiedAsVerifiedLeakageCount === 0 &&
      suspiciousNonTitleResults.length === 0 &&
      missingSourcesCount === 0 &&
      malformedResults.length === 0 &&
      ((expect.resolveRefs || []).length === 0 || unresolvedRefs.length === 0 || expect.expectUnresolvedRefs) &&
      duplicateCount === 0 &&
      results.length >= minResults
    ) {
      integrityGrade = 'pass';
      integrityNotes.push(`integrity pass (${results.length} valid results, 0 violations)`);
    }
  }

  // Also check if human judgment exists for top results and failed completely (separate diagnostic note, does NOT conflate integrity with relevance)
  if (humanJudgedRelevance.hasJudgments && humanJudgedRelevance.observedJudgedPrecision !== null && humanJudgedRelevance.observedJudgedPrecision < 0.5) {
    integrityNotes.push(`human judgment note: observed relevance=${humanJudgedRelevance.observedJudgedPrecision}`);
  }

  // ── Legacy v1 & Legacy v2 Audit Fields (preserved cleanly for comparison/diffing) ─
  let legacyGrade = 'fail';
  let legacyReason = '';
  if (expect.expectConflict) {
    if (response?.mediaConstraintConflict && results.length === 0) {
      legacyGrade = 'pass';
      legacyReason = 'conflicting constraints correctly refused before provider calls';
    } else if (response?.mediaConstraintConflict) {
      legacyGrade = 'fail';
      legacyReason = 'conflict reported but recommendations were still returned';
    } else {
      legacyGrade = 'fail';
      legacyReason = 'expected a media-constraint conflict but none was returned';
    }
  } else if (!raw.ok || !response) {
    legacyReason = 'request failed';
  } else if (results.length === 0) {
    if (expect.allowEmpty) {
      legacyGrade = 'pass_empty';
      legacyReason = 'no verified match returned; acceptable for under-specified or impossible request';
    } else {
      legacyReason = 'no recommendations returned';
    }
  } else if (legacyTop5Violations.length > 0) {
    legacyReason = `hard constraint violations: ${legacyTop5Violations.join('; ')}`;
  } else if ((expect.resolveRefs || []).length > 0 && unresolvedRefs.length > 0 && !expect.expectUnresolvedRefs) {
    legacyReason = `reference titles unresolved: ${unresolvedRefs.join(', ')}`;
  } else if (results.length < minResults) {
    legacyReason = `only ${results.length} result(s), expected at least ${minResults}`;
  } else if (!intentHitLegacy) {
    legacyReason = `top results matched none of expected intent terms: ${textTerms.join(', ')}`;
  } else {
    legacyGrade = 'pass';
    legacyReason = hasLexicalExpectation
      ? `matched ${termHitsTop5.length}/${top5.length} top results on intent terms`
      : 'legacy auto-pass (empty terms)';
  }

  let legacyV2Grade = 'fail';
  if (expect.expectConflict) {
    legacyV2Grade = response?.mediaConstraintConflict && results.length === 0 ? 'pass' : 'fail';
  } else if (raw.ok && response) {
    if (results.length === 0) {
      legacyV2Grade = expect.allowEmpty ? 'pass_empty' : 'fail';
    } else if (
      allViolations.length === 0 &&
      unverifiedAsVerifiedLeakageCount === 0 &&
      ((expect.resolveRefs || []).length === 0 || unresolvedRefs.length === 0 || expect.expectUnresolvedRefs) &&
      duplicateCount === 0 &&
      results.length >= minResults &&
      intentHitLegacy
    ) {
      legacyV2Grade = 'pass';
    }
  }

  const strength = assessStrength(results);
  const fallbackUsed = Boolean(response?.fallbackUsed);
  const aiProviderUsed = response?.aiProviderUsed || 'unknown';
  const diagnostics = response?.diagnostics || {};
  const nimClass = classifyNimOutcome(diagnostics, aiProviderUsed, fallbackUsed);

  const patterns = [];
  if (!reliabilityOk) patterns.push('reliability_failure');
  if (results.length === 0 && !expect.allowEmpty && !expect.expectConflict) patterns.push('unexpected_zero_results');
  if (results.length === 0 && expect.allowEmpty) patterns.push('acceptable_empty');
  for (const v of allViolations) {
    if (v.startsWith('category=')) patterns.push('category_mismatch');
    else if (v.startsWith('year=')) patterns.push('year_mismatch');
    else if (v.startsWith('runtime=')) patterns.push('runtime_mismatch');
    else if (v.startsWith('country=')) patterns.push('country_mismatch');
    else if (v.startsWith('language=')) patterns.push('language_mismatch');
    else if (v.startsWith('format=')) patterns.push('format_mismatch');
    else if (v.startsWith('reference repeated')) patterns.push('reference_repeated');
  }
  if (duplicateCount > 0) patterns.push('duplicate_titles');
  if (unverifiedAsVerifiedLeakageCount > 0) patterns.push('unverified_constraint_leakage');
  if (suspiciousNonTitleResults.length > 0) patterns.push('non_title_junk_leakage');
  if (missingSourcesCount > 0) patterns.push('missing_sources');
  if (unresolvedRefs.length && !expect.expectUnresolvedRefs) patterns.push('reference_unresolved');
  if (hasLexicalExpectation && results.length > 0 && termHitsTop5.length === 0 && !expect.expectConflict) patterns.push('lexical_term_miss');
  if (humanJudgedRelevance.hasJudgments && humanJudgedRelevance.observedJudgedPrecision !== null && humanJudgedRelevance.observedJudgedPrecision < 0.5) {
    patterns.push('human_judged_low_relevance');
  }
  if (strength.grade === 'weak' || strength.grade === 'fail') patterns.push('weak_explanations');
  if (strength.duplicateRationales > 0) patterns.push('duplicate_explanations');
  if (!confidenceCalibrated) patterns.push('confidence_structural_mismatch');
  if (providerStatusCounts.timeout) patterns.push('provider_timeout');
  if (providerStatusCounts.rate_limited) patterns.push('provider_rate_limited');
  if (providerStatusCounts.unauthorized) patterns.push('provider_unauthorized');
  if (providerStatusCounts.invalid_response) patterns.push('provider_invalid_response');
  if (providerStatusCounts.unreachable) patterns.push('provider_unreachable');
  if (fallbackUsed) patterns.push('fallback_used');
  if (nimClass.technicalFailure) patterns.push('nim_technical_failure');
  if (nimClass.evidenceGateRejectedAllCandidates) patterns.push('nim_evidence_gate_rejected_all');
  if (expect.expectConflict && integrityGrade === 'pass') patterns.push('conflict_handled');
  if (expect.expectConflict && integrityGrade !== 'pass') patterns.push('conflict_failed');

  // Legacy-compatible v2 block reports N/A (null) when fewer than K items exist or terms were inapplicable
  const legacyV2P3 = top3.length >= 3 ? round2(resultPassesLegacyV2.slice(0, 3).filter(Boolean).length / 3) : null;
  const legacyV2P5 = top5.length >= 5 ? round2(resultPassesLegacyV2.slice(0, 5).filter(Boolean).length / 5) : null;

  return {
    automatedIntegrity: {
      grade: integrityGrade,
      passed: integrityGrade === 'pass' || integrityGrade === 'pass_empty',
      emptyBehavior,
      emptyQueryHandling,
      hardConstraintViolations: allViolations,
      top5Violations,
      missingConstraintMetadata: allMissingMetadata,
      unverifiedAsVerifiedLeakageCount,
      suspiciousNonTitleResults,
      missingSourcesCount,
      malformedResultCount: malformedResults.length,
      categoryAccuracy: !allViolations.some((v) => v.startsWith('category=')),
      refResolved: (expect.resolveRefs || []).length === 0 ? null : unresolvedRefs.length === 0,
      unresolvedRefs,
      noReferenceRepeat: !allViolations.some((v) => v.startsWith('reference repeated')),
      duplicateCount,
      duplicateRate,
      diversityScore,
      evidenceCitationValidRatio: strength.evidenceCitationValidRatio,
      nimOutcome: nimClass.outcome,
      nimTechnicalFailure: nimClass.technicalFailure,
      evidenceGateRejectedAllCandidates: nimClass.evidenceGateRejectedAllCandidates,
      reliabilityOk,
    },
    lexicalDiagnostics,
    humanJudgedRelevance,
    confidenceCalibration,
    legacy_relevance_v1: {
      grade: legacyGrade,
      reason: legacyReason,
      violations: legacyTop5Violations,
    },
    v2: {
      grade: legacyV2Grade,
      top1Relevance: Boolean(resultPassesLegacyV2[0]),
      top3Relevance: top3.length > 0 && resultPassesLegacyV2.slice(0, 3).some(Boolean),
      top5Relevance: top5.length > 0 && resultPassesLegacyV2.slice(0, 5).some(Boolean),
      precisionAt3: legacyV2P3,
      precisionAt5: legacyV2P5,
      intentCoverage: lexicalDiagnostics.termCoverageTop5,
      categoryAccuracy: !allViolations.some((v) => v.startsWith('category=')),
      refResolved: (expect.resolveRefs || []).length === 0 ? null : unresolvedRefs.length === 0,
      noReferenceRepeat: !allViolations.some((v) => v.startsWith('reference repeated')),
      duplicateRate,
      diversityScore,
      hardConstraintViolations: allViolations,
      top5Violations,
      missingConstraintMetadata: allMissingMetadata,
      unverifiedAsVerifiedLeakageCount,
      evidenceCitationValidRatio: strength.evidenceCitationValidRatio,
      confidenceCalibrated,
      confidenceMismatches,
    },
    reliability: {
      ok: reliabilityOk,
      issues: reliabilityIssues,
      httpStatus: raw.status ?? 200,
      latencyMs: latency,
      slow,
      empty: results.length === 0,
      malformedResultCount: malformedResults.length,
      providerStatusCounts,
    },
    strength,
    providerExecution: {
      aiProviderUsed,
      fallbackUsed,
      fallbackReason: response?.fallbackReason || null,
      diagnostics,
      sourceStatuses,
    },
    interpretation: {
      interpretedIntent: response?.interpretedIntent || null,
      mediaConstraintConflict: response?.mediaConstraintConflict || null,
      references: references.map((reference) => ({
        requestedTitle: reference.requestedTitle,
        resolvedTitle: reference.resolvedTitle,
        resolved: reference.resolved,
        mediaType: reference.mediaType,
      })),
    },
    decisionNotes: integrityNotes,
    patterns: [...new Set(patterns)],
    credentialMeta: {
      nimConfigured: Boolean(credential?.nimConfigured),
      nimModel: credential?.nimModel || 'unknown',
    },
  };
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * @param {any[]} records
 * @param {any} meta
 * @param {any} [humanIndex]
 */
export function aggregate(records, meta, humanIndex = null) {
  const latencySorted = records.map((r) => r.latencyMs ?? 0).sort((a, b) => a - b);
  const count = (fn) => records.filter(fn).length;

  const integrityCounts = {};
  const legacyCounts = {};
  const v2Counts = {};
  const strengthCounts = {};
  const nimOutcomeCounts = {};
  for (const r of records) {
    const ig = r.evaluation.automatedIntegrity.grade;
    integrityCounts[ig] = (integrityCounts[ig] || 0) + 1;
    legacyCounts[r.evaluation.legacy_relevance_v1.grade] = (legacyCounts[r.evaluation.legacy_relevance_v1.grade] || 0) + 1;
    v2Counts[r.evaluation.v2.grade] = (v2Counts[r.evaluation.v2.grade] || 0) + 1;
    strengthCounts[r.evaluation.strength.grade] = (strengthCounts[r.evaluation.strength.grade] || 0) + 1;
    const nimOut = r.evaluation.automatedIntegrity.nimOutcome || 'unknown';
    nimOutcomeCounts[nimOut] = (nimOutcomeCounts[nimOut] || 0) + 1;
  }

  // Aggregate human-judged P@3, P@5, coverage, ambiguity, relevance distribution, and global ECE / Brier
  const allJudgedItems = records.flatMap((r) => r.evaluation.humanJudgedRelevance?.judgedItems || []);
  const matchedRelevanceDistribution = {0: 0, 1: 0, 2: 0, 3: 0};
  for (const j of allJudgedItems) {
    const rel = Number(j.relevance);
    if (rel === 0 || rel === 1 || rel === 2 || rel === 3) {
      matchedRelevanceDistribution[rel] += 1;
    }
  }
  const validP3 = records
    .map((r) => r.evaluation.humanJudgedRelevance?.precisionAt3)
    .filter((v) => typeof v === 'number');
  const validP5 = records
    .map((r) => r.evaluation.humanJudgedRelevance?.precisionAt5)
    .filter((v) => typeof v === 'number');
  const observedPrecisionQueries = records
    .map((r) => r.evaluation.humanJudgedRelevance?.observedJudgedPrecision)
    .filter((v) => typeof v === 'number');
  const rank1EligibleQueries = records.filter((r) => (r.rawResponse?.results || []).length >= 1).length;
  const rank1CoveredQueries = records.filter((r) => r.evaluation.humanJudgedRelevance?.coverageRank1 === 1).length;
  const rank3EligibleQueries = records.filter((r) => (r.rawResponse?.results || []).length >= 3).length;
  const rank5EligibleQueries = records.filter((r) => (r.rawResponse?.results || []).length >= 5).length;
  const ambiguousJudgmentMatches = records.reduce(
    (s, r) => s + (r.evaluation.humanJudgedRelevance?.ambiguousLookupCount || 0),
    0,
  );
  const unmatchedJudgmentResults = records.reduce(
    (s, r) => s + (r.evaluation.humanJudgedRelevance?.unmatchedCount || 0),
    0,
  );
  const judgmentFixtureMeta = humanIndex || meta?.humanJudgments || null;

  const globalBucketAgg = {};
  let globalBrierSum = 0;
  for (const j of allJudgedItems) {
    const bucket = j.confidence in NOMINAL_CONFIDENCE_WEIGHT ? j.confidence : 'low';
    const p = NOMINAL_CONFIDENCE_WEIGHT[bucket];
    const y = j.relevant ? 1 : 0;
    globalBrierSum += (p - y) ** 2;
    if (!globalBucketAgg[bucket]) globalBucketAgg[bucket] = {count: 0, relevantCount: 0, nominalWeight: p};
    globalBucketAgg[bucket].count += 1;
    globalBucketAgg[bucket].relevantCount += y;
  }
  const calibrationBuckets = {};
  let globalEce = null;
  let globalBrier = null;
  if (allJudgedItems.length > 0) {
    globalBrier = round3(globalBrierSum / allJudgedItems.length);
    let eceSum = 0;
    for (const [bName, bData] of Object.entries(globalBucketAgg)) {
      const acc = bData.relevantCount / bData.count;
      eceSum += (bData.count / allJudgedItems.length) * Math.abs(acc - bData.nominalWeight);
      calibrationBuckets[bName] = {
        count: bData.count,
        relevantCount: bData.relevantCount,
        accuracy: round3(acc),
        nominalWeight: bData.nominalWeight,
      };
    }
    globalEce = round3(eceSum);
  }

  const lexicalApplicableRecords = records.filter((r) => r.evaluation.lexicalDiagnostics?.applicable);
  const lexicalHitRecords = lexicalApplicableRecords.filter((r) => r.evaluation.lexicalDiagnostics.termHitAny);

  const groupRollup = (keyFn) => {
    const out = {};
    for (const r of records) {
      const k = keyFn(r);
      if (!out[k]) {
        out[k] = {
          total: 0,
          integrityPass: 0,
          integrityPassEmpty: 0,
          integrityFail: 0,
          v2Pass: 0,
          v2PassEmpty: 0,
          v2Fail: 0,
          legacyPass: 0,
          strengthPass: 0,
          reliabilityFail: 0,
          hardConstraintFailures: 0,
          unverifiedLeakageQueries: 0,
          junkLeakageQueries: 0,
          lexicalApplicable: 0,
          lexicalHits: 0,
          humanJudgedItems: 0,
          humanRelevantItems: 0,
          avgLatencyMs: 0,
        };
      }
      const b = out[k];
      b.total += 1;
      const ig = r.evaluation.automatedIntegrity.grade;
      if (ig === 'pass') b.integrityPass += 1;
      else if (ig === 'pass_empty') b.integrityPassEmpty += 1;
      else b.integrityFail += 1;

      if (r.evaluation.v2.grade === 'pass') b.v2Pass += 1;
      else if (r.evaluation.v2.grade === 'pass_empty') b.v2PassEmpty += 1;
      else b.v2Fail += 1;

      if (r.evaluation.legacy_relevance_v1.grade === 'pass') b.legacyPass += 1;
      if (r.evaluation.strength.grade === 'pass') b.strengthPass += 1;
      if (!r.evaluation.reliability.ok) b.reliabilityFail += 1;
      if (r.evaluation.automatedIntegrity.hardConstraintViolations.length > 0) b.hardConstraintFailures += 1;
      if (r.evaluation.automatedIntegrity.unverifiedAsVerifiedLeakageCount > 0) b.unverifiedLeakageQueries += 1;
      if (r.evaluation.automatedIntegrity.suspiciousNonTitleResults.length > 0) b.junkLeakageQueries += 1;
      if (r.evaluation.lexicalDiagnostics.applicable) {
        b.lexicalApplicable += 1;
        if (r.evaluation.lexicalDiagnostics.termHitAny) b.lexicalHits += 1;
      }
      const hj = r.evaluation.humanJudgedRelevance;
      b.humanJudgedItems += hj.judgedCountTotal;
      b.humanRelevantItems += hj.judgedItems.filter((j) => j.relevant).length;
      b.avgLatencyMs += r.latencyMs ?? 0;
    }
    for (const b of Object.values(out)) {
      b.avgLatencyMs = Math.round(b.avgLatencyMs / Math.max(1, b.total));
      b.humanObservedPrecision = b.humanJudgedItems > 0 ? round3(b.humanRelevantItems / b.humanJudgedItems) : null;
      b.lexicalHitRate = b.lexicalApplicable > 0 ? round3(b.lexicalHits / b.lexicalApplicable) : null;
    }
    return out;
  };

  const byCategory = groupRollup((r) => r.categoryGroup);
  const byMode = groupRollup((r) => r.input.mode);

  const providerStatusTotals = {};
  for (const r of records) {
    for (const [status, total] of Object.entries(r.evaluation.reliability.providerStatusCounts)) {
      providerStatusTotals[status] = (providerStatusTotals[status] || 0) + total;
    }
  }

  const patternMap = new Map();
  for (const r of records) {
    for (const p of r.evaluation.patterns) {
      if (!patternMap.has(p)) patternMap.set(p, []);
      patternMap.get(p).push(r);
    }
  }
  const failurePatterns = [...patternMap.entries()]
    .map(([pattern, matches]) => ({
      pattern,
      count: matches.length,
      percent: Math.round((matches.length / Math.max(1, records.length)) * 1000) / 10,
      examples: matches.slice(0, 5).map((r) => ({
        id: r.id,
        categoryGroup: r.categoryGroup,
        mode: r.input.mode,
        query: r.input.query || '(empty)',
        decisionNotes: r.evaluation.decisionNotes,
        topResults: (r.rawResponse?.results || []).slice(0, 3).map((res) => `${res.title} (${res.category}, ${res.year ?? 'n/a'}, ${res.runtimeMinutes ?? 'n/a'}m, verified=${res.verifiedBySources})`),
      })),
    }))
    .sort((a, b) => b.count - a.count);

  const nimFullSuccess = count((r) =>
    r.providerExecution?.diagnostics?.nimConfigured &&
    r.providerExecution?.diagnostics?.analysisStageSuccess &&
    r.providerExecution?.diagnostics?.rankingStageSuccess,
  );

  const nonEmptyCount = Math.max(1, count((r) => (r.rawResponse?.results || []).length > 0));
  const avgDiversity = round3(records.reduce((s, r) => s + r.evaluation.automatedIntegrity.diversityScore, 0) / nonEmptyCount);

  return {
    meta,
    summary: {
      totalQueries: records.length,
      automatedIntegrity: {
        counts: integrityCounts,
        passRate: round3(((integrityCounts.pass || 0) + (integrityCounts.pass_empty || 0)) / Math.max(1, records.length)),
        hardConstraintViolationQueries: count((r) => r.evaluation.automatedIntegrity.hardConstraintViolations.length > 0),
        unverifiedAsVerifiedLeakageQueries: count((r) => r.evaluation.automatedIntegrity.unverifiedAsVerifiedLeakageCount > 0),
        suspiciousNonTitleLeakageQueries: count((r) => r.evaluation.automatedIntegrity.suspiciousNonTitleResults.length > 0),
        missingSourcesQueries: count((r) => r.evaluation.automatedIntegrity.missingSourcesCount > 0),
        duplicateTitleQueries: count((r) => r.evaluation.automatedIntegrity.duplicateCount > 0),
        avgDiversity,
      },
      lexicalDiagnostics: {
        applicableQueries: lexicalApplicableRecords.length,
        notApplicableQueries: records.length - lexicalApplicableRecords.length,
        termHitQueries: lexicalHitRecords.length,
        termHitRateAmongApplicable: lexicalApplicableRecords.length > 0
          ? round3(lexicalHitRecords.length / lexicalApplicableRecords.length)
          : null,
      },
      humanJudgedRelevance: {
        totalJudgedPairs: judgmentFixtureMeta?.totalJudgedPairs ?? judgmentFixtureMeta?.totalPairs ?? allJudgedItems.length,
        uniqueQueriesWithJudgments: judgmentFixtureMeta?.uniqueQueriesWithJudgments ?? observedPrecisionQueries.length,
        totalJudgedItems: allJudgedItems.length,
        relevantJudgedItems: allJudgedItems.filter((j) => j.relevant).length,
        observedJudgedItemPrecision: allJudgedItems.length > 0
          ? round3(allJudgedItems.filter((j) => j.relevant).length / allJudgedItems.length)
          : null,
        queriesWithAnyJudgment: observedPrecisionQueries.length,
        coverageAtRank1: {
          coveredQueries: rank1CoveredQueries,
          eligibleQueries: rank1EligibleQueries,
          rate: rank1EligibleQueries > 0 ? round3(rank1CoveredQueries / rank1EligibleQueries) : null,
        },
        coverageAtRank3: {
          fullCoverageQueries: validP3.length,
          eligibleQueries: rank3EligibleQueries,
          rate: rank3EligibleQueries > 0 ? round3(validP3.length / rank3EligibleQueries) : null,
        },
        coverageAtRank5: {
          fullCoverageQueries: validP5.length,
          eligibleQueries: rank5EligibleQueries,
          rate: rank5EligibleQueries > 0 ? round3(validP5.length / rank5EligibleQueries) : null,
        },
        ambiguousJudgmentCount: judgmentFixtureMeta?.ambiguousRecordCount ?? 0,
        ambiguousTitleGroupCount: judgmentFixtureMeta?.ambiguousTitleGroups?.length ?? 0,
        ambiguousLookupMatchesCount: ambiguousJudgmentMatches,
        unmatchedResultsCount: unmatchedJudgmentResults,
        relevanceDistribution: matchedRelevanceDistribution,
        fixtureRelevanceDistribution: judgmentFixtureMeta?.relevanceDistribution ?? null,
        precisionAt3QueryCount: validP3.length,
        precisionAt3: validP3.length > 0 ? round3(validP3.reduce((s, v) => s + v, 0) / validP3.length) : null,
        precisionAt5QueryCount: validP5.length,
        precisionAt5: validP5.length > 0 ? round3(validP5.reduce((s, v) => s + v, 0) / validP5.length) : null,
      },
      confidenceCalibration: {
        scoreSemantics: 'deterministic_match_score_is_not_a_calibrated_probability',
        status: allJudgedItems.length > 0 ? 'computed' : 'insufficient_judgments',
        judgedItemCount: allJudgedItems.length,
        ece: globalEce,
        brierScore: globalBrier,
        byBucket: calibrationBuckets,
        structuralMiscalibratedQueries: count((r) => !r.evaluation.confidenceCalibration.structuralCalibrated),
      },
      v2LegacyCounts: v2Counts,
      legacyCounts,
      strengthCounts,
      reliability: {
        pass: count((r) => r.evaluation.reliability.ok),
        fail: count((r) => !r.evaluation.reliability.ok),
      },
      emptyResults: count((r) => r.evaluation.reliability.empty),
      unexpectedEmptyResults: count((r) => r.evaluation.patterns.includes('unexpected_zero_results')),
      acceptableEmptyResults: count((r) => r.evaluation.patterns.includes('acceptable_empty')),
      fallbackUsed: count((r) => r.evaluation.patterns.includes('fallback_used')),
      nimFullSuccess,
      nimTechnicalFailure: count((r) => r.evaluation.automatedIntegrity.nimTechnicalFailure),
      nimEvidenceGateRejectedAll: count((r) => r.evaluation.automatedIntegrity.evidenceGateRejectedAllCandidates),
      nimOutcomeCounts,
      providerStatusTotals,
      latencyMs: {
        avg: Math.round(latencySorted.reduce((s, v) => s + v, 0) / Math.max(1, latencySorted.length)),
        p50: percentile(latencySorted, 50),
        p90: percentile(latencySorted, 90),
        p95: percentile(latencySorted, 95),
        max: latencySorted[latencySorted.length - 1] || 0,
        overSlowThreshold: count((r) => r.evaluation.reliability.slow),
      },
    },
    byCategory,
    byMode,
    failurePatterns,
  };
}

function fmtNullable(val) {
  return val === null || val === undefined ? 'N/A' : String(val);
}

function renderReport(agg, comparison = null) {
  const {meta, summary, byCategory, byMode, failurePatterns} = agg;
  const pct = (v, t) => `${v}/${t} (${Math.round((v / Math.max(1, t)) * 1000) / 10}%)`;
  const lines = [];
  lines.push(`# Reelmark Benchmark Report — \`${meta.runId}\``);
  lines.push('');
  lines.push(`- Mode: ${meta.replayMode ? 'OFFLINE REPLAY (0 network requests)' : 'Live API run'}`);
  lines.push(`- Started: ${meta.startedAt}`);
  lines.push(`- Finished: ${meta.finishedAt}`);
  if (!meta.replayMode) lines.push(`- Base URL: \`${meta.baseUrl}\``);
  lines.push(`- Subset: \`${meta.subset}\` | Executed queries: ${summary.totalQueries}`);
  lines.push(`- NIM configured: ${meta.nimConfigured ? 'yes' : 'no'} | Configured model: \`${meta.nimModel || 'n/a'}\``);
  lines.push('');
  lines.push('## 1. Automated Integrity & Provider Telemetry');
  lines.push('');
  lines.push(`- **Integrity Pass:** pass=${pct(summary.automatedIntegrity.counts.pass || 0, summary.totalQueries)}, pass_empty=${summary.automatedIntegrity.counts.pass_empty || 0}, fail=${summary.automatedIntegrity.counts.fail || 0}`);
  lines.push(`- **Integrity Violations:** hard-constraint=${summary.automatedIntegrity.hardConstraintViolationQueries}, unverified-as-verified leakage=${summary.automatedIntegrity.unverifiedAsVerifiedLeakageQueries}, suspicious non-title/social/listicle junk=${summary.automatedIntegrity.suspiciousNonTitleLeakageQueries}, missing-sources=${summary.automatedIntegrity.missingSourcesQueries}, duplicate-titles=${summary.automatedIntegrity.duplicateTitleQueries}`);
  lines.push(`- **Reliability:** ${pct(summary.reliability.pass, summary.totalQueries)} OK (${summary.reliability.fail} fail)`);
  lines.push(`- **Latency (ms):** avg=${summary.latencyMs.avg}, p50=${summary.latencyMs.p50}, p90=${summary.latencyMs.p90}, p95=${summary.latencyMs.p95}, max=${summary.latencyMs.max}`);
  lines.push(`- **NIM Outcomes:** full-success=${summary.nimFullSuccess}/${summary.totalQueries}, technical-failure=${summary.nimTechnicalFailure}, evidence-gate-rejected-all=${summary.nimEvidenceGateRejectedAll}, fallbackUsed=${summary.fallbackUsed}`);
  lines.push('');
  lines.push('## 2. Lexical Overlap Diagnostics (Not Semantic Relevance)');
  lines.push('');
  lines.push(`- Applicable queries (\`expect.terms\` non-empty): ${summary.lexicalDiagnostics.applicableQueries}/${summary.totalQueries} (${summary.lexicalDiagnostics.notApplicableQueries} N/A)`);
  lines.push(`- Term-hit rate among applicable queries: ${summary.lexicalDiagnostics.termHitQueries}/${summary.lexicalDiagnostics.applicableQueries} (${fmtNullable(summary.lexicalDiagnostics.termHitRateAmongApplicable)})`);
  lines.push('');
  lines.push('## 3. Human-Judged Relevance & Confidence Calibration');
  lines.push('');
  const hj = summary.humanJudgedRelevance;
  const dist = hj.relevanceDistribution || {0: 0, 1: 0, 2: 0, 3: 0};
  lines.push(`- Fixture judgment pairs: ${hj.totalJudgedPairs} across ${hj.uniqueQueriesWithJudgments} unique queries (ambiguous fixture records: ${hj.ambiguousJudgmentCount} across ${hj.ambiguousTitleGroupCount} title group(s))`);
  lines.push(`- Matched judged item pairs in run: ${hj.totalJudgedItems} across ${hj.queriesWithAnyJudgment} queries (ambiguous lookups blocked: ${hj.ambiguousLookupMatchesCount}, unmatched results: ${hj.unmatchedResultsCount})`);
  lines.push(`- Matched relevance distribution (0..3): 0=${dist[0] ?? 0}, 1=${dist[1] ?? 0}, 2=${dist[2] ?? 0}, 3=${dist[3] ?? 0}`);
  lines.push(`- Coverage: Rank 1=${hj.coverageAtRank1?.coveredQueries ?? 0}/${hj.coverageAtRank1?.eligibleQueries ?? 0}, Rank 3 (3/3)=${hj.coverageAtRank3?.fullCoverageQueries ?? 0}/${hj.coverageAtRank3?.eligibleQueries ?? 0}, Rank 5 (5/5)=${hj.coverageAtRank5?.fullCoverageQueries ?? 0}/${hj.coverageAtRank5?.eligibleQueries ?? 0}`);
  lines.push(`- Observed judged-item precision (\`relevance >= 2\`): ${hj.relevantJudgedItems}/${hj.totalJudgedItems} (${fmtNullable(hj.observedJudgedItemPrecision)})`);
  lines.push(`- Exact Top-3 Precision (P@3, requires 3/3 judged ranks): ${fmtNullable(hj.precisionAt3)} (coverage=${hj.precisionAt3QueryCount} queries)`);
  lines.push(`- Exact Top-5 Precision (P@5, requires 5/5 judged ranks): ${fmtNullable(hj.precisionAt5)} (coverage=${hj.precisionAt5QueryCount} queries)`);
  lines.push(`- Confidence calibration (${summary.confidenceCalibration.status}): ECE=${fmtNullable(summary.confidenceCalibration.ece)}, Brier=${fmtNullable(summary.confidenceCalibration.brierScore)}, structural mismatches=${summary.confidenceCalibration.structuralMiscalibratedQueries}`);
  lines.push('');

  if (comparison) {
    lines.push('## 4. Offline Replay Grade Diff (Stored Historical v2 vs Revised Integrity Evaluator)');
    lines.push('');
    lines.push(`- Total records compared: ${comparison.totalCompared}`);
    lines.push(`- Grade changed count: ${comparison.gradeChangedCount}`);
    lines.push(`- Historical \`v2=pass\` -> Revised \`integrity=fail\` (previously masked failures): ${comparison.transitions['pass->fail'] || 0}`);
    lines.push(`- Historical \`v2=fail\` -> Revised \`integrity=pass\` (e.g. CA047 / lexical-only false fails): ${comparison.transitions['fail->pass'] || 0}`);
    lines.push('');
  }

  lines.push('## Results by Category Group');
  lines.push('');
  lines.push('| Category Group | Total | Integrity Pass | Empty OK | Integrity Fail | Junk Leakage | Violations | Lexical Hit | Human Judged | Avg ms |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(byCategory)) {
    const lex = v.lexicalHitRate !== null ? `${v.lexicalHits}/${v.lexicalApplicable}` : 'N/A';
    const hj = v.humanJudgedItems > 0 ? `${v.humanRelevantItems}/${v.humanJudgedItems}` : 'N/A';
    lines.push(`| ${k} | ${v.total} | ${v.integrityPass} | ${v.integrityPassEmpty} | ${v.integrityFail} | ${v.junkLeakageQueries} | ${v.hardConstraintFailures} | ${lex} | ${hj} | ${v.avgLatencyMs} |`);
  }
  lines.push('');
  lines.push('## Results by Mode');
  lines.push('');
  lines.push('| Mode | Total | Integrity Pass | Empty OK | Integrity Fail | Junk Leakage | Avg ms |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(byMode)) {
    lines.push(`| ${k} | ${v.total} | ${v.integrityPass} | ${v.integrityPassEmpty} | ${v.integrityFail} | ${v.junkLeakageQueries} | ${v.avgLatencyMs} |`);
  }
  lines.push('');
  lines.push('## Failure Patterns');
  lines.push('');
  lines.push('| Pattern | Queries | % | Sample |');
  lines.push('|---|---:|---:|---|');
  for (const fp of failurePatterns.slice(0, 20)) {
    const ex = fp.examples[0];
    const sample = ex ? `\`${ex.id}\` ${ex.query.slice(0, 48)} (${(ex.decisionNotes[0] || '').slice(0, 60)})` : '';
    lines.push(`| ${fp.pattern} | ${fp.count} | ${fp.percent}% | ${sample.replace(/\|/g, '/')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

function buildCsvs(agg, records) {
  const catHeaders = ['categoryGroup', 'total', 'integrityPass', 'integrityPassEmpty', 'integrityFail', 'v2Pass', 'legacyPass', 'hardConstraintFailures', 'unverifiedLeakageQueries', 'junkLeakageQueries', 'lexicalHitRate', 'humanObservedPrecision', 'avgLatencyMs'];
  const catRows = [catHeaders.join(',')];
  for (const [k, v] of Object.entries(agg.byCategory)) {
    catRows.push([k, v.total, v.integrityPass, v.integrityPassEmpty, v.integrityFail, v.v2Pass, v.legacyPass, v.hardConstraintFailures, v.unverifiedLeakageQueries, v.junkLeakageQueries, v.lexicalHitRate ?? 'N/A', v.humanObservedPrecision ?? 'N/A', v.avgLatencyMs].map(csvEscape).join(','));
  }

  const modeHeaders = ['mode', 'total', 'integrityPass', 'integrityPassEmpty', 'integrityFail', 'junkLeakageQueries', 'avgLatencyMs'];
  const modeRows = [modeHeaders.join(',')];
  for (const [k, v] of Object.entries(agg.byMode)) {
    modeRows.push([k, v.total, v.integrityPass, v.integrityPassEmpty, v.integrityFail, v.junkLeakageQueries, v.avgLatencyMs].map(csvEscape).join(','));
  }

  const failHeaders = ['id', 'categoryGroup', 'mode', 'query', 'integrityGrade', 'v2Grade', 'legacyGrade', 'httpStatus', 'latencyMs', 'patterns', 'decisionNotes'];
  const failRows = [failHeaders.join(',')];
  for (const r of records) {
    if (r.evaluation.automatedIntegrity.grade === 'fail' || !r.evaluation.reliability.ok) {
      failRows.push([
        r.id,
        r.categoryGroup,
        r.input.mode,
        r.input.query,
        r.evaluation.automatedIntegrity.grade,
        r.evaluation.v2.grade,
        r.evaluation.legacy_relevance_v1.grade,
        r.httpStatus,
        r.latencyMs,
        r.evaluation.patterns.join('|'),
        r.evaluation.decisionNotes.join('; '),
      ].map(csvEscape).join(','));
    }
  }
  return {
    byCategoryCsv: catRows.join('\n') + '\n',
    byModeCsv: modeRows.join('\n') + '\n',
    failuresCsv: failRows.join('\n') + '\n',
  };
}

async function readExistingJsonl(jsonlPath) {
  try {
    const raw = await readFile(jsonlPath, 'utf8');
    const byId = new Map();
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed);
        if (rec?.id) byId.set(rec.id, rec);
      } catch {
        // ignore truncated trailing line
      }
    }
    return byId;
  } catch {
    return new Map();
  }
}

async function loadOptionalJudgments(path, disabled) {
  if (disabled || !path) return null;
  try {
    const raw = await readFile(path, 'utf8');
    return buildHumanJudgmentIndex(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function runOfflineReplay({
  replayPath,
  datasetPath = DEFAULT_DATASET_PATH,
  judgmentsPath = DEFAULT_JUDGMENTS_PATH,
  disableJudgments = false,
  outDir,
  slowThresholdMs = 90000,
}) {
  if (!outDir) {
    throw new Error('--out-dir is required in --replay mode so historical artifacts are never overwritten.');
  }
  if (dirname(resolve(replayPath)) === resolve(outDir)) {
    throw new Error('--out-dir must be distinct from the historical replay directory.');
  }

  const startedAt = new Date().toISOString();
  const [rawDataset, rawJsonl, humanIndex] = await Promise.all([
    readFile(datasetPath, 'utf8').then((t) => JSON.parse(t)),
    readFile(replayPath, 'utf8'),
    loadOptionalJudgments(judgmentsPath, disableJudgments),
  ]);

  const caseById = new Map((rawDataset.cases || []).map((c) => [c.id, c]));
  const storedRecords = rawJsonl
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  await mkdir(outDir, {recursive: true});
  const recordsPath = resolve(outDir, 'records.jsonl');
  await writeFile(recordsPath, '');

  const replayedRecords = [];
  /** @type {Record<string, number>} */
  const transitions = {};
  const changedExamples = [];

  for (const oldRec of storedRecords) {
    const datasetItem = caseById.get(oldRec.id) || {
      id: oldRec.id,
      categoryGroup: oldRec.categoryGroup,
      baselineSubset: oldRec.baselineSubset,
      mode: oldRec.input?.mode,
      query: oldRec.input?.query,
      filters: oldRec.input?.filters,
      explorePreset: oldRec.input?.explorePreset,
      expect: {},
    };

    const syntheticRaw = {
      ok: (oldRec.httpStatus ?? 200) === 200 && Boolean(oldRec.rawResponse),
      status: oldRec.httpStatus ?? 200,
      data: oldRec.rawResponse,
      latencyMs: oldRec.latencyMs ?? 0,
      error: oldRec.error || null,
    };
    const diag = oldRec.providerExecution?.diagnostics || {};
    const evaluation = evaluateQuery(
      datasetItem,
      syntheticRaw,
      {nimConfigured: Boolean(diag.nimConfigured), nimModel: diag.primaryModel || diag.activeProvider || 'unknown'},
      slowThresholdMs,
      humanIndex,
    );

    const oldV2Grade = oldRec.evaluation?.v2?.grade || 'unknown';
    const newIntegrityGrade = evaluation.automatedIntegrity.grade;
    const tKey = `${oldV2Grade}->${newIntegrityGrade}`;
    transitions[tKey] = (transitions[tKey] || 0) + 1;

    if (oldV2Grade !== newIntegrityGrade) {
      changedExamples.push({
        id: oldRec.id,
        categoryGroup: oldRec.categoryGroup,
        query: oldRec.input?.query,
        oldV2Grade,
        newIntegrityGrade,
        decisionNotes: evaluation.decisionNotes,
        patterns: evaluation.patterns,
      });
    }

    const updatedRecord = {
      ...oldRec,
      evaluation: {
        automatedIntegrity: evaluation.automatedIntegrity,
        lexicalDiagnostics: evaluation.lexicalDiagnostics,
        humanJudgedRelevance: evaluation.humanJudgedRelevance,
        confidenceCalibration: evaluation.confidenceCalibration,
        legacy_relevance_v1: evaluation.legacy_relevance_v1,
        v2: evaluation.v2,
        reliability: evaluation.reliability,
        strength: evaluation.strength,
        patterns: evaluation.patterns,
        decisionNotes: evaluation.decisionNotes,
      },
      replayedAt: new Date().toISOString(),
    };
    replayedRecords.push(updatedRecord);
  }

  await writeFile(recordsPath, replayedRecords.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const meta = {
    runId: `replay-${Date.now()}`,
    replayMode: true,
    replaySource: replayPath,
    datasetPath,
    judgmentsPath: humanIndex ? judgmentsPath : null,
    humanJudgments: humanIndex
      ? {
          totalJudgedPairs: humanIndex.totalJudgedPairs,
          uniqueQueriesWithJudgments: humanIndex.uniqueQueriesWithJudgments,
          ambiguousRecordCount: humanIndex.ambiguousRecordCount,
          ambiguousTitleGroups: humanIndex.ambiguousTitleGroups,
          relevanceDistribution: humanIndex.relevanceDistribution,
        }
      : null,
    schemaVersion: rawDataset.schemaVersion || 'unknown',
    subset: replayedRecords.length <= 150 ? 'baseline' : 'all',
    startedAt,
    finishedAt: new Date().toISOString(),
    executedCount: replayedRecords.length,
    nimConfigured: Boolean(replayedRecords[0]?.providerExecution?.diagnostics?.nimConfigured),
    nimModel: replayedRecords[0]?.providerExecution?.diagnostics?.primaryModel || 'historical',
  };

  const agg = aggregate(replayedRecords, meta, humanIndex);
  const comparison = {
    replaySource: replayPath,
    totalCompared: replayedRecords.length,
    gradeChangedCount: changedExamples.length,
    transitions,
    sampleChanges: changedExamples.slice(0, 60),
    changedIdsByTransition: changedExamples.reduce((acc, item) => {
      const k = `${item.oldV2Grade}->${item.newIntegrityGrade}`;
      acc[k] = acc[k] || [];
      acc[k].push(item.id);
      return acc;
    }, {}),
  };

  const failures = replayedRecords
    .filter((r) => r.evaluation.automatedIntegrity.grade === 'fail' || !r.evaluation.reliability.ok)
    .map((r) => ({
      id: r.id,
      categoryGroup: r.categoryGroup,
      input: r.input,
      httpStatus: r.httpStatus,
      latencyMs: r.latencyMs,
      automatedIntegrity: r.evaluation.automatedIntegrity,
      patterns: r.evaluation.patterns,
      decisionNotes: r.evaluation.decisionNotes,
    }));

  const csvs = buildCsvs(agg, replayedRecords);
  await Promise.all([
    writeFile(resolve(outDir, 'run_metadata.json'), JSON.stringify(meta, null, 2) + '\n'),
    writeFile(resolve(outDir, 'summary.json'), JSON.stringify(agg, null, 2) + '\n'),
    writeFile(resolve(outDir, 'comparison.json'), JSON.stringify(comparison, null, 2) + '\n'),
    writeFile(resolve(outDir, 'failures.json'), JSON.stringify(failures, null, 2) + '\n'),
    writeFile(resolve(outDir, 'report.md'), renderReport(agg, comparison)),
    writeFile(resolve(outDir, 'by_category.csv'), csvs.byCategoryCsv),
    writeFile(resolve(outDir, 'by_mode.csv'), csvs.byModeCsv),
    writeFile(resolve(outDir, 'failures.csv'), csvs.failuresCsv),
  ]);

  return {meta, agg, comparison};
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.replay) {
    const res = await runOfflineReplay({
      replayPath: args.replay,
      datasetPath: args.dataset,
      judgmentsPath: args.judgments,
      disableJudgments: args.disableJudgments,
      outDir: args.outDir || resolve(process.cwd(), 'evaluation-runs', args.runId),
      slowThresholdMs: args.slowThresholdMs,
    });
    console.log(`Offline replay complete -> ${args.outDir || args.runId}`);
    console.log('Transitions:', JSON.stringify(res.comparison.transitions));
    console.log(JSON.stringify(res.agg.summary, null, 2));
    return;
  }

  const startedAt = new Date().toISOString();
  const [rawDataset, humanIndex] = await Promise.all([
    readFile(args.dataset, 'utf8').then((t) => JSON.parse(t)),
    loadOptionalJudgments(args.judgments, args.disableJudgments),
  ]);
  let selectedCases = Array.isArray(rawDataset.cases) ? rawDataset.cases : [];
  if (args.subset === 'baseline') {
    selectedCases = selectedCases.filter((c) => c.baselineSubset);
  }
  if (args.offset > 0) {
    selectedCases = selectedCases.slice(args.offset);
  }
  if (args.limit != null && args.limit > 0) {
    selectedCases = selectedCases.slice(0, args.limit);
  }

  const runDir = args.outDir || resolve(process.cwd(), 'evaluation-runs', args.runId);
  await mkdir(runDir, {recursive: true});
  const recordsPath = resolve(runDir, 'records.jsonl');

  const health = await fetchJson(`${args.baseUrl}/api/health`, {}, 15000);
  if (!health.ok) {
    throw new Error(`Server not healthy at ${args.baseUrl}: HTTP ${health.status} ${health.error || health.text || ''}`);
  }

  const initialCred = await initWorkspace(args.baseUrl);
  const existingMap = args.resume ? await readExistingJsonl(recordsPath) : new Map();

  if (!args.resume) {
    await writeFile(recordsPath, '');
  }

  const pendingCases = selectedCases.filter((c) => {
    const prev = existingMap.get(c.id);
    if (!prev) return true;
    if (args.retryFailures && (prev.evaluation?.automatedIntegrity?.grade === 'fail' || !prev.evaluation?.reliability?.ok)) {
      return true;
    }
    return false;
  });

  console.log(`Reelmark evaluation v3 starting: runId=${args.runId}, subset=${args.subset}, totalSelected=${selectedCases.length}, resumeExisting=${existingMap.size}, pending=${pendingCases.length}, concurrency=${args.concurrency}`);

  const meta = {
    runId: args.runId,
    replayMode: false,
    datasetPath: args.dataset,
    judgmentsPath: humanIndex ? args.judgments : null,
    schemaVersion: rawDataset.schemaVersion || 'unknown',
    subset: args.subset,
    baseUrl: args.baseUrl,
    startedAt,
    finishedAt: null,
    totalSelected: selectedCases.length,
    concurrency: args.concurrency,
    requestTimeoutMs: args.requestTimeoutMs,
    slowThresholdMs: args.slowThresholdMs,
    nimConfigured: initialCred.nimConfigured,
    nimModel: initialCred.nimModel,
    optionalSources: initialCred.optionalSources,
    humanJudgments: humanIndex
      ? {
          totalPairs: humanIndex.totalJudgedPairs,
          uniqueQueries: humanIndex.uniqueQueriesWithJudgments,
          ambiguousTitleGroups: humanIndex.ambiguousTitleGroups.length,
          ambiguousRecordCount: humanIndex.ambiguousRecordCount,
        }
      : null,
  };
  await writeFile(resolve(runDir, 'run_metadata.json'), JSON.stringify(meta, null, 2) + '\n');

  let writeChain = Promise.resolve();
  const appendRecordSafe = (record) => {
    writeChain = writeChain.then(() => appendFile(recordsPath, JSON.stringify(record) + '\n'));
    return writeChain;
  };

  let nextIdx = 0;
  let completedNow = 0;

  async function workerLoop(workerId) {
    let cred = workerId === 0 ? initialCred : await initWorkspace(args.baseUrl);
    let queriesOnCred = 0;

    while (nextIdx < pendingCases.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const item = pendingCases[idx];

      if (queriesOnCred >= args.workspaceRotateEvery) {
        cred = await initWorkspace(args.baseUrl);
        queriesOnCred = 0;
      }

      const {res: raw, credential: usedCred} = await discover(args.baseUrl, cred, item, args.requestTimeoutMs);
      cred = usedCred;
      queriesOnCred += 1;

      const evaluation = evaluateQuery(item, raw, cred, args.slowThresholdMs, humanIndex);
      const record = {
        id: item.id,
        categoryGroup: item.categoryGroup,
        baselineSubset: Boolean(item.baselineSubset),
        input: {
          mode: item.mode,
          query: item.query,
          filters: item.filters,
          ...(item.explorePreset ? {explorePreset: item.explorePreset} : {}),
        },
        interpretation: evaluation.interpretation,
        providerExecution: evaluation.providerExecution,
        rawResponse: raw.data,
        httpStatus: raw.status,
        latencyMs: raw.latencyMs,
        error: raw.error || raw.parseError || null,
        evaluation: {
          automatedIntegrity: evaluation.automatedIntegrity,
          lexicalDiagnostics: evaluation.lexicalDiagnostics,
          humanJudgedRelevance: evaluation.humanJudgedRelevance,
          confidenceCalibration: evaluation.confidenceCalibration,
          legacy_relevance_v1: evaluation.legacy_relevance_v1,
          v2: evaluation.v2,
          reliability: evaluation.reliability,
          strength: evaluation.strength,
          patterns: evaluation.patterns,
          decisionNotes: evaluation.decisionNotes,
        },
        completedAt: new Date().toISOString(),
      };

      existingMap.set(item.id, record);
      await appendRecordSafe(record);
      completedNow += 1;

      if (completedNow % 10 === 0 || completedNow === pendingCases.length || evaluation.automatedIntegrity.grade === 'fail') {
        console.log(
          `[${completedNow}/${pendingCases.length}] ${item.id.padEnd(7)} integrity=${evaluation.automatedIntegrity.grade.padEnd(10)} ${String(raw.latencyMs).padStart(5)}ms "${String(item.query || '(empty)').slice(0, 44)}"`,
        );
      }
    }
  }

  await Promise.all(Array.from({length: Math.min(args.concurrency, Math.max(1, pendingCases.length))}, (_, w) => workerLoop(w)));
  await writeChain;

  const finalRecords = selectedCases.map((c) => existingMap.get(c.id)).filter(Boolean);

  meta.finishedAt = new Date().toISOString();
  meta.executedCount = finalRecords.length;

  const agg = aggregate(finalRecords, meta, humanIndex);
  const failures = finalRecords
    .filter((r) => r.evaluation.automatedIntegrity.grade === 'fail' || !r.evaluation.reliability.ok)
    .map((r) => ({
      id: r.id,
      categoryGroup: r.categoryGroup,
      input: r.input,
      httpStatus: r.httpStatus,
      latencyMs: r.latencyMs,
      automatedIntegrity: r.evaluation.automatedIntegrity,
      v2: r.evaluation.v2,
      legacy_relevance_v1: r.evaluation.legacy_relevance_v1,
      patterns: r.evaluation.patterns,
      decisionNotes: r.evaluation.decisionNotes,
      topResults: (r.rawResponse?.results || []).slice(0, 5).map((res) => ({
        title: res.title,
        category: res.category,
        year: res.year,
        runtimeMinutes: res.runtimeMinutes,
        country: res.country,
        language: res.language,
        format: res.format,
        verifiedBySources: res.verifiedBySources,
        confidence: res.confidence,
      })),
    }));

  const csvs = buildCsvs(agg, finalRecords);
  await Promise.all([
    writeFile(resolve(runDir, 'run_metadata.json'), JSON.stringify(meta, null, 2) + '\n'),
    writeFile(resolve(runDir, 'summary.json'), JSON.stringify(agg, null, 2) + '\n'),
    writeFile(resolve(runDir, 'failures.json'), JSON.stringify(failures, null, 2) + '\n'),
    writeFile(resolve(runDir, 'report.md'), renderReport(agg)),
    writeFile(resolve(runDir, 'by_category.csv'), csvs.byCategoryCsv),
    writeFile(resolve(runDir, 'by_mode.csv'), csvs.byModeCsv),
    writeFile(resolve(runDir, 'failures.csv'), csvs.failuresCsv),
  ]);

  console.log(`\nRun complete: ${runDir}`);
  console.log(JSON.stringify(agg.summary, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

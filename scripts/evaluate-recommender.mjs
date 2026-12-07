#!/usr/bin/env node
/**
 * Reelmark recommender evaluation harness (v2).
 *
 * Usage examples:
 *   node scripts/evaluate-recommender.mjs --subset baseline --run-id baseline-120 --concurrency 2
 *   node scripts/evaluate-recommender.mjs --subset all --run-id full-1200 --concurrency 3
 *   node scripts/evaluate-recommender.mjs --subset all --run-id full-1200 --resume
 *   node scripts/evaluate-recommender.mjs --subset all --run-id full-1200 --retry-failures --resume
 *
 * Talks to the live Worker through POST /api/discover.
 * Writes durable append-only JSONL records after every query into evaluation-runs/<run-id>/records.jsonl,
 * and aggregates run_metadata.json, summary.json, failures.json, report.md, and CSVs.
 * Never persists workspace recoveryKey or API credentials.
 */

import {appendFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATASET_PATH = resolve(__dirname, '../tests/fixtures/benchmark-dataset-v2.json');

function parseCliArgs(argv) {
  const args = {
    baseUrl: (process.env.EVAL_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    dataset: process.env.EVAL_DATASET || DEFAULT_DATASET_PATH,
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
    const token = argv[i];
    const next = argv[i + 1];
    if (token === '--base-url' && next) { args.baseUrl = next.replace(/\/+$/, ''); i += 1; }
    else if (token === '--dataset' && next) { args.dataset = resolve(process.cwd(), next); i += 1; }
    else if (token === '--subset' && next) { args.subset = next; i += 1; }
    else if (token === '--limit' && next) { args.limit = Number(next); i += 1; }
    else if (token === '--offset' && next) { args.offset = Math.max(0, Number(next)); i += 1; }
    else if (token === '--concurrency' && next) { args.concurrency = Math.max(1, Number(next)); i += 1; }
    else if (token === '--timeout-ms' && next) { args.requestTimeoutMs = Math.max(10000, Number(next)); i += 1; }
    else if (token === '--slow-ms' && next) { args.slowThresholdMs = Math.max(10000, Number(next)); i += 1; }
    else if (token === '--run-id' && next) { args.runId = next; i += 1; }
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

function normalizedTitle(value) {
  return normalizeText(value).replace(/[^a-z0-9]+/g, ' ').trim();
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
    recoveryKey: res.data.recoveryKey, // in-memory only; never persisted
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
    // Rotate to a fresh workspace on 429 to avoid long idle sleeps, or wait briefly if global throttle.
    if (attempt === 1) {
      try {
        activeCred = await initWorkspace(baseUrl);
        continue;
      } catch {
        // fall through to sleep
      }
    }
    await sleep(61_000);
  }
  return {res: last, credential: activeCred};
}

function assessStrength(results) {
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
  const score = Math.round(((total / sample.length) * 0.9 + distinct * 0.1) * 100) / 100;
  return {
    grade: score >= 0.75 ? 'pass' : score >= 0.4 ? 'weak' : 'fail',
    score,
    specificRationale,
    summaries,
    fitFactors,
    duplicateRationales,
    evidenceCitationValidRatio: Math.round((validCitations / sample.length) * 100) / 100,
  };
}

function checkResultConstraints(result, expect) {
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

function evaluateQuery(item, raw, credential, slowThresholdMs) {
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

  const latency = raw.latencyMs;
  const slow = latency > slowThresholdMs;
  const reliabilityOk = Boolean(
    raw.ok &&
    raw.status === 200 &&
    response &&
    Array.isArray(response.results) &&
    !raw.parseError &&
    malformedResults.length === 0 &&
    !slow,
  );
  const reliabilityIssues = [];
  if (!raw.ok || raw.status !== 200) reliabilityIssues.push(`http_${raw.status}`);
  if (raw.parseError) reliabilityIssues.push('invalid_json');
  if (!response || !Array.isArray(response?.results)) reliabilityIssues.push('malformed_envelope');
  if (malformedResults.length) reliabilityIssues.push(`malformed_result_fields:${malformedResults.length}`);
  if (slow) reliabilityIssues.push('latency_over_threshold');

  // Inspect ALL returned results for strict v2 constraint & leakage tracking, plus top5 for legacy parity
  const allViolations = [];
  const top5Violations = [];
  const legacyTop5Violations = [];
  const allMissingMetadata = [];
  let unverifiedAsVerifiedLeakageCount = 0;

  const textTerms = (expect.terms || []).map(normalizeText);
  const resultPassesStrict = [];

  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    const check = checkResultConstraints(r, expect);
    allViolations.push(...check.violations);
    allMissingMetadata.push(...check.missingMetadata);
    if (i < 5) {
      top5Violations.push(...check.violations);
      // Legacy v1 only checked category, year, runtimeMax (not runtimeMaxExclusive/runtimeMin/country/language/format), noRefRepeat
      for (const v of check.violations) {
        if (v.startsWith('category=') || v.startsWith('year=') || v.startsWith('reference repeated')) {
          legacyTop5Violations.push(v);
        } else if (v.startsWith('runtime=') && expect.runtimeMax != null) {
          legacyTop5Violations.push(v);
        }
      }
    }
    if (check.missingMetadata.length > 0 && r.verifiedBySources === true) {
      unverifiedAsVerifiedLeakageCount += 1;
    }
    const matchesTerm = textTerms.length === 0 ? true : textTerms.some((term) => resultText(r).includes(term));
    const ok = check.violations.length === 0 && matchesTerm && !(check.missingMetadata.length > 0 && r.verifiedBySources === true);
    resultPassesStrict.push(ok);
  }

  // Duplicate check (always computed for v2)
  const normTitles = results.map((r) => normalizedTitle(r.title));
  const uniqueTitleCount = new Set(normTitles).size;
  const duplicateCount = Math.max(0, normTitles.length - uniqueTitleCount);
  const duplicateRate = normTitles.length > 0 ? Math.round((duplicateCount / normTitles.length) * 1000) / 1000 : 0;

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
  const termHitsTop5 = textTerms.length
    ? top5.filter((result) => textTerms.some((term) => resultText(result).includes(term)))
    : [];
  const intentHit = textTerms.length === 0 ? results.length > 0 : termHitsTop5.length > 0;
  const intentCoverage = textTerms.length === 0
    ? (results.length > 0 ? 1 : 0)
    : Math.round((termHitsTop5.length / Math.max(1, top5.length)) * 100) / 100;

  const precisionAt3 = top3.length > 0
    ? Math.round((resultPassesStrict.slice(0, 3).filter(Boolean).length / top3.length) * 100) / 100
    : 0;
  const precisionAt5 = top5.length > 0
    ? Math.round((resultPassesStrict.slice(0, 5).filter(Boolean).length / top5.length) * 100) / 100
    : 0;

  // Diversity across top 5 (categories + genres + years)
  const diversityScore = top5.length > 0
    ? Math.round(((new Set(top5.map((r) => `${r.category}|${r.year || ''}|${(r.genres || [])[0] || ''}`)).size) / top5.length) * 100) / 100
    : 0;

  // Confidence calibration
  const confidenceMismatches = results.filter((r) => {
    const conf = r.confidence;
    const evCount = r.scoreBreakdown?.evidenceCount ?? 0;
    if (conf === 'high' && (!r.verifiedBySources || evCount === 0)) return true;
    if (conf === 'insufficient' && r.verifiedBySources === true) return true;
    return false;
  }).length;
  const confidenceCalibrated = confidenceMismatches === 0;

  const minResults = expect.minResults ?? 1;

  // ── Legacy v1 grading ───────────────────────────────────────────────────────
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
  } else if (!intentHit) {
    legacyReason = `top results matched none of expected intent terms: ${textTerms.join(', ')}`;
  } else {
    legacyGrade = 'pass';
    legacyReason = `matched ${termHitsTop5.length}/${top5.length} top results on intent terms`;
  }

  // ── Strict v2 grading ───────────────────────────────────────────────────────
  let strictGrade = 'fail';
  const decisionNotes = [];
  if (expect.expectConflict) {
    if (response?.mediaConstraintConflict && results.length === 0) {
      strictGrade = 'pass';
      decisionNotes.push('conflict cleanly refused with 0 results');
    } else {
      strictGrade = 'fail';
      decisionNotes.push(response?.mediaConstraintConflict ? 'conflict reported but leaked results' : 'failed to detect contradictory constraints');
    }
  } else if (!raw.ok || !response) {
    decisionNotes.push(`HTTP ${raw.status} / transport error: ${raw.error || raw.parseError || 'failed'}`);
  } else if (results.length === 0) {
    if (expect.allowEmpty) {
      strictGrade = 'pass_empty';
      decisionNotes.push('0 verified results returned; acceptable for impossible/under-specified case');
    } else {
      decisionNotes.push('unexpected zero results');
    }
  } else {
    if (allViolations.length > 0) decisionNotes.push(`hard constraint violations: ${allViolations.slice(0, 4).join('; ')}`);
    if (unverifiedAsVerifiedLeakageCount > 0) decisionNotes.push(`unverified-as-verified leakage (${unverifiedAsVerifiedLeakageCount} items missing constrained metadata marked verifiedBySources=true)`);
    if ((expect.resolveRefs || []).length > 0 && unresolvedRefs.length > 0 && !expect.expectUnresolvedRefs) {
      decisionNotes.push(`unresolved references: ${unresolvedRefs.join(', ')}`);
    }
    if (duplicateCount > 0) decisionNotes.push(`duplicate result titles (${duplicateCount})`);
    if (results.length < minResults) decisionNotes.push(`only ${results.length} results (< ${minResults})`);
    if (!intentHit) decisionNotes.push(`intent miss: none of [${textTerms.join(', ')}]`);

    if (
      allViolations.length === 0 &&
      unverifiedAsVerifiedLeakageCount === 0 &&
      ((expect.resolveRefs || []).length === 0 || unresolvedRefs.length === 0 || expect.expectUnresolvedRefs) &&
      duplicateCount === 0 &&
      results.length >= minResults &&
      intentHit
    ) {
      strictGrade = 'pass';
      decisionNotes.push(`strict pass: P@3=${precisionAt3}, P@5=${precisionAt5}, intentCov=${intentCoverage}`);
    }
  }

  const strength = assessStrength(results);
  const fallbackUsed = Boolean(response?.fallbackUsed);
  const aiProviderUsed = response?.aiProviderUsed || 'unknown';
  const diagnostics = response?.diagnostics || {};
  const nimStageFailure = Boolean(
    diagnostics.activeProvider &&
    diagnostics.nimConfigured &&
    (diagnostics.analysisStageSuccess === false || diagnostics.rankingStageSuccess === false),
  );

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
  if (unresolvedRefs.length && !expect.expectUnresolvedRefs) patterns.push('reference_unresolved');
  if (results.length > 0 && !intentHit && !expect.expectConflict) patterns.push('intent_miss');
  if (strength.grade === 'weak' || strength.grade === 'fail') patterns.push('weak_explanations');
  if (strength.duplicateRationales > 0) patterns.push('duplicate_explanations');
  if (!confidenceCalibrated) patterns.push('confidence_miscalibrated');
  if (providerStatusCounts.timeout) patterns.push('provider_timeout');
  if (providerStatusCounts.rate_limited) patterns.push('provider_rate_limited');
  if (providerStatusCounts.unauthorized) patterns.push('provider_unauthorized');
  if (providerStatusCounts.invalid_response) patterns.push('provider_invalid_response');
  if (providerStatusCounts.unreachable) patterns.push('provider_unreachable');
  if (fallbackUsed) patterns.push('fallback_used');
  if (nimStageFailure) patterns.push('nim_stage_failure');
  if (expect.expectConflict && strictGrade === 'pass') patterns.push('conflict_handled');
  if (expect.expectConflict && strictGrade !== 'pass') patterns.push('conflict_failed');

  return {
    legacy_relevance_v1: {
      grade: legacyGrade,
      reason: legacyReason,
      violations: legacyTop5Violations,
    },
    v2: {
      grade: strictGrade,
      top1Relevance: Boolean(resultPassesStrict[0]),
      top3Relevance: top3.length > 0 && resultPassesStrict.slice(0, 3).some(Boolean),
      top5Relevance: top5.length > 0 && resultPassesStrict.slice(0, 5).some(Boolean),
      precisionAt3,
      precisionAt5,
      intentCoverage,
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
      httpStatus: raw.status,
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
    decisionNotes,
    patterns: [...new Set(patterns)],
    credentialMeta: {
      nimConfigured: credential.nimConfigured,
      nimModel: credential.nimModel,
    },
  };
}

function csvEscape(val) {
  const s = String(val ?? '');
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function aggregate(records, meta) {
  const latencySorted = records.map((r) => r.latencyMs).sort((a, b) => a - b);
  const count = (fn) => records.filter(fn).length;

  const legacyCounts = {};
  const v2Counts = {};
  const strengthCounts = {};
  for (const r of records) {
    legacyCounts[r.evaluation.legacy_relevance_v1.grade] = (legacyCounts[r.evaluation.legacy_relevance_v1.grade] || 0) + 1;
    v2Counts[r.evaluation.v2.grade] = (v2Counts[r.evaluation.v2.grade] || 0) + 1;
    strengthCounts[r.evaluation.strength.grade] = (strengthCounts[r.evaluation.strength.grade] || 0) + 1;
  }

  const groupRollup = (keyFn) => {
    const out = {};
    for (const r of records) {
      const k = keyFn(r);
      if (!out[k]) {
        out[k] = {
          total: 0,
          v2Pass: 0,
          v2PassEmpty: 0,
          v2Fail: 0,
          legacyPass: 0,
          legacyPassEmpty: 0,
          legacyFail: 0,
          strengthPass: 0,
          reliabilityFail: 0,
          hardConstraintFailures: 0,
          unverifiedLeakageQueries: 0,
          avgLatencyMs: 0,
          p3Sum: 0,
          p5Sum: 0,
        };
      }
      const b = out[k];
      b.total += 1;
      if (r.evaluation.v2.grade === 'pass') b.v2Pass += 1;
      else if (r.evaluation.v2.grade === 'pass_empty') b.v2PassEmpty += 1;
      else b.v2Fail += 1;

      if (r.evaluation.legacy_relevance_v1.grade === 'pass') b.legacyPass += 1;
      else if (r.evaluation.legacy_relevance_v1.grade === 'pass_empty') b.legacyPassEmpty += 1;
      else b.legacyFail += 1;

      if (r.evaluation.strength.grade === 'pass') b.strengthPass += 1;
      if (!r.evaluation.reliability.ok) b.reliabilityFail += 1;
      if (r.evaluation.v2.hardConstraintViolations.length > 0) b.hardConstraintFailures += 1;
      if (r.evaluation.v2.unverifiedAsVerifiedLeakageCount > 0) b.unverifiedLeakageQueries += 1;
      b.avgLatencyMs += r.latencyMs;
      b.p3Sum += r.evaluation.v2.precisionAt3;
      b.p5Sum += r.evaluation.v2.precisionAt5;
    }
    for (const b of Object.values(out)) {
      b.avgLatencyMs = Math.round(b.avgLatencyMs / Math.max(1, b.total));
      b.avgPrecisionAt3 = Math.round((b.p3Sum / Math.max(1, b.total)) * 1000) / 1000;
      b.avgPrecisionAt5 = Math.round((b.p5Sum / Math.max(1, b.total)) * 1000) / 1000;
      delete b.p3Sum;
      delete b.p5Sum;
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
  const avgPrecisionAt3 = Math.round((records.reduce((s, r) => s + r.evaluation.v2.precisionAt3, 0) / Math.max(1, records.length)) * 1000) / 1000;
  const avgPrecisionAt5 = Math.round((records.reduce((s, r) => s + r.evaluation.v2.precisionAt5, 0) / Math.max(1, records.length)) * 1000) / 1000;
  const avgDiversity = Math.round((records.reduce((s, r) => s + r.evaluation.v2.diversityScore, 0) / nonEmptyCount) * 1000) / 1000;

  return {
    meta,
    summary: {
      totalQueries: records.length,
      v2Counts,
      legacyCounts,
      strengthCounts,
      v2Metrics: {
        top1RelevanceRate: Math.round((count((r) => r.evaluation.v2.top1Relevance) / Math.max(1, records.length)) * 1000) / 1000,
        top3RelevanceRate: Math.round((count((r) => r.evaluation.v2.top3Relevance) / Math.max(1, records.length)) * 1000) / 1000,
        top5RelevanceRate: Math.round((count((r) => r.evaluation.v2.top5Relevance) / Math.max(1, records.length)) * 1000) / 1000,
        avgPrecisionAt3,
        avgPrecisionAt5,
        avgDiversity,
        hardConstraintViolationQueries: count((r) => r.evaluation.v2.hardConstraintViolations.length > 0),
        unverifiedAsVerifiedLeakageQueries: count((r) => r.evaluation.v2.unverifiedAsVerifiedLeakageCount > 0),
        duplicateTitleQueries: count((r) => r.evaluation.v2.duplicateRate > 0),
        confidenceMiscalibratedQueries: count((r) => !r.evaluation.v2.confidenceCalibrated),
      },
      reliability: {
        pass: count((r) => r.evaluation.reliability.ok),
        fail: count((r) => !r.evaluation.reliability.ok),
      },
      emptyResults: count((r) => r.evaluation.reliability.empty),
      unexpectedEmptyResults: count((r) => r.evaluation.patterns.includes('unexpected_zero_results')),
      acceptableEmptyResults: count((r) => r.evaluation.patterns.includes('acceptable_empty')),
      fallbackUsed: count((r) => r.evaluation.patterns.includes('fallback_used')),
      nimFullSuccess,
      nimStageFailure: count((r) => r.evaluation.patterns.includes('nim_stage_failure')),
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

function renderReport(agg) {
  const {meta, summary, byCategory, byMode, failurePatterns} = agg;
  const pct = (v, t) => `${v}/${t} (${Math.round((v / Math.max(1, t)) * 1000) / 10}%)`;
  const lines = [];
  lines.push(`# Reelmark Benchmark Report — \`${meta.runId}\``);
  lines.push('');
  lines.push(`- Started: ${meta.startedAt}`);
  lines.push(`- Finished: ${meta.finishedAt}`);
  lines.push(`- Base URL: \`${meta.baseUrl}\``);
  lines.push(`- Subset: \`${meta.subset}\` | Executed queries: ${summary.totalQueries} | Concurrency: ${meta.concurrency}`);
  lines.push(`- NIM configured: ${meta.nimConfigured ? 'yes' : 'no'} | Configured model: \`${meta.nimModel || 'n/a'}\``);
  lines.push('');
  lines.push('## Summary Metrics (Strict v2 vs Legacy v1)');
  lines.push('');
  lines.push(`- **Strict v2 Relevance:** pass=${pct(summary.v2Counts.pass || 0, summary.totalQueries)}, pass_empty=${summary.v2Counts.pass_empty || 0}, fail=${summary.v2Counts.fail || 0}`);
  lines.push(`- **Legacy v1 Relevance:** pass=${pct(summary.legacyCounts.pass || 0, summary.totalQueries)}, pass_empty=${summary.legacyCounts.pass_empty || 0}, fail=${summary.legacyCounts.fail || 0}`);
  lines.push(`- **Precision / Diversity:** P@3=${summary.v2Metrics.avgPrecisionAt3}, P@5=${summary.v2Metrics.avgPrecisionAt5}, Top1=${summary.v2Metrics.top1RelevanceRate}, Top3=${summary.v2Metrics.top3RelevanceRate}, Diversity=${summary.v2Metrics.avgDiversity}`);
  lines.push(`- **Strict Integrity:** hard-constraint violations=${summary.v2Metrics.hardConstraintViolationQueries}, unverified-as-verified leakage=${summary.v2Metrics.unverifiedAsVerifiedLeakageQueries}, duplicate-title queries=${summary.v2Metrics.duplicateTitleQueries}, confidence miscalibrated=${summary.v2Metrics.confidenceMiscalibratedQueries}`);
  lines.push(`- **Explanation Strength:** pass=${pct(summary.strengthCounts.pass || 0, summary.totalQueries)}, weak=${summary.strengthCounts.weak || 0}, fail=${summary.strengthCounts.fail || 0}`);
  lines.push(`- **Reliability:** ${pct(summary.reliability.pass, summary.totalQueries)} OK (${summary.reliability.fail} fail)`);
  lines.push(`- **Latency (ms):** avg=${summary.latencyMs.avg}, p50=${summary.latencyMs.p50}, p90=${summary.latencyMs.p90}, p95=${summary.latencyMs.p95}, max=${summary.latencyMs.max}`);
  lines.push(`- **NIM:** two-stage full success=${summary.nimFullSuccess}/${summary.totalQueries}, fallbackUsed=${summary.fallbackUsed}, nimStageFailure=${summary.nimStageFailure}`);
  lines.push('');
  lines.push('## Results by Category Group');
  lines.push('');
  lines.push('| Category Group | Total | v2 Pass | v2 Empty OK | v2 Fail | Legacy Pass | P@3 | P@5 | Violations | Unverified Leak | Avg ms |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(byCategory)) {
    lines.push(`| ${k} | ${v.total} | ${v.v2Pass} | ${v.v2PassEmpty} | ${v.v2Fail} | ${v.legacyPass} | ${v.avgPrecisionAt3} | ${v.avgPrecisionAt5} | ${v.hardConstraintFailures} | ${v.unverifiedLeakageQueries} | ${v.avgLatencyMs} |`);
  }
  lines.push('');
  lines.push('## Results by Mode');
  lines.push('');
  lines.push('| Mode | Total | v2 Pass | v2 Empty OK | v2 Fail | P@3 | Avg ms |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(byMode)) {
    lines.push(`| ${k} | ${v.total} | ${v.v2Pass} | ${v.v2PassEmpty} | ${v.v2Fail} | ${v.avgPrecisionAt3} | ${v.avgLatencyMs} |`);
  }
  lines.push('');
  lines.push('## Provider Status Totals');
  lines.push('');
  lines.push('| Status | Count |');
  lines.push('|---|---:|');
  for (const [s, c] of Object.entries(summary.providerStatusTotals).sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${s} | ${c} |`);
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
  const catHeaders = ['categoryGroup', 'total', 'v2Pass', 'v2PassEmpty', 'v2Fail', 'legacyPass', 'legacyPassEmpty', 'legacyFail', 'strengthPass', 'reliabilityFail', 'hardConstraintFailures', 'unverifiedLeakageQueries', 'avgPrecisionAt3', 'avgPrecisionAt5', 'avgLatencyMs'];
  const catRows = [catHeaders.join(',')];
  for (const [k, v] of Object.entries(agg.byCategory)) {
    catRows.push([k, v.total, v.v2Pass, v.v2PassEmpty, v.v2Fail, v.legacyPass, v.legacyPassEmpty, v.legacyFail, v.strengthPass, v.reliabilityFail, v.hardConstraintFailures, v.unverifiedLeakageQueries, v.avgPrecisionAt3, v.avgPrecisionAt5, v.avgLatencyMs].map(csvEscape).join(','));
  }

  const modeHeaders = ['mode', 'total', 'v2Pass', 'v2PassEmpty', 'v2Fail', 'legacyPass', 'avgPrecisionAt3', 'avgPrecisionAt5', 'avgLatencyMs'];
  const modeRows = [modeHeaders.join(',')];
  for (const [k, v] of Object.entries(agg.byMode)) {
    modeRows.push([k, v.total, v.v2Pass, v.v2PassEmpty, v.v2Fail, v.legacyPass, v.avgPrecisionAt3, v.avgPrecisionAt5, v.avgLatencyMs].map(csvEscape).join(','));
  }

  const failHeaders = ['id', 'categoryGroup', 'mode', 'query', 'v2Grade', 'legacyGrade', 'httpStatus', 'latencyMs', 'patterns', 'decisionNotes'];
  const failRows = [failHeaders.join(',')];
  for (const r of records) {
    if (r.evaluation.v2.grade === 'fail' || !r.evaluation.reliability.ok) {
      failRows.push([
        r.id,
        r.categoryGroup,
        r.input.mode,
        r.input.query,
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
        // ignore truncated trailing line on crash resume
      }
    }
    return byId;
  } catch {
    return new Map();
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();

  const rawDataset = JSON.parse(await readFile(args.dataset, 'utf8'));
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

  const runDir = resolve(process.cwd(), 'evaluation-runs', args.runId);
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
    if (args.retryFailures && (prev.evaluation?.v2?.grade === 'fail' || !prev.evaluation?.reliability?.ok)) {
      return true;
    }
    return false;
  });

  console.log(`Reelmark evaluation v2 starting: runId=${args.runId}, subset=${args.subset}, totalSelected=${selectedCases.length}, resumeExisting=${existingMap.size}, pending=${pendingCases.length}, concurrency=${args.concurrency}`);

  const meta = {
    runId: args.runId,
    datasetPath: args.dataset,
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

      const evaluation = evaluateQuery(item, raw, cred, args.slowThresholdMs);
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

      if (completedNow % 10 === 0 || completedNow === pendingCases.length || evaluation.v2.grade === 'fail') {
        console.log(
          `[${completedNow}/${pendingCases.length}] ${item.id.padEnd(7)} v2=${evaluation.v2.grade.padEnd(10)} legacy=${evaluation.legacy_relevance_v1.grade.padEnd(10)} ${String(raw.latencyMs).padStart(5)}ms "${String(item.query || '(empty)').slice(0, 44)}"`,
        );
      }
    }
  }

  await Promise.all(Array.from({length: Math.min(args.concurrency, Math.max(1, pendingCases.length))}, (_, w) => workerLoop(w)));
  await writeChain;

  const finalRecords = selectedCases
    .map((c) => existingMap.get(c.id))
    .filter(Boolean);

  meta.finishedAt = new Date().toISOString();
  meta.executedCount = finalRecords.length;

  const agg = aggregate(finalRecords, meta);
  const failures = finalRecords
    .filter((r) => r.evaluation.v2.grade === 'fail' || !r.evaluation.reliability.ok)
    .map((r) => ({
      id: r.id,
      categoryGroup: r.categoryGroup,
      input: r.input,
      httpStatus: r.httpStatus,
      latencyMs: r.latencyMs,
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

  console.log(`\nRun complete: evaluation-runs/${args.runId}/`);
  console.log(JSON.stringify(agg.summary, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

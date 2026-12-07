/**
 * Shared Unicode punctuation & title normalization helpers.
 * Applied consistently across Similar-To extraction, reference resolution,
 * catalog matching, anchor exclusion, deduplication, and final post-checks.
 */

const TRAILING_YEAR_PARENS_RE = /\s*\((?:19|20)\d{2}[^)]*\)\s*$/;
const TRAILING_MEDIA_PARENS_RE =
  /\s*\((?:(?:american|british|canadian|australian|japanese|korean|south\s+korean|french|german|italian|spanish|indian|irish|danish|swedish|norwegian|mexican|brazilian|chinese)\s+)?(?:film|movie|tv\s+series|television\s+series|miniseries|mini-series|animated\s+series|anime|web\s+series|documentary|short\s+film)\)\s*$/i;

/**
 * Normalizes curly apostrophes/quotes, Unicode dashes, and non-ASCII spaces
 * into standard ASCII punctuation while preserving apostrophes, hyphens, colons,
 * and diacritics that give a title its identity.
 */
export function normalizeUnicodePunctuation(input: string): string {
  return String(input || '')
    .replace(/[\u2018\u2019\u02BC\u2032`]/g, "'")
    .replace(/[\u201C\u201D\u2033]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function foldDiacritics(input: string): string {
  return input.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

export function stripTitleDisambiguatorSuffix(title: string): string {
  let out = normalizeUnicodePunctuation(title);
  // Strip stacked suffixes such as "Title (2013 film)" or "Title (TV series) (2019)"
  for (let i = 0; i < 2; i += 1) {
    const next = out
      .replace(TRAILING_MEDIA_PARENS_RE, '')
      .replace(TRAILING_YEAR_PARENS_RE, '')
      .trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Produces a lowercase comparison key preserving word boundaries and apostrophe equivalence
 * ("Pan’s Labyrinth" -> "pan s labyrinth", "Pan's Labyrinth" -> "pan s labyrinth").
 */
export function normalizeTitleForMatch(title: string): string {
  const cleaned = foldDiacritics(stripTitleDisambiguatorSuffix(title)).toLowerCase();
  return cleaned
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Collapses possessive/contraction apostrophes ("Pan's" == "Pans") for tolerant matching
 * without collapsing real word spaces.
 */
export function normalizeTitleApostropheFolded(title: string): string {
  const cleaned = foldDiacritics(stripTitleDisambiguatorSuffix(title)).toLowerCase();
  return cleaned
    .replace(/[']/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function titlesMatchEquivalently(a: string, b: string): boolean {
  const keyA = normalizeTitleForMatch(a);
  const keyB = normalizeTitleForMatch(b);
  if (!keyA || !keyB) return false;
  if (keyA === keyB) return true;
  return normalizeTitleApostropheFolded(a) === normalizeTitleApostropheFolded(b);
}

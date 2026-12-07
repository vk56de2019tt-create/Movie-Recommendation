import type {SourceLink} from '../../shared/types';
import type {RawCandidate} from './types';

const GENERIC_CONCEPT_TITLES = new Set([
  'film series',
  'television series',
  'tv series',
  'miniseries',
  'web series',
  'animated series',
  'documentary film',
  'short film',
  'mystery fiction',
  'crime fiction',
  'action film',
  'thriller film',
  'media franchise',
  'fictional universe',
  'action television series',
  'crime television series',
  'detective fiction',
  'police procedural',
  'crime drama',
  'film noir',
  'private investigator',
  'bounty hunter',
  'anime',
  'cartoon',
  'cartoons',
  'documentary',
  'documentaries',
  'movie',
  'movies',
  'film',
  'films',
  'animation',
  'animated film',
  'sci-fi',
  'science fiction',
  'horror',
  'comedy',
  'drama',
  'thriller',
  'mystery',
]);

const SEARCH_URL_PATTERNS = [
  /\/search[/?]/i,
  /google\.com\/search/i,
  /bing\.com\/search/i,
  /duckduckgo\.com\/\?q=/i,
  /imdb\.com\/find/i,
  /youtube\.com\/results/i,
  /wikipedia\.org\/w\/index\.php\?search=/i,
  /reddit\.com\/search/i,
];

const DIRECTORY_URL_PATTERNS = [
  /\/(?:category|categories|genre|genres|collections?|tags?|topics?|browse)\//i,
];

const TRUSTED_CATALOG_HOSTS: Record<string, RegExp> = {
  TVMaze: /^(?:www\.)?tvmaze\.com$/,
  TMDB: /^(?:www\.)?themoviedb\.org$/,
  'Jikan / MyAnimeList': /^(?:www\.)?myanimelist\.net$/,
};

export interface ValidationOptions {
  allowFranchises?: boolean;
  requestedCategory?: string;
  anchorTitles?: string[];
  queryTerms?: string[];
}

export interface ValidationResult {
  valid: boolean;
  reason?: string;
  classifiedCategory: string;
}

function isDiscussionSource(source: SourceLink): boolean {
  if (/\b(reddit|forum|discourse)\b/i.test(source.source)) return true;
  try {
    const url = new URL(source.url);
    const host = url.hostname.toLowerCase();
    const pathname = url.pathname.toLowerCase();
    return (
      /(^|\.)reddit\.com$/.test(host) ||
      /(^|\.)discourse\./.test(host) ||
      /^(?:forums?|community)\./.test(host) ||
      /\/(?:forums?|threads?|discussions?)\//.test(pathname) ||
      /\/r\/[^/]+\/comments\//.test(pathname)
    );
  } catch {
    return false;
  }
}

function normalizeCatalogTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/\s*\((?:19|20)\d{2}[^)]*\)\s*$/, '')
    .replace(
      /\s*\((?:(?:american|british|canadian|australian|japanese|korean|south\s+korean|french|german|italian|spanish|indian|irish|danish|swedish|norwegian|mexican|brazilian|chinese)\s+)?(?:film|movie|tv series|television series|miniseries|animated series|anime|web series|documentary|short film)\)\s*$/,
      '',
    )
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function hasVerifiedCatalogEvidence(
  sources: SourceLink[],
  candidateTitle: string,
  candidateCategory: string,
): boolean {
  const normalizedCandidateTitle = normalizeCatalogTitle(candidateTitle);
  if (!normalizedCandidateTitle) return false;

  return sources.some((source) => {
    const trustedHost = TRUSTED_CATALOG_HOSTS[source.source];
    if (
      !source.verified ||
      !trustedHost ||
      !source.title ||
      normalizeCatalogTitle(source.title) !== normalizedCandidateTitle
    ) return false;
    try {
      const url = new URL(source.url);
      if (url.protocol !== 'https:' || !trustedHost.test(url.hostname.toLowerCase())) return false;

      if (source.source === 'TVMaze') {
        return (
          /^\/shows\/\d+(?:\/[^/]*)?\/?$/.test(url.pathname) &&
          ['television_series', 'animated_series', 'miniseries', 'web_series', 'documentaries'].includes(candidateCategory)
        );
      }
      if (source.source === 'TMDB') {
        const pathMatch = url.pathname.match(/^\/(movie|tv)\/\d+\/?$/);
        if (!pathMatch) return false;
        const movieCategories = ['movies', 'independent_films', 'documentaries', 'short_films', 'specials_and_performances'];
        const seriesCategories = ['television_series', 'animated_series', 'miniseries', 'web_series', 'documentaries'];
        return pathMatch[1] === 'movie'
          ? movieCategories.includes(candidateCategory)
          : seriesCategories.includes(candidateCategory);
      }
      return (
        /^\/anime\/\d+(?:\/[^/]*)?\/?$/.test(url.pathname) &&
        ['anime', 'animated_series', 'movies'].includes(candidateCategory)
      );
    } catch {
      return false;
    }
  });
}

export function isCrediblyVerifiedBySources(
  candidateTitle: string,
  candidateCategory: string,
  sources: SourceLink[],
): boolean {
  if (!Array.isArray(sources) || sources.length === 0) return false;

  // Only direct records from known entertainment catalogs verify on their own.
  // Search and encyclopedia sources can help discovery, but are not catalog corroboration.
  if (hasVerifiedCatalogEvidence(sources, candidateTitle, candidateCategory)) return true;

  return false;
}

/**
 * Classifies media type strictly from retrieved evidence.
 * Unknown records remain 'unknown' rather than defaulting to 'movies'.
 */
export function classifyMediaType(
  title: string,
  description: string,
  sourceHint?: string | null,
): string {
  const blob = `${title} ${description}`.toLowerCase();

  if (
    /\bminiseries\b|\blimited series\b|\bmini-series\b|\btelevision serial\b|\btv serial\b|\b(?:\d+|two|three|four|five|six|seven|eight)-part\s+(?:television\s+)?(?:drama|thriller|series|serial)\b/.test(
      blob,
    )
  ) {
    return 'miniseries';
  }
  if (/\bweb series\b|\bwebseries\b|\byoutube series\b/.test(blob)) {
    return 'web_series';
  }
  if (/\banime\b/.test(blob)) {
    return 'anime';
  }
  if (/\banimated television series\b|\banimated series\b/.test(blob)) {
    return 'animated_series';
  }
  if (/\bcartoon\b|\banimated short\b/.test(blob)) {
    return 'cartoons';
  }
  if (/\bshort film\b|\bshort subject\b/.test(blob)) {
    return 'short_films';
  }
  if (/\bdocumentary\b|\bdocuseries\b/.test(blob)) {
    return 'documentaries';
  }
  if (/\bindependent film\b|\bindie film\b/.test(blob)) {
    return 'independent_films';
  }
  if (
    /\btelevision series\b|\btv series\b|\btelevision drama\b|\baction drama series\b|\bcrime drama series\b|\btelevision program\b|\btv show\b|\bamerican television\b|\bbritish television\b|\bcomedy series\b|\bsitcom\b|\bprocedural\b/.test(
      blob,
    )
  ) {
    return 'television_series';
  }
  if (
    /\bfeature film\b|\baction thriller film\b|\bcrime film\b|\baction film\b|\bdrama film\b|\bthriller film\b|\bmystery film\b|\bhorror film\b|\bcomedy film\b|\bdirected by\b|\bmotion picture\b|\b\d{4}\s+film\b/.test(
      blob,
    )
  ) {
    return 'movies';
  }
  if (/\bstand-up special\b|\bconcert film\b|\btelevision special\b/.test(blob)) {
    return 'specials_and_performances';
  }
  if (/\bvideo essay\b|\beducational video\b/.test(blob)) {
    return 'educational_videos';
  }

  if (sourceHint && sourceHint !== 'unknown' && sourceHint !== 'everything') {
    return sourceHint;
  }
  return 'unknown';
}

export function isListicleOrArticleTitle(title: string): boolean {
  const lower = title.trim().toLowerCase();
  if (
    /^\d+\s+(?:[a-z'-]+\s+){0,5}(?:movies?|films?|shows?|tv\s+shows?|series|sitcoms?|comed(?:y|ies)|thrillers?|horrors?|dramas?|documentar(?:y|ies)|animes?|cartoons?)\b/.test(
      lower,
    )
  ) {
    return true;
  }
  if (/^\d+\s+(best|top|great|shows|movies|films|series|hidden|underrated|hilarious)\b/.test(lower)) {
    return true;
  }
  if (
    /^(?:the\s+)?(?:best|top|greatest|popular(?:\s+and\s+underrated)?|underrated|overrated|essential|must[- ]watch|hilarious|funny)\s+(?:[a-z'-]+\s+){0,4}(?:movies?|films?|tv\s+shows?|shows?|series|sitcoms?|comed(?:y|ies)|thrillers?|horrors?|dramas?|documentar(?:y|ies)|animes?|cartoons?)\b/.test(
      lower,
    ) ||
    /^(?:the\s+)?(?:ultimate|complete|definitive|essential|comprehensive)\s+list\s+of\b/.test(lower)
  ) {
    return true;
  }
  if (/\bto\s+watch\s+(?:right\s+now|tonight|on\s+|if\s+you\s+love)\b/.test(lower)) {
    return true;
  }
  if (/^the\s+(?:death|rise|fall|history|evolution|problem)\s+of\s+the\s+[a-z\s-]{2,40}\b(?:sitcom|comedy|thriller|horror|genre|cinema)\b/.test(lower)) {
    return true;
  }
  if (/\b(shows like|movies like|series like|similar to|if you liked|best shows to watch|watch next|recommended if)\b/.test(lower)) {
    return true;
  }
  if (/\b(review|recap|ending explained|season \d+ release|cast and characters|trailer)\b/.test(lower)) {
    return true;
  }
  if (
    /^(?:watch\s+)?free\b.*\b(?:movies?|films?|tv\s+shows?|shows?|series)\b/.test(lower) ||
    /\btv\s+shows?\s*(?:&|and)\s*movies\b/.test(lower)
  ) {
    return true;
  }
  return false;
}

export function matchesRequestedCategory(candidateCategory: string, requestedCategory: string): boolean {
  if (!requestedCategory || requestedCategory === 'everything' || requestedCategory === 'other') {
    return true;
  }
  if (candidateCategory === 'unknown') {
    return false;
  }
  if (requestedCategory === 'movies') {
    return (
      candidateCategory === 'movies' ||
      candidateCategory === 'independent_films' ||
      candidateCategory === 'documentaries' ||
      candidateCategory === 'short_films'
    );
  }
  if (requestedCategory === 'independent_films') {
    return (
      candidateCategory === 'independent_films' ||
      candidateCategory === 'movies' ||
      candidateCategory === 'short_films'
    );
  }
  if (requestedCategory === 'television_series') {
    return (
      candidateCategory === 'television_series' ||
      candidateCategory === 'miniseries' ||
      candidateCategory === 'animated_series'
    );
  }
  if (requestedCategory === 'animated_series') {
    return candidateCategory === 'animated_series' || candidateCategory === 'cartoons' || candidateCategory === 'anime';
  }
  return candidateCategory === requestedCategory;
}

export function validateWatchableCandidate(
  candidate: RawCandidate,
  options: ValidationOptions = {},
): ValidationResult {
  const title = candidate.title.trim();
  const titleLower = title.toLowerCase();
  const descLower = (candidate.description || '').toLowerCase();
  const combined = `${titleLower} ${descLower}`;

  if (title.length < 2) {
    return {valid: false, reason: 'Empty or invalid title', classifiedCategory: 'unknown'};
  }

  // Reject Wikipedia disambiguation, lists, categories, portals
  if (
    /\(disambiguation\)/i.test(title) ||
    /\bdisambiguation\b|\bmay refer to:\b/i.test(descLower) ||
    /^(list of|lists of|index of|category:|portal:|template:|outline of)\b/i.test(title)
  ) {
    return {valid: false, reason: 'Wikipedia disambiguation or list page', classifiedCategory: 'unknown'};
  }

  // Reject pages that are themselves discussions or project announcements, not works.
  // Do not reject ordinary entertainment synopses merely for mentioning an announcement,
  // rumor, forum, or development in passing.
  const titleIsMetaPage =
    /\b(?:discussion thread|forum post|reddit (?:post|thread)|news article|press release|development update)\b/i.test(title) ||
    /^(?:untitled\b|development update\b|press release\b|rumou?red\b|announced\b)/i.test(title);
  const descriptionIsMetaPage =
    /^\s*(?:this (?:forum )?(?:post|thread|article)|a (?:forum|reddit) (?:post|thread)|users? (?:on|in) reddit|discussion thread)\b/i.test(
      candidate.description || '',
    );
  const forumOnlySources =
    candidate.sources.length > 0 &&
    candidate.sources.every(isDiscussionSource) &&
    !hasVerifiedCatalogEvidence(candidate.sources, title, candidate.categoryHint);
  const unproducedUntitledProject =
    /^untitled\b/i.test(title) &&
    /\b(?:in development|unproduced|not greenlit|no series order|no production order)\b/i.test(descLower);

  if (titleIsMetaPage || descriptionIsMetaPage || forumOnlySources || unproducedUntitledProject) {
    return {valid: false, reason: 'Source discussion or unproduced project page, not an entertainment work', classifiedCategory: 'unknown'};
  }

  // Reject generic encyclopedia concepts
  if (GENERIC_CONCEPT_TITLES.has(titleLower)) {
    return {valid: false, reason: 'Generic encyclopedia concept', classifiedCategory: 'unknown'};
  }

  // Reject individual TV episode articles masquerading as standalone series/films
  if (
    /\((?:tv\s+)?episode\b/i.test(title) ||
    /\b(?:is|was)\s+the\s+(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|series\s+premiere|season\s+premiere|season\s+finale|series\s+finale|\d+(?:st|nd|rd|th))\s+episode\s+of\b/i.test(
      descLower,
    ) ||
    /\btelevision\s+episode\b|\bepisode\s+of\s+(?:the\s+)?(?:american|british|canadian)?\s*(?:television\s+)?series\b/i.test(
      descLower,
    )
  ) {
    return {valid: false, reason: 'Individual TV episode page, not a standalone work', classifiedCategory: 'unknown'};
  }

  // Reject franchise pages unless explicitly requested
  if (!options.allowFranchises) {
    if (
      /\(franchise\)/i.test(title) ||
      /\bmedia franchise\b|\bfictional universe\b|\bfilm series\b|\bbook series\b/.test(combined) ||
      /\b(franchise|shared universe)\b/i.test(title) ||
      /^(characters in|list of episodes|soundtrack)\b/i.test(title)
    ) {
      return {valid: false, reason: 'Generic franchise or meta page', classifiedCategory: 'unknown'};
    }
  }

  // Reject soundtrack albums
  if (
    /\b(?:soundtrack album|original motion picture soundtrack|original television soundtrack)\b/i.test(combined)
  ) {
    return {valid: false, reason: 'Soundtrack album, not a watchable work', classifiedCategory: 'unknown'};
  }

  // Reject non-watchable books/novels/comics that are not screen adaptations
  const hasScreenWords = /\b(?:film|movie|television series|tv series|miniseries|animated|anime|documentary|web series)\b/i.test(
    combined,
  );
  if (
    !hasScreenWords &&
    /\b(?:is|was)\s+a\s+(?:\d{4}\s+)?(?:[a-z-]+\s+){0,3}(?:novel|novella|short story|comic book|comic strip|graphic novel|non-fiction book|memoir)\b/i.test(
      descLower,
    )
  ) {
    return {valid: false, reason: 'Written novel or comic page, not a watchable work', classifiedCategory: 'unknown'};
  }

  // Reject non-watchable media such as video games or tabletop games
  if (
    /\b(?:video game|role-playing game|action role-playing|first-person shooter|third-person shooter|board game|card game|tabletop game)\b/i.test(
      combined,
    )
  ) {
    return {valid: false, reason: 'Non-watchable medium (video or tabletop game)', classifiedCategory: 'unknown'};
  }

  // Reject search-result & streaming directory/category URLs
  for (const src of candidate.sources) {
    if (
      SEARCH_URL_PATTERNS.some((re) => re.test(src.url)) ||
      DIRECTORY_URL_PATTERNS.some((re) => re.test(src.url))
    ) {
      return {valid: false, reason: 'Search-result or directory category page URL', classifiedCategory: 'unknown'};
    }
  }

  // Reject listicle articles masquerading as titles
  if (isListicleOrArticleTitle(title)) {
    return {valid: false, reason: 'Listicle or review article, not a watchable title', classifiedCategory: 'unknown'};
  }

  // Reject raw TV broadcast replays, timestamped news airings, and VHS/DVD archival rips
  if (
    /\b(?:replay\s*:|broadcast\s+replay|news\s+replay|\bvhs\s*rip\b|\bdvd\s*rip\b|\btv\s*rip\b)\b/i.test(title) ||
    /\b\d{1,2}:\d{2}\s*(?:am|pm)\b/i.test(title) ||
    /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},\s+\d{4}\b/i.test(title)
  ) {
    return {valid: false, reason: 'Broadcast replay or raw archival rip, not a standalone work', classifiedCategory: 'unknown'};
  }

  // Reject biography / person pages & fictional character pages
  const isCatalogEntry = candidate.sources.some((s) =>
    s.source === 'TVMaze' || s.source === 'TMDB' || s.source === 'Jikan / MyAnimeList',
  );
  if (
    /\b(?:is|was)\s+(?:an?\s+)?(?:[a-z,-]+\s+){0,4}(?:voice\s+)?(?:actor|actress|film\s+director|director|producer|screenwriter|playwright|filmmaker|novelist|author|singer|musician|comedian|animator|illustrator|cinematographer|composer|journalist|adr\s+director|linguist|professor|academic|scientist|physicist|biologist|historian|critic|politician|activist|psychologist|philosopher|researcher|scholar)\b/i.test(
      descLower,
    ) ||
    /\(?\s*born\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|\d{1,2}\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)|\d{4})/i.test(
      descLower,
    ) ||
    (!isCatalogEntry &&
      /\b(?:filmography|best known for (?:his|her) roles?|known for playing|voice actress|voice actor|adr director|voiced (?:the )?(?:role|character)|fictional character|protagonist of the|is a character in)\b/i.test(
        descLower,
      ))
  ) {
    return {valid: false, reason: 'Person biography or fictional character page, not a watchable title', classifiedCategory: 'unknown'};
  }

  // Reject encyclopedia profession/concept articles (e.g. "A private investigator is a person who...")
  if (
    /^(?:a|an|the)\s+[a-z\s-]{2,40}\s+(?:is|are|refers?\s+to)\s+(?:a\s+person|someone|an\s+occupation|a\s+profession|a\s+genre|a\s+type\s+of|the\s+practice|a\s+collection)/i.test(
      descLower,
    ) ||
    GENERIC_CONCEPT_TITLES.has(titleLower) ||
    /^(?:private investigator|detective|bounty hunter|vigilante|film noir|crime drama)$/i.test(titleLower)
  ) {
    return {valid: false, reason: 'Encyclopedia topic or profession article', classifiedCategory: 'unknown'};
  }

  // Reject exact anchor title repetition
  if (options.anchorTitles?.some((a) => a.trim().toLowerCase() === titleLower)) {
    return {valid: false, reason: 'Matches reference anchor title', classifiedCategory: 'unknown'};
  }

  // Classify media type strictly without defaulting unknown -> movies
  const classified = classifyMediaType(title, candidate.description, candidate.categoryHint);

  // Reject unrelated Internet Archive records that lack relevance or watchable evidence
  const onlyInternetArchive =
    candidate.sources.length > 0 && candidate.sources.every((s) => s.source === 'Internet Archive');
  if (onlyInternetArchive) {
    if (classified === 'unknown') {
      return {valid: false, reason: 'Unclassified Internet Archive record', classifiedCategory: classified};
    }
    if (options.queryTerms && options.queryTerms.length > 0) {
      const uniqueTerms = [...new Set(options.queryTerms.map((t) => t.toLowerCase()).filter((t) => t.length >= 4))];
      const matches = uniqueTerms.filter((term) => combined.includes(term));
      if (matches.length === 0) {
        return {valid: false, reason: 'Unrelated Internet Archive record', classifiedCategory: classified};
      }
    }
  }

  // Enforce requested category (e.g., Movies when references are TV series)
  if (options.requestedCategory && !matchesRequestedCategory(classified, options.requestedCategory)) {
    return {
      valid: false,
      reason: `Media type (${classified}) does not match requested category (${options.requestedCategory})`,
      classifiedCategory: classified,
    };
  }

  return {valid: true, classifiedCategory: classified};
}

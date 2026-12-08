import {normalizeTitleForMatch, titlesMatchEquivalently} from '../../shared/textNormalization';
import type {CandidateKind, SourceLink} from '../../shared/types';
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
  /\/(?:category|categories|genre|genres|collections?|tags?|topics?|browse|popular)\//i,
];

const SOCIAL_HOSTS = new Set([
  'facebook.com',
  'fb.watch',
  'instagram.com',
  'tiktok.com',
  'twitter.com',
  'x.com',
  'threads.net',
  'lemon8-app.com',
  'reddit.com',
  'quora.com',
  'bsky.app',
]);

const RETAIL_BOOK_HOSTS = new Set([
  'amazon.com',
  'amazon.co.uk',
  'amazon.ca',
  'amazon.de',
  'barnesandnoble.com',
  'goodreads.com',
  'bookshop.org',
  'abebooks.com',
  'books.google.com',
  'penguinrandomhouse.com',
]);

const TRADE_NEWS_HOSTS = new Set([
  'deadline.com',
  'variety.com',
  'hollywoodreporter.com',
  'indiewire.com',
  'ew.com',
  'screenrant.com',
  'collider.com',
  'comingsoon.net',
  'thewrap.com',
  'yahoo.com',
]);

const LISTICLE_BLOG_HOSTS = new Set([
  'watchmojo.com',
  'ranker.com',
  'tasteofcinema.com',
  'cinepicker.com',
  'movieweb.com',
  'factualamerica.com',
  'whatculture.com',
  'looper.com',
  'thisgeekedoutlife.com',
  'epicstream.com',
]);

const GAME_HOSTS = new Set([
  'store.steampowered.com',
  'mobygames.com',
  'rawg.io',
  'boardgamegeek.com',
]);

const FAN_WIKI_HOST_RE = /(?:^|\.)(?:fandom\.com|wikia\.com|wikia\.org)$/i;

const CREATOR_CATEGORY_SET = new Set([
  'youtube_videos',
  'online_creator_content',
  'web_series',
  'educational_videos',
  'other',
]);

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
  candidateKind?: CandidateKind;
}

function extractHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function hostMatchesSet(host: string, set: Set<string>): boolean {
  if (!host) return false;
  if (set.has(host)) return true;
  for (const domain of set) {
    if (host.endsWith(`.${domain}`)) return true;
  }
  return false;
}

function extractUrlPath(rawUrl: string): string {
  try {
    return new URL(rawUrl).pathname.toLowerCase();
  } catch {
    return '';
  }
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
  return normalizeTitleForMatch(title);
}

function hasVerifiedCatalogEvidence(
  sources: SourceLink[],
  candidateTitle: string,
  candidateCategory: string,
): boolean {
  if (!normalizeCatalogTitle(candidateTitle)) return false;

  return sources.some((source) => {
    const trustedHost = TRUSTED_CATALOG_HOSTS[source.source];
    if (
      !source.verified ||
      !trustedHost ||
      !source.title ||
      !titlesMatchEquivalently(source.title, candidateTitle)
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
  if (/\banimated\s+(?:[a-z-]+\s+){0,3}(?:television\s+)?series\b|\banimated\s+(?:tv\s+)?show\b/.test(blob)) {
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

export function isListicleOrArticleTitle(title: string, description = ''): boolean {
  const lower = title.trim().toLowerCase();
  // Digit-led roundups (e.g. "20 Rare 1980s Sci-Fi Action Cartoons", "My Top 20 Mystery Anime Shows...")
  // Numerals inside descriptors are allowed, while real titles like "1917", "12 Angry Men",
  // and "2001: A Space Odyssey" do not use plural entertainment listicle nouns.
  if (
    /(?:^|[:#]\s*|\b(?:my|our|the|top|best)\s+)\d+\s+(?:[a-z0-9'-]+\s+){0,6}(?:movies|films|tv\s+shows|shows|series|sitcoms|comedies|thrillers|horrors|dramas|documentaries|animes|cartoons|recommendations|hidden\s+gems)\b/.test(
      lower,
    ) ||
    /^episode\s+#?\d+\s*[:\-–]/i.test(lower) ||
    /\b\d+\s+of\s+the\s+(?:most|best|top|forgotten|obscure|greatest|worst|rare|weirdest)\b/i.test(lower) ||
    /\s-\s*(?:newsbreak|collider|screen\s*rant|indiewire|variety|deadline|movieweb|whatculture|looper|watchmojo|taste\s+of\s+cinema)\s*$/.test(
      lower,
    )
  ) {
    return true;
  }
  const hasStandaloneWorkCue =
    /\b(?:is|was)\s+(?:an?\s+)?(?:\d{4}\s+)?(?:[a-z-]+\s+){0,5}(?:film|movie|television\s+series|tv\s+series|animated\s+(?:[a-z-]+\s+){0,2}series|miniseries|documentary|short\s+film|web\s+series|anime)\b/i.test(
      description,
    );
  if (
    !hasStandaloneWorkCue &&
    /^(?:[a-z]+\s+){1,4}(?:tv\s+)?(?:shows|movies|films|series|cartoons|anime|animes)$/i.test(lower) &&
    (/\s·\s*\d+\b/.test(description) || description.trim().length < 60)
  ) {
    return true;
  }
  if (/^\d+\s+(?:best|top|great|rare|essential|must[- ]watch|underrated|overrated|hilarious|intense)\b/.test(lower)) {
    return true;
  }
  if (
    /^(?:the\s+)?(?:best|top|greatest|popular(?:\s+and\s+underrated)?|underrated|overrated|essential|must[- ]watch|hilarious|funny)\s+(?:[a-z0-9'-]+\s+){0,5}(?:movies?|films?|tv\s+shows?|shows?|series|sitcoms?|comed(?:y|ies)|thrillers?|horrors?|dramas?|documentar(?:y|ies)|animes?|cartoons?)\b/.test(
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

export function matchesRequestedCategory(
  candidateCategory: string,
  requestedCategory: string,
  candidateFormat?: string,
): boolean {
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
    return (
      candidateCategory === 'animated_series' ||
      candidateCategory === 'cartoons' ||
      candidateCategory === 'anime' ||
      (candidateCategory === 'miniseries' && candidateFormat === 'animation')
    );
  }
  if (CREATOR_CATEGORY_SET.has(requestedCategory)) {
    return (
      candidateCategory === requestedCategory ||
      (requestedCategory === 'online_creator_content' &&
        (candidateCategory === 'youtube_videos' || candidateCategory === 'educational_videos' || candidateCategory === 'web_series')) ||
      (requestedCategory === 'educational_videos' && candidateCategory === 'youtube_videos')
    );
  }
  return candidateCategory === requestedCategory;
}

function isCreatorVideoUrl(url: string): boolean {
  const host = extractHostname(url);
  const path = extractUrlPath(url);
  if (host === 'youtu.be') return path.length > 1;
  if (host === 'youtube.com' || host === 'm.youtube.com') {
    return path === '/watch' || path.startsWith('/shorts/') || path.startsWith('/playlist');
  }
  return host === 'vimeo.com' || host === 'nebula.tv' || host === 'dropout.tv';
}

function isRawVideoUploadOrPiracyArtifact(title: string, descLower: string, sources: SourceLink[]): boolean {
  if (
    /\b(?:replay\s*:|broadcast\s+replay|news\s+replay|\bvhs\s*rip\b|\bdvd\s*rip\b|\btv\s*rip\b|\bbd\s*rip\b|\bweb-?dl\b|\bwebrip\b|\bcamrip\b|\bfan-?sub(?:bed)?\b)\b/i.test(
      title,
    ) ||
    /^(?:watch|stream)\s+.+\bfull\s+(?:[a-z0-9-]+\s+){0,2}(?:movie|film|series|hd)\b/i.test(title) ||
    /\b(?:2160p|1080p|720p|576p|480p)\b/i.test(title) ||
    /\bdouble\s+feature\b.*\b(?:bluray|blu-ray|\d{3,4}p)\b/i.test(title) ||
    /\b\d{1,2}:\d{2}\s*(?:am|pm)\b/i.test(title) ||
    /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2},\s+\d{4}\b/i.test(title)
  ) {
    return true;
  }
  const hasArchiveUrlWithRip = sources.some(
    (s) => /archive\.org$/i.test(extractHostname(s.url)) && /\b(?:fansub|vhs\s*rip|dvd\s*rip|1080p|576p)\b/i.test(`${s.url} ${s.title || ''} ${descLower}`),
  );
  return hasArchiveUrlWithRip;
}

function isRetailBookCandidate(title: string, descLower: string, sources: SourceLink[]): boolean {
  const bookTitleCue =
    /\b(?:amazon\.com:\s*books|kindle edition|paperback|hardcover|isbn[- ]?(?:10|13)?)\b/i.test(title) ||
    /\b97[89]\d{10}\b/.test(title) ||
    /\b(?:illustrated edition|study guide|audiobook)\b/i.test(title);
  const allBookRetailers =
    sources.length > 0 &&
    sources.every((s) => hostMatchesSet(extractHostname(s.url), RETAIL_BOOK_HOSTS)) &&
    !hasVerifiedCatalogEvidence(sources, title, 'movies');
  const retailDescCue = /\b(?:amazon\.com:\s*books|paperback|hardcover|isbn)\b/i.test(descLower) &&
    sources.some((s) => hostMatchesSet(extractHostname(s.url), RETAIL_BOOK_HOSTS));
  return bookTitleCue || allBookRetailers || retailDescCue;
}

function isTradeOrNewsHeadlineCandidate(title: string, descLower: string, sources: SourceLink[]): boolean {
  const hasCatalog = sources.some((s) => Boolean(TRUSTED_CATALOG_HOSTS[s.source]) && s.verified);
  if (hasCatalog) return false;

  const tradeActionTitle =
    (/\b(?:orders?|ordered\s+to\s+series|greenli(?:t|ghts)|renews?|renewed\s+for|picks?\s+up|sets?\s+(?:premiere|release)\s+date|in\s+talks\s+for|taps|casts|brings\b.*\bonboard|exclusive\s+worldwide\s+rights|quietly\s+debuts?\s+on|opens?\s+its?\s+call\s+for)\b/i.test(
      title,
    ) && /\b(?:series|miniseries|film|movie|season|adaptation|drama|comedy|thriller|shorts?|bbc|netflix|hbo|amazon|apple|fx|hulu|rights)\b/i.test(title)) ||
    /\s::\s+[a-z0-9]/i.test(title);
  const tradeSource =
    sources.length > 0 && sources.every((s) => hostMatchesSet(extractHostname(s.url), TRADE_NEWS_HOSTS));
  const titleIsMetaPage =
    /\b(?:discussion thread|forum post|reddit (?:post|thread)|news article|press release|development update)\b/i.test(title) ||
    /^(?:untitled\b|development update\b|press release\b|rumou?red\b|announced\b)/i.test(title);
  const descriptionIsMetaPage =
    /^\s*(?:this (?:forum )?(?:post|thread|article)|a (?:forum|reddit) (?:post|thread)|users? (?:on|in) reddit|discussion thread)\b/i.test(
      descLower,
    ) ||
    /^\s*[a-z\s]{2,24},\s*[a-z]{2}\s*[–—-]\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(descLower) ||
    /\bleading provider of\b.*\bsolutions\b/i.test(descLower);
  return tradeActionTitle || titleIsMetaPage || descriptionIsMetaPage || (tradeSource && !/\bis\s+a\s+\d{4}\s+/.test(descLower));
}

export function classifyCandidateKind(
  candidate: Pick<RawCandidate, 'title' | 'description' | 'categoryHint' | 'sources'> & {url?: string},
): CandidateKind {
  const title = candidate.title.trim();
  const titleLower = title.toLowerCase();
  const descLower = (candidate.description || '').toLowerCase();
  const combined = `${titleLower} ${descLower}`;
  const sources: SourceLink[] =
    candidate.sources.length > 0
      ? candidate.sources
      : candidate.url
        ? [{source: 'Web Search', url: candidate.url, title, verified: false}]
        : [];
  const hasTrustedCatalog = sources.some((s) => Boolean(TRUSTED_CATALOG_HOSTS[s.source]) && s.verified);

  if (sources.some((s) => SEARCH_URL_PATTERNS.some((re) => re.test(s.url)) || DIRECTORY_URL_PATTERNS.some((re) => re.test(s.url)))) {
    return 'search_directory_page';
  }
  if (
    sources.length > 0 &&
    !hasTrustedCatalog &&
    (sources.every((s) => hostMatchesSet(extractHostname(s.url), SOCIAL_HOSTS) || isDiscussionSource(s)) ||
      /\bon\s+(?:facebook|instagram|tiktok|reddit|x)\s*:/i.test(title))
  ) {
    return 'social_media_post';
  }
  if (!hasTrustedCatalog && sources.length > 0 && sources.every((s) => FAN_WIKI_HOST_RE.test(extractHostname(s.url)))) {
    return 'fan_wiki_page';
  }
  if (isRetailBookCandidate(title, descLower, sources)) {
    return 'retail_book_listing';
  }
  if (isRawVideoUploadOrPiracyArtifact(title, descLower, sources)) {
    return 'raw_video_upload';
  }
  if (
    /\((?:tv\s+)?episode\b/i.test(title) ||
    /\b(?:is|was)\s+the\s+(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|series\s+premiere|season\s+premiere|season\s+finale|series\s+finale|\d+(?:st|nd|rd|th))\s+episode\s+of\b/i.test(
      descLower,
    ) ||
    /\btelevision\s+episode\b|\bepisode\s+of\s+(?:the\s+)?(?:american|british|canadian)?\s*(?:television\s+)?series\b/i.test(
      descLower,
    )
  ) {
    return 'individual_episode';
  }
  const isScreenAdaptationOfGame =
    /\b(?:is|was)\s+(?:an?\s+)?(?:\d{4}\s+)?(?:[a-z-]+\s+){0,5}(?:film|movie|television\s+series|tv\s+series|animated\s+(?:[a-z-]+\s+){0,2}series|miniseries|anime)\b/i.test(
      descLower,
    ) && /\b(?:based on|adapted from|adaptation of)\b/i.test(descLower);
  if (
    !hasTrustedCatalog &&
    !isScreenAdaptationOfGame &&
    (/\b(?:video game|role-playing game|action role-playing|first-person shooter|third-person shooter|board game|card game|tabletop game|walkthrough\s+guide|quest\s+guide|mission\s+guide|trophy\s+guide|achievement\s+guide|enigma\s+puzzle|enigma\s+mission)\b/i.test(
      combined,
    ) ||
      sources.some((s) => hostMatchesSet(extractHostname(s.url), GAME_HOSTS)))
  ) {
    return 'video_game_listing';
  }
  if (isListicleOrArticleTitle(title) || (!hasTrustedCatalog && sources.length > 0 && sources.every((s) => hostMatchesSet(extractHostname(s.url), LISTICLE_BLOG_HOSTS)))) {
    return /\b(?:review|recap|ending explained)\b/i.test(titleLower) ? 'review_recap' : 'listicle';
  }
  if (isTradeOrNewsHeadlineCandidate(title, descLower, sources)) {
    return /\b(?:orders?|ordered\s+to\s+series|greenli|renews?|renewed|press release|development update|announced)\b/i.test(combined)
      ? 'trade_announcement'
      : 'news_article';
  }
  if (
    GENERIC_CONCEPT_TITLES.has(titleLower) ||
    /^(?:a|an|the)\s+[a-z\s-]{2,40}\s+(?:is|are|refers?\s+to)\s+(?:a\s+person|someone|an\s+occupation|a\s+profession|a\s+genre|a\s+type\s+of|the\s+practice|a\s+collection)/i.test(
      descLower,
    )
  ) {
    return 'encyclopedia_concept';
  }
  if (
    /\b(?:is|was)\s+(?:an?\s+)?(?:[a-z,-]+\s+){0,4}(?:voice\s+)?(?:actor|actress|film\s+director|director|producer|screenwriter|playwright|filmmaker|novelist|author|singer|musician|comedian|animator|illustrator|cinematographer|composer|journalist|adr\s+director|linguist|professor|academic|scientist|physicist|biologist|historian|critic|politician|activist|psychologist|philosopher|researcher|scholar)\b/i.test(
      descLower,
    )
  ) {
    return 'person_biography';
  }
  const hasScreenWords = /\b(?:film|movie|television series|tv series|miniseries|animated|anime|documentary|web series)\b/i.test(
    combined,
  );
  if (
    !hasScreenWords &&
    /\b(?:is|was)\s+a\s+(?:\d{4}\s+)?(?:[a-z-]+\s+){0,3}(?:novel|novella|short story|comic book|comic strip|graphic novel|non-fiction book|memoir)\b/i.test(
      descLower,
    )
  ) {
    return 'comic_or_novel';
  }

  if (sources.some((s) => isCreatorVideoUrl(s.url))) {
    return candidate.categoryHint === 'web_series' ? 'web_series' : 'creator_content';
  }

  const mediaCat = classifyMediaType(title, candidate.description, candidate.categoryHint);
  switch (mediaCat) {
    case 'movies':
    case 'independent_films':
    case 'specials_and_performances':
      return 'film';
    case 'television_series':
      return 'television_series';
    case 'miniseries':
      return 'miniseries';
    case 'documentaries':
      return 'documentary';
    case 'anime':
      return 'anime';
    case 'animated_series':
    case 'cartoons':
      return 'animated_series';
    case 'short_films':
      return 'short_film';
    case 'web_series':
      return 'web_series';
    case 'youtube_videos':
    case 'online_creator_content':
    case 'educational_videos':
      return 'creator_content';
    default:
      return 'unknown';
  }
}

export function isCleanWebSearchLead(item: {title: string; url: string; snippet: string}): boolean {
  const kind = classifyCandidateKind({
    title: item.title,
    description: item.snippet,
    categoryHint: 'unknown',
    sources: [{source: 'Web Search', url: item.url, title: item.title, snippet: item.snippet, verified: false}],
  });
  return ![
    'social_media_post',
    'news_article',
    'trade_announcement',
    'listicle',
    'review_recap',
    'retail_book_listing',
    'comic_or_novel',
    'video_game_listing',
    'fan_wiki_page',
    'individual_episode',
    'person_biography',
    'encyclopedia_concept',
    'search_directory_page',
    'raw_video_upload',
  ].includes(kind);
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

  // Reject non-watchable media such as video games, walkthrough guides, or tabletop games
  // (while preserving actual screen adaptations like "is an animated series based on the video game")
  const isWatchableGameAdaptation =
    /\b(?:is|was)\s+(?:an?\s+)?(?:\d{4}\s+)?(?:[a-z-]+\s+){0,5}(?:film|movie|television\s+series|tv\s+series|animated\s+(?:[a-z-]+\s+){0,2}series|miniseries|anime)\b/i.test(
      descLower,
    ) && /\b(?:based on|adapted from|adaptation of)\b/i.test(descLower);
  if (
    !isWatchableGameAdaptation &&
    /\b(?:video game|role-playing game|action role-playing|first-person shooter|third-person shooter|board game|card game|tabletop game|walkthrough\s+guide|quest\s+guide|mission\s+guide|trophy\s+guide|achievement\s+guide|enigma\s+puzzle|enigma\s+mission)\b/i.test(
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
  if (isListicleOrArticleTitle(title, candidate.description)) {
    return {valid: false, reason: 'Listicle or review article, not a watchable title', classifiedCategory: 'unknown'};
  }

  // Reject raw TV broadcast replays, timestamped news airings, and VHS/DVD/piracy archival rips
  if (isRawVideoUploadOrPiracyArtifact(title, descLower, candidate.sources)) {
    return {valid: false, reason: 'Broadcast replay, stream spam, or raw archival rip, not a standalone work', classifiedCategory: 'unknown'};
  }

  const adultExplicitRequested = options.queryTerms?.some((t) => /^(?:hentai|erotic|erotica|porn|pornographic|adult)$/i.test(t));
  if (!adultExplicitRequested && /\b(?:hentai|pornograph(?:y|ic)|erotic\s+ova|adult\s+video)\b/i.test(combined)) {
    return {valid: false, reason: 'Explicit adult work excluded for general discovery', classifiedCategory: 'unknown'};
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

  // Explicit structured kind classification BEFORE final watchability checks
  const kind = classifyCandidateKind(candidate);
  const kindRejectionReason: Partial<Record<CandidateKind, string>> = {
    social_media_post: 'Social media or forum post, not a watchable work',
    fan_wiki_page: 'Fan wiki page without standalone work verification',
    retail_book_listing: 'Retail book or ISBN listing, not a screen work',
    trade_announcement: 'Entertainment trade announcement or production news headline',
    news_article: 'News or editorial article, not a watchable title',
    raw_video_upload: 'Broadcast replay, fansub, or raw rip upload, not a standalone work',
    video_game_listing: 'Non-watchable medium (video or tabletop game)',
    listicle: 'Listicle or roundup article, not a watchable title',
    review_recap: 'Review or recap article, not a watchable title',
    search_directory_page: 'Search-result or directory category page URL',
    individual_episode: 'Individual TV episode page, not a standalone work',
    person_biography: 'Person biography or fictional character page, not a watchable title',
    encyclopedia_concept: 'Encyclopedia topic or profession article',
    comic_or_novel: 'Written novel or comic page, not a watchable work',
  };
  const rejectedReason = kindRejectionReason[kind];
  if (rejectedReason) {
    return {valid: false, reason: rejectedReason, classifiedCategory: 'unknown', candidateKind: kind};
  }

  // Reject exact anchor title repetition using shared Unicode-aware matching
  if (options.anchorTitles?.some((a) => titlesMatchEquivalently(a, title))) {
    return {valid: false, reason: 'Matches reference anchor title', classifiedCategory: 'unknown', candidateKind: kind};
  }

  // Classify media type strictly without defaulting unknown -> movies
  let classified = classifyMediaType(title, candidate.description, candidate.categoryHint);
  if (kind === 'creator_content' && classified === 'unknown') {
    classified =
      options.requestedCategory && CREATOR_CATEGORY_SET.has(options.requestedCategory)
        ? options.requestedCategory
        : 'youtube_videos';
  }

  // Reject unrelated Internet Archive records that lack relevance or watchable evidence
  const onlyInternetArchive =
    candidate.sources.length > 0 && candidate.sources.every((s) => s.source === 'Internet Archive');
  if (onlyInternetArchive) {
    if (classified === 'unknown') {
      return {valid: false, reason: 'Unclassified Internet Archive record', classifiedCategory: classified, candidateKind: kind};
    }
    if (options.queryTerms && options.queryTerms.length > 0) {
      const uniqueTerms = [...new Set(options.queryTerms.map((t) => t.toLowerCase()).filter((t) => t.length >= 4))];
      const matches = uniqueTerms.filter((term) => combined.includes(term));
      if (matches.length === 0) {
        return {valid: false, reason: 'Unrelated Internet Archive record', classifiedCategory: classified, candidateKind: kind};
      }
    }
  }

  // Enforce requested category (e.g., Movies when references are TV series)
  if (options.requestedCategory && !matchesRequestedCategory(classified, options.requestedCategory, candidate.format)) {
    return {
      valid: false,
      reason: `Media type (${classified}) does not match requested category (${options.requestedCategory})`,
      classifiedCategory: classified,
      candidateKind: kind,
    };
  }

  return {valid: true, classifiedCategory: classified, candidateKind: kind};
}

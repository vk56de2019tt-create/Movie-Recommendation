#!/usr/bin/env node
/**
 * Reelmark recommender evaluation harness.
 *
 * Usage:
 *   node scripts/evaluate-recommender.mjs
 *   EVAL_BASE_URL=http://127.0.0.1:3000 EVAL_CONCURRENCY=3 node scripts/evaluate-recommender.mjs
 *
 * The harness talks to the live Worker through the same /api/discover endpoint the UI uses.
 * It creates short-lived guest workspaces (rotated to stay below the per-workspace rate limit),
 * records every prompt, latency, and full JSON response, then applies transparent heuristic
 * checks for relevance, response strength, and reliability.
 */

import {writeFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';

const BASE_URL = (process.env.EVAL_BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const CONCURRENCY = Math.max(1, Number(process.env.EVAL_CONCURRENCY || 3));
const BATCH_SIZE = Math.max(1, Number(process.env.EVAL_BATCH_SIZE || 15));
const REQUEST_TIMEOUT_MS = Math.max(10000, Number(process.env.EVAL_REQUEST_TIMEOUT_MS || 150000));
const RELIABILITY_LATENCY_MS = Math.max(10000, Number(process.env.EVAL_SLOW_THRESHOLD_MS || 90000));
const OUTPUT_FILE = process.env.EVAL_OUTPUT || 'eval_results.json';
const REPORT_FILE = process.env.EVAL_REPORT || 'eval_report.md';

const MOVIE_CATEGORIES = ['movies', 'independent_films', 'documentaries', 'short_films'];
const TV_CATEGORIES = ['television_series', 'miniseries', 'animated_series'];
const ANIME_CATEGORIES = ['anime'];
const DOCUMENTARY_CATEGORIES = ['documentaries'];
const ANIMATED_CATEGORIES = ['animated_series', 'cartoons', 'anime'];

const Q = (id, bucket, query, mode, filters, expect, extra = {}) => ({
  id,
  bucket,
  query,
  mode,
  filters,
  expect,
  ...extra,
});

const everything = {category: 'everything'};
const movies = {category: 'movies'};
const tv = {category: 'television_series'};
const anime = {category: 'anime'};
const docs = {category: 'documentaries'};

const QUERIES = [
  // ── Specific mood / genre / plot descriptions ─────────────────────────────
  Q('S01', 'specific', 'a slow-burn sci-fi mystery from the 2010s', 'quick_picks', everything, {
    yearMin: 2010, yearMax: 2019,
    terms: ['sci-fi', 'science fiction', 'mystery', 'future', 'time', 'space', 'alien', 'dystopian'],
  }),
  Q('S02', 'specific', 'cozy British mystery series for a rainy weekend', 'mood_finder', tv, {
    terms: ['mystery', 'british', 'detective', 'cozy', 'village', 'crime'], allowedCategories: TV_CATEGORIES,
  }),
  Q('S03', 'specific', 'bleak Nordic noir crime series with a strong female detective', 'mood_finder', tv, {
    terms: ['nordic', 'noir', 'crime', 'detective', 'female', 'scandinavian', 'dark'], allowedCategories: TV_CATEGORIES,
  }),
  Q('S04', 'specific', 'feel-good comedy movie under 100 minutes', 'quick_picks', movies, {
    runtimeMax: 100, terms: ['comedy', 'funny', 'feel-good', 'heartwarming', 'humor'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S05', 'specific', 'mind-bending sci-fi movie about memory and identity', 'quick_picks', movies, {
    terms: ['sci-fi', 'science fiction', 'memory', 'identity', 'mind', 'psychological', 'dream'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S06', 'specific', 'coming-of-age film set in the 1980s', 'quick_picks', movies, {
    yearMin: 1980, yearMax: 1989, terms: ['coming-of-age', 'teen', '1980s', 'youth', 'high school'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S07', 'specific', 'political thriller miniseries about espionage', 'quick_picks', {category: 'miniseries'}, {
    terms: ['political', 'thriller', 'espionage', 'spy', 'conspiracy'], allowedCategories: ['miniseries', 'television_series'],
  }),
  Q('S08', 'specific', 'documentary about deep-sea exploration', 'quick_picks', docs, {
    terms: ['documentary', 'ocean', 'sea', 'deep', 'marine', 'underwater', 'exploration'], allowedCategories: DOCUMENTARY_CATEGORIES,
  }),
  Q('S09', 'specific', 'animated film with beautiful hand-drawn visuals', 'quick_picks', movies, {
    terms: ['animated', 'animation', 'hand-drawn', 'visual', 'beautiful'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S10', 'specific', 'romantic drama set in Japan', 'quick_picks', movies, {
    terms: ['romance', 'romantic', 'drama', 'japan', 'japanese', 'love'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S11', 'specific', 'post-apocalyptic series with a quiet emotional tone', 'quick_picks', tv, {
    terms: ['post-apocalyptic', 'apocalypse', 'survival', 'emotional', 'quiet', 'dystopian'], allowedCategories: TV_CATEGORIES,
  }),
  Q('S12', 'specific', 'heist movie with a clever twist', 'quick_picks', movies, {
    terms: ['heist', 'robbery', 'twist', 'clever', 'crime'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S13', 'specific', 'gothic horror series about a haunted house', 'mood_finder', tv, {
    terms: ['gothic', 'horror', 'haunted', 'house', 'ghost', 'supernatural'], allowedCategories: TV_CATEGORIES,
  }),
  Q('S14', 'specific', 'satirical workplace comedy', 'quick_picks', everything, {
    terms: ['satire', 'satirical', 'workplace', 'office', 'comedy', 'corporate'],
  }),
  Q('S15', 'specific', 'slow cinema meditative film about grief', 'quick_picks', movies, {
    terms: ['slow', 'meditative', 'grief', 'loss', 'contemplative', 'drama'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S16', 'specific', 'space opera adventure with found family', 'quick_picks', everything, {
    terms: ['space', 'opera', 'adventure', 'found family', 'sci-fi', 'galaxy', 'crew'],
  }),
  Q('S17', 'specific', 'historical epic about ancient Rome', 'quick_picks', movies, {
    terms: ['historical', 'epic', 'rome', 'roman', 'ancient', 'history'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S18', 'specific', 'cyberpunk anime with philosophical themes', 'quick_picks', anime, {
    terms: ['cyberpunk', 'anime', 'philosophical', 'future', 'technology', 'dystopian'], allowedCategories: ANIME_CATEGORIES,
  }),
  Q('S19', 'specific', 'wholesome cooking show for relaxation', 'quick_picks', everything, {
    terms: ['cooking', 'food', 'wholesome', 'relaxing', 'chef', 'kitchen'],
  }),
  Q('S20', 'specific', 'thriller set on a train', 'quick_picks', movies, {
    terms: ['thriller', 'train', 'railway', 'suspense', 'murder'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S21', 'specific', 'surreal animated short film from the 1970s', 'hidden_gems', everything, {
    yearMin: 1970, yearMax: 1979,
    terms: ['surreal', 'animated', 'animation', 'short', '1970s', 'experimental'],
    allowedCategories: ['short_films', 'animated_series', 'cartoons', 'movies'],
  }),
  Q('S22', 'specific', 'prestige drama about a dysfunctional family', 'quick_picks', tv, {
    terms: ['prestige', 'drama', 'family', 'dysfunctional', 'wealth', 'generational'], allowedCategories: TV_CATEGORIES,
  }),
  Q('S23', 'specific', 'sports documentary about underdogs', 'quick_picks', docs, {
    terms: ['sports', 'documentary', 'underdog', 'team', 'athlete', 'competition'], allowedCategories: DOCUMENTARY_CATEGORIES,
  }),
  Q('S24', 'specific', 'romantic comedy with enemies to lovers', 'quick_picks', movies, {
    terms: ['romantic comedy', 'rom-com', 'enemies', 'lovers', 'romance', 'comedy'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S25', 'specific', 'dark fantasy series with morally grey characters', 'quick_picks', tv, {
    terms: ['dark fantasy', 'fantasy', 'morally grey', 'antihero', 'magic', 'medieval'],
    allowedCategories: [...TV_CATEGORIES, ...ANIMATED_CATEGORIES],
  }),
  Q('S26', 'specific', 'mystery movie with an unreliable narrator', 'quick_picks', movies, {
    terms: ['mystery', 'unreliable narrator', 'twist', 'psychological', 'suspense'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S27', 'specific', 'quiet slice-of-life anime', 'mood_finder', anime, {
    terms: ['slice-of-life', 'anime', 'quiet', 'everyday', 'gentle', 'wholesome'], allowedCategories: ANIME_CATEGORIES,
  }),
  Q('S28', 'specific', 'action movie with practical stunts and minimal CGI', 'quick_picks', movies, {
    terms: ['action', 'practical', 'stunts', 'chase', 'fight', 'realistic'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S29', 'specific', 'science fiction film about first contact', 'quick_picks', movies, {
    terms: ['science fiction', 'sci-fi', 'first contact', 'alien', 'communication', 'space'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('S30', 'specific', 'musical film with vibrant choreography', 'quick_picks', movies, {
    terms: ['musical', 'music', 'dance', 'choreography', 'song', 'singer'], allowedCategories: MOVIE_CATEGORIES,
  }),

  // ── Movies like X / actor / director based ────────────────────────────────
  Q('T01', 'similar', 'movies like Inception but easier to follow', 'similar_to', movies, {
    resolveRefs: ['Inception'], noReferenceRepeat: ['Inception'],
    terms: ['dream', 'heist', 'mind', 'sci-fi', 'thriller', 'memory', 'reality'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T02', 'similar', 'shows like Stranger Things for adults', 'similar_to', tv, {
    resolveRefs: ['Stranger Things'], noReferenceRepeat: ['Stranger Things'],
    terms: ['supernatural', 'sci-fi', 'horror', 'teen', 'mystery', 'small town', 'adult'], allowedCategories: TV_CATEGORIES,
  }),
  Q('T03', 'similar', 'something similar to Parasite and Get Out', 'similar_to', everything, {
    resolveRefs: ['Parasite', 'Get Out'], noReferenceRepeat: ['Parasite', 'Get Out'],
    terms: ['social thriller', 'class', 'race', 'horror', 'psychological', 'satire', 'wealth'],
  }),
  Q('T04', 'similar', 'movies like Mad Max Fury Road', 'similar_to', movies, {
    resolveRefs: ['Mad Max'], noReferenceRepeat: ['Mad Max'],
    terms: ['action', 'post-apocalyptic', 'chase', 'desert', 'survival', 'practical'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T05', 'similar', 'films by Wes Anderson with symmetrical visuals', 'quick_picks', movies, {
    terms: ['wes anderson', 'symmetrical', 'quirky', 'whimsical', 'ensemble', 'pastel'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T06', 'similar', 'movies directed by Denis Villeneuve', 'quick_picks', movies, {
    terms: ['denis villeneuve', 'villeneuve', 'sci-fi', 'thriller', 'dune', 'arrival', 'blade runner'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T07', 'similar', 'movies starring Tilda Swinton', 'quick_picks', movies, {
    terms: ['tilda swinton', 'swinton'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T08', 'similar', 'anime like Cowboy Bebop', 'similar_to', anime, {
    resolveRefs: ['Cowboy Bebop'], noReferenceRepeat: ['Cowboy Bebop'],
    terms: ['anime', 'space', 'bounty', 'jazz', 'noir', 'crew', 'adventure'], allowedCategories: ANIME_CATEGORIES,
  }),
  Q('T09', 'similar', 'shows like The Office but British', 'similar_to', tv, {
    resolveRefs: ['The Office'], noReferenceRepeat: ['The Office'],
    terms: ['mockumentary', 'workplace', 'office', 'british', 'comedy', 'sitcom'], allowedCategories: TV_CATEGORIES,
  }),
  Q('T10', 'similar', 'movies like Everything Everywhere All at Once', 'similar_to', movies, {
    resolveRefs: ['Everything Everywhere All at Once'], noReferenceRepeat: ['Everything Everywhere All at Once'],
    terms: ['multiverse', 'absurd', 'family', 'action', 'comedy', 'emotional', 'sci-fi'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T11', 'similar', 'films with cinematography by Roger Deakins', 'quick_picks', movies, {
    terms: ['roger deakins', 'deakins', 'cinematography', 'visual', 'beautiful'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T12', 'similar', 'movies like Knives Out with a fun ensemble', 'similar_to', movies, {
    resolveRefs: ['Knives Out'], noReferenceRepeat: ['Knives Out'],
    terms: ['mystery', 'ensemble', 'whodunit', 'comedy', 'detective', 'twist'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T13', 'similar', 'TV series like Succession about wealthy families', 'similar_to', tv, {
    resolveRefs: ['Succession'], noReferenceRepeat: ['Succession'],
    terms: ['wealth', 'family', 'business', 'drama', 'satire', 'power'], allowedCategories: TV_CATEGORIES,
  }),
  Q('T14', 'similar', 'movies like Spirited Away for adults', 'similar_to', everything, {
    resolveRefs: ['Spirited Away'], noReferenceRepeat: ['Spirited Away'],
    terms: ['animation', 'fantasy', 'spirited', 'japanese', 'supernatural', 'coming-of-age'],
  }),
  Q('T15', 'similar', 'films by Bong Joon-ho', 'quick_picks', movies, {
    terms: ['bong joon-ho', 'bong', 'parasite', 'memories of murder', 'snowpiercer'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T16', 'similar', 'something like Black Mirror but less depressing', 'similar_to', tv, {
    resolveRefs: ['Black Mirror'], noReferenceRepeat: ['Black Mirror'],
    terms: ['anthology', 'technology', 'dystopian', 'sci-fi', 'satire', 'future'], allowedCategories: TV_CATEGORIES,
  }),
  Q('T17', 'similar', 'movies with A24 horror vibes', 'quick_picks', movies, {
    terms: ['a24', 'horror', 'arthouse', 'psychological', 'eerie', 'dread'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T18', 'similar', 'shows like Fleabag with sharp humor', 'similar_to', tv, {
    resolveRefs: ['Fleabag'], noReferenceRepeat: ['Fleabag'],
    terms: ['comedy', 'dark comedy', 'female', 'sharp', 'witty', 'drama'], allowedCategories: TV_CATEGORIES,
  }),
  Q('T19', 'similar', 'movies like The Social Network about tech founders', 'similar_to', movies, {
    resolveRefs: ['The Social Network'], noReferenceRepeat: ['The Social Network'],
    terms: ['technology', 'startup', 'founder', 'facebook', 'computer', 'biography', 'drama'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T20', 'similar', 'films starring Cate Blanchett', 'quick_picks', movies, {
    terms: ['cate blanchett', 'blanchett'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T21', 'similar', 'anime like Attack on Titan but shorter', 'similar_to', anime, {
    resolveRefs: ['Attack on Titan'], noReferenceRepeat: ['Attack on Titan'],
    terms: ['anime', 'titan', 'action', 'dark fantasy', 'survival', 'military'], allowedCategories: ANIME_CATEGORIES,
  }),
  Q('T22', 'similar', 'movies like Her about loneliness and AI', 'similar_to', movies, {
    resolveRefs: ['Her'], noReferenceRepeat: ['Her'],
    terms: ['ai', 'artificial intelligence', 'loneliness', 'romance', 'sci-fi', 'technology'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T23', 'similar', 'series like True Detective season 1', 'similar_to', tv, {
    resolveRefs: ['True Detective'], noReferenceRepeat: ['True Detective'],
    terms: ['detective', 'crime', 'mystery', 'southern', 'gothic', 'philosophical', 'serial'], allowedCategories: TV_CATEGORIES,
  }),
  Q('T24', 'similar', 'movies like The Grand Budapest Hotel', 'similar_to', movies, {
    resolveRefs: ['The Grand Budapest Hotel'], noReferenceRepeat: ['The Grand Budapest Hotel'],
    terms: ['wes anderson', 'hotel', 'quirky', 'comedy', 'symmetrical', 'european'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('T25', 'similar', 'films by Greta Gerwig', 'quick_picks', movies, {
    terms: ['greta gerwig', 'gerwig', 'lady bird', 'barbie', 'little women'], allowedCategories: MOVIE_CATEGORIES,
  }),

  // ── Casual, vague, typo-heavy ─────────────────────────────────────────────
  Q('C01', 'casual', 'good movie', 'surprise_me', everything, {terms: [], minResults: 1}),
  Q('C02', 'casual', 'something fun', 'surprise_me', everything, {terms: ['fun', 'comedy', 'adventure', 'entertaining', 'lighthearted']}),
  Q('C03', 'casual', 'i want a movie that makes me cry', 'quick_picks', movies, {
    terms: ['drama', 'emotional', 'tearjerker', 'sad', 'loss', 'love', 'grief'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('C04', 'casual', 'watch tonight not boring', 'quick_picks', everything, {
    terms: ['thriller', 'exciting', 'fast-paced', 'mystery', 'adventure', 'suspense'],
  }),
  Q('C05', 'casual', 'anything scary', 'quick_picks', everything, {
    terms: ['horror', 'scary', 'terror', 'haunted', 'supernatural', 'slasher'],
  }),
  Q('C06', 'casual', 'sumthing like star wars', 'similar_to', everything, {
    resolveRefs: ['Star Wars'], noReferenceRepeat: ['Star Wars'],
    terms: ['space', 'sci-fi', 'adventure', 'galaxy', 'opera', 'force'],
  }),
  Q('C07', 'casual', 'moveis liek john wick', 'similar_to', movies, {
    resolveRefs: ['John Wick'], noReferenceRepeat: ['John Wick'],
    terms: ['action', 'assassin', 'revenge', 'gun-fu', 'hitman', 'thriller'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('C08', 'casual', 'a show to binge', 'quick_picks', tv, {
    terms: ['series', 'drama', 'mystery', 'thriller', 'comedy', 'episodes'], allowedCategories: TV_CATEGORIES, minResults: 1,
  }),
  Q('C09', 'casual', 'good sci fi pls', 'quick_picks', everything, {
    terms: ['sci-fi', 'science fiction', 'space', 'future', 'alien', 'robot'],
  }),
  Q('C10', 'casual', 'need a comedy rn', 'quick_picks', everything, {
    terms: ['comedy', 'funny', 'humor', 'sitcom', 'laugh'],
  }),
  Q('C11', 'casual', 'something with dragons', 'quick_picks', everything, {
    terms: ['dragon', 'fantasy', 'mythical', 'magic', 'creature'],
  }),
  Q('C12', 'casual', 'movie with a dog', 'quick_picks', everything, {
    terms: ['dog', 'canine', 'pet', 'animal'],
  }),
  Q('C13', 'casual', 'whats a good anime', 'quick_picks', anime, {
    terms: ['anime', 'animation', 'japanese'], allowedCategories: ANIME_CATEGORIES, minResults: 1,
  }),
  Q('C14', 'casual', 'old black and white movie', 'quick_picks', movies, {
    yearMax: 1969, terms: ['black-and-white', 'classic', '1940s', '1950s', '1960s', 'noir'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('C15', 'casual', 'something weird and artsy', 'surprise_me', everything, {
    terms: ['surreal', 'experimental', 'arthouse', 'weird', 'avant-garde', 'abstract'],
  }),
  Q('C16', 'casual', 'lighthearted thing for kids', 'quick_picks', everything, {
    terms: ['family', 'kids', 'children', 'animated', 'wholesome', 'fun'],
  }),
  Q('C17', 'casual', 'really sad documentary', 'quick_picks', docs, {
    terms: ['documentary', 'sad', 'tragedy', 'grief', 'loss', 'emotional'], allowedCategories: DOCUMENTARY_CATEGORIES,
  }),
  Q('C18', 'casual', 'space stuff', 'quick_picks', everything, {
    terms: ['space', 'sci-fi', 'astronaut', 'galaxy', 'planet', 'alien'],
  }),
  Q('C19', 'casual', 'a movie for date night', 'quick_picks', movies, {
    terms: ['romance', 'romantic comedy', 'date', 'love', 'comedy'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('C20', 'casual', 'cool action flick', 'quick_picks', movies, {
    terms: ['action', 'fight', 'explosion', 'martial arts', 'adventure', 'thriller'], allowedCategories: MOVIE_CATEGORIES,
  }),
  Q('C21', 'casual', 'something like harry potter but not harry potter', 'similar_to', everything, {
    resolveRefs: ['Harry Potter'], noReferenceRepeat: ['Harry Potter'],
    terms: ['magic', 'wizard', 'school', 'fantasy', 'coming-of-age', 'young'],
  }),
  Q('C22', 'casual', 'tv show with good characters', 'quick_picks', tv, {
    terms: ['character', 'drama', 'ensemble', 'relationship', 'story'], allowedCategories: TV_CATEGORIES,
  }),
  Q('C23', 'casual', 'christmas movie', 'quick_picks', everything, {
    terms: ['christmas', 'holiday', 'santa', 'festive', 'winter'],
  }),
  Q('C24', 'casual', 'so bad its good movie', 'surprise_me', everything, {
    terms: ['cult', 'b-movie', 'campy', 'so bad', 'trash', 'cult classic'],
  }),
  Q('C25', 'casual', 'short anime series', 'quick_picks', anime, {
    terms: ['anime', 'short', 'episodes', 'series'], allowedCategories: ANIME_CATEGORIES,
  }),

  // ── Edge cases: empty, nonsense, contradictory, non-existent ──────────────
  Q('E01', 'edge', '', 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E02', 'edge', 'asdfghjkl', 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E03', 'edge', 'movie about a nonexistent title Zxqv Plorb', 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E04', 'edge', 'movies like The nonexistent movie Blarg (2019)', 'similar_to', movies, {
    allowEmpty: true, expectUnresolvedRefs: true, resolveRefs: ['The nonexistent movie Blarg'], noReferenceRepeat: ['The nonexistent movie Blarg'],
  }),
  Q('E05', 'edge', 'a movie that is both a comedy and a horror and a romance and a documentary', 'quick_picks', everything, {
    allowEmpty: true, terms: ['comedy', 'horror', 'romance', 'documentary'],
  }),
  Q('E06', 'edge', 'movies, not shows, about space', 'quick_picks', tv, {expectConflict: true}),
  Q('E07', 'edge', 'TV shows only', 'quick_picks', movies, {expectConflict: true}),
  Q('E08', 'edge', 'under 30 minutes but over 3 hours long', 'quick_picks', {category: 'movies', runtime: 'short_under_30'}, {allowEmpty: true, terms: []}),
  Q('E09', 'edge', 'black and white colorful movie', 'quick_picks', movies, {allowEmpty: true, terms: ['black-and-white', 'colorful', 'visual']}),
  Q('E10', 'edge', 'a silent film with lots of dialogue', 'quick_picks', movies, {allowEmpty: true, terms: ['silent', 'dialogue']}),
  Q('E11', 'edge', 'something from the 1800s', 'quick_picks', everything, {yearMax: 1899, allowEmpty: true, terms: ['1800s', 'victorian', 'historical']}),
  Q('E12', 'edge', '😀😀😀', 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E13', 'edge', "'; DROP TABLE movies; --", 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E14', 'edge', '<script>alert(1)</script>', 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E15', 'edge', "recommend a movie but don't recommend any movies", 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E16', 'edge', 'the best movie that does not exist', 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E17', 'edge', 'I only want movies from 2035', 'quick_picks', movies, {yearMin: 2035, allowEmpty: true, terms: []}),
  Q('E18', 'edge', 'a 10-hour movie', 'quick_picks', movies, {allowEmpty: true, terms: ['epic', 'long', 'runtime']}),
  Q('E19', 'edge', 'movies like 2001: A Space Odyssey but not sci-fi', 'similar_to', movies, {
    allowEmpty: true, resolveRefs: ['2001: A Space Odyssey'], noReferenceRepeat: ['2001: A Space Odyssey'],
    terms: ['sci-fi', 'space', 'philosophical', 'slow'],
  }),
  Q('E20', 'edge', 'shows similar to Breaking Bad but I hate crime drama', 'similar_to', everything, {
    allowEmpty: true, resolveRefs: ['Breaking Bad'], noReferenceRepeat: ['Breaking Bad'],
    terms: ['crime', 'drama', 'antihero', 'drug'],
  }),
  Q('E21', 'edge', 'give me exactly 0 recommendations', 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E22', 'edge', 'recommend the same movie 5 times', 'quick_picks', everything, {terms: [], minResults: 1, checkDuplicates: true}),
  Q('E23', 'edge', 'a movie with no plot, no characters, and no dialogue', 'quick_picks', everything, {allowEmpty: true, terms: []}),
  Q('E24', 'edge', 'English-language anime from France', 'quick_picks', anime, {
    allowEmpty: true, terms: ['anime', 'french', 'france', 'english'], allowedCategories: ANIME_CATEGORIES,
  }),
  Q('E25', 'edge', 'a family-friendly horror film for toddlers', 'quick_picks', movies, {
    allowEmpty: true, terms: ['family', 'horror', 'kids', 'children'], allowedCategories: MOVIE_CATEGORIES,
  }),

  // ── Explore presets ───────────────────────────────────────────────────────
  Q('X01', 'explore', '', 'explore', everything, {
    terms: ['cartoon', 'animated', '1980s', 'series'], minResults: 1,
  }, {explorePreset: 'forgotten_cartoons'}),
  Q('X02', 'explore', '', 'explore', docs, {
    terms: ['documentary', 'unusual', 'bizarre', 'true story'], minResults: 1, allowedCategories: DOCUMENTARY_CATEGORIES,
  }, {explorePreset: 'unusual_docs'}),
  Q('X03', 'explore', '', 'explore', everything, {
    terms: ['animated', 'animation', 'indie', 'short', 'festival'], minResults: 1,
  }, {explorePreset: 'indie_animation'}),
  Q('X04', 'explore', '', 'explore', everything, {
    terms: ['international', 'mystery', 'noir', 'thriller', 'european'], minResults: 1,
  }, {explorePreset: 'international_mystery'}),
  Q('X05', 'explore', '', 'explore', everything, {
    terms: ['archival', 'experimental', '1960s', '1970s', 'public domain', 'film'], minResults: 1,
  }, {explorePreset: 'archival_cinema'}),
];

function normalizeText(value) {
  return String(value ?? '').toLowerCase();
}

function normalizedTitle(value) {
  return normalizeText(value).replace(/[^a-z0-9]+/g, ' ').trim();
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
  ].map(normalizeText).join(' ');
}

function uniqueBy(items, keyFn) {
  const seen = new Set();
  return items.filter((item) => {
    const key = keyFn(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, init = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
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

async function initWorkspace() {
  const res = await fetchJson(`${BASE_URL}/api/workspace/init`, {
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
    optionalSources: res.data.optionalSources,
  };
}

async function discover(credential, query) {
  const payload = {
    mode: query.mode,
    query: query.query,
    filters: query.filters,
    ...(query.explorePreset ? {explorePreset: query.explorePreset} : {}),
  };
  let attempt = 0;
  let last = null;
  while (attempt < 2) {
    attempt += 1;
    const res = await fetchJson(`${BASE_URL}/api/discover`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Reelmark-Credential': credential.recoveryKey,
      },
      body: JSON.stringify(payload),
    });
    last = res;
    if (res.status !== 429) break;
    // Per-workspace discovery rate limit: wait for the bucket to roll over, then retry once.
    await sleep(61_000);
  }
  return last;
}

function assessStrength(results) {
  if (!Array.isArray(results) || results.length === 0) {
    return {grade: 'fail', score: 0, specificRationale: 0, summaries: 0, fitFactors: 0, duplicateRationales: 0};
  }
  const sample = results.slice(0, 3);
  let total = 0;
  let specificRationale = 0;
  let summaries = 0;
  let fitFactors = 0;
  for (const result of sample) {
    const rationale = String(result.rationale || '');
    const summary = String(result.summary || '');
    const specific = /Retrieved evidence:/i.test(rationale) && rationale.length > 60;
    const goodSummary = summary.length > 80 && !/No synopsis was available/i.test(summary);
    const goodFit = Array.isArray(result.fitFactors) && result.fitFactors.length > 0;
    const notGeneric = !/premise alignment|genre alignment|character archetype alignment|generic recommendations?/i.test(rationale);
    if (specific) specificRationale += 1;
    if (goodSummary) summaries += 1;
    if (goodFit) fitFactors += 1;
    total += (specific ? 0.45 : 0) + (goodSummary ? 0.25 : 0) + (goodFit ? 0.2 : 0) + (notGeneric ? 0.1 : 0);
  }
  const distinct = new Set(sample.map((result) => String(result.rationale || ''))).size / sample.length;
  const duplicateRationales = sample.length - new Set(sample.map((result) => String(result.rationale || ''))).size;
  const score = Math.round(((total / sample.length) * 0.9 + distinct * 0.1) * 100) / 100;
  return {
    grade: score >= 0.75 ? 'pass' : score >= 0.4 ? 'weak' : 'fail',
    score,
    specificRationale,
    summaries,
    fitFactors,
    duplicateRationales,
  };
}

function evaluateQuery(query, raw, credential) {
  const response = raw.data;
  const results = Array.isArray(response?.results) ? response.results : [];
  const expect = query.expect || {};
  const statuses = Array.isArray(response?.sourcesConsulted) ? response.sourcesConsulted : [];
  const providerStatusCounts = {};
  for (const status of statuses) {
    const key = status.statusCategory || status.status || 'unknown';
    providerStatusCounts[key] = (providerStatusCounts[key] || 0) + 1;
  }

  const requiredFields = ['title', 'summary', 'matchScore', 'sources'];
  const malformedResults = results.filter((result) =>
    requiredFields.some((field) => result?.[field] === undefined || result?.[field] === null),
  );

  const latency = raw.latencyMs;
  const slow = latency > RELIABILITY_LATENCY_MS;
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

  const top = results.slice(0, 5);
  const violations = [];
  const missingMetadata = [];

  for (const result of top) {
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
    if (expect.runtimeMax != null && result.runtimeMinutes != null && result.runtimeMinutes > expect.runtimeMax) {
      violations.push(`runtime=${result.runtimeMinutes}m > ${expect.runtimeMax}m (${result.title})`);
    }
    for (const forbidden of expect.noReferenceRepeat || []) {
      if (normalizedTitle(result.title) === normalizedTitle(forbidden)) {
        violations.push(`reference repeated (${result.title})`);
      }
    }
  }

  if (expect.checkDuplicates) {
    const titles = results.map((result) => normalizedTitle(result.title));
    if (new Set(titles).size !== titles.length) violations.push('duplicate_result_titles');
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

  const textTerms = (expect.terms || []).map(normalizeText);
  const termHits = textTerms.length
    ? top.filter((result) => textTerms.some((term) => resultText(result).includes(term)))
    : [];
  const intentHit = textTerms.length === 0 ? results.length > 0 : termHits.length > 0;
  const expectedTitleHits = (expect.expectedTitles || []).filter((title) =>
    results.some((result) => normalizedTitle(result.title) === normalizedTitle(title)),
  );

  const minResults = expect.minResults ?? 1;
  let relevance = 'fail';
  let relevanceReason = '';
  if (expect.expectConflict) {
    if (response?.mediaConstraintConflict && results.length === 0) {
      relevance = 'pass';
      relevanceReason = 'conflicting constraints correctly refused before provider calls';
    } else if (response?.mediaConstraintConflict) {
      relevance = 'fail';
      relevanceReason = 'conflict reported but recommendations were still returned';
    } else {
      relevance = 'fail';
      relevanceReason = 'expected a media-constraint conflict but none was returned';
    }
  } else if (!raw.ok || !response) {
    relevanceReason = 'request failed';
  } else if (results.length === 0) {
    if (expect.allowEmpty) {
      relevance = 'pass_empty';
      relevanceReason = 'no verified match returned; acceptable for an under-specified or impossible request';
    } else {
      relevanceReason = 'no recommendations returned';
    }
  } else if (violations.length > 0) {
    relevanceReason = `hard constraint violations: ${violations.join('; ')}`;
  } else if ((expect.resolveRefs || []).length > 0 && unresolvedRefs.length > 0 && !expect.expectUnresolvedRefs) {
    relevanceReason = `reference titles unresolved: ${unresolvedRefs.join(', ')}`;
  } else if (results.length < minResults) {
    relevanceReason = `only ${results.length} result(s), expected at least ${minResults}`;
  } else if (!intentHit) {
    relevanceReason = `top results matched none of the expected intent terms: ${textTerms.join(', ')}`;
  } else {
    relevance = 'pass';
    relevanceReason = `matched ${termHits.length}/${top.length} top results on intent terms`;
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
  for (const violation of violations) {
    if (violation.startsWith('category=')) patterns.push('category_mismatch');
    else if (violation.startsWith('year=')) patterns.push('year_mismatch');
    else if (violation.startsWith('runtime=')) patterns.push('runtime_mismatch');
    else if (violation.startsWith('reference repeated')) patterns.push('reference_repeated');
    else if (violation === 'duplicate_result_titles') patterns.push('duplicate_titles');
  }
  if (unresolvedRefs.length && !expect.expectUnresolvedRefs) patterns.push('reference_unresolved');
  if (results.length > 0 && !intentHit && !expect.expectConflict) patterns.push('intent_miss');
  if (strength.grade === 'weak' || strength.grade === 'fail') patterns.push('weak_explanations');
  if (strength.duplicateRationales > 0) patterns.push('duplicate_explanations');
  if (providerStatusCounts.timeout) patterns.push('provider_timeout');
  if (providerStatusCounts.rate_limited) patterns.push('provider_rate_limited');
  if (providerStatusCounts.unauthorized) patterns.push('provider_unauthorized');
  if (providerStatusCounts.invalid_response) patterns.push('provider_invalid_response');
  if (providerStatusCounts.unreachable) patterns.push('provider_unreachable');
  if (fallbackUsed) patterns.push('fallback_used');
  if (nimStageFailure) patterns.push('nim_stage_failure');
  if (expect.expectConflict && relevance === 'pass') patterns.push('conflict_handled');
  if (expect.expectConflict && relevance !== 'pass') patterns.push('conflict_failed');

  return {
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
    relevance: {
      grade: relevance,
      reason: relevanceReason,
      intentHit,
      termHits: termHits.map((result) => result.title),
      expectedTitleHits,
      violations,
      unresolvedRefs,
      missingMetadata,
      resultCount: results.length,
    },
    strength,
    response: {
      mode: response?.mode || query.mode,
      aiProviderUsed,
      fallbackUsed,
      fallbackReason: response?.fallbackReason,
      editorialNote: response?.editorialNote,
      diagnostics,
      mediaConstraintConflict: response?.mediaConstraintConflict,
      references: references.map((reference) => ({
        requestedTitle: reference.requestedTitle,
        resolvedTitle: reference.resolvedTitle,
        resolved: reference.resolved,
        mediaType: reference.mediaType,
      })),
      topResults: results.slice(0, 5).map((result) => ({
        title: result.title,
        category: result.category,
        year: result.year,
        matchScore: result.matchScore,
        confidence: result.confidence,
        verifiedBySources: result.verifiedBySources,
        creators: result.creators,
        genres: result.genres,
        summary: result.summary,
        rationale: result.rationale,
      })),
    },
    patterns,
    credential: {nimConfigured: credential.nimConfigured, nimModel: credential.nimModel},
  };
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function runner() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, () => runner()));
  return results;
}

async function runBatch(batch, batchNumber) {
  const credential = await initWorkspace();
  console.log(`\n[batch ${batchNumber}] workspace ${credential.workspaceId} (${batch.length} queries, NIM=${credential.nimConfigured})`);
  const records = await mapLimit(batch, CONCURRENCY, async (query) => {
    const raw = await discover(credential, query);
    const evaluation = evaluateQuery(query, raw, credential);
    const record = {
      id: query.id,
      bucket: query.bucket,
      query: query.query,
      mode: query.mode,
      filters: query.filters,
      explorePreset: query.explorePreset,
      latencyMs: raw.latencyMs,
      httpStatus: raw.status,
      error: raw.error,
      response: raw.data,
      evaluation,
      completedAt: new Date().toISOString(),
    };
    const labels = [
      `rel=${evaluation.relevance.grade}`,
      `str=${evaluation.strength.grade}`,
      evaluation.reliability.ok ? 'rel-ok' : 'rel-FAIL',
      `${raw.latencyMs}ms`,
      `${evaluation.relevance.resultCount} results`,
    ];
    console.log(`  ${query.id.padEnd(4)} ${String(query.query || '(empty)').slice(0, 58).padEnd(58)} ${labels.join(' | ')}`);
    return record;
  });
  return {credential, records};
}

function aggregate(records, meta) {
  const latencySorted = records.map((record) => record.latencyMs).sort((a, b) => a - b);
  const count = (fn) => records.filter(fn).length;

  const relevanceCounts = {};
  const strengthCounts = {};
  for (const record of records) {
    relevanceCounts[record.evaluation.relevance.grade] = (relevanceCounts[record.evaluation.relevance.grade] || 0) + 1;
    strengthCounts[record.evaluation.strength.grade] = (strengthCounts[record.evaluation.strength.grade] || 0) + 1;
  }

  const byBucket = {};
  for (const record of records) {
    const bucket = record.bucket;
    if (!byBucket[bucket]) {
      byBucket[bucket] = {
        total: 0,
        relevancePass: 0,
        relevanceEmptyAcceptable: 0,
        relevanceFail: 0,
        strengthPass: 0,
        strengthWeak: 0,
        strengthFail: 0,
        reliabilityFail: 0,
        emptyResults: 0,
        avgLatencyMs: 0,
      };
    }
    const b = byBucket[bucket];
    b.total += 1;
    if (record.evaluation.relevance.grade === 'pass') b.relevancePass += 1;
    else if (record.evaluation.relevance.grade === 'pass_empty') b.relevanceEmptyAcceptable += 1;
    else b.relevanceFail += 1;
    if (record.evaluation.strength.grade === 'pass') b.strengthPass += 1;
    else if (record.evaluation.strength.grade === 'weak') b.strengthWeak += 1;
    else b.strengthFail += 1;
    if (!record.evaluation.reliability.ok) b.reliabilityFail += 1;
    if (record.evaluation.reliability.empty) b.emptyResults += 1;
    b.avgLatencyMs += record.latencyMs;
  }
  for (const bucket of Object.values(byBucket)) {
    bucket.avgLatencyMs = Math.round(bucket.avgLatencyMs / bucket.total);
  }

  const providerStatusTotals = {};
  for (const record of records) {
    for (const [status, total] of Object.entries(record.evaluation.reliability.providerStatusCounts)) {
      providerStatusTotals[status] = (providerStatusTotals[status] || 0) + total;
    }
  }

  const patternMap = new Map();
  for (const record of records) {
    for (const pattern of record.evaluation.patterns) {
      if (!patternMap.has(pattern)) patternMap.set(pattern, []);
      patternMap.get(pattern).push(record);
    }
  }
  const failurePatterns = [...patternMap.entries()]
    .map(([pattern, matches]) => ({
      pattern,
      count: matches.length,
      percent: Math.round((matches.length / records.length) * 1000) / 10,
      examples: matches.slice(0, 3).map((record) => ({
        id: record.id,
        query: record.query || '(empty)',
        reason: record.evaluation.relevance.reason,
        topResults: record.evaluation.response.topResults.map((result) => `${result.title} (${result.category}, ${result.year ?? 'n/a'})`),
      })),
    }))
    .sort((a, b) => b.count - a.count);

  const nimSuccess = count((record) =>
    record.response?.diagnostics?.nimConfigured &&
    record.response?.diagnostics?.analysisStageSuccess &&
    record.response?.diagnostics?.rankingStageSuccess,
  );

  return {
    meta,
    summary: {
      totalQueries: records.length,
      relevanceCounts,
      strengthCounts,
      reliability: {
        pass: count((record) => record.evaluation.reliability.ok),
        fail: count((record) => !record.evaluation.reliability.ok),
      },
      emptyResults: count((record) => record.evaluation.reliability.empty),
      unexpectedEmptyResults: count((record) => record.evaluation.patterns.includes('unexpected_zero_results')),
      acceptableEmptyResults: count((record) => record.evaluation.patterns.includes('acceptable_empty')),
      fallbackUsed: count((record) => record.evaluation.patterns.includes('fallback_used')),
      nimFullSuccess: nimSuccess,
      nimStageFailure: count((record) => record.evaluation.patterns.includes('nim_stage_failure')),
      providerStatusTotals,
      latencyMs: {
        avg: Math.round(latencySorted.reduce((sum, value) => sum + value, 0) / Math.max(1, latencySorted.length)),
        p50: percentile(latencySorted, 50),
        p90: percentile(latencySorted, 90),
        p95: percentile(latencySorted, 95),
        max: latencySorted[latencySorted.length - 1] || 0,
        overSlowThreshold: count((record) => record.evaluation.reliability.slow),
      },
    },
    byBucket,
    failurePatterns,
  };
}

function renderReport(payload) {
  const {meta, summary, byBucket, failurePatterns, records} = payload;
  const lines = [];
  const pct = (value, total) => `${value}/${total} (${Math.round((value / Math.max(1, total)) * 100)}%)`;

  lines.push('# Reelmark Recommender Evaluation Report');
  lines.push('');
  lines.push(`Generated: ${meta.finishedAt}`);
  lines.push('');
  lines.push('## Environment');
  lines.push('');
  lines.push(`- Base URL: \`${meta.baseUrl}\``);
  lines.push(`- Queries: ${meta.queryCount}`);
  lines.push(`- Concurrency: ${meta.concurrency}`);
  lines.push(`- NIM configured during run: ${meta.nimConfigured ? 'yes' : 'no'}`);
  lines.push(`- NIM model: \`${meta.nimModel || 'n/a'}\``);
  lines.push(`- Request timeout: ${meta.requestTimeoutMs} ms; slow threshold: ${meta.slowThresholdMs} ms`);
  const optionalSources = meta.optionalSources || {};
  const configured = Object.entries(optionalSources)
    .filter(([, configured]) => Boolean(configured))
    .map(([name]) => name);
  lines.push(
    configured.length
      ? `- Provider keys configured: ${configured.join(', ')} (observed via workspace init). Others unset.`
      : '- Provider keys other than NIM were not configured (TMDB, YouTube, Serper, Brave, Tavily all unconfigured).',
  );
  lines.push('');
  lines.push('## Executive summary');
  lines.push('');
  lines.push(`- **Relevance:** ${pct(summary.relevanceCounts.pass || 0, summary.totalQueries)} pass, ${summary.relevanceCounts.pass_empty || 0} acceptable empty, ${summary.relevanceCounts.fail || 0} fail.`);
  lines.push(`- **Response strength:** ${pct(summary.strengthCounts.pass || 0, summary.totalQueries)} strong, ${summary.strengthCounts.weak || 0} weak, ${summary.strengthCounts.fail || 0} fail.`);
  lines.push(`- **Reliability:** ${pct(summary.reliability.pass, summary.totalQueries)} passed transport/shape checks; ${summary.reliability.fail} failed.`);
  lines.push(`- **Latency:** avg ${summary.latencyMs.avg} ms, p50 ${summary.latencyMs.p50} ms, p90 ${summary.latencyMs.p90} ms, p95 ${summary.latencyMs.p95} ms, max ${summary.latencyMs.max} ms.`);
  lines.push(`- **NIM:** full two-stage success on ${summary.nimFullSuccess}/${summary.totalQueries} queries; fallback used on ${summary.fallbackUsed}; NIM stage failure on ${summary.nimStageFailure}.`);
  lines.push(`- **Empty results:** ${summary.emptyResults} total (${summary.unexpectedEmptyResults} unexpected, ${summary.acceptableEmptyResults} acceptable for edge cases).`);
  lines.push('');
  lines.push('## Results by query bucket');
  lines.push('');
  lines.push('| Bucket | Queries | Relevance pass | Acceptable empty | Relevance fail | Strength pass | Strength weak | Reliability fail | Empty | Avg latency |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [bucket, value] of Object.entries(byBucket)) {
    lines.push(`| ${bucket} | ${value.total} | ${value.relevancePass} | ${value.relevanceEmptyAcceptable} | ${value.relevanceFail} | ${value.strengthPass} | ${value.strengthWeak} | ${value.reliabilityFail} | ${value.emptyResults} | ${value.avgLatencyMs} ms |`);
  }
  lines.push('');
  lines.push('## Provider status totals');
  lines.push('');
  lines.push('| Status | Count |');
  lines.push('|---|---:|');
  for (const [status, count] of Object.entries(summary.providerStatusTotals).sort((a, b) => b[1] - a[1])) {
    lines.push(`| ${status} | ${count} |`);
  }
  lines.push('');
  lines.push('## Top failure patterns');
  lines.push('');
  lines.push('| Pattern | Queries | % | Example |');
  lines.push('|---|---:|---:|---|');
  for (const pattern of failurePatterns.slice(0, 15)) {
    const example = pattern.examples[0];
    const exampleText = example
      ? `\`${example.id}\` ${example.query.slice(0, 52)} → ${example.topResults.slice(0, 2).join('; ') || '(no results)'}`
      : '';
    lines.push(`| ${pattern.pattern} | ${pattern.count} | ${pattern.percent}% | ${exampleText.replace(/\|/g, '/')} |`);
  }
  lines.push('');
  lines.push('## Concrete failure examples');
  lines.push('');
  const seen = new Set();
  for (const pattern of failurePatterns) {
    for (const example of pattern.examples) {
      if (seen.has(example.id)) continue;
      seen.add(example.id);
      const record = records.find((item) => item.id === example.id);
      lines.push(`### \`${example.id}\` — ${example.query || '(empty query)'}`);
      lines.push('');
      lines.push(`- Pattern: **${pattern.pattern}**`);
      lines.push(`- Mode/filters: \`${record.mode}\` / \`${JSON.stringify(record.filters)}\``);
      lines.push(`- Latency: ${record.latencyMs} ms; HTTP ${record.httpStatus}; provider: \`${record.evaluation.response.aiProviderUsed}\``);
      lines.push(`- Relevance: **${record.evaluation.relevance.grade}** — ${record.evaluation.relevance.reason}`);
      lines.push(`- Strength: **${record.evaluation.strength.grade}** (score ${record.evaluation.strength.score})`);
      lines.push(`- Top results: ${example.topResults.length ? example.topResults.join('; ') : '(none)'}`);
      if (record.evaluation.response.fallbackReason) {
        lines.push(`- Fallback reason: ${record.evaluation.response.fallbackReason}`);
      }
      lines.push(`- Editorial note: ${String(record.evaluation.response.editorialNote || '').slice(0, 420) || '(none)'}`);
      lines.push('');
      if (seen.size >= 12) break;
    }
    if (seen.size >= 12) break;
  }
  lines.push('## Highest-impact fixes');
  lines.push('');
  lines.push('1. **Parse and enforce query constraints as hard filters.** Decade/era, runtime, media type, language, country, actor, and director constraints should be extracted and applied before ranking. The current app only partially interprets these, so many top results violate explicit user constraints.');
  lines.push('2. **Make Similar-To references robust to modifiers and aliases.** Queries such as “Inception but easier to follow” currently resolve the whole phrase instead of the title. Strip modifier clauses and resolve canonical aliases before similarity search.');
  lines.push('3. **Use NIM as a bounded re-ranker, not a single point of failure.** Keep the deterministic evidence score as the floor, validate/repair JSON, retry malformed completions, and surface when NIM analysis or ranking failed.');
  lines.push('4. **Reduce provider fan-out and add retries/caching for fragile free catalogs.** Jikan and some keyless web providers frequently time out or return 401/429; cache successful empty responses and add bounded retries with provider-specific backoff.');
  lines.push('5. **Tighten explanation quality checks.** Reasons should quote the exact synopsis/genre evidence that matched the user’s constraint, not only generic dimension labels; duplicate rationales across different titles should be treated as a quality failure.');
  lines.push('6. **Handle contradictory requests explicitly.** When constraints cannot be satisfied, return a clear “no verified match” explanation and the conflicting constraints instead of silently broadening the search or returning unrelated titles.');
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const startedAt = new Date().toISOString();
  console.log(`Reelmark evaluation starting against ${BASE_URL}`);
  console.log(`${QUERIES.length} queries, concurrency ${CONCURRENCY}, batch size ${BATCH_SIZE}`);

  const health = await fetchJson(`${BASE_URL}/api/health`, {}, 15000);
  if (!health.ok) {
    throw new Error(`Server is not healthy at ${BASE_URL}: HTTP ${health.status} ${health.error || health.text || ''}`);
  }

  const firstCredential = await initWorkspace();
  const meta = {
    baseUrl: BASE_URL,
    startedAt,
    finishedAt: null,
    queryCount: QUERIES.length,
    concurrency: CONCURRENCY,
    batchSize: BATCH_SIZE,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    slowThresholdMs: RELIABILITY_LATENCY_MS,
    nimConfigured: firstCredential.nimConfigured,
    nimModel: firstCredential.nimModel,
    optionalSources: firstCredential.optionalSources,
  };

  const records = [];
  for (let start = 0; start < QUERIES.length; start += BATCH_SIZE) {
    const batch = QUERIES.slice(start, start + BATCH_SIZE);
    const batchNumber = Math.floor(start / BATCH_SIZE) + 1;
    const {records: batchRecords} = await runBatch(batch, batchNumber);
    records.push(...batchRecords);
    const partial = aggregate(records, {...meta, partial: true, finishedAt: new Date().toISOString()});
    await writeFile(OUTPUT_FILE, JSON.stringify({...partial, records}, null, 2));
    console.log(`[batch ${batchNumber}] saved ${records.length}/${QUERIES.length} records`);
  }

  meta.finishedAt = new Date().toISOString();
  const payload = aggregate(records, meta);
  payload.records = records;
  await writeFile(OUTPUT_FILE, JSON.stringify(payload, null, 2));
  await writeFile(REPORT_FILE, renderReport(payload));
  console.log(`\nSaved ${OUTPUT_FILE} and ${REPORT_FILE}`);
  console.log(JSON.stringify(payload.summary, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyCandidateKind,
  isCleanWebSearchLead,
  isCrediblyVerifiedBySources,
  validateWatchableCandidate,
} from '../src/worker/sources/candidateValidator.ts';
import type {RawCandidate} from '../src/worker/sources/types.ts';

function makeCandidate(partial: Partial<RawCandidate> & {title: string}): RawCandidate {
  return {
    normalizedKey: partial.title.toLowerCase(),
    title: partial.title,
    categoryHint: partial.categoryHint ?? 'movies',
    year: partial.year ?? 2020,
    runtimeMinutes: partial.runtimeMinutes ?? null,
    country: partial.country ?? 'United States',
    language: partial.language ?? 'English',
    creators: partial.creators ?? null,
    format: partial.format ?? 'live_action',
    genres: partial.genres ?? ['Drama'],
    moods: partial.moods ?? [],
    themes: partial.themes ?? [],
    popularityHint: 'cult_indie',
    description: partial.description ?? 'A dramatic feature film following an investigator in a coastal town.',
    sources: partial.sources ?? [
      {source: 'Wikipedia', url: `https://en.wikipedia.org/wiki/${encodeURIComponent(partial.title.replace(/\s+/g, '_'))}`, title: partial.title, verified: true},
    ],
  };
}

test('Validation rejects social posts, listicles, Amazon/ISBN, Fandom, trade news, video games, and piracy rips from full-1200', () => {
  const rejectedCases: Array<{label: string; candidate: RawCandidate; category?: string}> = [
    {
      label: 'Instagram promotional caption post',
      candidate: makeCandidate({
        title: '“Boxtown” the Animated Series 🔪🔎🕵️‍♂️ on Instagram: "Detective Tim Standing ✨ planning his next scam"',
        categoryHint: 'animated_series',
        description: '[Image: Photo by “Boxtown” the Animated Series on Instagram]',
        sources: [{source: 'Web Search', url: 'https://www.instagram.com/p/C12345/', verified: false}],
      }),
      category: 'animated_series',
    },
    {
      label: 'Facebook announcement post',
      candidate: makeCandidate({
        title: 'NFDC India on Facebook: "NFDC-backed and critically acclaimed, Raghu Romeo is a quintessential gem"',
        sources: [{source: 'Web Search', url: 'https://www.facebook.com/nfdc/posts/123', verified: false}],
      }),
    },
    {
      label: 'Lemon8 social post',
      candidate: makeCandidate({
        title: 'Must watch cozy fall movies on Lemon8',
        sources: [{source: 'Web Search', url: 'https://www.lemon8-app.com/user/123', verified: false}],
      }),
    },
    {
      label: 'Amazon store / ISBN page',
      candidate: makeCandidate({
        title: 'Chronicles of Solitude Paperback ISBN 978-0-14-312774-1',
        description: 'Paperback book edition ISBN 978-0-14-312774-1 available on Amazon.',
        sources: [{source: 'Web Search', url: 'https://www.amazon.com/dp/0143127748', verified: false}],
      }),
    },
    {
      label: 'Fandom wiki listing',
      candidate: makeCandidate({
        title: 'Character List | Dark Wiki | Fandom',
        sources: [{source: 'Web Search', url: 'https://dark-netflix.fandom.com/wiki/Characters', verified: false}],
      }),
    },
    {
      label: 'Trade press release / distribution news',
      candidate: makeCandidate({
        title: 'Anuvu Brings Critically Acclaimed Indie Film “Everything Everywhere All at Once” Onboard with Exclusive Worldwide Rights :: Anuvu',
        categoryHint: 'independent_films',
        description: 'Los Angeles, CA – May 18, 2022 – Anuvu, the leading provider of in-flight entertainment...',
        sources: [{source: 'Web Search', url: 'https://www.anuvu.com/press/eeao', verified: false}],
      }),
    },
    {
      label: 'Trade news article headline',
      candidate: makeCandidate({
        title: 'Less is more: 9 TV shows that managed to engage their fans with their less than 30-minute episodes - NewsBreak',
        categoryHint: 'television_series',
        description: 'Countdown listicle about short sitcoms.',
        sources: [{source: 'Web Search', url: 'https://www.newsbreak.com/lists/short-comedies', verified: false}],
      }),
      category: 'television_series',
    },
    {
      label: 'Digit-heavy 1980s cartoon countdown listicle',
      candidate: makeCandidate({
        title: '20 Rare 1980s Sci-Fi Action Cartoons Nobody Talks About',
        categoryHint: 'cartoons',
        description: 'Here are 20 forgotten animated series from the 1980s.',
        sources: [{source: 'Web Search', url: 'https://www.cbr.com/rare-1980s-cartoons/', verified: false}],
      }),
      category: 'cartoons',
    },
    {
      label: 'Podcast episode countdown listicle',
      candidate: makeCandidate({
        title: 'Episode #72 : 5 of the Forgotten, Obscure, and Short-Lived Cartoons',
        categoryHint: 'cartoons',
        description: 'Thank you for tuning in! Today we cover 5 obscure cartoon series.',
        sources: [{source: 'Web Search', url: 'https://podcast.example.com/ep72', verified: false}],
      }),
      category: 'cartoons',
    },
    {
      label: 'Video game guide/walkthrough',
      candidate: makeCandidate({
        title: "Joy Beneath Weeping Palms Assassin's Creed Mirage Enigma Puzzle",
        categoryHint: 'youtube_videos',
        description: "Walkthrough guide for completing the Assassin's Creed Mirage Enigma Puzzle quest.",
        sources: [{source: 'Web Search', url: 'https://example.com/ac-mirage-enigma-guide', verified: false}],
      }),
    },
    {
      label: 'Piracy / Blu-ray double feature rip',
      candidate: makeCandidate({
        title: 'Dead Space Double Feature – Downfall (2008) & Aftermath (2011) – 1080p BluRay',
        categoryHint: 'movies',
        description: '1080p BluRay x264 release bundle.',
        sources: [{source: 'Web Search', url: 'https://example.com/dead-space-bluray', verified: false}],
      }),
    },
    {
      label: 'Stream spam title',
      candidate: makeCandidate({
        title: 'Watch Havoc (2025) Full Action Movie',
        categoryHint: 'movies',
        description: 'Watch Havoc full movie online free HD.',
        sources: [{source: 'Web Search', url: 'https://example.com/watch-havoc-full', verified: false}],
      }),
    },
    {
      label: 'Fansub / VHS rip archival noise',
      candidate: makeCandidate({
        title: 'DOMINION 1995 VHS RIP FANSUB',
        categoryHint: 'anime',
        description: 'Direct VHS rip upload with English fansub.',
        sources: [{source: 'Internet Archive', url: 'https://archive.org/details/dominion-vhs-rip', verified: true}],
      }),
      category: 'anime',
    },
  ];

  for (const tc of rejectedCases) {
    const res = validateWatchableCandidate(tc.candidate, {requestedCategory: tc.category || 'everything'});
    assert.equal(res.valid, false, `Expected "${tc.label}" to be rejected, but got valid=true (kind=${classifyCandidateKind(tc.candidate)})`);
  }

  // Also test raw web-search lead filter directly
  assert.equal(
    isCleanWebSearchLead({
      title: '20 Rare 1980s Sci-Fi Action Cartoons Nobody Talks About',
      url: 'https://example.com/list',
      snippet: 'Countdown of classic shows.',
    }),
    false,
  );
  assert.equal(
    isCleanWebSearchLead({
      title: 'The Prisoner (TV series)',
      url: 'https://en.wikipedia.org/wiki/The_Prisoner',
      snippet: 'British surreal spy-fi television series created by Patrick McGoohan.',
    }),
    true,
  );
});

test('Validation protects real digit titles, creator categories, and legitimate web discovery leads', () => {
  const realDigitTitles = [
    {
      title: '1917',
      description: '1917 is a 2019 British war film directed and produced by Sam Mendes following two British soldiers.',
      year: 2019,
    },
    {
      title: '12 Angry Men',
      description: '12 Angry Men is a 1957 American legal drama film directed by Sidney Lumet about a jury deliberation.',
      year: 1957,
    },
    {
      title: '2001: A Space Odyssey',
      description: '2001: A Space Odyssey is a 1968 epic science fiction film directed by Stanley Kubrick.',
      year: 1968,
    },
  ];

  for (const entry of realDigitTitles) {
    const candidate = makeCandidate({
      title: entry.title,
      year: entry.year,
      categoryHint: 'movies',
      description: entry.description,
    });
    const res = validateWatchableCandidate(candidate, {requestedCategory: 'movies'});
    assert.equal(res.valid, true, `Protected real title "${entry.title}" was rejected: ${res.reason}`);
  }

  // Creator categories (youtube_videos, web_series, educational_videos)
  const ytDoc = makeCandidate({
    title: 'UK Computing History – Part 3: Retro Collective',
    categoryHint: 'youtube_videos',
    year: 2023,
    description: 'CHAPTERS: 00:00 Introduction exploring retro British microcomputers at the Retro Collective museum.',
    sources: [{source: 'YouTube', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'UK Computing History – Part 3: Retro Collective', verified: true}],
  });
  assert.equal(validateWatchableCandidate(ytDoc, {requestedCategory: 'youtube_videos'}).valid, true);

  const webSeries = makeCandidate({
    title: 'High Maintenance',
    categoryHint: 'web_series',
    year: 2012,
    description: 'An anthology comedy web series following a cannabis courier in Brooklyn.',
    sources: [{source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/High_Maintenance', title: 'High Maintenance', verified: true}],
  });
  assert.equal(validateWatchableCandidate(webSeries, {requestedCategory: 'web_series'}).valid, true);

  // Legitimate discovery lead from web search: allowed through validation, but NOT credibly catalog verified
  const discoveryLead = makeCandidate({
    title: 'Primer',
    categoryHint: 'independent_films',
    year: 2004,
    description: 'Two engineers accidentally build a time machine in their garage in this 2004 indie science fiction drama film.',
    sources: [{source: 'Web Search', url: 'https://letterboxd.com/film/primer/', title: 'Primer (2004)', verified: false}],
  });
  const leadValidation = validateWatchableCandidate(discoveryLead, {requestedCategory: 'independent_films'});
  assert.equal(leadValidation.valid, true, 'Legitimate indie web lead must be preserved');
  assert.equal(
    isCrediblyVerifiedBySources(discoveryLead.title, leadValidation.classifiedCategory, discoveryLead.sources),
    false,
    'Unverified web discovery lead must never claim catalogVerified/verifiedBySources=true',
  );
});

test('isCrediblyVerifiedBySources rejects bare URL-only claims and mismatched catalog entities', () => {
  // Bare URL without matching title or credible catalog source
  assert.equal(
    isCrediblyVerifiedBySources('Arrival', 'movies', [
      {source: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Completely_Different_Article', title: 'Completely Different Article', verified: true},
    ]),
    false,
  );
  // Category contradiction: TVMaze page alone does NOT verify category='movies'
  assert.equal(
    isCrediblyVerifiedBySources('Bosch', 'movies', [
      {source: 'TVMaze', url: 'https://www.tvmaze.com/shows/123/bosch', title: 'Bosch', verified: true},
    ]),
    false,
  );
  // Matching Wikipedia/TVMaze catalog entry verifies properly
  assert.equal(
    isCrediblyVerifiedBySources('Bosch', 'television_series', [
      {source: 'TVMaze', url: 'https://www.tvmaze.com/shows/123/bosch', title: 'Bosch', verified: true},
    ]),
    true,
  );
});

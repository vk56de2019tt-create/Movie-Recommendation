import {normalizeTitleForMatch} from '../../shared/textNormalization';
import type {SourceLink, SourceProviderStatus} from '../../shared/types';

export interface RawCandidate {
  normalizedKey: string;
  title: string;
  categoryHint: string;
  year?: number | null;
  runtimeMinutes?: number | null;
  country?: string | null;
  language?: string | null;
  creators?: string | null;
  format?: 'animation' | 'live_action' | 'hybrid' | 'unknown';
  genres: string[];
  moods: string[];
  themes: string[];
  description: string;
  posterUrl?: string | null;
  popularityHint?: 'mainstream' | 'cult_indie' | 'obscure_deep_cut' | 'unknown';
  sources: SourceLink[];
}

export interface SourceSearchBatch {
  candidates: RawCandidate[];
  statuses: SourceProviderStatus[];
}

export function sanitizeHttpUrl(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function stripHtml(input: string | undefined | null): string {
  if (!input) {
    return '';
  }
  return input
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+-\s+/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeTitleKey(title: string, year?: number | null): string {
  const clean = normalizeTitleForMatch(title);
  return year && year > 1880 ? `${clean}::${year}` : clean;
}

export function extractYearFromText(text: string | undefined | null): number | null {
  if (!text) {
    return null;
  }
  const match = text.match(/\b(19[0-9]{2}|20[0-2][0-9])\b/);
  if (!match) {
    return null;
  }
  const yr = parseInt(match[1], 10);
  return yr >= 1900 && yr <= 2030 ? yr : null;
}

export function mergeRawCandidates(list: RawCandidate[]): RawCandidate[] {
  const map = new Map<string, RawCandidate>();
  for (const item of list) {
    const baseKey = normalizeTitleKey(item.title, null);
    // Merge with existing matching title+year or title-only if year missing
    let existing = map.get(item.normalizedKey) || map.get(baseKey);
    if (!existing && item.year) {
      for (const [k, v] of map.entries()) {
        if (k === baseKey || (v.year == null && normalizeTitleKey(v.title, null) === baseKey)) {
          existing = v;
          break;
        }
      }
    }
    if (!existing) {
      map.set(item.normalizedKey, {
        ...item,
        genres: [...new Set(item.genres)],
        moods: [...new Set(item.moods)],
        themes: [...new Set(item.themes)],
        sources: [...item.sources],
      });
      continue;
    }

    if (!existing.year && item.year) {
      existing.year = item.year;
    }
    if (!existing.runtimeMinutes && item.runtimeMinutes) {
      existing.runtimeMinutes = item.runtimeMinutes;
    }
    if (!existing.country && item.country) {
      existing.country = item.country;
    }
    if (!existing.language && item.language) {
      existing.language = item.language;
    }
    if (!existing.creators && item.creators) {
      existing.creators = item.creators;
    }
    if (existing.format === 'unknown' && item.format && item.format !== 'unknown') {
      existing.format = item.format;
    }
    if (!existing.posterUrl && item.posterUrl) {
      existing.posterUrl = item.posterUrl;
    }
    if (item.description && item.description.length > existing.description.length) {
      existing.description = item.description;
    }
    if (existing.categoryHint === 'everything' && item.categoryHint !== 'everything') {
      existing.categoryHint = item.categoryHint;
    }
    existing.genres = [...new Set([...existing.genres, ...item.genres])];
    existing.moods = [...new Set([...existing.moods, ...item.moods])];
    existing.themes = [...new Set([...existing.themes, ...item.themes])];
    for (const src of item.sources) {
      if (!existing.sources.some((s) => s.url === src.url)) {
        existing.sources.push(src);
      }
    }
  }
  return Array.from(map.values());
}

/**
 * Interleaves candidate lists round-robin across independent providers so no single
 * catalog dominates early ranking slices, merges duplicates via `mergeRawCandidates`,
 * and gently promotes multi-source corroborated candidates while preserving diversity.
 */
export function interleaveCandidatesBySource(groups: RawCandidate[][]): RawCandidate[] {
  const nonEmpty = groups.filter((group) => group.length > 0);
  if (nonEmpty.length === 0) {
    return [];
  }
  const interleaved: RawCandidate[] = [];
  const maxLen = Math.max(...nonEmpty.map((g) => g.length));
  for (let i = 0; i < maxLen; i += 1) {
    for (const group of nonEmpty) {
      if (i < group.length) {
        interleaved.push(group[i]);
      }
    }
  }
  const merged = mergeRawCandidates(interleaved);
  // Stable promotion: corroborated multi-source candidates surface ahead of single-source
  // records, while relative round-robin source diversity order is preserved within tiers.
  return merged
    .map((candidate, index) => ({candidate, index, sourceCount: candidate.sources.length}))
    .sort((a, b) => {
      const aTier = a.sourceCount >= 2 ? 0 : 1;
      const bTier = b.sourceCount >= 2 ? 0 : 1;
      if (aTier !== bTier) return aTier - bTier;
      return a.index - b.index;
    })
    .map((entry) => entry.candidate);
}

import type { RtkQueryEntry } from './rtk';
import {
  isRichCompositeText,
  isStrongMatchQuality,
  relatedFieldsCoverageRatio,
  type RelatedFieldHit,
} from './text-match';

/** Large vocabulary / region list caches (departures, codes, …) — not row-level API data. */
export const isDictionaryLikeApiData = (data: unknown): boolean => {
  if (data == null || typeof data !== 'object') {
    return false;
  }

  const scoreArray = (items: unknown[]): boolean => {
    if (items.length < 25) {
      return false;
    }
    let shortStrings = 0;
    let smallObjects = 0;
    for (const item of items.slice(0, 48)) {
      if (typeof item === 'string' && item.length > 0 && item.length <= 28) {
        shortStrings += 1;
      }
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const keys = Object.keys(item as object);
        if (keys.length <= 8) {
          smallObjects += 1;
        }
      }
    }
    return shortStrings >= 18 || (smallObjects >= 22 && items.length >= 30);
  };

  const walk = (value: unknown, depth: number): boolean => {
    if (depth > 3 || value == null) {
      return false;
    }
    if (Array.isArray(value)) {
      return scoreArray(value);
    }
    if (typeof value === 'object') {
      for (const child of Object.values(value as Record<string, unknown>)) {
        if (walk(child, depth + 1)) {
          return true;
        }
      }
    }
    return false;
  };

  return walk(data, 0);
};

/** Reject global dictionary caches claiming long composed UI strings via weak overlap. */
export const isWeakDictionaryDomMatch = (
  entry: RtkQueryEntry,
  needle: string,
  score: number,
  quality?: string,
  relatedFields?: RelatedFieldHit[],
): boolean => {
  if (!isDictionaryLikeApiData(entry.data)) {
    return false;
  }
  if (score >= 1000 && quality === 'exact') {
    return false;
  }
  if (isStrongMatchQuality(quality as never) && score >= 900) {
    const coverage = relatedFieldsCoverageRatio(needle, relatedFields);
    if (coverage >= 0.35) {
      return false;
    }
  }
  if (isRichCompositeText(needle) || needle.length >= 36) {
    return score < 900 || quality === 'token-overlap';
  }
  return score < 500;
};

export const rankApiCacheEntry = (
  entry: RtkQueryEntry,
  score: number,
  quality?: string,
  relatedFields?: RelatedFieldHit[],
  needle?: string,
): number => {
  let rank = score;
  const unnamedMutation = /^mutation[_#]?\d+$/i.test(entry.endpointName);
  const hookLike =
    /^use[A-Z]/.test(entry.endpointName) || /\.use[A-Z]/.test(entry.endpointName);
  const telemetryLike = /\/g\/collect/i.test(entry.endpointName) || /\/j\/collect/i.test(entry.endpointName);
  if (entry.reducerPath === 'tanstack-mutation' && !unnamedMutation && !hookLike && !telemetryLike) {
    rank += 80;
  } else if (entry.reducerPath === 'tanstack') {
    rank += 40;
  } else if (entry.reducerPath === 'http-fetch') {
    // Real wire responses — strong when text/DTO matches, else slightly below RTK store
    rank += 25;
  } else if (unnamedMutation || hookLike || telemetryLike) {
    // Prefer named RTK/TQ caches over anonymous mutation_N / hook / telemetry labels
    rank -= 120;
  }
  if (isDictionaryLikeApiData(entry.data)) {
    rank -= 220;
  }
  if (isStrongMatchQuality(quality as never)) {
    rank += 60;
  }
  if (quality === 'token-overlap') {
    rank -= 80;
  }

  // Prefer APIs whose several leaves cover a composed card string (vs one shared price field)
  if (needle && needle.trim().length >= 2) {
    const relatedCount = relatedFields?.length ?? 0;
    const coverage = relatedFieldsCoverageRatio(needle, relatedFields);
    rank += Math.round(coverage * 650);
    rank += Math.min(relatedCount, 8) * 40;
    if (
    (isRichCompositeText(needle) || needle.length >= 40) &&
    relatedCount < 2 &&
    quality !== 'multi-field' &&
    quality !== 'coverage'
  ) {
    rank -= 180;
  }
  }

  return rank;
};

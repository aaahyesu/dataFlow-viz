/** Shared DOM text ↔ data value scoring (dates, joins, token lists). */

import { matchesLayoutFieldOption } from './matching-config';

export const normalizeText = (value: string): string => value.replace(/\s+/g, ' ').trim();

export const toDateDigits = (value: string): string | null => {
  const digits = value.replace(/\D/g, '');
  if (digits.length === 8) {
    return digits;
  }
  if (digits.length === 14) {
    return digits.slice(0, 8);
  }
  return null;
};

export const extractDateTokens = (text: string): string[] => {
  const tokens = new Set<string>();
  const dotted = text.match(/\d{4}[.\-/]\d{1,2}[.\-/]\d{1,2}/g) ?? [];
  for (const item of dotted) {
    const digits = toDateDigits(item);
    if (digits) {
      tokens.add(digits);
    }
  }
  const compact: string[] = text.match(/\b20\d{6}\b/g) ?? [];
  for (const item of compact) {
    tokens.add(item);
  }
  return Array.from(tokens);
};

export const extractNumberTokens = (text: string): number[] => {
  const tokens: number[] = [];
  const nightDay = text.match(/(\d+)\s*박|\b(\d+)\s*일\b/g) ?? [];
  for (const item of nightDay) {
    const num = Number(item.replace(/\D/g, ''));
    if (Number.isFinite(num)) {
      tokens.push(num);
    }
  }
  return tokens;
};

export const extractPriceTokens = (text: string): number[] => {
  const tokens: number[] = [];
  const prices = text.match(/\d{1,3}(?:,\d{3})+/g) ?? [];
  for (const item of prices) {
    const num = Number(item.replace(/,/g, ''));
    if (Number.isFinite(num) && num >= 1000) {
      tokens.push(num);
    }
  }
  return tokens;
};

/** Split UI list text: "A, B, C" / "A / B" / "#a #b #c" */
export const extractHashTokens = (text: string): string[] => {
  const normalized = normalizeText(text);
  const tags = normalized.match(/#[^\s#]+/g) ?? [];
  return tags.map((item) => item.trim()).filter((item) => item.length >= 2);
};

export const extractListTokens = (text: string): string[] => {
  const normalized = normalizeText(text);
  const hashTokens = extractHashTokens(normalized);
  if (hashTokens.length >= 2) {
    return hashTokens;
  }
  if (
    !normalized.includes(',') &&
    !normalized.includes('/') &&
    !normalized.includes('·') &&
    !normalized.includes('|')
  ) {
    return [];
  }
  return normalized
    .split(/[,/·|]/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2);
};

/**
 * Prefer `|` row segments when present (e.g. "CityA · row|guide…|seats…").
 * Falls back to list tokens.
 */
export const extractUiSegments = (text: string): string[] => {
  const normalized = normalizeText(text);
  if (normalized.includes('|')) {
    return normalized
      .split('|')
      .map((item) => item.trim())
      .filter((item) => item.length >= 1);
  }
  return extractListTokens(normalized);
};

/**
 * True when a leaf string contributes to composed UI text.
 * Short values (e.g. city "Seoul", carrier code) count when they appear
 * as a whole segment or as a substring inside a longer segment
 * (length ≥ 2).
 *
 * @example segment "CarrierXCityA row" contains "CityA" / "CarrierX"
 * inside a `|` / list segment — not only when they head the segment.
 */
export const stringContributesToNeedle = (value: string, needle: string): boolean => {
  const asString = normalizeText(value);
  const needleNorm = normalizeText(needle);
  if (!asString || !needleNorm || !needleNorm.includes(asString)) {
    return false;
  }

  const segments = extractUiSegments(needleNorm);
  if (segments.length >= 2) {
    for (const segment of segments) {
      if (
        segment === asString ||
        segment.startsWith(`${asString} `) ||
        segment.startsWith(asString)
      ) {
        return true;
      }
      // "CarrierXCityA row" contains "CityA" / "CarrierX" (length ≥ 2)
      if (asString.length >= 2 && segment.includes(asString)) {
        return true;
      }
    }
    return false;
  }

  // Non-segmented: skip tiny fragments that barely cover a huge needle
  if (asString.length < 4 && asString.length * 4 < needleNorm.length) {
    return false;
  }
  return asString.length >= 2;
};

export const scoreLiteralMatch = (literal: string, needle: string): number => {
  const left = normalizeText(literal);
  const right = normalizeText(needle);
  if (!left || !right) {
    return 0;
  }
  if (left === right) {
    return 1000 + left.length;
  }
  if (left.includes(right)) {
    return 500 + right.length;
  }

  const isRichNeedle = isRichCompositeText(right);

  // Short tokens OK when needle looks like a joined list (cities), NOT rich itineraries
  const minIncludeLen = extractListTokens(right).length >= 2 && !isRichNeedle ? 2 : 6;
  if (right.includes(left) && left.length >= minIncludeLen) {
    // Prevent tiny field values from claiming a huge composed UI string
    if (isRichNeedle && left.length * 3 < right.length) {
      // Substantial titles / names still count (couponName, product title, …)
      if (left.length >= 10) {
        return 220 + Math.min(left.length, 80);
      }
      return 60 + left.length;
    }
    // Short number inside a multi-number composed string → weak alone
    // (lets sibling multi-field matching win; not domain-specific)
    if (/^\d+$/.test(left) && left.length <= 4 && right.length > left.length * 6) {
      const numberTokenCount = (right.match(/(?<!\d)\d+(?!\d)/g) ?? []).length;
      if (numberTokenCount >= 2) {
        return 75 + left.length;
      }
    }
    return 300 + left.length;
  }

  const leftDate = toDateDigits(left);
  const rightDates = extractDateTokens(right);
  if (leftDate && rightDates.includes(leftDate)) {
    // Date-only hit inside a long itinerary row is a weak signal
    if (isRichNeedle || rightDates.length >= 2 || right.length > 36) {
      return 70;
    }
    return 450;
  }

  if (/^\d+$/.test(left)) {
    const num = Number(left);
    if (extractNumberTokens(right).includes(num)) {
      return isRichNeedle ? 50 : 280;
    }
    if (extractPriceTokens(right).includes(num)) {
      return 320;
    }
  }

  const minLen = Math.min(left.length, right.length, 24);
  if (minLen < 10) {
    return 0;
  }
  const leftHead = left.slice(0, minLen);
  const rightHead = right.slice(0, minLen);
  if (leftHead === rightHead) {
    return 200 + minLen;
  }
  if (left.includes(rightHead) || right.includes(leftHead)) {
    return 120 + minLen;
  }
  return 0;
};

/** 출발/도착 항공여정·상품 카드처럼 여러 필드가 합쳐진 UI 텍스트 */
export const isRichCompositeText = (text: string): boolean => {
  const value = normalizeText(text);
  if (value.length < 28) {
    return false;
  }
  const dateCount = extractDateTokens(value).length;
  const hasFlightCode = /[A-Z]{2}\d{2,4}/.test(value);
  const hasArrow = /→|->|⟶/.test(value);
  const hasLegLabel = /출발\s*:|도착\s*:/.test(value);
  const hasTime = /\b\d{1,2}:\d{2}\b/.test(value);
  const hashCount = extractHashTokens(value).length;
  if (value.length >= 40 && hashCount >= 1) {
    return true;
  }
  if (value.length >= 50 && /\[[^\]]{2,}\]/.test(value)) {
    return true;
  }
  if (value.length >= 35 && /여행|투어|패키지|\d+\s*일/.test(value)) {
    return true;
  }
  return (
    (hasLegLabel && (hasArrow || hasTime)) ||
    (hasArrow && dateCount >= 2) ||
    (hasFlightCode && dateCount >= 1 && value.length > 40) ||
    (dateCount >= 3 && value.length > 50)
  );
};

/**
 * Generic layout vocabulary: a path segment that starts with one of these words
 * (`nav`, `navItems`, `headerMenu`, `footer`, `layout.…`, `siteConfig`, …).
 * Host-specific names go through `matching.layoutFieldPatterns` instead.
 */
const GENERIC_LAYOUT_SEGMENT =
  /(^|\.)(?:[nN]av(?:igation|[bB]ar)?|[mM]enus?|[hH]eader|[fF]ooter|[bB]readcrumbs?|[lL]ayout|[sS]ite(?:Config|Settings))(?=$|[.[A-Z])/;
const GENERIC_LAYOUT_CATEGORY = /(?:[nN]av|[hH]eader|[mM]enu)\w*Categor(?:y|ies)/;

/** Nav / site-config layout fields — reject as owners of rich product copy */
export const isSiteConfigFieldPath = (path: string): boolean =>
  GENERIC_LAYOUT_SEGMENT.test(path) ||
  GENERIC_LAYOUT_CATEGORY.test(path) ||
  matchesLayoutFieldOption(path);

/**
 * Fraction of needle length covered by related field string values.
 * Tiny layout IDs (siteId=2) must not claim a long product marketing string.
 */
export const relatedFieldsCoverageRatio = (
  needle: string,
  relatedFields?: RelatedFieldHit[],
): number => {
  const needleNorm = normalizeText(needle);
  if (!needleNorm || !relatedFields?.length) {
    return 0;
  }
  let covered = 0;
  const seen = new Set<string>();
  for (const field of relatedFields) {
    if (field.value === undefined || field.value === null) {
      continue;
    }
    const raw = normalizeText(String(field.value));
    if (!raw || seen.has(raw)) {
      continue;
    }
    seen.add(raw);
    if (typeof field.value === 'number' || /^\d+$/.test(raw)) {
      const num = typeof field.value === 'number' ? field.value : Number(raw);
      // Formatted prices in the needle ("30,000") should count toward coverage
      if (Number.isFinite(num) && num >= 1000 && extractPriceTokens(needleNorm).includes(num)) {
        covered += Math.min(String(num).length + 2, 8);
        continue;
      }
      // Numbers contribute little to long marketing copy
      covered += Math.min(raw.length, 2);
      continue;
    }
    if (needleNorm.includes(raw)) {
      covered += raw.length;
    }
  }
  return covered / needleNorm.length;
};

/** Reject multi-field hits that barely cover a long composed UI string */
export const hasInsufficientMultiFieldCoverage = (
  needle: string,
  relatedFields: RelatedFieldHit[] | undefined,
  minRatio = 0.35,
): boolean => {
  if (!relatedFields || relatedFields.length < 2) {
    return false;
  }
  const needleNorm = normalizeText(needle);
  if (needleNorm.length < 28 && !isRichCompositeText(needleNorm)) {
    return false;
  }
  const ratio = relatedFieldsCoverageRatio(needleNorm, relatedFields);
  // Card UIs: one long title + price numbers often cover ~25–40% of the blob
  const hasLongString = relatedFields.some(
    (field) => typeof field.value === 'string' && normalizeText(field.value).length >= 10,
  );
  const threshold = hasLongString ? Math.min(minRatio, 0.22) : minRatio;
  return ratio < threshold;
};

/** 상품/여정 UI 문자열이 레이아웃·사이트 설정 bag에 weak 매칭된 경우 */
export const isWeakSiteConfigDomMatch = (
  path: string,
  needle: string,
  score: number,
  relatedFields?: RelatedFieldHit[],
): boolean => {
  const paths = [
    path,
    ...(relatedFields?.map((field) => field.path) ?? []),
  ];
  const hasSiteConfig = paths.some((item) => isSiteConfigFieldPath(item));
  if (!hasSiteConfig) {
    return false;
  }
  // Site-config bags never own rich product / itinerary UI strings
  if (isRichCompositeText(needle) || needle.length >= 40) {
    return true;
  }
  if (score >= 1000) {
    return false;
  }
  return score < 500;
};

/**
 * Match string[] that UI rendered via .join(', ') / similar.
 * Host-agnostic: never let a huge vocabulary/dictionary array win via
 * loose token overlap against a short joined UI string (false API path).
 */
export type MatchQuality =
  | 'exact'
  | 'literal'
  | 'joined'
  | 'token-overlap'
  | 'multi-field'
  | 'coverage';

export type JoinedArrayMatch = {
  score: number;
  quality: MatchQuality;
};

export const scoreJoinedArray = (
  items: unknown[],
  needle: string,
): JoinedArrayMatch => {
  const strings = items
    .filter((item): item is string => typeof item === 'string')
    .map((item) => normalizeText(item))
    .filter(Boolean);
  if (strings.length === 0) {
    return { score: 0, quality: 'token-overlap' };
  }

  if (strings.length === 1) {
    const score = scoreLiteralMatch(strings[0]!, needle);
    return {
      score,
      quality: score >= 1000 ? 'exact' : score >= 300 ? 'literal' : 'token-overlap',
    };
  }

  const separators = [', ', ',', ' / ', '/', ' · ', '·', ' | ', '|', ' '];
  let best = 0;
  for (const sep of separators) {
    const joined = strings.join(sep);
    const score = scoreLiteralMatch(joined, needle);
    if (score > best) {
      best = score;
    }
  }
  // Hashtag rows often use space-separated "#a #b" — try that join explicitly
  if (extractHashTokens(needle).length >= 2) {
    const hashJoined = strings
      .map((item) => (item.startsWith('#') ? item : `#${item}`))
      .join(' ');
    const hashScore = scoreLiteralMatch(hashJoined, needle);
    if (hashScore > best) {
      best = hashScore;
    }
  }
  if (best >= 1000) {
    return { score: best + 80, quality: 'exact' };
  }
  if (best >= 300) {
    return { score: best + 80, quality: 'joined' };
  }

  const tokens = extractListTokens(needle);
  if (tokens.length < 2) {
    return { score: best > 0 ? best : 0, quality: best >= 300 ? 'joined' : 'token-overlap' };
  }

  // Huge arrays (search dict / similarWords / tag index): token overlap is not provenance
  const hugeArray = strings.length > Math.max(tokens.length * 8, 48);
  if (hugeArray) {
    return { score: 0, quality: 'token-overlap' };
  }

  const normalizeToken = (value: string) =>
    normalizeText(value).replace(/^#/, '').toLowerCase();

  let hits = 0;
  let exactHits = 0;
  const avgLen = itemLengthHint(strings);
  for (const token of tokens) {
    const tokenNorm = normalizeToken(token);
    if (!tokenNorm) {
      continue;
    }
    let matchedExact = false;
    let matchedLoose = false;
    for (const item of strings) {
      const itemNorm = normalizeToken(item);
      if (itemNorm === tokenNorm || item === token) {
        matchedExact = true;
        break;
      }
      if (
        itemLikelyListMember(avgLen, token) &&
        (item.includes(token) || token.includes(item))
      ) {
        matchedLoose = true;
      }
    }
    if (matchedExact) {
      exactHits += 1;
      hits += 1;
    } else if (matchedLoose) {
      hits += 1;
    }
  }
  const ratio = hits / tokens.length;
  // Prefer near-complete coverage; reject sparse overlap into large lists
  if (exactHits >= 2 && exactHits / tokens.length >= 0.75 && strings.length <= tokens.length * 4) {
    return {
      score: 420 + exactHits * 30 + Math.round(ratio * 40),
      quality: 'joined',
    };
  }
  if (hits >= 2 && ratio >= 0.5 && strings.length <= tokens.length * 3) {
    return {
      score: 280 + hits * 20 + Math.round(ratio * 30),
      quality: 'token-overlap',
    };
  }

  return { score: best > 0 ? best : 0, quality: 'token-overlap' };
};

const itemLengthHint = (strings: string[]): number => {
  if (strings.length === 0) {
    return 0;
  }
  return strings.reduce((sum, item) => sum + item.length, 0) / strings.length;
};

/** Avoid `#모나코`.includes(`모`) style noise when comparing list members */
const itemLikelyListMember = (avgItemLen: number, token: string): boolean => {
  const cleaned = token.replace(/^#/, '');
  if (cleaned.length < 2) {
    return false;
  }
  if (avgItemLen > 0 && cleaned.length * 3 < avgItemLen) {
    return false;
  }
  return true;
};

export type RelatedFieldHit = {
  path: string;
  score: number;
  /** leaf key name (generic — not domain labels) */
  role?: string;
  value?: string | number;
};

export type ScoredPath = {
  path: string;
  score: number;
  relatedPaths?: RelatedFieldHit[];
  quality?: MatchQuality;
};

export const isStrongMatchQuality = (quality?: MatchQuality): boolean =>
  quality === 'exact' ||
  quality === 'literal' ||
  quality === 'joined' ||
  quality === 'multi-field' ||
  quality === 'coverage';

/** Number appears as its own token in text (not as part of a larger number). */
const numberAppearsAsToken = (needle: string, value: number): boolean => {
  const token = String(value);
  if (!token) {
    return false;
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (new RegExp(`(?<!\\d)${escaped}(?!\\d)`).test(needle)) {
    return true;
  }
  // UI often shows 30000 as "30,000"
  if (value >= 1000 && extractPriceTokens(needle).includes(value)) {
    return true;
  }
  if (value >= 1000) {
    const withComma = value.toLocaleString('en-US');
    if (needle.includes(withComma)) {
      return true;
    }
  }
  return false;
};

const leafKeyName = (fullPath: string): string => {
  const parts = fullPath.split('.');
  return parts[parts.length - 1]?.replace(/\[\d+\]/g, '') ?? fullPath;
};

/**
 * Generic: collect sibling leaves under an object whose values appear in the
 * UI string. Used when one screen string is composed from multiple fields
 * (no domain-specific label parsing).
 */
export const collectSiblingFieldHits = (
  record: Record<string, unknown>,
  needle: string,
  path: string,
  nestDepth = 0,
): RelatedFieldHit[] => {
  const needleNorm = normalizeText(needle);
  const hits: RelatedFieldHit[] = [];

  for (const [key, child] of Object.entries(record)) {
    if (key === 'children' || typeof child === 'function') {
      continue;
    }
    if (isOpaqueRuntimeKey(key) || isOpaqueRuntimeValue(child)) {
      continue;
    }
    const fullPath = path ? `${path}.${key}` : key;

    if (typeof child === 'string' || typeof child === 'number' || typeof child === 'boolean') {
      const asString = normalizeText(String(child));
      if (!asString || /^(Y|N|true|false|null|undefined)$/i.test(asString)) {
        continue;
      }

      if (typeof child === 'number' || /^-?\d+(\.\d+)?$/.test(asString)) {
        const num = Number(asString);
        if (!Number.isFinite(num)) {
          continue;
        }
        // Skip pure year tokens inside date-heavy strings unless that's the whole needle
        if (
          num >= 1900 &&
          num <= 2100 &&
          extractDateTokens(needleNorm).length > 0 &&
          needleNorm.length > 20
        ) {
          continue;
        }
        if (numberAppearsAsToken(needleNorm, num)) {
          // Small ints are ambiguous (weekday=5, class=5, seat=5) — skip calendar/enum-ish keys
          const ambiguousSmall = num >= 0 && num <= 31;
          if (
            ambiguousSmall &&
            /weekday|weekDay|month|hour|minute|index|order|level|grade|priority|className|classType|statusCode$/i.test(
              key,
            )
          ) {
            continue;
          }
          let score = 220;
          if (/seat|booking|people|person|count|price|amount|qty|quantity|stock|min|max|total/i.test(key)) {
            score += 100;
          }
          if (/weekday|className|typeCode|flag|index$/i.test(key)) {
            score -= 120;
          }
          hits.push({
            path: fullPath,
            score,
            role: leafKeyName(fullPath),
            value: num,
          });
        }
        continue;
      }

      // String leaf contained in UI text (incl. short segment heads like city names)
      if (stringContributesToNeedle(asString, needleNorm)) {
        let score = 160 + Math.min(asString.length, 50);
        const segments = extractUiSegments(needleNorm);
        if (
          segments.length >= 2 &&
          segments.some(
            (segment) =>
              segment === asString ||
              segment.startsWith(`${asString} `) ||
              segment.startsWith(asString),
          )
        ) {
          score += 80;
        }
        hits.push({
          path: fullPath,
          score,
          role: leafKeyName(fullPath),
          value: asString,
        });
      }
      continue;
    }

    // string[] / number[] (e.g. regions: ["CityA"]) — items compose UI with join(' / ')
    if (Array.isArray(child)) {
      const allPrimitive = child.every(
        (item) =>
          item === null ||
          item === undefined ||
          typeof item === 'string' ||
          typeof item === 'number' ||
          typeof item === 'boolean',
      );
      if (allPrimitive) {
        for (let index = 0; index < Math.min(child.length, 24); index += 1) {
          const item = child[index];
          if (item === null || item === undefined) {
            continue;
          }
          const asString = normalizeText(String(item));
          if (!asString || /^(Y|N|true|false)$/i.test(asString)) {
            continue;
          }
          const itemPath = `${fullPath}[${index}]`;
          if (typeof item === 'number' || /^-?\d+(\.\d+)?$/.test(asString)) {
            const num = Number(asString);
            if (Number.isFinite(num) && numberAppearsAsToken(needleNorm, num)) {
              hits.push({
                path: itemPath,
                score: 200,
                role: leafKeyName(fullPath),
                value: num,
              });
            }
            continue;
          }
          if (stringContributesToNeedle(asString, needleNorm)) {
            let score = 180 + Math.min(asString.length, 50);
            const segments = extractUiSegments(needleNorm);
            if (
              segments.length >= 2 &&
              segments.some(
                (segment) =>
                  segment === asString ||
                  segment.startsWith(`${asString} `) ||
                  segment.startsWith(asString),
              )
            ) {
              score += 100;
            }
            hits.push({
              path: itemPath,
              score,
              role: leafKeyName(fullPath),
              value: asString,
            });
          }
        }
        continue;
      }

      // object[] (e.g. dates: [{ night, days }]) — peek items as sibling bags
      if (nestDepth < 2) {
        for (let index = 0; index < Math.min(child.length, 8); index += 1) {
          const item = child[index];
          if (item && typeof item === 'object' && !Array.isArray(item)) {
            hits.push(
              ...collectSiblingFieldHits(
                item as Record<string, unknown>,
                needleNorm,
                `${fullPath}[${index}]`,
                nestDepth + 1,
              ),
            );
          }
        }
      }
      continue;
    }

    // Nested bags (e.g. booking.minSeat, guideInfo.name) — still generic
    if (nestDepth < 2 && child && typeof child === 'object' && !Array.isArray(child)) {
      hits.push(
        ...collectSiblingFieldHits(
          child as Record<string, unknown>,
          needleNorm,
          fullPath,
          nestDepth + 1,
        ),
      );
    }
  }

  return hits;
};

/**
 * If ≥2 sibling leaves appear in the UI string, treat them as one composed match.
 */
export const matchMultiFieldInRecord = (
  record: Record<string, unknown>,
  needle: string,
  path: string,
): ScoredPath | null => {
  const collected = dedupeRelatedByValue(collectSiblingFieldHits(record, needle, path));
  const related = prioritizeRelatedForCompose(collected, needle, 8);
  if (related.length < 2) {
    return null;
  }

  // Need at least 2 distinct values (composed UI), not the same value twice
  const distinctValues = new Set(related.map((item) => String(item.value)));
  if (distinctValues.size < 2) {
    return null;
  }

  // Prefer number-heavy compositions when the needle has multiple number tokens
  const numberHits = related.filter((item) => typeof item.value === 'number');
  const numberTokens = new Set(
    [...needle.matchAll(/(?<!\d)(\d+)(?!\d)/g)].map((match) => match[1]),
  );
  if (numberTokens.size >= 2 && numberHits.length < 2 && related.length < 3) {
    if (related.length < 3) {
      return null;
    }
  }

  const trimmed = related;

  // Reject site-config compositions (nav ids / category names) against long UI text
  if (
    isWeakSiteConfigDomMatch(trimmed[0]!.path, needle, 650, trimmed) ||
    hasInsufficientMultiFieldCoverage(needle, trimmed)
  ) {
    return null;
  }

  // Reward covering distinct UI segments (pipe / list rows), not only one cluster
  const segments = extractUiSegments(needle);
  let segmentCoverage = 0;
  if (segments.length >= 2) {
    for (const segment of segments) {
      const covered = trimmed.some((hit) => {
        const raw = String(hit.value ?? '');
        if (!raw) {
          return false;
        }
        return (
          segment === raw ||
          segment.startsWith(`${raw} `) ||
          segment.startsWith(raw) ||
          (raw.length >= 2 && segment.includes(raw)) ||
          (typeof hit.value === 'number' && numberAppearsAsToken(segment, hit.value))
        );
      });
      if (covered) {
        segmentCoverage += 1;
      }
    }
  }

  return {
    path: trimmed[0]!.path,
    score:
      650 +
      trimmed.length * 70 +
      distinctValues.size * 20 +
      segmentCoverage * 90,
    relatedPaths: trimmed,
    quality: 'multi-field',
  };
};

/** Keep one field per distinct value (highest score wins). */
export const dedupeRelatedByValue = (hits: RelatedFieldHit[]): RelatedFieldHit[] => {
  const byValue = new Map<string, RelatedFieldHit>();
  for (const hit of hits) {
    const key = `${typeof hit.value}:${String(hit.value)}`;
    const prev = byValue.get(key);
    if (!prev || hit.score > prev.score) {
      byValue.set(key, hit);
    }
  }
  return Array.from(byValue.values());
};

/**
 * Prefer related fields under the same parent as the longest string leaf.
 * Stops productDate[4].startTime from joining a compose owned by productDate[0].title.
 */
export const preferDominantParentCluster = (
  related: RelatedFieldHit[],
): RelatedFieldHit[] => {
  if (related.length < 3) {
    return related;
  }
  const stringHits = related.filter((hit) => typeof hit.value === 'string');
  if (stringHits.length === 0) {
    return related;
  }
  stringHits.sort((a, b) => String(b.value).length - String(a.value).length);
  const anchor = stringHits[0]!;
  if (String(anchor.value).length < 12) {
    return related;
  }
  // Drop only the final `.leaf` (keep array indices: …productDate[0])
  const parentPrefix = anchor.path.replace(/\.[^.[\]]+$/, '');
  if (!parentPrefix || parentPrefix === anchor.path) {
    return related;
  }
  const clustered = related.filter(
    (hit) =>
      hit.path === parentPrefix ||
      hit.path.startsWith(`${parentPrefix}.`) ||
      hit.path.startsWith(`${parentPrefix}[`),
  );
  return clustered.length >= 2 ? clustered : related;
};

/**
 * For rich compose UI, keep strong strings first; only fill remaining slots
 * with small numbers that aren't pure seat/index noise when strings already cover well.
 */
export const prioritizeRelatedForCompose = (
  related: RelatedFieldHit[],
  needle: string,
  maxCount = 8,
): RelatedFieldHit[] => {
  const clustered = preferDominantParentCluster(related);
  const pruned = pruneRedundantNumericRelated(clustered, needle);
  const strings = pruned
    .filter((hit) => typeof hit.value === 'string')
    .sort((a, b) => b.score - a.score || String(b.value).length - String(a.value).length);
  const numbers = pruned
    .filter((hit) => typeof hit.value === 'number')
    .sort((a, b) => b.score - a.score);

  const rich = isRichCompositeText(needle) || needle.length >= 48;
  const out: RelatedFieldHit[] = [];
  const seen = new Set<string>();
  const push = (hit: RelatedFieldHit) => {
    const key = `${hit.path}:${String(hit.value)}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push(hit);
  };

  for (const hit of strings) {
    if (out.length >= maxCount) {
      break;
    }
    push(hit);
  }

  for (const hit of numbers) {
    if (out.length >= maxCount) {
      break;
    }
    const num = hit.value as number;
    if (rich && num === 0) {
      continue;
    }
    // Seat/state counters often collide with digits in long card text
    if (
      rich &&
      /(?:^|\.|\[)(minSeat|restSeat|seat|state|stateSort|shoppingCount)(?:\.|$|\[)/i.test(
        hit.path,
      )
    ) {
      continue;
    }
    push(hit);
  }

  return out.length > 0 ? out : pruned.slice(0, maxCount);
};

/**
 * When one string leaf already equals (or nearly equals) the full UI text,
 * drop small numeric siblings that only appear inside that string.
 * Stops title "…3박5일…" from claiming unrelated night=3 / days=5 fields.
 */
export const pruneRedundantNumericRelated = (
  related: RelatedFieldHit[],
  needle: string,
): RelatedFieldHit[] => {
  const needleNorm = normalizeText(needle);
  if (!needleNorm || related.length < 2) {
    return related;
  }

  const coveringStrings = related.filter((hit) => {
    if (typeof hit.value !== 'string') {
      return false;
    }
    const value = normalizeText(hit.value);
    if (value.length < 8) {
      return false;
    }
    if (value === needleNorm) {
      return true;
    }
    // string leaf covers almost the entire needle
    return needleNorm.includes(value) && value.length * 1.2 >= needleNorm.length;
  });

  if (coveringStrings.length === 0) {
    return related;
  }

  return related.filter((hit) => {
    if (typeof hit.value === 'number') {
      const num = hit.value;
      // Large numbers (prices, ids) may still be independent
      if (num < 0 || num > 366) {
        return true;
      }
      const insideCover = coveringStrings.some((cover) =>
        numberAppearsAsToken(String(cover.value), num),
      );
      return !insideCover;
    }
    if (typeof hit.value === 'string') {
      const value = normalizeText(hit.value);
      const isCoverItself = coveringStrings.some(
        (cover) => normalizeText(String(cover.value)) === value,
      );
      if (isCoverItself) {
        return true;
      }
      // Substring of an exact full-needle leaf (badge text inside title, etc.)
      const nestedInExact = coveringStrings.some((cover) => {
        const coverText = normalizeText(String(cover.value));
        return (
          coverText === needleNorm &&
          coverText.includes(value) &&
          value.length < coverText.length
        );
      });
      return !nestedInExact;
    }
    return true;
  });
};

const KEY_BOOST =
  /^(title|name|label|text|caption|badge|coupon|.*[Dd]ate.*|.*[Cc]ount.*|.*[Nn]umber.*|.*[Pp]rice.*|.*[Aa]mount.*|.*[Dd]iscount.*|.*[Ee]xpire.*|.*[Cc]it(y|ies).*|.*[Ss]eat.*|.*[Ff]light.*|.*[Tt]ag.*)$/;

/**
 * Score an object whose several leaf fields together compose the UI string
 * (flight segment: city + date + time + flightCode).
 */
export const scoreObjectCoverage = (
  record: Record<string, unknown>,
  needle: string,
  path: string,
): ScoredPath | null => {
  if (!isRichCompositeText(needle) && extractListTokens(needle).length < 2) {
    // still allow multi-field when enough string leaves appear in needle
  }

  let coverage = 0;
  let hits = 0;
  const dateTokens = extractDateTokens(needle);
  const priceTokens = extractPriceTokens(needle);
  const related: RelatedFieldHit[] = [];

  const pushHit = (key: string, child: string | number, boost: number) => {
    coverage += boost;
    hits += 1;
    related.push({
      path: path ? `${path}.${key}` : key,
      score: boost,
      role: key,
      value: child,
    });
  };

  for (const [key, child] of Object.entries(record)) {
    if (typeof child !== 'string' && typeof child !== 'number') {
      continue;
    }
    const asString = normalizeText(String(child));
    if (!asString || asString.length < 2) {
      continue;
    }

    // Price / amount numbers (API 30000 ↔ UI "30,000")
    if (typeof child === 'number' && priceTokens.includes(child)) {
      const boost = /price|amount|discount|fare|fee|cost|won|apply/i.test(key) ? 220 : 160;
      pushHit(key, child, boost);
      continue;
    }
    // Amount stored as digit string
    if (
      typeof child === 'string' &&
      /^\d+$/.test(asString) &&
      priceTokens.includes(Number(asString))
    ) {
      const boost = /price|amount|discount|fare|fee|cost|won|apply/i.test(key) ? 200 : 150;
      pushHit(key, Number(asString), boost);
      continue;
    }

    // Flight code XX123
    if (/^[A-Z]{2}\d{2,4}$/i.test(asString) && needle.toUpperCase().includes(asString.toUpperCase())) {
      pushHit(key, child, 240);
      continue;
    }

    // City / airport names present in UI
    if (
      asString.length >= 2 &&
      !/^\d/.test(asString) &&
      needle.includes(asString) &&
      !/^(Y|N|null|undefined)$/i.test(asString)
    ) {
      const boost = /city|airport|destination|name|flight|coupon|title|label|badge|discount|expire/i.test(
        key,
      )
        ? 200
        : 140;
      pushHit(key, child, boost);
      continue;
    }

    // Flight number fields (departureFlight, flightNo, …)
    if (
      /flight/i.test(key) &&
      asString.length >= 3 &&
      needle.toUpperCase().includes(asString.toUpperCase())
    ) {
      pushHit(key, child, 220);
      continue;
    }

    // Date field contributing one of the UI dates
    const date = toDateDigits(asString);
    if (date && dateTokens.includes(date)) {
      pushHit(key, child, 110);
      continue;
    }

    // Time HH:mm / HHmm
    const timeMatch = asString.match(/\b(\d{1,2}:\d{2})\b/) ?? asString.match(/^(\d{2})(\d{2})$/);
    if (timeMatch) {
      const time = timeMatch[1]?.includes(':')
        ? timeMatch[1]
        : `${timeMatch[1]}:${timeMatch[2]}`;
      if (time && needle.includes(time)) {
        pushHit(key, child, 130);
      }
    }
  }

  if (hits < 2 || coverage < 280) {
    return null;
  }

  // Prefer a contributing leaf path over the object container (e.g. result[0].name vs result[0])
  const primary =
    [...related]
      .filter((hit) => typeof hit.value === 'string')
      .sort(
        (left, right) =>
          String(right.value).length - String(left.value).length || right.score - left.score,
      )[0] ?? related[0];

  return {
    path: primary?.path ?? (path || 'value'),
    score: coverage + hits * 30 + 100,
    relatedPaths: related.length >= 2 ? related : undefined,
    quality: 'coverage',
  };
};

/**
 * Never walk DOM nodes / React Fiber trees as if they were app data.
 * (ValueInspectPanel props include `pick.element` → `__reactFiber$…` and
 * previously produced paths like pick.element.__reactFiber….pendingProps.value.tags)
 */
export const isOpaqueRuntimeValue = (value: unknown): boolean => {
  if (value === null || value === undefined) {
    return true;
  }
  if (typeof value === 'function') {
    return true;
  }
  if (typeof value !== 'object') {
    return false;
  }
  if (typeof Node !== 'undefined' && value instanceof Node) {
    return true;
  }
  if (typeof Element !== 'undefined' && value instanceof Element) {
    return true;
  }
  if (typeof Window !== 'undefined' && value instanceof Window) {
    return true;
  }
  const record = value as Record<string, unknown>;
  // React element
  if (record.$$typeof != null) {
    return true;
  }
  // Fiber-like object
  if (
    ('tag' in record && 'return' in record && ('pendingProps' in record || 'memoizedProps' in record)) ||
    ('stateNode' in record && 'child' in record && 'sibling' in record) ||
    '_debugOwner' in record ||
    'alternate' in record && 'lanes' in record && 'memoizedState' in record
  ) {
    return true;
  }
  return false;
};

/** Keys that are React/DOM/Next plumbing, never app API fields */
export const isOpaqueRuntimeKey = (key: string): boolean =>
  key.startsWith('__react') ||
  key.startsWith('__REACT') ||
  /^(alternate|return|pendingProps|memoizedProps|memoizedState|stateNode|child|sibling|_debugOwner|_debugSource|_debugHookTypes|dependencies|updateQueue|lanes|childLanes|flags|subtreeFlags|deletions|elementType|type|ref|refCleanup|deps|queue|baseQueue|baseState|create|destroy)$/i.test(
    key,
  );

/**
 * Deep walk: strings, joined string[], multi-field object coverage.
 * Host-agnostic: only JSON-ish app data — never Fiber/DOM graphs.
 */
export const walkValueForTextScored = (
  value: unknown,
  needle: string,
  path: string,
  depth: number,
  maxDepth = 6,
): ScoredPath | null => {
  if (depth > maxDepth || !needle || needle.length < 2) {
    return null;
  }
  if (value === null || value === undefined) {
    return null;
  }
  if (isOpaqueRuntimeValue(value)) {
    return null;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const score = scoreLiteralMatch(String(value), needle);
    // Ignore weak partial hits (date-in-itinerary etc.) as standalone answers
    if (score < 100) {
      return null;
    }
    const quality: MatchQuality =
      score >= 1000 ? 'exact' : score >= 300 ? 'literal' : 'token-overlap';
    return { path: path || 'value', score, quality };
  }
  if (Array.isArray(value)) {
    let best: ScoredPath | null = null;
    const joined = scoreJoinedArray(value, needle);
    if (joined.score >= 100) {
      best = {
        path: path || 'value',
        score: joined.score,
        quality: joined.quality,
      };
    }
    let bestObjectChild: ScoredPath | null = null;
    for (let index = 0; index < Math.min(value.length, 40); index += 1) {
      const hit = walkValueForTextScored(
        value[index],
        needle,
        path ? `${path}[${index}]` : `[${index}]`,
        depth + 1,
        maxDepth,
      );
      if (hit && (!best || hit.score > best.score)) {
        best = hit;
      }
      // Prefer element-level leaf/related over a bare array-container join
      if (
        hit &&
        value[index] !== null &&
        typeof value[index] === 'object' &&
        (!bestObjectChild ||
          (hit.relatedPaths?.length ?? 0) > (bestObjectChild.relatedPaths?.length ?? 0) ||
          ((hit.relatedPaths?.length ?? 0) === (bestObjectChild.relatedPaths?.length ?? 0) &&
            hit.score > bestObjectChild.score))
      ) {
        bestObjectChild = hit;
      }
    }
    if (
      bestObjectChild &&
      best &&
      best.path === (path || 'value') &&
      ((bestObjectChild.relatedPaths?.length ?? 0) >= 2 ||
        bestObjectChild.quality === 'exact' ||
        bestObjectChild.quality === 'literal' ||
        bestObjectChild.quality === 'multi-field' ||
        bestObjectChild.quality === 'coverage')
    ) {
      return bestObjectChild;
    }
    return best;
  }
  // Prefer richer multi-field (more sibling leaves / segment cover) over a nested subset
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    // Prefer multi-field sibling hits (composed UI) over a single leaf
    let best: ScoredPath | null = matchMultiFieldInRecord(record, needle, path);
    const coverage = scoreObjectCoverage(record, needle, path);
    if (coverage && (!best || coverage.score > best.score)) {
      best = coverage;
    }

    for (const [key, child] of Object.entries(record)) {
      if (isOpaqueRuntimeKey(key) || isOpaqueRuntimeValue(child)) {
        continue;
      }
      const nextPath = path ? `${path}.${key}` : key;
      const keyBoost = KEY_BOOST.test(key) ? 40 : 0;
      const hit = walkValueForTextScored(child, needle, nextPath, depth + 1, maxDepth);
      if (hit) {
        const scored: ScoredPath = {
          path: hit.path,
          score: hit.score + keyBoost,
          relatedPaths: hit.relatedPaths
            ? pruneRedundantNumericRelated(hit.relatedPaths, needle)
            : undefined,
          quality: hit.quality,
        };
        if (!best) {
          best = scored;
        } else {
          const bestIsExactLeaf =
            (best.quality === 'exact' || best.quality === 'literal') && best.score >= 1000;
          const scoredIsExactLeaf =
            (scored.quality === 'exact' || scored.quality === 'literal') &&
            scored.score >= 1000;
          // Exact full-string leaf beats multi-field sibling compose
          if (bestIsExactLeaf && scored.quality === 'multi-field') {
            // keep best
          } else if (scoredIsExactLeaf && best.quality === 'multi-field') {
            best = scored;
          } else {
            const bestRelated = best.relatedPaths?.length ?? 0;
            const hitRelated = scored.relatedPaths?.length ?? 0;
            if (hitRelated < bestRelated) {
              // keep best
            } else if (hitRelated > bestRelated + 1) {
              best = scored;
            } else if (scored.score > best.score) {
              best = scored;
            }
          }
        }
      }
    }

    const dateTokens = extractDateTokens(needle);
    const numTokens = extractNumberTokens(needle);
    // Only use date+number composite when needle is NOT a rich itinerary
    // (otherwise departureDate+nightCount falsely beats flight segments)
    if (!isRichCompositeText(needle)) {
      let composite = 0;
      const paths: string[] = [];
      for (const [key, child] of Object.entries(record)) {
        if (isOpaqueRuntimeKey(key) || isOpaqueRuntimeValue(child)) {
          continue;
        }
        if (typeof child === 'string' || typeof child === 'number') {
          const asString = String(child);
          const date = toDateDigits(asString);
          if (date && dateTokens.includes(date)) {
            composite += 200;
            paths.push(path ? `${path}.${key}` : key);
          }
          if (/^\d+$/.test(asString) && numTokens.includes(Number(asString))) {
            composite += 120;
            paths.push(path ? `${path}.${key}` : key);
          }
        }
      }
      if (composite >= 320) {
        const compositeHit: ScoredPath = {
          path: paths[0] ?? path,
          score: composite + 50,
          quality: 'coverage',
        };
        if (!best || compositeHit.score > best.score) {
          best = compositeHit;
        }
      }
    }

    return best;
  }
  return null;
};

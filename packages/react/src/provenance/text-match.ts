/** Shared DOM text ↔ data value scoring (dates, joins, token lists). */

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

/** Split UI list text: "A, B, C" / "A / B" */
export const extractListTokens = (text: string): string[] => {
  const normalized = normalizeText(text);
  if (!normalized.includes(',') && !normalized.includes('/') && !normalized.includes('·')) {
    return [];
  }
  return normalized
    .split(/[,/·|]/)
    .map((item) => item.trim())
    .filter((item) => item.length >= 2);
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
    // Date-only hit inside a long itinerary ("출발 : 인천 … XX123 …") is a weak signal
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

/** 출발/도착 항공여정처럼 여러 필드가 합쳐진 UI 텍스트 */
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
  return (
    (hasLegLabel && (hasArrow || hasTime)) ||
    (hasArrow && dateCount >= 2) ||
    (hasFlightCode && dateCount >= 1 && value.length > 40) ||
    (dateCount >= 3 && value.length > 50)
  );
};

/**
 * Match string[] that UI rendered via .join(', ') / similar.
 * Returns score; path should stay on the array itself (not [0]).
 */
export const scoreJoinedArray = (items: unknown[], needle: string): number => {
  const strings = items
    .filter((item): item is string => typeof item === 'string')
    .map((item) => normalizeText(item))
    .filter(Boolean);
  if (strings.length === 0) {
    return 0;
  }

  if (strings.length === 1) {
    return scoreLiteralMatch(strings[0]!, needle);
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
  if (best >= 300) {
    return best + 80;
  }

  const tokens = extractListTokens(needle);
  if (tokens.length >= 2) {
    let hits = 0;
    for (const token of tokens) {
      if (
        strings.some(
          (item) => item === token || item.includes(token) || token.includes(item),
        )
      ) {
        hits += 1;
      }
    }
    const ratio = hits / tokens.length;
    if (hits >= 2 && ratio >= 0.5) {
      return 400 + hits * 25 + Math.round(ratio * 40);
    }
  }

  return best > 0 ? best : 0;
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
};

/** Number appears as its own token in text (not as part of a larger number). */
const numberAppearsAsToken = (needle: string, value: number): boolean => {
  const token = String(value);
  if (!token) {
    return false;
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<!\\d)${escaped}(?!\\d)`).test(needle);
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

      // String leaf contained in UI text
      if (asString.length >= 2 && needleNorm.includes(asString)) {
        // Avoid tiny fragments claiming huge strings alone — ok as sibling
        if (asString.length * 4 < needleNorm.length && asString.length < 4) {
          continue;
        }
        hits.push({
          path: fullPath,
          score: 160 + Math.min(asString.length, 50),
          role: leafKeyName(fullPath),
          value: asString,
        });
      }
      continue;
    }

    // One nesting level (e.g. booking.minSeat) — still generic
    if (
      nestDepth < 1 &&
      child &&
      typeof child === 'object' &&
      !Array.isArray(child)
    ) {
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
  const related = dedupeRelatedByValue(collectSiblingFieldHits(record, needle, path));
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

  related.sort((a, b) => b.score - a.score);
  const trimmed = related.slice(0, 8);

  return {
    path: trimmed[0]!.path,
    score: 650 + trimmed.length * 70 + distinctValues.size * 20,
    relatedPaths: trimmed,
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

const KEY_BOOST =
  /^(title|name|label|text|caption|.*[Dd]ate.*|.*[Cc]ount.*|.*[Nn]umber.*|.*[Pp]rice.*|.*[Aa]mount.*|.*[Cc]it(y|ies).*|.*[Ss]eat.*|.*[Ff]light.*|.*[Tt]ag.*)$/;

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

  for (const [key, child] of Object.entries(record)) {
    if (typeof child !== 'string' && typeof child !== 'number') {
      continue;
    }
    const asString = normalizeText(String(child));
    if (!asString || asString.length < 2) {
      continue;
    }

    // Flight code XX123
    if (/^[A-Z]{2}\d{2,4}$/i.test(asString) && needle.toUpperCase().includes(asString.toUpperCase())) {
      coverage += 240;
      hits += 1;
      continue;
    }

    // City / airport names present in UI
    if (
      asString.length >= 2 &&
      !/^\d/.test(asString) &&
      needle.includes(asString) &&
      !/^(Y|N|null|undefined)$/i.test(asString)
    ) {
      const boost = /city|airport|destination|name|flight/i.test(key) ? 200 : 140;
      coverage += boost;
      hits += 1;
      continue;
    }

    // Flight number fields (departureFlight, flightNo, …)
    if (
      /flight/i.test(key) &&
      asString.length >= 3 &&
      needle.toUpperCase().includes(asString.toUpperCase())
    ) {
      coverage += 220;
      hits += 1;
      continue;
    }

    // Date field contributing one of the UI dates
    const date = toDateDigits(asString);
    if (date && dateTokens.includes(date)) {
      coverage += 110;
      hits += 1;
      continue;
    }

    // Time HH:mm / HHmm
    const timeMatch = asString.match(/\b(\d{1,2}:\d{2})\b/) ?? asString.match(/^(\d{2})(\d{2})$/);
    if (timeMatch) {
      const time = timeMatch[1]?.includes(':')
        ? timeMatch[1]
        : `${timeMatch[1]}:${timeMatch[2]}`;
      if (time && needle.includes(time)) {
        coverage += 130;
        hits += 1;
      }
    }
  }

  if (hits < 2 || coverage < 280) {
    return null;
  }

  return {
    path: path || 'value',
    score: coverage + hits * 30 + 100,
  };
};

/**
 * Deep walk: strings, joined string[], multi-field object coverage.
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
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    const score = scoreLiteralMatch(String(value), needle);
    // Ignore weak partial hits (date-in-itinerary etc.) as standalone answers
    if (score < 100) {
      return null;
    }
    return { path: path || 'value', score };
  }
  if (Array.isArray(value)) {
    let best: ScoredPath | null = null;
    const joinScore = scoreJoinedArray(value, needle);
    if (joinScore >= 100) {
      best = { path: path || 'value', score: joinScore };
    }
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
    }
    return best;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    // Prefer multi-field sibling hits (composed UI) over a single leaf
    let best: ScoredPath | null = matchMultiFieldInRecord(record, needle, path);
    const coverage = scoreObjectCoverage(record, needle, path);
    if (coverage && (!best || coverage.score > best.score)) {
      best = coverage;
    }

    for (const [key, child] of Object.entries(record)) {
      const nextPath = path ? `${path}.${key}` : key;
      const keyBoost = KEY_BOOST.test(key) ? 40 : 0;
      const hit = walkValueForTextScored(child, needle, nextPath, depth + 1, maxDepth);
      if (hit) {
        const scored = {
          path: hit.path,
          score: hit.score + keyBoost,
          relatedPaths: hit.relatedPaths,
        };
        if (!best || scored.score > best.score) {
          best = scored;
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
        const compositeHit = { path: paths[0] ?? path, score: composite + 50 };
        if (!best || compositeHit.score > best.score) {
          best = compositeHit;
        }
      }
    }

    return best;
  }
  return null;
};

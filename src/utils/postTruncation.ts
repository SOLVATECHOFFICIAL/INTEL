export type PostTruncationPreset = 'standard' | 'styled' | 'card' | 'compact';

export interface PostTruncationLimits {
  maxChars: number;
  maxLines: number;
}

export interface PostTextPreviewResult {
  isTruncated: boolean;
  previewText: string;
  fullText: string;
}

const PRESET_LIMITS: Record<PostTruncationPreset, PostTruncationLimits> = {
  standard: { maxChars: 220, maxLines: 4 },
  styled: { maxChars: 150, maxLines: 3 },
  card: { maxChars: 150, maxLines: 3 },
  compact: { maxChars: 105, maxLines: 2 },
};

const URL_SEGMENT_PATTERN = /(?:https?:\/\/|www\.)[^\s<>()]+/gi;

export function getPostTruncationLimits(
  preset: PostTruncationPreset = 'standard'
): PostTruncationLimits {
  return PRESET_LIMITS[preset];
}

function findSafeCutIndexAvoidingUrls(text: string, maxIndex: number): number {
  if (maxIndex >= text.length) return text.length;

  let candidate = maxIndex;
  URL_SEGMENT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_SEGMENT_PATTERN.exec(text)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (start < candidate && end > candidate) {
      // Avoid splitting mid-URL; cut before the URL if meaningful prefix exists
      if (start >= 24) {
        candidate = start;
      } else {
        // URL starts right at the beginning: keep the full URL when modest, otherwise bound it
        candidate = end <= maxIndex + 40 ? end : maxIndex;
      }
      break;
    }
  }

  if (candidate >= text.length) {
    return text.length;
  }

  // Step back to word boundary when cutting inside a word
  const minWordBoundary = Math.floor(candidate * 0.45);
  let boundary = candidate;
  while (boundary > minWordBoundary && !/\s/.test(text[boundary])) {
    boundary -= 1;
  }

  if (boundary > minWordBoundary) {
    candidate = boundary;
  }

  return candidate;
}

export function buildPostTextPreview(
  rawText: string | null | undefined,
  preset: PostTruncationPreset = 'standard'
): PostTextPreviewResult {
  const normalized = (rawText ?? '').replace(/\r\n?/g, '\n');
  const trimmedFull = normalized.trim();
  if (!trimmedFull) {
    return {
      isTruncated: false,
      previewText: '',
      fullText: '',
    };
  }

  const { maxChars, maxLines } = PRESET_LIMITS[preset];
  const lines = trimmedFull.split('\n');
  const hasExcessLines = lines.length > maxLines;

  let candidateText = hasExcessLines
    ? lines.slice(0, maxLines).join('\n').trimEnd()
    : trimmedFull;

  const hasExcessChars = candidateText.length > maxChars;
  if (hasExcessChars) {
    const safeCut = findSafeCutIndexAvoidingUrls(candidateText, maxChars);
    candidateText = candidateText.slice(0, safeCut);
  }

  const isTruncated = hasExcessLines || hasExcessChars;
  if (!isTruncated) {
    return {
      isTruncated: false,
      previewText: trimmedFull,
      fullText: trimmedFull,
    };
  }

  const cleanedPreview = candidateText.replace(/[\s,.;:!?-]+$/u, '').trimEnd();
  const basePreview = cleanedPreview || candidateText.trimEnd();

  return {
    isTruncated: true,
    previewText: `${basePreview}…`,
    fullText: trimmedFull,
  };
}

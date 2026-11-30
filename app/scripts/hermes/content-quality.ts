export type ExtractedContentKind = "web-article" | "youtube-transcript";

/** The floor for extracted article text: below this a summary cannot be written. */
const GARBAGE_TEXT_MIN_CHARS = 40;

/** The floor for a headline: a label, not prose. */
const GARBAGE_TITLE_MIN_CHARS = 5;

export function isGarbageText(text: string): boolean {
  if (!text || text.trim().length < GARBAGE_TEXT_MIN_CHARS) return true;
  const sentences = text.split(/(?<=[.!?])\s+/).map((sentence) => sentence.trim()).filter(Boolean);
  const counts = new Map<string, number>();
  for (const sentence of sentences) {
    const key = sentence.toLowerCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.values()].some((count) => count > 3);
}

/**
 * A headline is a label, not an article: the 40-character floor and the
 * repeated-sentence rule belong to extracted text (`isGarbageText`). Judging a
 * title with that floor refused valid cards as «unusable summary» — «GraphRAG:
 * за пределами поиска» is 29 characters and perfectly usable.
 *
 * Garbage is a title that carries nothing: empty, shorter than 5 characters
 * after trim, or without a single letter (a bare number, a row of dashes).
 */
export function isGarbageTitle(text: string): boolean {
  if (!text || text.trim().length < GARBAGE_TITLE_MIN_CHARS) return true;
  return !/\p{L}/u.test(text);
}

export function isUnusableExtractedContent(
  text: string,
  kind: ExtractedContentKind,
): boolean {
  if (!text || text.trim().length < GARBAGE_TEXT_MIN_CHARS) return true;
  return kind === "web-article" && isGarbageText(text);
}

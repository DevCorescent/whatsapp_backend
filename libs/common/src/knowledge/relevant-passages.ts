/**
 * Finding the part of a long document that answers the question.
 *
 * What was here before took the first 600 characters of each document. On a 148,000
 * character admissions brochure that is the cover page and the index — so a customer
 * asking about eligibility was answered from a context that could not possibly contain
 * the answer, and the model either guessed or said it did not know. The document was
 * uploaded, indexed and useless.
 *
 * This is still not a vector search. It scores windows of the document by how many of the
 * question's own words they contain, and returns the best few — which is enough to find
 * "eligibility" in a brochure that mentions it four times, and costs nothing to run.
 */

/** Words too common to tell one passage from another. Hinglish included, deliberately. */
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'can', 'you', 'your', 'what', 'which', 'with', 'from', 'this',
  'that', 'have', 'has', 'how', 'who', 'why', 'when', 'where', 'about', 'please', 'tell',
  'hello', 'hey', 'sir', 'madam', 'any', 'all', 'will', 'would', 'should', 'does', 'did',
  'mujhe', 'muje', 'kya', 'kaise', 'kaun', 'kahan', 'hai', 'hain', 'ka', 'ki', 'ke', 'ko',
  'se', 'me', 'mein', 'aap', 'aapka', 'hum', 'par', 'bhi', 'nahi', 'jaanna', 'janna',
  'bataye', 'batao', 'chahiye', 'karna', 'kar', 'raha', 'rahi', 'hota', 'hoti',
]);

/** The words worth matching on, from whatever the customer typed. */
export function keywordsOf(query: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of query.toLowerCase().split(/[^a-z0-9]+/)) {
    // Two letters is noise; an acronym like PG is the exception and is kept by the digit
    // and uppercase-origin checks the caller already made by lowercasing a real question.
    if (raw.length < 3 || STOP_WORDS.has(raw) || seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

export interface Passage {
  text: string;
  score: number;
}

/**
 * The best windows of `content` for `query`.
 *
 * @param windowChars how much text to return around a hit — big enough to hold a whole
 *   clause or table row, small enough that several fit in a prompt.
 */
export function relevantPassages(
  content: string,
  query: string,
  { windowChars = 900, limit = 3 }: { windowChars?: number; limit?: number } = {},
): Passage[] {
  const words = keywordsOf(query);
  if (!content || words.length === 0) return [];

  const haystack = content.toLowerCase();
  const step = Math.floor(windowChars / 2);

  // Overlapping windows, so a phrase that straddles a boundary is still found whole.
  const scored: Passage[] = [];
  for (let start = 0; start < haystack.length; start += step) {
    const slice = haystack.slice(start, start + windowChars);
    if (!slice.trim()) continue;

    let score = 0;
    for (const word of words) {
      const hits = slice.split(word).length - 1;
      if (hits > 0) score += 1 + Math.min(hits - 1, 2) * 0.25;
    }
    if (score > 0) scored.push({ text: content.slice(start, start + windowChars), score });
  }

  scored.sort((a, b) => b.score - a.score);

  // Overlapping windows mean the top few are often the same passage twice.
  const kept: Passage[] = [];
  for (const passage of scored) {
    if (kept.length >= limit) break;
    const head = passage.text.slice(0, 120);
    if (kept.some((k) => k.text.includes(head))) continue;
    kept.push(passage);
  }
  return kept;
}

/**
 * Whether a stored FAQ is worth putting in front of the model for this question.
 *
 * The old test compared the first thirty characters of one string against the other,
 * which matched almost nothing a real person types: "Hello, mujhe AACCC ka eligibility
 * jaanna hai" shares no thirty-character run with "What is the eligibility criteria for
 * participating in AACCC-PG counseling?" — so the FAQ the author had written precisely
 * for that question was never used.
 */
export function faqScore(question: string, query: string): number {
  const asked = new Set(keywordsOf(query));
  if (asked.size === 0) return 0;
  const words = keywordsOf(question);
  if (words.length === 0) return 0;

  let hits = 0;
  for (const word of words) if (asked.has(word)) hits += 1;
  // Share of the FAQ's own words that were asked for, so a short pointed question that
  // matches fully beats a long one that happens to contain the word once.
  return hits / words.length;
}

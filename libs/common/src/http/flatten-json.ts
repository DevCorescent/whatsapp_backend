/**
 * Every leaf of a JSON value as a dot path.
 *
 * Used in two places that have to agree: the builder, which offers the paths to choose
 * from after a test call, and the engine, which names the variables it stores from a real
 * one. If they flattened differently, a field picked on the screen would not be the field
 * the flow ends up with — which is the kind of difference nobody finds until a customer
 * gets a message with a blank in it.
 *
 * Arrays are indexed rather than skipped: `data.0.id` is a real answer to "which field
 * holds the reference" when an API returns a list of one.
 */

export interface JsonLeaf {
  path: string;
  value: string;
}

const MAX_LEAVES = 80;

export function flattenJson(value: unknown, prefix = '', out: JsonLeaf[] = []): JsonLeaf[] {
  if (out.length >= MAX_LEAVES) return out;

  if (value === null || typeof value !== 'object') {
    // The root being a bare value has no path to name it by, so it is skipped rather
    // than stored under an empty key.
    if (prefix) out.push({ path: prefix, value: String(value) });
    return out;
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    flattenJson(child, prefix ? `${prefix}.${key}` : key, out);
    if (out.length >= MAX_LEAVES) break;
  }
  return out;
}

/**
 * The variable name a path becomes.
 *
 * The API's own key, as the client asked for — `token` stays `token`, and a later step
 * writes {{token}} without anybody having invented a second name for it. A prefix is
 * there for the flow with two API steps that both return `id`, and is opt-in because
 * forcing one on every flow is the thing being complained about.
 */
export function variableNameFor(path: string, prefix?: string): string {
  const clean = path.trim();
  if (!clean) return '';
  return prefix?.trim() ? `${prefix.trim()}.${clean}` : clean;
}

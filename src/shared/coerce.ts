/**
 * Normalizes an AI- or JSON-provided value into a clean string array.
 * Models occasionally emit comma-separated strings for array fields;
 * splitting here keeps every downstream consumer safe.
 */
export function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item.trim() : item == null ? '' : String(item).trim()))
      .filter((item) => item.length > 0);
  }
  if (typeof value === 'string') {
    return value
      .split(/[,;|]|\s{2,}/)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
  }
  return [];
}

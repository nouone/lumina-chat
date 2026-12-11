/**
 * Parse a JSON string; return an empty object if parsing fails
 * @param json the JSON string to parse
 * @returns the parsed object, or an empty object on failure
 */
export function parseJsonOrEmpty(json: string): any {
  try {
    return JSON.parse(json)
  } catch (e) {
    return {}
  }
}

const MAX_LOG_CHARS = 500;

/**
 * Make text that comes from outside (error messages, GitHub responses, file names) safe to print on one log line:
 * CR, LF and every other control character become a space, and the result is cut to 500 characters.
 */
export function safeLog(value: unknown, maxChars: number = MAX_LOG_CHARS): string {
  const text = value instanceof Error ? value.message : String(value ?? "");
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    // C0 controls, DEL, C1 controls, and the Unicode line and paragraph separators.
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    out += control ? " " : char;
    if (out.length >= maxChars) break;
  }
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}

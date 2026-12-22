/** Small helpers shared by both API formats. */

/** Splits text into stream-sized pieces; the pieces always join back to the same text. */
export function pieces(text, size = 12) {
  const out = [];
  for (const word of text.match(/\s*\S+|\s+$/gu) ?? []) {
    const chars = [...word]; // by code point, so an emoji is never cut in half
    for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  }
  return out;
}

/** Rough token estimate (UTF-8 bytes / 4). Good enough to fill `usage`, not for billing. */
export const estimateTokens = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return Math.ceil(Buffer.byteLength(text) / 4);
};

/** Text of a string or of an array of content blocks. */
export const contentText = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
};

/** Messages after the last assistant message (a trailing assistant prefill is skipped first). */
export function lastTurn(messages) {
  let end = messages.length;
  while (end > 0 && messages[end - 1]?.role === 'assistant') end--;
  let start = end;
  while (start > 0 && messages[start - 1]?.role !== 'assistant') start--;
  return messages.slice(start, end);
}

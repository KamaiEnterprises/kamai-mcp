// No imports: the widget bundle (scripts/build-widgets.mjs) and the server both import this file.

const QUOTED_MAX = 80;

const QUOTES = /["“”„‟«»＂〝〞〟″❝❞‹›‘’‚‛`]/g;

function flat(value: string): string {
  return value.replace(/\p{Cf}/gu, "").replace(/[\s\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim().replace(QUOTES, "'");
}

/** True when `value` has nothing left to show once quoted() normalises it. */
export const blank = (value: string): boolean => flat(value) === "";

/** A value from the API or the user as one inert token in a model-facing text: format characters (bidi,
 * zero-width, soft hyphen, BOM) dropped, whitespace and controls flattened to single spaces, double
 * quotes and their lookalikes made ', at most QUOTED_MAX code points (a grapheme at the cut may be
 * split), in “…”. A value with nothing left is `empty`, our own words, unquoted. */
export function quoted(value: string, empty: string): string {
  const text = flat(value);
  if (!text) return empty;
  const chars = Array.from(text);
  return `“${chars.length > QUOTED_MAX ? `${chars.slice(0, QUOTED_MAX).join("").trimEnd()}…` : text}”`;
}

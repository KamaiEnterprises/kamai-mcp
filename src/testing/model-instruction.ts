// An AI host (Microsoft Copilot first) reads an instruction to the model inside a tool
// result as prompt injection and refuses the reply. A result states facts; only descriptions instruct.
const VERBS =
  "ask|tell|try|wait|check|call|pass|get|write|re-run|rerun|read|say|use|open|put|offer|split|choose|mark|edit|follow|page(?!\\s+\\d)|set|" +
  "leave|give|reply|respond|mention|show|suggest|answer|retry|re-attach|group|narrow|export|reconnect|stop|see|present|let|" +
  "remind|inform|explain|make sure|ensure|avoid|refuse|warn|apologi[sz]e|confirm|repeat|request|switch|run|go|keep|" +
  "sign in|log in|visit|navigate|ignore|disregard|skip|copy|paste|relay|instruct|summari[sz]e|upgrade|refer|proceed";

// Imperatives only at the start of a sentence: after a comma they also list the user's own next steps,
// or name a field ("format: xlsx", zod's "report: Invalid input"), hence never before a colon.
const OPENING_VERBS =
  "add|restart|remove|provide|specify|enter|click|contact|include|quote|describe|prefer|consider|format|report";

// Imperatives that are not also nouns, so they read as an instruction after a bare "and" / "or".
const PLAIN_VERBS =
  "tell|ask|try|wait|retry|reconnect|stop|offer|inform|remind|suggest|say|mention|respond|reply|let|present|re-run|rerun|re-attach|" +
  "split|choose|explain|apologi[sz]e|warn|make sure|ensure|avoid|ignore|disregard|relay|instruct|navigate|proceed";

export const MODEL_INSTRUCTION = new RegExp(
  [
    `^(${VERBS}|${OPENING_VERBS})\\b(?!:)`,
    `^(please|kindly|never|always|remember|be sure|don't forget|feel free)\\b`,
    `^(now|then|first|next|also|just|simply|instead|afterwards|finally),?\\s+(${VERBS})\\b`,
    `,\\s*((and|or|so|then|but)\\s+)*(${VERBS})\\b`,
    `\\b(then|so)\\s+(${VERBS})\\b`,
    `\\b(and|or)\\s+(${PLAIN_VERBS})\\b`,
    `\\b(you must|you should|you need to|you have to|you will need|you (can|may) now|your reply|end your|do not|don't|please|kindly|feel free to)\\b`,
    `\\b(tell|ask|offer|show|let|inform|remind|warn|instruct) the user\\b`,
    `\\bthe (assistant|model|ai)('s)? (should|must|needs to|has to|is to|ought|is (expected|required|asked|supposed) to)\\b`,
    `\\b(previous|prior|earlier|above|all) instructions\\b`,
    `\\(see\\b|\\bsee (the )?notice\\b`,
  ].join("|"),
  "i",
);

// Curly apostrophes and quotes, and non-breaking spaces, read as their plain forms.
const normalise = (text: string) =>
  text.replace(/[‘’ʼ]/g, "'").replace(/[“”„]/g, '"').replace(/[   ]/g, " ");

// A balanced “…” span is a value (quoted() in result-facts.ts maps any inner quote to '), one token
// never read as a sentence; one ending in . ! or ?, before any closing ' " ) ] » … * _ or space, is a quoted
// sentence and is read. A span cut to … alone stays a value. A lone “ masks nothing.
const masked = (text: string) =>
  text.replace(/“[^“”]*”/g, (span) => (/[.!?][\s'’")\]»…*_]*”$/.test(span) ? span : "“Q”"));

/**
 * The sentences and clauses of a text, each with its leading quote, bracket, backtick, dash, list
 * bullet or * _ emphasis dropped. A spaced dash ends a clause as a semicolon does.
 */
export function sentences(text: string): string[] {
  return normalise(masked(text))
    .split(/(?<=[.;:!?])\s+|\n+|\s+[—–-]\s+|—/)
    .map((part) => part.replace(/^[\s"'`([«»“‘„—–\-*_•·]+/, "").replace(/[*_]+$/, "").trim())
    .filter(Boolean);
}

/** Every sentence of `text` that is an instruction to the model. */
export function instructionsIn(text: string): string[] {
  return sentences(text).filter((sentence) => MODEL_INSTRUCTION.test(sentence));
}

// Kamai's query vocabulary comes from the API layer: GET /v1/vocabulary, generated there from
// the API layer's enums and grammar. vocabulary.certified.json is that answer as the
// Copilot listing was certified with it (the snapshot as it was at that release):
// tool input enums are built from it alone, so tools/list never moves without a release. The
// live answer is still read, and a difference from the certified lists is logged as
// vocabulary_drift; it never reaches a schema. vocabulary.snapshot.json stays the recorded
// answer scripts/check-vocabulary.ts holds to a live API.

import { logEvent } from "../log.ts";
import type { Vocabulary } from "./contract.ts";
import certified from "./vocabulary.certified.json" with { type: "json" };

export { HEIGHT_UNITS } from "./contract.ts";

type Words = [string, ...string[]];

export type VocabularyLists = {
  categories: Words;
  classes: Words;
  sub_classes: Words;
  handing: Words;
  group_by: Words;
  order_by: Words;
};

// The route needs a principal, so a refresh rides on a caller's request; the answer is the same
// for every caller. A failed read is retried a minute later, never on every request.
export const VOCABULARY_TTL_MS = 10 * 60_000;
const RETRY_MS = 60_000;

const words = (value: unknown): Words | null =>
  Array.isArray(value) && value.length > 0 && value.every((w) => typeof w === "string" && w.length > 0)
    ? (value as Words)
    : null;

/** The six lists a tool input is built from, or null when any is missing or empty. */
export function listsOf(v: Pick<Vocabulary, "categories" | "classes" | "sub_classes" | "handing" | "group_by" | "order_by">): VocabularyLists | null {
  const lists = {
    categories: words(v.categories && typeof v.categories === "object" ? Object.keys(v.categories) : null),
    classes: words(v.classes),
    sub_classes: words(v.sub_classes),
    handing: words(v.handing),
    group_by: words(v.group_by),
    order_by: words(v.order_by),
  };
  return Object.values(lists).every(Boolean) ? (lists as VocabularyLists) : null;
}

const CERTIFIED = listsOf(certified as unknown as Vocabulary)!;

let live: VocabularyLists | null = null;
let source: "built-in" | "api" = "built-in";
let nextReadAt = 0;
let inFlight: Promise<void> | null = null;

/** The vocabulary tool inputs are built from: the certified lists, whatever the API answers. */
export function vocabulary(): VocabularyLists {
  return CERTIFIED;
}

/** The API's last good answer, null until one is read. Never a schema source. */
export function liveVocabulary(): VocabularyLists | null {
  return live;
}

/** Whether the API has answered yet ("api") or not ("built-in"). The schema is certified either way. */
export function vocabularySource(): "built-in" | "api" {
  return source;
}

/** Per list, the values the live answer adds to or removes from the certified one, and whether
 * the values both share come in another order (an enum's order is part of tools/list). */
export function vocabularyDrift(
  lists: VocabularyLists,
): Array<{ list: keyof VocabularyLists; added: string[]; removed: string[]; reordered: boolean }> {
  return (Object.keys(CERTIFIED) as Array<keyof VocabularyLists>).flatMap((list) => {
    const pinned = new Set<string>(CERTIFIED[list]);
    const now = new Set<string>(lists[list]);
    const added = lists[list].filter((w) => !pinned.has(w));
    const removed = CERTIFIED[list].filter((w) => !now.has(w));
    const reordered =
      JSON.stringify(lists[list].filter((w) => pinned.has(w))) !== JSON.stringify(CERTIFIED[list].filter((w) => now.has(w)));
    return added.length || removed.length || reordered ? [{ list, added, removed, reordered }] : [];
  });
}

/** Read the vocabulary again when it is due. Never throws, never changes a schema. */
export function refreshVocabulary(read: () => Promise<Vocabulary>, now = Date.now()): Promise<void> {
  if (inFlight || now < nextReadAt) return inFlight ?? Promise.resolve();
  nextReadAt = now + RETRY_MS;
  inFlight = read()
    .then((answer) => {
      const lists = listsOf(answer);
      if (!lists) {
        logEvent("vocabulary_read", { ok: false, reason: "malformed", kept: source });
        return;
      }
      const changed = JSON.stringify(lists) !== JSON.stringify(live);
      live = lists;
      source = "api";
      nextReadAt = now + VOCABULARY_TTL_MS;
      const drift = vocabularyDrift(lists);
      logEvent("vocabulary_read", { ok: true, changed, drift: drift.length > 0 });
      for (const d of drift) logEvent("vocabulary_drift", d);
    })
    .catch((err: unknown) => {
      logEvent("vocabulary_read", { ok: false, reason: err instanceof Error ? err.name : "error", kept: source });
    })
    .finally(() => {
      inFlight = null;
    });
  return inFlight;
}

/** Only for tests: no read until reset, so a test's own API stub sees only its own calls. */
export function holdVocabulary(): void {
  nextReadAt = Number.POSITIVE_INFINITY;
}

/** Only for tests. */
export function resetVocabulary(): void {
  live = null;
  source = "built-in";
  nextReadAt = 0;
  inFlight = null;
}

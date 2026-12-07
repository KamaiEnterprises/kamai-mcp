import { stubApi, type ApiCall, type ApiReply } from "./harness.ts";

// A converted sheet as the API layer's phase-1 PATCH answers for it (data-integrity spec
// §5.3): the door or window holds type, height and sill; its wall-surface pieces follow it.
// A piece id is resolved to its opening and the answer is the OPENING, with every piece.

export type Opening = { type: string | null; pieces: Array<{ id: string; room_id: string; side: number }> };

export const SHEET: Record<string, Opening> = {
  d1: {
    type: "single swing door",
    pieces: [
      { id: "p1a", room_id: "r1", side: 1 },
      { id: "p1b", room_id: "r2", side: -1 },
    ],
  },
  w2: { type: "window", pieces: [{ id: "p2a", room_id: "r1", side: 1 }] },
  d3: {
    type: "sliding door",
    pieces: [
      { id: "p3a", room_id: "r2", side: 1 },
      { id: "p3b", room_id: "r3", side: -1 },
    ],
  },
  // An opening with no wall surface along it: no pieces, still a door.
  d4: { type: "double swing door", pieces: [] },
};

const DOORS = new Set(["single swing door", "double swing door", "sliding door"]);

/** The opening a feature id names on SHEET: itself, or the opening one of its pieces follows. */
export function openingOf(id: string): string | undefined {
  if (id in SHEET) return id;
  return Object.entries(SHEET).find(([, o]) => o.pieces.some((p) => p.id === id))?.[0];
}

function typeAfter(current: string | null, asked: string): string {
  if (asked === "door") return current && DOORS.has(current) ? current : "single swing door";
  if (asked === "window") return current && !DOORS.has(current) ? current : "window";
  return asked;
}

/** What the phase-1 route answers for one PATCH of `id` with `body`. */
export function convertedReply(id: string, body: Record<string, unknown>): { status: number; body: unknown } {
  const openingId = openingOf(id);
  if (!openingId) return { status: 404, body: { code: "not_found", detail: "No element with that id is on this blueprint." } };
  const opening = SHEET[openingId]!;
  const type = typeof body.type === "string" ? typeAfter(opening.type, body.type) : opening.type;
  const height = body.height as { value: number } | undefined;
  const sill = body.sill as { value: number } | undefined;
  const width = typeof body.width_m === "number" ? body.width_m : undefined;
  // A sill on a door refuses the whole body, as the phase-1 route does (mutate sill_on_door).
  if (sill && type && DOORS.has(type)) {
    return {
      status: 422,
      body: { code: "invalid_request", reason: "sill_on_door", detail: "a door has no sill; sill_m is for windows" },
    };
  }
  if (width !== undefined && (width < 0.2 || width > 6)) {
    return { status: 422, body: { code: "width_out_of_range", message: "A door or window is between 0.2 and 6 metres wide." } };
  }
  return {
    status: 200,
    body: {
      id,
      feature_class: "opening",
      opening_id: openingId,
      resolved_from: id === openingId ? null : id,
      type,
      type_source: body.type ? "user" : "detector",
      tag: type && DOORS.has(type) ? "door" : "window",
      height_m: height ? 2.2 : null,
      height_units: null,
      sill_m: sill ? 0.9 : null,
      width_m: width ?? 0.8,
      pieces: opening.pieces.map((p) => ({ ...p, length_m: 0.9 })),
      revision: "rev-2",
    },
  };
}

/** Stub the API with a converted sheet `bp1`; `overrides` answer for particular ids. */
export function stubConvertedSheet(overrides: Record<string, ApiReply> = {}): ApiCall[] {
  return stubApi({
    "PATCH /v1/blueprints/bp1/features/*": (call) => {
      const id = call.path.split("/features/")[1]!;
      const override = overrides[id];
      if (override) return typeof override === "function" ? override(call) : override;
      return convertedReply(id, (call.body ?? {}) as Record<string, unknown>);
    },
  });
}

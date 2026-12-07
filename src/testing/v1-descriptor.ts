// SDK v2 changes how a tool descriptor is written, not what it says: schemas are JSON Schema 2020-12
// ($schema and nullable unions as `type: [T, "null"]` instead of draft-07 `anyOf`), and the 2025-11-25 experimental
// `execution: {taskSupport: "forbidden"}` is gone (tasks moved to an extension). asV1 writes a v2 descriptor the way
// SDK 1.30 did, so every pin recorded on v1 still checks the whole descriptor, words and fields alike.
const DRAFT_07 = "http://json-schema.org/draft-07/schema#";

function schemaAsV1(node: unknown, isMap = false): unknown {
  if (Array.isArray(node)) return node.map((n) => schemaAsV1(n));
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  // zod 4.1 wrote a schema's description first, zod 4.6 writes it last
  const entries = Object.entries(node as Record<string, unknown>);
  // (a `properties` map is names, not a schema: its order stays)
  if (!isMap) entries.sort(([a], [b]) => Number(b === "description") - Number(a === "description"));
  for (const [key, value] of entries) {
    if (key === "$schema") out[key] = DRAFT_07;
    else if (key === "type" && Array.isArray(value)) out.anyOf = value.map((type) => ({ type }));
    else out[key] = schemaAsV1(value, !isMap && (key === "properties" || key === "$defs" || key === "definitions"));
  }
  return out;
}

export function asV1<T>(tool: T): T {
  // key order as SDK 1.30 wrote it: the pins hash the JSON text
  const t = tool as Record<string, unknown>;
  const out: Record<string, unknown> = { name: t.name };
  if (t.title !== undefined) out.title = t.title;
  if (t.description !== undefined) out.description = t.description;
  out.inputSchema = schemaAsV1(t.inputSchema);
  if (t.outputSchema !== undefined) out.outputSchema = schemaAsV1(t.outputSchema);
  if (t.annotations !== undefined) out.annotations = t.annotations;
  out.execution = { taskSupport: "forbidden" };
  if (t._meta !== undefined) out._meta = t._meta;
  return out as T;
}

let sink: NodeJS.WriteStream = process.stdout;

/** Local stdio mode: stdout is the JSON-RPC transport, so log lines go to stderr. */
export function logToStderr(): void {
  sink = process.stderr;
}

type Level = "INFO" | "WARNING";

// email_claimed: read from a token whose signature did not verify, so it never fills `email`.
export type LogUser = { id?: string | null; email?: string | null; email_claimed?: string; email_verified?: false };

// Anyone can write an unverified token: only an address-shaped string, the rule the sign-in service applies to a typed address.
export function claimedEmail(raw: unknown): LogUser | undefined {
  if (typeof raw !== "string") return undefined;
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(raw)) return undefined;
  const email = raw.trim().toLowerCase();
  if (email.length > 254) return undefined;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { email_claimed: email, email_verified: false } : undefined;
}

const ONCE_WINDOW_MS = 3_600_000;
const ONCE_MAX_KEYS = 10_000;
const seen = new Map<string, number>();

/** True the first time a key is seen in an hour on this instance. */
export function once(key: string, now = Date.now()): boolean {
  const last = seen.get(key);
  if (last !== undefined && now - last < ONCE_WINDOW_MS) return false;
  seen.delete(key);
  // Oldest first: a flood of new keys pushes out stale ones, never the whole window of real callers.
  if (seen.size >= ONCE_MAX_KEYS) seen.delete(seen.keys().next().value as string);
  seen.set(key, now);
  return true;
}

const budgets = new Map<string, { start: number; used: number; suppressed: number }>();

export type Spend = { allow: boolean; capReached: boolean; closed?: { window_start: string; suppressed: number } };

/** At most `limit` lines of one kind an hour on this instance, whatever keys the caller rotates; says when it starts
 * hiding lines and, with the first line of the next window, how many it hid in the last one. */
export function spend(kind: string, limit: number, now = Date.now()): Spend {
  const b = budgets.get(kind);
  if (!b || now - b.start >= ONCE_WINDOW_MS) {
    budgets.set(kind, { start: now, used: 1, suppressed: 0 });
    const closed = b && b.suppressed > 0 ? { window_start: new Date(b.start).toISOString(), suppressed: b.suppressed } : undefined;
    return { allow: true, capReached: false, closed };
  }
  if (b.used < limit) {
    b.used += 1;
    return { allow: true, capReached: false };
  }
  b.suppressed += 1;
  return { allow: false, capReached: b.suppressed === 1 };
}

// Cloud Logging lifts severity and jsonPayload out of one JSON line on stdout. event_name is the
// key the sign-in service and the API layer already use, so queries join across the three services;
// user_data is the shape our log reader takes its email column from.
export function logEvent(eventName: string, data: Record<string, unknown>, user?: LogUser, severity: Level = "INFO"): void {
  const who = user && Object.fromEntries(Object.entries(user).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  sink.write(
    JSON.stringify({
      severity,
      event_name: eventName,
      event_data: data,
      ...(who && (who.id || who.email || who.email_claimed) ? { user_data: who } : {}),
    }) + "\n",
  );
}

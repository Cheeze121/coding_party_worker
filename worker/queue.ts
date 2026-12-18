// Which waiting submission to judge next. One submission is judged at a time,
// so plain first-come-first-served makes a 3-second solution wait behind
// several 2-minute ones.

export type Waiting = {
  id: string;
  userId: string;
  createdAt: Date;
  timeLimitMs: number;
};

/** Anything waiting longer than this goes first, so nothing waits forever. */
export const OVERDUE_MS = 5 * 60_000;
/** Problems with at least this time limit count as slow to judge. */
export const SLOW_LIMIT_MS = 3000;

/**
 * 1. overdue submissions, oldest first
 * 2. people with fewer submissions waiting
 * 3. problems that are quick to judge
 * 4. oldest first
 */
export function pickNext<T extends Waiting>(waiting: T[], now: number): T | null {
  const perUser = new Map<string, number>();
  for (const s of waiting) perUser.set(s.userId, (perUser.get(s.userId) ?? 0) + 1);
  const key = (s: T) => {
    const age = s.createdAt.getTime();
    return now - age > OVERDUE_MS
      ? [0, 0, 0, age]
      : [1, perUser.get(s.userId)!, s.timeLimitMs >= SLOW_LIMIT_MS ? 1 : 0, age];
  };
  let best: T | null = null;
  let bestKey: number[] = [];
  for (const s of waiting) {
    const k = key(s);
    const i = k.findIndex((v, j) => v !== bestKey[j]);
    if (!best || (i >= 0 && k[i] < bestKey[i])) {
      best = s;
      bestKey = k;
    }
  }
  return best;
}

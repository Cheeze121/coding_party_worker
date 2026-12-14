// In-memory cache of test data, so a problem's (possibly hundreds of MB of)
// test cases are downloaded from the DB once instead of on every submission.
//
// Freshness: each lookup fetches only the ordered test case ids (a few bytes
// each). The admin editor replaces test cases by deleting and re-creating
// them, which yields new ids, so any edit invalidates the cached copy. If you
// ever change test data in place with raw SQL, restart the worker.

import { prisma } from "../src/lib/db";
import type { JudgeCaseInput } from "./backends/types.js";

const BUDGET_BYTES =
  Number(process.env.WORKER_CACHE_MB ?? "768") * 1024 * 1024;
// Large cases can be ~20MB each; fetch a few at a time to keep each DB
// response small.
const FETCH_BATCH = 5;

interface Entry {
  key: string;
  cases: JudgeCaseInput[];
  bytes: number;
}

// Map iteration order is insertion order, so the first entry is the least
// recently used one.
const cache = new Map<string, Entry>();
let totalBytes = 0;

function drop(problemId: string) {
  const e = cache.get(problemId);
  if (!e) return;
  cache.delete(problemId);
  totalBytes -= e.bytes;
}

// Downloads in progress, so a submission that arrives while its problem is being
// preloaded waits for that download instead of holding a second copy.
const inflight = new Map<string, Promise<JudgeCaseInput[]>>();

export function getTestCases(problemId: string): Promise<JudgeCaseInput[]> {
  const running = inflight.get(problemId);
  if (running) return running;
  const p = loadTestCases(problemId).finally(() => inflight.delete(problemId));
  inflight.set(problemId, p);
  return p;
}

async function loadTestCases(problemId: string): Promise<JudgeCaseInput[]> {
  const ids = (
    await prisma.testCase.findMany({
      where: { problemId },
      orderBy: { index: "asc" },
      select: { id: true },
    })
  ).map((t) => t.id);
  const key = ids.join(",");

  const hit = cache.get(problemId);
  if (hit && hit.key === key) {
    cache.delete(problemId); // mark as most recently used
    cache.set(problemId, hit);
    return hit.cases;
  }
  drop(problemId);

  const started = Date.now();
  const cases: JudgeCaseInput[] = [];
  for (let i = 0; i < ids.length; i += FETCH_BATCH) {
    const rows = await prisma.testCase.findMany({
      where: { id: { in: ids.slice(i, i + FETCH_BATCH) } },
      orderBy: { index: "asc" },
      select: { index: true, input: true, expected: true },
    });
    cases.push(...rows);
  }
  // Test cases were replaced while we were downloading: use what we got for
  // this submission, but don't cache it.
  if (cases.length !== ids.length) return cases;

  const bytes = cases.reduce(
    (s, c) => s + c.input.length + c.expected.length,
    0,
  );
  cache.set(problemId, { key, cases, bytes });
  totalBytes += bytes;
  while (totalBytes > BUDGET_BYTES && cache.size > 1) {
    drop(cache.keys().next().value as string);
  }
  console.log(
    `[cache] loaded ${cases.length} test cases for ${problemId} ` +
      `(${(bytes / 1024 / 1024).toFixed(1)}MB, ${Date.now() - started}ms); ` +
      `cache ${(totalBytes / 1024 / 1024).toFixed(1)}MB / ${cache.size} problem(s)`,
  );
  return cases;
}

import "dotenv/config";
import { createServer } from "node:http";
import { prisma } from "../src/lib/db";
import { localBackend, localSelfTest } from "./backends/local.js";
import { judge0Backend } from "./backends/judge0.js";
import type { JudgeBackend } from "./backends/types.js";
import { getTestCases } from "./testcase-cache.js";
import { SCORING, timeLimitForLanguage } from "../src/lib/constants";

const POLL_MS = Number(process.env.WORKER_POLL_MS ?? "700");
const BACKEND_NAME = process.env.JUDGE_BACKEND ?? "local";
const backend: JudgeBackend =
  BACKEND_NAME === "judge0" ? judge0Backend : localBackend;

let running = true;

// Health endpoint for hosting platforms that probe the container (PORT set).
let selfTest: Record<string, unknown> | null = null;
if (process.env.PORT) {
  createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, backend: backend.name, selfTest }));
  }).listen(Number(process.env.PORT));
}

async function claimOne() {
  return prisma.$transaction(
    async (tx) => {
      const s = await tx.submission.findFirst({
        where: { status: "PENDING" },
        orderBy: { createdAt: "asc" },
      });
      if (!s) return null;
      // Conditional, so two workers can't both claim the same submission.
      const claimed = await tx.submission.updateMany({
        where: { id: s.id, status: "PENDING" },
        data: { status: "JUDGING" },
      });
      return claimed.count === 1 ? s : null;
    },
    // Generous timeout: a remote DB over a flaky connection can occasionally
    // take a few seconds per round trip — the default 5s was tight enough to
    // fail (and eventually take the connection down with it) under load.
    { timeout: 15_000, maxWait: 10_000 },
  );
}

async function judgeSubmission(submissionId: string) {
  const submission = await prisma.submission.findUnique({
    where: { id: submissionId },
    include: { problem: true, contest: { select: { scoringMode: true } } },
  });
  if (!submission) return;

  const { problem } = submission;
  const testCases = problem ? await getTestCases(problem.id) : [];
  if (!problem || testCases.length === 0) {
    await prisma.submission.update({
      where: { id: submissionId },
      data: {
        status: "ERROR",
        verdict: "IE",
        message: "이 문제에 테스트 케이스가 없습니다.",
        judgedAt: new Date(),
      },
    });
    return;
  }

  const result = await backend.judge({
    language: submission.language,
    source: submission.sourceCode,
    timeLimitMs: timeLimitForLanguage(submission.language, problem.timeLimitMs),
    memoryLimitMb: problem.memoryLimitMb,
    checker: problem.checker,
    cases: testCases,
    stopOnFirstFail: submission.contest?.scoringMode !== SCORING.IOI,
  });

  // floor: 100 points only when every case passed
  const score =
    result.total > 0 ? Math.floor((result.passed / result.total) * 100) : 0;

  const save = () => prisma.$transaction([
    prisma.submissionCase.deleteMany({ where: { submissionId } }),
    prisma.submissionCase.createMany({
      data: result.cases.map((c) => ({
        submissionId,
        index: c.index,
        verdict: c.verdict,
        timeMs: c.timeMs,
        memoryKb: c.memoryKb,
      })),
    }),
    prisma.submission.update({
      where: { id: submissionId },
      data: {
        status: result.verdict === "IE" ? "ERROR" : "DONE",
        verdict: result.verdict,
        timeMs: result.timeMs,
        memoryKb: result.memoryKb,
        passed: result.passed,
        total: result.total,
        score,
        message: result.message,
        judgedAt: new Date(),
      },
    }),
  ]);
  // The verdict is already known: don't turn a DB hiccup into "채점 오류".
  for (let attempt = 1; ; attempt++) {
    try {
      await save();
      break;
    } catch (err) {
      if (attempt >= 4) throw err;
      console.error(`[worker] saving ${submissionId} failed, retrying`, err);
      await sleep(1000 * attempt);
    }
  }

  console.log(
    `[judged] ${submissionId} ${submission.language} -> ${result.verdict} (${result.passed}/${result.total}) ${result.timeMs ?? "?"}ms`,
  );
}

async function main() {
  console.log(
    `[worker] backend=${backend.name} poll=${POLL_MS}ms — waiting for submissions...`,
  );

  if (backend === localBackend) {
    selfTest = await localSelfTest();
    console.log("[worker] self test", JSON.stringify(selfTest));
  }
  void preload();

  // Recover submissions abandoned by a previous crashed worker.
  const recovered = await prisma.submission.updateMany({
    where: { status: "JUDGING" },
    data: { status: "PENDING" },
  });
  if (recovered.count > 0)
    console.log(`[worker] requeued ${recovered.count} stuck submission(s)`);

  while (running) {
    let claimed;
    try {
      claimed = await claimOne();
    } catch (err) {
      console.error("[worker] claim error", err);
      await sleep(1000);
      continue;
    }

    if (!claimed) {
      await sleep(POLL_MS);
      continue;
    }

    try {
      await judgeSubmission(claimed.id);
    } catch (err) {
      console.error(`[worker] judge error for ${claimed.id}`, err);
      await prisma.submission
        .update({
          where: { id: claimed.id },
          data: {
            status: "ERROR",
            verdict: "IE",
            message: String(err).slice(0, 1000),
            judgedAt: new Date(),
          },
        })
        .catch(() => {});
    }
  }
}

/** Download the test data of running / upcoming contests ahead of time, so the
 * first submission to a problem with huge data doesn't hold up the queue. */
async function preload() {
  try {
    const now = Date.now();
    const problems = await prisma.problem.findMany({
      where: {
        contest: {
          endAt: { gt: new Date(now) },
          startAt: { lt: new Date(now + 24 * 3600_000) },
        },
      },
      orderBy: { order: "asc" },
      select: { id: true },
    });
    for (const p of problems) await getTestCases(p.id);
  } catch (err) {
    console.error("[worker] preload failed (will load on demand)", err);
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

process.on("SIGINT", () => {
  console.log("\n[worker] shutting down...");
  running = false;
  setTimeout(() => process.exit(0), 500);
});

main()
  .catch((err) => {
    console.error("[worker] fatal", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

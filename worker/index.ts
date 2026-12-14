import "dotenv/config";
import { createServer } from "node:http";
import { prisma } from "../src/lib/db";
import { localBackend } from "./backends/local.js";
import { judge0Backend } from "./backends/judge0.js";
import type { JudgeBackend } from "./backends/types.js";
import { getTestCases } from "./testcase-cache.js";
import { timeLimitForLanguage } from "../src/lib/constants";

const POLL_MS = Number(process.env.WORKER_POLL_MS ?? "700");
const BACKEND_NAME = process.env.JUDGE_BACKEND ?? "local";
const backend: JudgeBackend =
  BACKEND_NAME === "judge0" ? judge0Backend : localBackend;

// Health endpoint so the hosting platform can probe the container.
createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("ok");
}).listen(Number(process.env.PORT ?? "8000"));

let running = true;

async function claimOne() {
  return prisma.$transaction(
    async (tx) => {
      const s = await tx.submission.findFirst({
        where: { status: "PENDING" },
        orderBy: { createdAt: "asc" },
      });
      if (!s) return null;
      await tx.submission.update({
        where: { id: s.id },
        data: { status: "JUDGING" },
      });
      return s;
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
    include: { problem: true },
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
  });

  const score =
    result.total > 0 ? Math.round((result.passed / result.total) * 100) : 0;

  await prisma.$transaction([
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

  console.log(
    `[judged] ${submissionId} ${submission.language} -> ${result.verdict} (${result.passed}/${result.total}) ${result.timeMs ?? "?"}ms`,
  );
}

async function main() {
  console.log(
    `[worker] backend=${backend.name} poll=${POLL_MS}ms — waiting for submissions...`,
  );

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

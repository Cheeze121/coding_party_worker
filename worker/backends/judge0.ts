import { isSpecialChecker, runSpecialChecker } from "../checkers.js";
import {
  type JudgeBackend,
  type JudgeRequest,
  type JudgeResult,
  type JudgeCaseResult,
} from "./types.js";

const URL_BASE = (process.env.JUDGE0_URL ?? "http://localhost:2358").replace(
  /\/$/,
  "",
);
const AUTH = process.env.JUDGE0_AUTH_TOKEN ?? "";

function langId(language: string): number {
  const map: Record<string, string | undefined> = {
    c: process.env.JUDGE0_LANG_C ?? "50",
    cpp: process.env.JUDGE0_LANG_CPP ?? "54",
    python: process.env.JUDGE0_LANG_PYTHON ?? "71",
    java: process.env.JUDGE0_LANG_JAVA ?? "62",
  };
  const v = map[language];
  if (!v) throw new Error(`unknown language ${language}`);
  return Number(v);
}

function headers(): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" };
  if (AUTH) h["X-Auth-Token"] = AUTH;
  return h;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
const unb64 = (s: string | null | undefined) =>
  s ? Buffer.from(s, "base64").toString("utf8") : "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Judge0 status.id -> our verdict
function mapStatus(id: number): string {
  switch (id) {
    case 3:
      return "AC";
    case 4:
      return "WA";
    case 5:
      return "TLE";
    case 6:
      return "CE";
    case 7:
    case 8:
    case 9:
    case 10:
    case 11:
    case 12:
      return "RE";
    default:
      return "IE";
  }
}

export const judge0Backend: JudgeBackend = {
  name: "judge0",
  async judge(req: JudgeRequest): Promise<JudgeResult> {
    const language_id = langId(req.language);
    // judge0.conf caps the CPU limit at MAX_CPU_TIME_LIMIT=15s
    const cpu_time_limit = Math.min(15, Math.max(1, req.timeLimitMs / 1000));
    const memory_limit = Math.min(512_000, req.memoryLimitMb * 1024);
    // With a special checker Judge0 only runs the code (no expected_output, so
    // a clean run is status 3) and we judge stdout ourselves below.
    const special = isSpecialChecker(req.checker);

    const body = {
      submissions: req.cases.map((tc) => ({
        language_id,
        source_code: b64(req.source),
        stdin: b64(tc.input),
        expected_output: special ? undefined : b64(tc.expected),
        cpu_time_limit,
        wall_time_limit: Math.min(20, cpu_time_limit + 5),
        memory_limit,
        redirect_stderr_to_stdout: false,
      })),
    };

    const createRes = await fetch(
      `${URL_BASE}/submissions/batch?base64_encoded=true`,
      { method: "POST", headers: headers(), body: JSON.stringify(body) },
    );
    if (!createRes.ok) {
      return ie(req, `Judge0 제출 실패 (${createRes.status})`);
    }
    const created = (await createRes.json()) as {
      token?: string;
      error?: string;
    }[];
    const tokens = created.map((c) => c.token).filter(Boolean) as string[];
    if (tokens.length !== req.cases.length) {
      return ie(req, "Judge0 토큰 개수 불일치");
    }

    // poll
    const fields =
      "token,status_id,status,stdout,stderr,compile_output,message,time,memory";
    let results: Record<string, unknown>[] = [];
    for (let attempt = 0; attempt < 120; attempt++) {
      await sleep(attempt < 5 ? 400 : 1000);
      const res = await fetch(
        `${URL_BASE}/submissions/batch?base64_encoded=true&tokens=${tokens.join(
          ",",
        )}&fields=${fields}`,
        { headers: headers() },
      );
      if (!res.ok) continue;
      const json = (await res.json()) as {
        submissions: Record<string, unknown>[];
      };
      results = json.submissions;
      const done = results.every((r) => {
        const sid = Number(
          (r.status_id as number) ?? (r.status as { id: number })?.id,
        );
        return sid >= 3;
      });
      if (done) break;
    }

    if (results.length !== req.cases.length) {
      return ie(req, "Judge0 결과 수신 실패");
    }

    const cases: JudgeCaseResult[] = [];
    let maxTime = 0;
    let maxMem = 0;
    let passed = 0;
    let firstFail: { verdict: string; message: string } | null = null;

    for (let i = 0; i < req.cases.length; i++) {
      const r = results[i];
      const sid = Number(
        (r.status_id as number) ?? (r.status as { id: number })?.id,
      );
      let verdict = mapStatus(sid);
      if (special && verdict === "AC") {
        const tc = req.cases[i];
        const ok = runSpecialChecker(
          req.checker,
          tc.input,
          tc.expected,
          unb64(r.stdout as string),
        );
        verdict = ok ? "AC" : "WA";
      }
      const timeMs = r.time
        ? Math.round(parseFloat(r.time as string) * 1000)
        : null;
      const memoryKb = r.memory ? Math.round(Number(r.memory)) : null;
      if (timeMs) maxTime = Math.max(maxTime, timeMs);
      if (memoryKb) maxMem = Math.max(maxMem, memoryKb);

      cases.push({ index: req.cases[i].index, verdict, timeMs, memoryKb });

      if (verdict === "AC") {
        passed++;
      } else if (!firstFail) {
        const msg =
          verdict === "CE"
            ? unb64(r.compile_output as string)
            : unb64(r.stderr as string) || unb64(r.message as string);
        firstFail = {
          verdict,
          message: `${req.cases[i].index}번 테스트: ${verdict}\n${msg}`.trim(),
        };
        if (verdict === "CE") break;
      }
    }

    const verdict = firstFail ? firstFail.verdict : "AC";
    return {
      verdict,
      timeMs: maxTime || null,
      memoryKb: maxMem || null,
      passed,
      total: req.cases.length,
      message: firstFail ? truncate(firstFail.message, 5000) : null,
      cases,
    };
  },
};

function ie(req: JudgeRequest, message: string): JudgeResult {
  return {
    verdict: "IE",
    timeMs: null,
    memoryKb: null,
    passed: 0,
    total: req.cases.length,
    message,
    cases: [],
  };
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "\n... (생략됨)" : s;
}

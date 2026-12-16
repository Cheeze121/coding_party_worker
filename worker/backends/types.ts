import { isSpecialChecker, runSpecialChecker } from "../checkers.js";

export interface JudgeCaseInput {
  index: number;
  input: string;
  expected: string;
}

export interface JudgeRequest {
  language: string; // c | cpp | python | java
  source: string;
  timeLimitMs: number;
  memoryLimitMb: number;
  checker: string; // whitespace | exact | special checker name (worker/checkers.ts)
  cases: JudgeCaseInput[];
  /** ICPC: stop at the first failing case. IOI needs every case for partial
   * scores, so it keeps going (see MAX_TLE_CASES in local.ts). */
  stopOnFirstFail: boolean;
  /** Called after each case, so short "실행" requests can go in between the
   * cases of a long submission instead of waiting for all of it. */
  betweenCases?: () => Promise<void>;
}

/** Unscored runs of the user's code on their own inputs ("실행" button). */
export interface ExecuteRequest {
  language: string;
  source: string;
  inputs: string[];
  timeLimitMs: number;
  memoryLimitMb: number;
}

export interface ExecuteRunResult {
  verdict: string; // OK | RE | TLE | MLE
  stdout: string;
  stderr: string;
  timeMs: number | null;
  memoryKb: number | null;
}

export interface ExecuteResult {
  verdict: string; // OK | CE | IE | first failing run's verdict
  compileOutput: string | null;
  results: ExecuteRunResult[];
}

export interface JudgeCaseResult {
  index: number;
  verdict: string; // AC | WA | TLE | MLE | RE
  timeMs: number | null;
  memoryKb: number | null;
}

export interface JudgeResult {
  verdict: string; // AC | WA | TLE | MLE | RE | CE | IE
  timeMs: number | null;
  memoryKb: number | null;
  passed: number;
  total: number;
  message: string | null;
  cases: JudgeCaseResult[];
}

export interface JudgeBackend {
  name: string;
  judge(req: JudgeRequest): Promise<JudgeResult>;
  /** Not every backend can do unscored runs (Judge0 setup: not wired up). */
  execute?(req: ExecuteRequest): Promise<ExecuteResult>;
}

export function normalizeWhitespace(s: string): string {
  return s
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n+$/g, "");
}

export function compareOutput(
  got: string,
  expected: string,
  checker: string,
  input = "",
): boolean {
  if (isSpecialChecker(checker)) {
    return runSpecialChecker(checker, input, expected, got);
  }
  if (checker === "exact") {
    return got.replace(/\r\n/g, "\n") === expected.replace(/\r\n/g, "\n");
  }
  return normalizeWhitespace(got) === normalizeWhitespace(expected);
}

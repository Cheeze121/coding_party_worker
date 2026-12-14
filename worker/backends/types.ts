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

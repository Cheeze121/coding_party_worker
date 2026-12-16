// Shared string constants (SQLite has no enums).

export const ROLE = { USER: "USER", ADMIN: "ADMIN" } as const;
export type Role = (typeof ROLE)[keyof typeof ROLE];

export const SUB_STATUS = {
  PENDING: "PENDING",
  JUDGING: "JUDGING",
  DONE: "DONE",
  ERROR: "ERROR",
} as const;
export type SubStatus = (typeof SUB_STATUS)[keyof typeof SUB_STATUS];

// Verdicts. AC = accepted; everything else is a rejection.
export const VERDICT = {
  AC: "AC", // Accepted
  WA: "WA", // Wrong Answer
  TLE: "TLE", // Time Limit Exceeded
  MLE: "MLE", // Memory Limit Exceeded
  RE: "RE", // Runtime Error
  CE: "CE", // Compile Error
  IE: "IE", // Internal Error (judge failure)
} as const;
export type Verdict = (typeof VERDICT)[keyof typeof VERDICT];

export const VERDICT_LABEL: Record<string, string> = {
  AC: "맞았습니다",
  WA: "틀렸습니다",
  TLE: "시간 초과",
  MLE: "메모리 초과",
  RE: "런타임 에러",
  CE: "컴파일 에러",
  IE: "채점 오류",
  PENDING: "대기 중",
  JUDGING: "채점 중",
};

export const SCORING = { ICPC: "ICPC", IOI: "IOI" } as const;
export type Scoring = (typeof SCORING)[keyof typeof SCORING];

export const CHECKER = {
  WHITESPACE: "whitespace",
  EXACT: "exact",
  // Special judge for 산타의 선물 배달 (several optimal assignments are valid).
  // Implemented in worker/checkers.ts.
  SANTA_DELIVERY: "santa-delivery",
} as const;
export type Checker = (typeof CHECKER)[keyof typeof CHECKER];
export const CHECKER_LABEL: Record<Checker, string> = {
  whitespace: "공백 무시 (권장)",
  exact: "완전 일치",
  "santa-delivery": "스페셜 저지 · 산타의 선물 배달",
};

// Practice archive difficulty (1..5)
export const DIFFICULTY_LABEL: Record<number, string> = {
  1: "입문",
  2: "쉬움",
  3: "보통",
  4: "어려움",
  5: "매우 어려움",
};
export const DIFFICULTY_CLASS: Record<number, string> = {
  1: "bg-slate-500 text-white",
  2: "bg-holly text-white",
  3: "bg-sky-600 text-white",
  4: "bg-amber-600 text-white",
  5: "bg-berry text-white",
};

export function parseTags(s: string | null | undefined): string[] {
  return (s ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
}

export type Language = "c" | "cpp" | "python" | "java";

export const LANGUAGES: {
  id: Language;
  label: string;
  ext: string;
  mode: string;
}[] = [
  { id: "c", label: "C (GCC)", ext: "c", mode: "c" },
  { id: "cpp", label: "C++ (G++17)", ext: "cpp", mode: "cpp" },
  { id: "python", label: "Python 3", ext: "py", mode: "python" },
  { id: "java", label: "Java", ext: "java", mode: "java" },
];

export const LANGUAGE_IDS = LANGUAGES.map((l) => l.id) as Language[];

export function isLanguage(v: unknown): v is Language {
  return typeof v === "string" && (LANGUAGE_IDS as string[]).includes(v);
}

export const MAX_SOURCE_BYTES = 64 * 1024; // 64 KB
export const SUBMIT_COOLDOWN_MS = 10_000; // anti double-click / worker protection

// IDE "실행": one compile, then each input in turn.
export const RUN_MAX_INPUTS = 10;
export const RUN_MAX_INPUT_BYTES = 64 * 1024; // per input
export const RUN_COOLDOWN_MS = 1_500;

// Python runs far slower than C/C++, so the judge gives it this multiple of
// the problem's time limit (applied in worker/index.ts, shown on problem pages).
export const PYTHON_TIME_MULTIPLIER = 3;

export function timeLimitForLanguage(language: string, timeLimitMs: number) {
  return language === "python"
    ? timeLimitMs * PYTHON_TIME_MULTIPLIER
    : timeLimitMs;
}

/** "1.0초 (Python 3.0초)" */
export function formatTimeLimit(timeLimitMs: number) {
  const sec = (ms: number) => (ms / 1000).toFixed(1);
  return `${sec(timeLimitMs)}초 (Python ${sec(timeLimitForLanguage("python", timeLimitMs))}초)`;
}

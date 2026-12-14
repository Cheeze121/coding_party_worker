import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareOutput,
  type JudgeBackend,
  type JudgeRequest,
  type JudgeResult,
  type JudgeCaseResult,
} from "./types.js";

const IS_WIN = process.platform === "win32";
const PYTHON_BIN =
  process.env.PYTHON_BIN ?? (IS_WIN ? "python" : "python3");
const SLACK_MS = Number(process.env.LOCAL_JUDGE_SLACK_MS ?? "2000");
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

interface RunOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  wallMs: number;
  outputOverflow: boolean;
}

function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; input?: string; timeoutMs: number },
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      windowsHide: true,
    });

    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let timedOut = false;
    let outputOverflow = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout = Buffer.concat([stdout, d]);
      else {
        outputOverflow = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < 256 * 1024) stderr = Buffer.concat([stderr, d]);
    });

    child.on("error", () => {
      clearTimeout(timer);
      resolve({
        code: null,
        signal: null,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8") || "process spawn error",
        timedOut,
        wallMs: Date.now() - started,
        outputOverflow,
      });
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        code,
        signal,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
        timedOut,
        wallMs: Date.now() - started,
        outputOverflow,
      });
    });

    if (opts.input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.write(opts.input);
      child.stdin.end();
    } else {
      child.stdin.end();
    }
  });
}

interface Compiled {
  ok: boolean;
  message?: string;
  runCmd: string;
  runArgs: string[];
}

async function prepare(
  dir: string,
  language: string,
  source: string,
): Promise<Compiled> {
  const bin = IS_WIN ? join(dir, "prog.exe") : join(dir, "prog");

  if (language === "python") {
    await writeFile(join(dir, "main.py"), source);
    return { ok: true, runCmd: PYTHON_BIN, runArgs: [join(dir, "main.py")] };
  }

  if (language === "c" || language === "cpp") {
    const file = language === "c" ? "main.c" : "main.cpp";
    await writeFile(join(dir, file), source);
    const compiler = language === "c" ? "gcc" : "g++";
    const args =
      language === "c"
        ? ["-O2", "-w", "-o", bin, join(dir, file), "-lm"]
        : ["-O2", "-w", "-std=gnu++17", "-o", bin, join(dir, file)];
    const r = await run(compiler, args, { cwd: dir, timeoutMs: 20_000 });
    if (r.code !== 0) {
      return { ok: false, message: r.stderr || "컴파일 실패", runCmd: bin, runArgs: [] };
    }
    return { ok: true, runCmd: bin, runArgs: [] };
  }

  if (language === "java") {
    await writeFile(join(dir, "Main.java"), source);
    const r = await run("javac", ["-encoding", "UTF-8", join(dir, "Main.java")], {
      cwd: dir,
      timeoutMs: 25_000,
    });
    if (r.code !== 0) {
      return {
        ok: false,
        message: r.stderr || "컴파일 실패",
        runCmd: "java",
        runArgs: [],
      };
    }
    return {
      ok: true,
      runCmd: "java",
      runArgs: ["-XX:+UseSerialGC", "-Xss64m", "-cp", dir, "Main"],
    };
  }

  return { ok: false, message: `지원하지 않는 언어: ${language}`, runCmd: "", runArgs: [] };
}

export const localBackend: JudgeBackend = {
  name: "local",
  async judge(req: JudgeRequest): Promise<JudgeResult> {
    const dir = await mkdtemp(join(tmpdir(), "ccp-judge-"));
    const cases: JudgeCaseResult[] = [];
    let maxTime = 0;
    let passed = 0;

    try {
      const compiled = await prepare(dir, req.language, req.source);
      if (!compiled.ok) {
        return {
          verdict: "CE",
          timeMs: null,
          memoryKb: null,
          passed: 0,
          total: req.cases.length,
          message: truncate(compiled.message ?? "컴파일 에러", 5000),
          cases: [],
        };
      }

      const timeoutMs = req.timeLimitMs + SLACK_MS;

      for (const tc of req.cases) {
        const r = await run(compiled.runCmd, compiled.runArgs, {
          cwd: dir,
          input: tc.input,
          timeoutMs,
        });
        maxTime = Math.max(maxTime, Math.round(r.wallMs));

        let verdict: string;
        if (r.timedOut) verdict = "TLE";
        else if (r.outputOverflow) verdict = "RE";
        else if (r.code !== 0 || r.signal) verdict = "RE";
        else if (r.wallMs > req.timeLimitMs) verdict = "TLE";
        else if (compareOutput(r.stdout, tc.expected, req.checker, tc.input)) verdict = "AC";
        else verdict = "WA";

        if (verdict === "AC") passed++;
        cases.push({
          index: tc.index,
          verdict,
          timeMs: Math.round(r.wallMs),
          memoryKb: null,
        });

        if (verdict !== "AC") break; // stop at first failure (ICPC-style)
      }

      const failing = cases.find((c) => c.verdict !== "AC");
      const verdict = failing ? failing.verdict : "AC";
      const total = req.cases.length;

      return {
        verdict,
        timeMs: maxTime,
        memoryKb: null,
        passed,
        total,
        message:
          verdict === "AC"
            ? null
            : `${failing?.index}번 테스트에서 ${verdict}`,
        cases,
      };
    } catch (err) {
      return {
        verdict: "IE",
        timeMs: null,
        memoryKb: null,
        passed: 0,
        total: req.cases.length,
        message: truncate(String(err), 2000),
        cases,
      };
    } finally {
      rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },
};

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "\n... (생략됨)" : s;
}

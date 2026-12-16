import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chown, mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareOutput,
  type JudgeBackend,
  type JudgeRequest,
  type JudgeResult,
  type JudgeCaseResult,
  type ExecuteRequest,
  type ExecuteResult,
  type ExecuteRunResult,
} from "./types.js";

const IS_WIN = process.platform === "win32";
const PYTHON_BIN =
  process.env.PYTHON_BIN ?? (IS_WIN ? "python" : "python3");
const SLACK_MS = Number(process.env.LOCAL_JUDGE_SLACK_MS ?? "2000");
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

// With IOI scoring every case is run, but a too-slow program would then block the
// queue for (time limit x cases). After this many TLEs the rest count as failed.
const MAX_TLE_CASES = 5;
// The JVM itself needs memory on top of the heap the problem allows.
const JAVA_OVERHEAD_MB = 256;

// When the worker runs as root (the production container), submissions run as
// this unprivileged user instead, so they can't read the worker's environment
// (database URL) through /proc. Unset = run as the current user.
let runUser: { uid: number; gid: number } | null =
  !IS_WIN && process.getuid?.() === 0 && Number(process.env.JUDGE_UID) > 0
    ? {
        uid: Number(process.env.JUDGE_UID),
        gid: Number(process.env.JUDGE_GID ?? process.env.JUDGE_UID),
      }
    : null;

/** Submissions get only these variables, never DATABASE_URL etc. */
function childEnv(dir: string): NodeJS.ProcessEnv {
  const env: Record<string, string> = { PYTHONIOENCODING: "utf-8" };
  const keep = IS_WIN
    ? ["PATH", "Path", "SystemRoot", "windir", "PATHEXT", "ComSpec", "TEMP", "TMP"]
    : ["PATH", "LANG", "JAVA_HOME"];
  for (const k of keep) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  if (!IS_WIN) {
    env.HOME = dir;
    env.TMPDIR = dir;
  }
  return env as NodeJS.ProcessEnv;
}

/** Kill everything the submission user still has running (background forks). */
function killLeftovers() {
  if (!runUser) return;
  spawnSync("sh", ["-c", "kill -9 -1"], { ...runUser, stdio: "ignore" });
}

interface RunOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  wallMs: number;
  outputOverflow: boolean;
  memoryExceeded: boolean;
  memoryKb: number | null; // peak RSS; only measured on Linux
}

/** Peak resident memory of a live process in KB (Linux only). */
function peakRssKb(pid: number): number | null {
  try {
    const m = /^VmHWM:\s+(\d+) kB/m.exec(
      readFileSync(`/proc/${pid}/status`, "utf8"),
    );
    return m ? Number(m[1]) : null;
  } catch {
    return null; // already exited
  }
}

function run(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    input?: string;
    timeoutMs: number;
    memoryLimitMb?: number;
  },
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      windowsHide: true,
      env: childEnv(opts.cwd),
      detached: !IS_WIN, // own process group, so forks can be killed too
      ...(runUser ?? {}),
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let outputOverflow = false;
    let memoryExceeded = false;
    let memoryKb: number | null = null;
    let settled = false;
    let wallMs: number | null = null;
    let drainTimer: NodeJS.Timeout | undefined;

    const kill = () => {
      if (!IS_WIN && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          /* group already gone */
        }
      }
      child.kill("SIGKILL");
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);

    const memTimer =
      process.platform === "linux" && opts.memoryLimitMb
        ? setInterval(() => {
            const kb = child.pid ? peakRssKb(child.pid) : null;
            if (kb === null) return;
            memoryKb = Math.max(memoryKb ?? 0, kb);
            if (kb > opts.memoryLimitMb! * 1024 && !memoryExceeded) {
              memoryExceeded = true;
              kill();
            }
          }, 10)
        : undefined;

    const finish = (
      code: number | null,
      signal: NodeJS.Signals | null,
      fallbackErr = "",
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      clearInterval(memTimer);
      resolve({
        code,
        signal,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8") || fallbackErr,
        timedOut,
        wallMs: wallMs ?? Date.now() - started,
        outputOverflow,
        memoryExceeded,
        memoryKb,
      });
    };

    child.stdout.on("data", (d: Buffer) => {
      if (outBytes < MAX_OUTPUT_BYTES) {
        out.push(d);
        outBytes += d.length;
      } else if (!outputOverflow) {
        outputOverflow = true;
        kill();
      }
    });
    child.stderr.on("data", (d: Buffer) => {
      if (errBytes < 256 * 1024) {
        err.push(d);
        errBytes += d.length;
      }
    });

    child.on("error", () => finish(null, null, "process spawn error"));
    child.on("close", (code, signal) => finish(code, signal));
    // "close" waits for every holder of the pipes. A background process the
    // submission left behind would keep it from ever firing and hang the
    // worker, so give buffered output a moment to drain and then move on.
    child.on("exit", (code, signal) => {
      wallMs = Date.now() - started;
      clearTimeout(timer);
      kill();
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, 2000);
    });

    child.stdin.on("error", () => {});
    child.stdin.end(opts.input ?? "");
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
  memoryLimitMb: number,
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
      runArgs: [
        "-XX:+UseSerialGC",
        "-Xss64m",
        `-Xmx${memoryLimitMb}m`,
        "-cp",
        dir,
        "Main",
      ],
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
    let maxMem = 0;
    let passed = 0;
    let tleCount = 0;

    try {
      if (runUser) await chown(dir, runUser.uid, runUser.gid);
      const compiled = await prepare(
        dir,
        req.language,
        req.source,
        req.memoryLimitMb,
      );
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
          memoryLimitMb:
            req.memoryLimitMb +
            (req.language === "java" ? JAVA_OVERHEAD_MB : 0),
        });
        if (r.memoryKb) maxMem = Math.max(maxMem, r.memoryKb);
        maxTime = Math.max(maxTime, Math.round(r.wallMs));

        let verdict: string;
        if (r.memoryExceeded) verdict = "MLE";
        else if (r.timedOut) verdict = "TLE";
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
          memoryKb: r.memoryKb,
        });

        if (verdict === "TLE") tleCount++;
        if (verdict !== "AC" && req.stopOnFirstFail) break;
        if (tleCount >= MAX_TLE_CASES) break;
        if (req.betweenCases) await req.betweenCases();
      }

      const failing = cases.find((c) => c.verdict !== "AC");
      const verdict = failing ? failing.verdict : "AC";
      const total = req.cases.length;

      return {
        verdict,
        timeMs: maxTime,
        memoryKb: maxMem || null,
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
      killLeftovers();
      rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  },
};

// What a run sends back to the browser.
const RUN_STDOUT_CHARS = 64 * 1024;
const RUN_STDERR_CHARS = 8 * 1024;

/** Compile once and run the code on each of the user's inputs. */
async function execute(req: ExecuteRequest): Promise<ExecuteResult> {
  const dir = await mkdtemp(join(tmpdir(), "ccp-run-"));
  try {
    if (runUser) await chown(dir, runUser.uid, runUser.gid);
    const compiled = await prepare(dir, req.language, req.source, req.memoryLimitMb);
    if (!compiled.ok) {
      return {
        verdict: "CE",
        compileOutput: truncate(compiled.message ?? "컴파일 에러", RUN_STDERR_CHARS),
        results: [],
      };
    }
    const results: ExecuteRunResult[] = [];
    for (const input of req.inputs) {
      const r = await run(compiled.runCmd, compiled.runArgs, {
        cwd: dir,
        input,
        timeoutMs: req.timeLimitMs + SLACK_MS,
        memoryLimitMb:
          req.memoryLimitMb + (req.language === "java" ? JAVA_OVERHEAD_MB : 0),
      });
      let verdict = "OK";
      if (r.memoryExceeded) verdict = "MLE";
      else if (r.timedOut || r.wallMs > req.timeLimitMs) verdict = "TLE";
      else if (r.outputOverflow || r.code !== 0 || r.signal) verdict = "RE";
      let stderr = r.stderr;
      if (r.outputOverflow) stderr = "출력이 너무 많습니다 (16MB 초과).\n" + stderr;
      else if (verdict === "RE" && !stderr)
        stderr = r.signal
          ? `프로그램이 ${r.signal} 신호로 종료됐습니다.`
          : `종료 코드 ${r.code}`;
      results.push({
        verdict,
        stdout: truncate(r.stdout, RUN_STDOUT_CHARS),
        stderr: truncate(stderr, RUN_STDERR_CHARS),
        timeMs: Math.round(r.wallMs),
        memoryKb: r.memoryKb,
      });
      killLeftovers();
    }
    const failing = results.find((x) => x.verdict !== "OK");
    return { verdict: failing ? failing.verdict : "OK", compileOutput: null, results };
  } catch (err) {
    return { verdict: "IE", compileOutput: truncate(String(err), 2000), results: [] };
  } finally {
    killLeftovers();
    rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

localBackend.execute = execute;

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "\n... (생략됨)" : s;
}

/** Judge two tiny programs at startup. If running submissions as the separate
 * user doesn't work on this host, fall back to the current user: judging with
 * less isolation beats failing every submission. Reported on the health port. */
export async function localSelfTest(): Promise<Record<string, unknown>> {
  const judge = (body: string, memoryLimitMb: number) =>
    localBackend.judge({
      language: "cpp",
      source: `#include <cstdio>\n#include <vector>\nint main(){int a;if(scanf("%d",&a)!=1)return 1;${body}printf("%d\\n",a+1);}`,
      timeLimitMs: 5000,
      memoryLimitMb,
      checker: "whitespace",
      cases: [{ index: 1, input: "1\n", expected: "2\n" }],
      stopOnFirstFail: true,
    });

  let basic = (await judge("", 256)).verdict;
  let isolated = runUser !== null;
  if (basic !== "AC" && runUser) {
    console.error(`[worker] isolated run failed (${basic}); disabling JUDGE_UID`);
    runUser = null;
    isolated = false;
    basic = (await judge("", 256)).verdict;
  }
  const memory = (
    await judge("std::vector<char> v(300000000,1);a+=v[a]-1;", 64)
  ).verdict;
  return { basic, isolated, memoryLimit: memory === "MLE" };
}

import { spawn, execFile, type ChildProcessWithoutNullStreams } from "child_process";
import { t } from "./i18n";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { AGENTS, agentEnv, quoteForCmd, type AgentAdapter, type AgentEvent, type AgentId, type AgentRequest, type RateLimitInfo, type RunResult } from "./agents.ts";

export type { RateLimitInfo, RunResult, UsageWindow } from "./agents.ts";
export { parseRateLimit } from "./agents.ts";

const IS_WIN = process.platform === "win32";

export interface RunRequest extends AgentRequest {
  cwd: string;
}

export interface RunCallbacks {
  onInit?: (sessionId: string) => void;
  onRateLimit?: (info: RateLimitInfo) => void;
  onDelta?: (text: string) => void;
  onTool?: (name: string, summary: string) => void;
  onResult?: (r: RunResult) => void;
  onError?: (message: string) => void;
  onClose?: () => void;
}

export interface RunHandle {
  cancel(): void;
  readonly done: Promise<RunResult | null>;
}

/** Resolve an npm `.cmd` shim to the native exe it launches, so we can spawn without a shell. */
export function resolveExecutable(p: string): string {
  if (!IS_WIN || !p.toLowerCase().endsWith(".cmd") || !fs.existsSync(p)) return p;
  try {
    const shim = fs.readFileSync(p, "utf8");
    const m = shim.match(/"%dp0%\\([^"]+\.exe)"/i);
    if (m) {
      const exe = path.join(path.dirname(p), m[1]);
      if (fs.existsSync(exe)) return exe;
    }
  } catch {
    /* fall through to the shim itself */
  }
  return p;
}

/** Candidate install locations of one agent's CLI, most specific first. */
export function candidatePaths(agent: AgentAdapter = AGENTS.claude): string[] {
  return agent.installPaths({ home: os.homedir(), platform: process.platform, appData: process.env.APPDATA });
}

/** Find a CLI: known locations first, then `where`/`which` through a login shell. */
export async function detectAgent(agent: AgentAdapter): Promise<string | null> {
  for (const c of candidatePaths(agent)) if (fs.existsSync(c)) return resolveExecutable(c);
  return new Promise((resolve) => {
    const cmd = IS_WIN ? "where" : "/bin/sh";
    const args = IS_WIN ? [agent.command] : ["-lc", `command -v ${agent.command}`];
    execFile(cmd, args, { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const pick = lines.find((l) => /\.(exe|cmd)$/i.test(l)) ?? lines[0];
      resolve(pick ? resolveExecutable(pick) : null);
    });
  });
}

export function detectClaude(): Promise<string | null> {
  return detectAgent(AGENTS.claude);
}

export function buildEnv(stripApiKey: boolean, agent: AgentAdapter = AGENTS.claude): NodeJS.ProcessEnv {
  // With an API key in the environment a CLI bills the API instead of the subscription.
  return agentEnv(process.env, agent, stripApiKey, candidatePaths(agent).map((p) => path.dirname(p)), path.delimiter);
}

/** Claude Code's arguments (kept for callers and tests written before the other agents). */
export function buildArgs(req: Omit<RunRequest, "access"> & { access?: RunRequest["access"] }): string[] {
  return AGENTS.claude.args({ access: "read", ...req });
}

/** A Windows `.cmd` shim can only run through cmd.exe, which needs every argument quoted. */
function spawnPlan(exe: string, args: string[]): { file: string; args: string[]; shell: boolean } {
  const shell = IS_WIN && exe.toLowerCase().endsWith(".cmd");
  return shell ? { file: quoteForCmd(exe), args: args.map(quoteForCmd), shell } : { file: exe, args, shell };
}

/** The only place a CLI process is started. */
export function runAgent(agent: AgentAdapter, exePath: string, req: RunRequest, cb: RunCallbacks, opts: { stripApiKey?: boolean } = {}): RunHandle {
  const exe = resolveExecutable(exePath || agent.command);
  const plan = spawnPlan(exe, agent.args(req));
  let resolveDone!: (r: RunResult | null) => void;
  const done = new Promise<RunResult | null>((r) => (resolveDone = r));

  let proc: ChildProcessWithoutNullStreams;
  try {
    proc = spawn(plan.file, plan.args, {
      cwd: req.cwd,
      env: buildEnv(opts.stripApiKey ?? true, agent),
      shell: plan.shell,
      windowsHide: true,
    });
  } catch (err) {
    cb.onError?.(String(err));
    cb.onClose?.();
    resolveDone(null);
    return { cancel() {}, done };
  }

  const parser = agent.parser(req);
  let buf = "";
  let stderr = "";
  let result: RunResult | null = null;
  let cancelled = false;
  let spawnError = false;
  let reportedError = false;

  const emit = (events: AgentEvent[]) => {
    for (const e of events) {
      if (e.kind === "init") cb.onInit?.(e.sessionId);
      else if (e.kind === "delta") cb.onDelta?.(e.text);
      else if (e.kind === "tool") cb.onTool?.(e.name, e.summary);
      else if (e.kind === "rateLimit") cb.onRateLimit?.(e.info);
      else if (e.kind === "error") {
        reportedError = true;
        cb.onError?.(e.message);
      } else if (e.kind === "result") {
        const r = { ...e.result };
        if (r.turnLimit) r.text = t("error.turnLimit");
        result = r;
        cb.onResult?.(r);
      }
    }
  };
  const handle = (line: string) => {
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    emit(parser.line(m));
  };

  proc.stdout.on("data", (d: Buffer) => {
    buf += d.toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) handle(line);
    }
  });
  proc.stderr.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString("utf8")).slice(-4000);
  });
  proc.on("error", (err: NodeJS.ErrnoException) => {
    spawnError = true;
    cb.onError?.(err.code === "ENOENT" ? t("error.cliNotFound", { agent: agent.label }) : err.message);
  });
  proc.on("close", (code) => {
    if (buf.trim()) handle(buf.trim());
    if (!spawnError && !cancelled) emit(parser.end(code));
    if (!result && !spawnError && !reportedError) {
      if (cancelled) cb.onError?.(t("error.stopped"));
      else if (code !== 0) cb.onError?.(stderr.trim() || t("error.exitCode", { command: agent.command, code: String(code) }));
    }
    cb.onClose?.();
    resolveDone(result);
  });

  proc.stdin.on("error", () => {});
  proc.stdin.end(agent.stdin(req), "utf8");

  return {
    done,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (IS_WIN && proc.pid) spawn("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true });
      else proc.kill("SIGTERM");
    },
  };
}

/** `<cli> --version`, for the settings "Test" button. */
export function agentVersion(agent: AgentAdapter, exePath: string): Promise<string> {
  const plan = spawnPlan(resolveExecutable(exePath || agent.command), ["--version"]);
  return new Promise((resolve, reject) => {
    execFile(plan.file, plan.args, { windowsHide: true, shell: plan.shell, env: buildEnv(false, agent) }, (err, stdout) =>
      err ? reject(err instanceof Error ? err : new Error(`${agent.command} --version failed`)) : resolve(stdout.trim()),
    );
  });
}

export function agentById(id: AgentId): AgentAdapter {
  return AGENTS[id];
}

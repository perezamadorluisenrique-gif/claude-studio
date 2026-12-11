// Agent CLIs the plugin can drive. Pure: no Obsidian and no child_process, so
// every adapter's arguments and stream parser are tested under plain Node.
//
// One adapter per CLI. Adding an agent means one more entry in AGENTS: how to
// find it, which arguments a run gets, which environment variables are its API
// key, and how to turn its JSON stream into the plugin's events. The spawning
// itself stays in `runner.ts`, the single choke point.
//
// Flags were checked against each CLI's own docs and source on 2026-12-11:
// - Claude Code: code.claude.com/docs/en/cli-reference (`-p`, `--output-format
//   stream-json`, `--include-partial-messages`, `--tools`, `--permission-mode
//   acceptEdits`, `--settings`, `--add-dir`, `--resume`, `--max-turns`,
//   `--no-session-persistence`, `--strict-mcp-config`, `--append-system-prompt`).
// - Codex: learn.chatgpt.com/docs/non-interactive-mode and openai/codex
//   `codex-rs/exec/src/cli.rs` + `exec_events.rs` (`codex exec --json`,
//   `--sandbox read-only|workspace-write`, `--skip-git-repo-check`,
//   `--ephemeral`, `-m`, `resume <id>`, prompt `-` from stdin, CODEX_API_KEY).
// - Gemini CLI: google-gemini/gemini-cli `docs/cli/cli-reference.md`,
//   `docs/cli/headless.md`, `packages/core/src/output/types.ts` (headless when
//   stdin is not a TTY, `--output-format stream-json`, `--approval-mode
//   default|auto_edit`, `--skip-trust`, `-m`, `--resume <id>`,
//   `--include-directories`, GEMINI_API_KEY / GOOGLE_API_KEY).
// Assumptions that could not be verified are marked ASSUMED next to the code.

export type AgentId = "claude" | "codex" | "gemini";
export const AGENT_IDS: readonly AgentId[] = ["claude", "codex", "gemini"];

/** What a run may do with files: nothing, read the vault, or also write to it. */
export type Access = "none" | "read" | "write";

export interface AgentRequest {
  prompt: string;
  /** Instructions on top of the CLI's own. Claude gets them as a flag, the others inline. */
  system?: string;
  /** Already resolved from an alias; empty means the CLI's own default. */
  model?: string;
  access: Access;
  /** Claude's built-in tool names; only Claude can restrict tools one by one. */
  tools?: string[] | null;
  sessionId?: string;
  addDirs?: string[];
  maxTurns?: number;
  /** Quick actions don't need to clutter the CLI's resumable sessions. */
  persist?: boolean;
  /** Claude only: extra settings JSON (deny rules). */
  settings?: object;
}

export interface RunResult {
  text: string;
  sessionId: string;
  isError: boolean;
  costUsd: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  /** The run stopped at its turn limit. */
  turnLimit?: boolean;
}

/** One usage window as Claude Code reports it (`rate_limit_event`); utilization is 0..1, resetsAt in epoch seconds. */
export interface UsageWindow {
  utilization: number;
  resetsAt: number;
}

export interface RateLimitInfo {
  /** "allowed", "allowed_warning" or "rejected". */
  status: string;
  rateLimitType?: string;
  resetsAt?: number;
  windows: Record<string, UsageWindow>;
}

export type AgentEvent =
  | { kind: "init"; sessionId: string }
  | { kind: "delta"; text: string }
  | { kind: "tool"; name: string; summary: string }
  | { kind: "rateLimit"; info: RateLimitInfo }
  | { kind: "result"; result: RunResult }
  | { kind: "error"; message: string };

/** Turns one CLI's JSON lines into events. `end` runs once the process exits. */
export interface StreamParser {
  line(msg: unknown): AgentEvent[];
  end(exitCode: number | null): AgentEvent[];
}

export interface AgentAdapter {
  id: AgentId;
  /** Shown in settings and messages. */
  label: string;
  /** Program name looked up on PATH. */
  command: string;
  docsUrl: string;
  /** Removed from the environment when "Use my subscription" is on, so the CLI uses its own login. */
  apiKeyEnv: string[];
  /** Whether the plugin's never-send list reaches the CLI's own file tools (only Claude takes deny rules per run). */
  enforcesDenyRules: boolean;
  /** Whether the CLI reports usage limits in its stream (the usage view). */
  reportsUsage: boolean;
  args(req: AgentRequest): string[];
  /** What goes on stdin: the prompt never travels as an argument (length limits, shell quoting). */
  stdin(req: AgentRequest): string;
  parser(req: AgentRequest): StreamParser;
  /** Usual install locations, most specific first. */
  installPaths(env: InstallEnv): string[];
}

export interface InstallEnv {
  home: string;
  platform: string;
  appData?: string;
}

/* ------------------------------------------------------------------ */

const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];

/** The access a Claude-style tool list implies: `[]` none, a write tool write, anything else read. */
export function accessOf(tools: string[] | null | undefined): Access {
  if (!tools) return "read";
  if (!tools.length) return "none";
  return tools.some((t) => WRITE_TOOLS.includes(t)) ? "write" : "read";
}

export function basename(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? p;
}

/** For CLIs without a system-prompt flag: instructions first, clearly marked, then the request. */
export function inlineSystem(system: string | undefined, prompt: string): string {
  if (!system?.trim()) return prompt;
  return `<instructions>\n${system.trim()}\n</instructions>\n\n${prompt}`;
}

function npmPaths(name: string, env: InstallEnv, extra: string[]): string[] {
  const join = (...parts: string[]) => parts.join(env.platform === "win32" ? "\\" : "/");
  if (env.platform === "win32") {
    const appData = env.appData || join(env.home, "AppData", "Roaming");
    return [join(appData, "npm", `${name}.cmd`), ...extra];
  }
  return [...extra, `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, join(env.home, ".npm-global", "bin", name)];
}

/* ------------------------------------------------------------------ */
/* Claude Code                                                          */

interface RawRateLimit {
  status?: string;
  rateLimitType?: string;
  resetsAt?: number | string;
  unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: number | string } | null>;
}

export function parseRateLimit(m: { rate_limit_info?: RawRateLimit } | null | undefined): RateLimitInfo | null {
  const i = m?.rate_limit_info;
  if (!i) return null;
  const windows: Record<string, UsageWindow> = {};
  for (const [k, w] of Object.entries(i.unifiedWindows ?? {})) {
    if (typeof w?.utilization === "number") windows[k] = { utilization: w.utilization, resetsAt: Number(w.resetsAt) || 0 };
  }
  return { status: String(i.status ?? "allowed"), rateLimitType: i.rateLimitType, resetsAt: Number(i.resetsAt) || undefined, windows };
}

interface ToolInput {
  file_path?: unknown;
  absolute_path?: unknown;
  pattern?: unknown;
  path?: unknown;
  command?: unknown;
}

function summarizeInput(input: ToolInput | null | undefined): string {
  if (!input) return "";
  const file = input.file_path ?? input.absolute_path;
  if (typeof file === "string") return basename(file);
  for (const v of [input.pattern, input.path, input.command]) if (typeof v === "string") return v;
  return "";
}

interface ClaudeLine {
  type?: string;
  subtype?: string;
  session_id?: string;
  event?: { type?: string; delta?: { type?: string; text?: string } };
  message?: { content?: { type?: string; name?: string; input?: ToolInput; text?: string }[] };
  rate_limit_info?: RawRateLimit;
  result?: unknown;
  is_error?: boolean;
  total_cost_usd?: number;
  duration_ms?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/** Claude Code's arguments, unchanged from the single-CLI versions (the e2e spec checks them). */
export function claudeArgs(req: AgentRequest): string[] {
  // --strict-mcp-config: none of our runs use MCP, and loading the user's servers costs seconds per call.
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--strict-mcp-config"];
  if (req.model) args.push("--model", req.model);
  if (req.system) args.push("--append-system-prompt", req.system);
  if (req.tools) args.push("--tools", req.tools.join(","));
  // Print mode refuses edits it would have to ask about; a direct-edit run is allowed to make them.
  if (req.access === "write") args.push("--permission-mode", "acceptEdits");
  if (req.sessionId) args.push("--resume", req.sessionId);
  if (req.maxTurns) args.push("--max-turns", String(req.maxTurns));
  if (req.persist === false) args.push("--no-session-persistence");
  if (req.settings) args.push("--settings", JSON.stringify(req.settings));
  // --add-dir grants edits as well as reads, so a writing run never gets the sibling vaults.
  if (req.access !== "write") for (const d of req.addDirs ?? []) args.push("--add-dir", d);
  return args;
}

export function claudeParser(req: AgentRequest): StreamParser {
  let sessionId = req.sessionId ?? "";
  let streamed = false;
  return {
    line(raw) {
      const m = raw as ClaudeLine;
      const out: AgentEvent[] = [];
      if (m.type === "system" && m.subtype === "init") {
        sessionId = m.session_id ?? sessionId;
        out.push({ kind: "init", sessionId });
      } else if (m.type === "stream_event") {
        const d = m.event?.delta;
        if (m.event?.type === "content_block_delta" && d?.type === "text_delta" && d.text) {
          streamed = true;
          out.push({ kind: "delta", text: d.text });
        }
      } else if (m.type === "assistant") {
        for (const b of m.message?.content ?? []) {
          if (b.type === "tool_use") out.push({ kind: "tool", name: b.name ?? "", summary: summarizeInput(b.input) });
          // Without partial messages (older CLIs) the full text arrives here instead.
          else if (b.type === "text" && !streamed && b.text) out.push({ kind: "delta", text: b.text });
        }
        streamed = false;
      } else if (m.type === "rate_limit_event") {
        const info = parseRateLimit(m);
        if (info) out.push({ kind: "rateLimit", info });
      } else if (m.type === "result") {
        out.push({
          kind: "result",
          result: {
            text: typeof m.result === "string" ? m.result : "",
            sessionId: m.session_id ?? sessionId,
            isError: !!m.is_error || (!!m.subtype && m.subtype !== "success"),
            costUsd: m.total_cost_usd ?? 0,
            durationMs: m.duration_ms ?? 0,
            inputTokens: m.usage?.input_tokens ?? 0,
            outputTokens: m.usage?.output_tokens ?? 0,
            turnLimit: m.subtype === "error_max_turns" || undefined,
          },
        });
      }
      return out;
    },
    end: () => [],
  };
}

/* ------------------------------------------------------------------ */
/* OpenAI Codex CLI                                                     */

interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  changes?: { path?: string; kind?: string }[];
  status?: string;
  query?: string;
  tool?: string;
  server?: string;
  message?: string;
}

interface CodexLine {
  type?: string;
  thread_id?: string;
  item?: CodexItem;
  usage?: { input_tokens?: number; output_tokens?: number };
  error?: { message?: string };
  message?: string;
}

export function codexArgs(req: AgentRequest): string[] {
  // Options go before `resume`: a resumed run otherwise keeps the sandbox it was started with.
  const args = ["exec", "--json", "--skip-git-repo-check"];
  // Codex has no "no tools" switch; a tool-less run is read-only and told it has no tools.
  args.push("--sandbox", req.access === "write" ? "workspace-write" : "read-only");
  if (req.model) args.push("-m", req.model);
  if (req.persist === false) args.push("--ephemeral");
  // No --add-dir: for Codex it makes a folder writable. Sibling vaults are named in the prompt instead.
  if (req.sessionId) args.push("resume", req.sessionId);
  args.push("-");
  return args;
}

export function codexParser(req: AgentRequest): StreamParser {
  let sessionId = req.sessionId ?? "";
  const texts: string[] = [];
  let usage = { input: 0, output: 0 };
  let failure = "";
  let done = false;
  const started = Date.now();
  const result = (isError: boolean, text: string): AgentEvent => ({
    kind: "result",
    result: { text, sessionId, isError, costUsd: 0, durationMs: Date.now() - started, inputTokens: usage.input, outputTokens: usage.output },
  });
  return {
    line(raw) {
      const m = raw as CodexLine;
      const out: AgentEvent[] = [];
      const item = m.item;
      if (m.type === "thread.started" && m.thread_id) {
        sessionId = m.thread_id;
        out.push({ kind: "init", sessionId });
      } else if (m.type === "item.started" && item) {
        if (item.type === "command_execution") out.push({ kind: "tool", name: "Shell", summary: item.command ?? "" });
        else if (item.type === "web_search") out.push({ kind: "tool", name: "WebSearch", summary: item.query ?? "" });
        else if (item.type === "mcp_tool_call") out.push({ kind: "tool", name: item.tool ?? "MCP", summary: item.server ?? "" });
      } else if (m.type === "item.completed" && item) {
        if (item.type === "agent_message" && item.text) {
          // Codex sends a message whole when it is done, not token by token.
          out.push({ kind: "delta", text: (texts.length ? "\n\n" : "") + item.text });
          texts.push(item.text);
        } else if (item.type === "file_change") {
          for (const c of item.changes ?? []) out.push({ kind: "tool", name: "Edit", summary: basename(c.path ?? "") });
        }
      } else if (m.type === "turn.completed") {
        usage = { input: m.usage?.input_tokens ?? 0, output: m.usage?.output_tokens ?? 0 };
        done = true;
        out.push(result(false, texts.join("\n\n")));
      } else if (m.type === "turn.failed") {
        failure = m.error?.message ?? "";
        done = true;
        out.push(result(true, failure || texts.join("\n\n")));
      } else if (m.type === "error") {
        failure = m.message ?? m.error?.message ?? failure;
      }
      return out;
    },
    end(code) {
      if (done) return [];
      if (failure) return [{ kind: "error", message: failure }];
      // A run that exits cleanly without turn.completed still answered.
      if (code === 0 && texts.length) return [result(false, texts.join("\n\n"))];
      return [];
    },
  };
}

/* ------------------------------------------------------------------ */
/* Google Gemini CLI                                                    */

interface GeminiLine {
  type?: string;
  session_id?: string;
  role?: string;
  content?: string;
  delta?: boolean;
  tool_name?: string;
  parameters?: ToolInput;
  severity?: string;
  message?: string;
  status?: string;
  error?: { message?: string };
  stats?: { input_tokens?: number; output_tokens?: number; duration_ms?: number };
}

const GEMINI_TOOL_NAMES: Record<string, string> = {
  read_file: "Read",
  read_many_files: "Read",
  grep_search: "Grep",
  search_file_content: "Grep",
  glob: "Glob",
  list_directory: "Glob",
  write_file: "Write",
  replace: "Edit",
  run_shell_command: "Shell",
};

export function geminiArgs(req: AgentRequest): string[] {
  // Headless because stdin is a pipe; the prompt is read from it (gemini.tsx, isHeadlessMode).
  const args = ["--output-format", "stream-json", "--skip-trust"];
  // In headless mode tools that would ask are denied, so `default` reads but never writes;
  // `auto_edit` lets it edit files. Passed every time so the user's own default can't widen it.
  args.push("--approval-mode", req.access === "write" ? "auto_edit" : "default");
  if (req.model) args.push("-m", req.model);
  if (req.sessionId) args.push("--resume", req.sessionId);
  // One flag per folder: a vault path may contain a comma. Never in a writing run (the folders would become editable).
  if (req.access !== "write") for (const d of req.addDirs ?? []) args.push("--include-directories", d);
  return args;
}

export function geminiParser(req: AgentRequest): StreamParser {
  let sessionId = req.sessionId ?? "";
  let text = "";
  let done = false;
  let lastError = "";
  return {
    line(raw) {
      const m = raw as GeminiLine;
      const out: AgentEvent[] = [];
      if (m.type === "init") {
        sessionId = m.session_id ?? sessionId;
        out.push({ kind: "init", sessionId });
      } else if (m.type === "message" && m.role === "assistant" && m.content) {
        text += m.content;
        out.push({ kind: "delta", text: m.content });
      } else if (m.type === "tool_use") {
        const name = m.tool_name ?? "";
        out.push({ kind: "tool", name: GEMINI_TOOL_NAMES[name] ?? name, summary: summarizeInput(m.parameters) });
      } else if (m.type === "error" && m.severity === "error") {
        lastError = m.message ?? lastError;
      } else if (m.type === "result") {
        done = true;
        const isError = m.status === "error";
        out.push({
          kind: "result",
          result: {
            text: isError ? m.error?.message || lastError || text : text,
            sessionId,
            isError,
            costUsd: 0,
            durationMs: m.stats?.duration_ms ?? 0,
            inputTokens: m.stats?.input_tokens ?? 0,
            outputTokens: m.stats?.output_tokens ?? 0,
          },
        });
      }
      return out;
    },
    end(code) {
      if (done) return [];
      // Exit code 53 is Gemini's "turn limit exceeded" (docs/cli/headless.md).
      if (code === 53) return [{ kind: "result", result: { text, sessionId, isError: true, costUsd: 0, durationMs: 0, inputTokens: 0, outputTokens: 0, turnLimit: true } }];
      if (lastError) return [{ kind: "error", message: lastError }];
      return [];
    },
  };
}

/* ------------------------------------------------------------------ */

export const AGENTS: Record<AgentId, AgentAdapter> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    command: "claude",
    docsUrl: "https://code.claude.com/docs",
    apiKeyEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
    enforcesDenyRules: true,
    reportsUsage: true,
    args: claudeArgs,
    stdin: (req) => req.prompt,
    parser: claudeParser,
    installPaths: (env) =>
      env.platform === "win32"
        ? [`${env.home}\\.local\\bin\\claude.exe`, `${env.appData || env.home + "\\AppData\\Roaming"}\\npm\\claude.cmd`, `${env.home}\\.claude\\local\\claude.exe`]
        : [`${env.home}/.local/bin/claude`, `${env.home}/.claude/local/claude`, "/opt/homebrew/bin/claude", "/usr/local/bin/claude"],
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex",
    command: "codex",
    docsUrl: "https://developers.openai.com/codex",
    // CODEX_API_KEY is what `codex exec` reads; OPENAI_API_KEY is removed too so a stray key never wins over the ChatGPT login.
    apiKeyEnv: ["CODEX_API_KEY", "OPENAI_API_KEY"],
    enforcesDenyRules: false,
    reportsUsage: false,
    args: codexArgs,
    stdin: (req) => inlineSystem(req.system, req.prompt),
    parser: codexParser,
    installPaths: (env) => npmPaths("codex", env, env.platform === "win32" ? [] : [`${env.home}/.local/bin/codex`]),
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini",
    command: "gemini",
    docsUrl: "https://github.com/google-gemini/gemini-cli",
    // Both keys must be unset for "Sign in with Google" to be used (docs/get-started/authentication.mdx).
    apiKeyEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    enforcesDenyRules: false,
    reportsUsage: false,
    args: geminiArgs,
    stdin: (req) => inlineSystem(req.system, req.prompt),
    parser: geminiParser,
    installPaths: (env) => npmPaths("gemini", env, []),
  },
};

export interface ModelAliases {
  fast: string;
  write: string;
  chat: string;
}

/**
 * The model a run asks for. `fast`/`write`/`chat` come from the agent's own settings; a Claude
 * model name in an action note (haiku, sonnet, opus, claude-…) means the matching alias for the
 * other agents, so actions written for Claude keep working. Empty means the CLI's default.
 */
export function modelFor(agent: AgentId, m: string | undefined, aliases: ModelAliases): string {
  const name = (m ?? "").trim();
  if (!name || name === "fast") return aliases.fast;
  if (name === "write" || name === "chat") return aliases[name];
  if (agent !== "claude" && /^(claude-|haiku|sonnet|opus)/i.test(name)) return /haiku/i.test(name) ? aliases.fast : aliases.write;
  return name;
}

export function agentOf(id: string | undefined): AgentAdapter {
  return AGENTS[(AGENT_IDS as readonly string[]).includes(id ?? "") ? (id as AgentId) : "claude"];
}

/** Environment for a run: the user's own (so the CLI finds its login and PATH), minus the agent's API keys when asked. */
export function agentEnv(base: Record<string, string | undefined>, agent: AgentAdapter, stripApiKey: boolean, extraPath: string[], delimiter: string): Record<string, string | undefined> {
  const env = { ...base };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = [...extraPath, env[pathKey] ?? ""].filter(Boolean).join(delimiter);
  if (stripApiKey) for (const k of agent.apiKeyEnv) delete env[k];
  return env;
}

/** Quotes one argument for `cmd.exe`, which `spawn(..., { shell: true })` uses for a Windows `.cmd` shim. */
export function quoteForCmd(arg: string): string {
  if (arg !== "" && !/[\s"&|<>^%(),;!]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

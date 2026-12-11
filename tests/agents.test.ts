import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AGENTS,
  AGENT_IDS,
  accessOf,
  agentEnv,
  agentOf,
  claudeArgs,
  codexArgs,
  geminiArgs,
  inlineSystem,
  modelFor,
  quoteForCmd,
  type AgentEvent,
  type AgentRequest,
  type StreamParser,
} from "../src/agents.ts";

const req = (over: Partial<AgentRequest> = {}): AgentRequest => ({ prompt: "hola", access: "read", ...over });
const feed = (p: StreamParser, lines: unknown[], code: number | null = 0): AgentEvent[] => [...lines.flatMap((l) => p.line(l)), ...p.end(code)];
const text = (evs: AgentEvent[]) => evs.filter((e) => e.kind === "delta").map((e) => (e as { text: string }).text).join("");
const result = (evs: AgentEvent[]) => evs.find((e) => e.kind === "result") as Extract<AgentEvent, { kind: "result" }> | undefined;

test("every agent is registered once with a command and API key variables", () => {
  assert.deepEqual([...AGENT_IDS].sort(), Object.keys(AGENTS).sort());
  for (const id of AGENT_IDS) {
    assert.equal(AGENTS[id].id, id);
    assert.ok(AGENTS[id].command);
    assert.ok(AGENTS[id].apiKeyEnv.length);
  }
  assert.equal(agentOf("nope").id, "claude");
  assert.equal(agentOf("gemini").id, "gemini");
});

test("access follows the Claude tool list", () => {
  assert.equal(accessOf([]), "none");
  assert.equal(accessOf(["Read", "Grep"]), "read");
  assert.equal(accessOf(["Read", "Edit"]), "write");
  assert.equal(accessOf(null), "read");
});

/* ---- Claude Code ---- */

test("claude: the arguments the single-CLI versions used", () => {
  const args = claudeArgs(req({ model: "haiku", system: "S", tools: [], persist: false, settings: { a: 1 }, addDirs: ["/v2"], maxTurns: 3, sessionId: "s1" }));
  assert.deepEqual(args.slice(0, 6), ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--strict-mcp-config"]);
  assert.equal(args[args.indexOf("--model") + 1], "haiku");
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args[args.indexOf("--resume") + 1], "s1");
  assert.equal(args[args.indexOf("--settings") + 1], '{"a":1}');
  assert.ok(args.includes("--no-session-persistence"));
  assert.ok(args.includes("--add-dir"));
  assert.ok(!args.includes("--permission-mode"));
});

test("claude: a writing run accepts edits and never gets the sibling vaults", () => {
  const args = claudeArgs(req({ access: "write", tools: ["Read", "Edit", "Write"], addDirs: ["/other-vault"] }));
  assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits");
  assert.ok(!args.includes("--add-dir"));
});

test("claude: stream with partial deltas, a tool, usage and the result", () => {
  const evs = feed(AGENTS.claude.parser(req()), [
    { type: "system", subtype: "init", session_id: "abc" },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Ho" } } },
    { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "la" } } },
    { type: "assistant", message: { content: [{ type: "text", text: "Hola" }, { type: "tool_use", name: "Read", input: { file_path: "/v/Notes/A.md" } }] } },
    { type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 10 } } } },
    { type: "result", subtype: "success", result: "Hola", session_id: "abc", total_cost_usd: 0.01, duration_ms: 5, usage: { input_tokens: 3, output_tokens: 2 } },
  ]);
  assert.equal(text(evs), "Hola", "the assistant message does not repeat streamed text");
  assert.deepEqual(evs.find((e) => e.kind === "tool"), { kind: "tool", name: "Read", summary: "A.md" });
  assert.ok(evs.some((e) => e.kind === "rateLimit"));
  const r = result(evs)!.result;
  assert.equal(r.sessionId, "abc");
  assert.equal(r.costUsd, 0.01);
  assert.equal(r.isError, false);
});

test("claude: without partial messages the assistant text is the delta; max turns is flagged", () => {
  const evs = feed(AGENTS.claude.parser(req()), [
    { type: "assistant", message: { content: [{ type: "text", text: "Entero" }] } },
    { type: "result", subtype: "error_max_turns", result: "" },
  ]);
  assert.equal(text(evs), "Entero");
  assert.equal(result(evs)!.result.turnLimit, true);
  assert.equal(result(evs)!.result.isError, true);
});

/* ---- Codex ---- */

test("codex: exec --json, read-only sandbox, prompt from stdin", () => {
  const args = codexArgs(req({ model: "gpt-5", persist: false, addDirs: ["/other"] }));
  assert.deepEqual(args.slice(0, 3), ["exec", "--json", "--skip-git-repo-check"]);
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.equal(args[args.indexOf("-m") + 1], "gpt-5");
  assert.ok(args.includes("--ephemeral"));
  assert.ok(!args.includes("--add-dir"), "--add-dir would make the folder writable");
  assert.equal(args.at(-1), "-");
  assert.ok(!args.includes("hola"), "the prompt never travels as an argument");
});

test("codex: a resumed writing run puts its options before `resume <id>`", () => {
  const args = codexArgs(req({ access: "write", sessionId: "t-1" }));
  assert.equal(args[args.indexOf("--sandbox") + 1], "workspace-write");
  assert.ok(args.indexOf("--sandbox") < args.indexOf("resume"));
  assert.deepEqual(args.slice(-3), ["resume", "t-1", "-"]);
  assert.ok(!codexArgs(req()).includes("-m"), "no model means Codex's own default");
});

test("codex: system instructions travel inline on stdin", () => {
  assert.equal(AGENTS.codex.stdin(req({ system: "Be brief." })), "<instructions>\nBe brief.\n</instructions>\n\nhola");
  assert.equal(inlineSystem("  ", "p"), "p");
});

test("codex: JSONL stream to events", () => {
  const evs = feed(AGENTS.codex.parser(req()), [
    { type: "thread.started", thread_id: "0199" },
    { type: "turn.started" },
    { type: "item.started", item: { id: "item_1", type: "command_execution", command: "bash -lc ls", status: "in_progress" } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "bash -lc ls", status: "completed" } },
    { type: "item.completed", item: { id: "item_2", type: "file_change", changes: [{ path: "/v/Notes/B.md", kind: "update" }], status: "completed" } },
    { type: "item.completed", item: { id: "item_3", type: "agent_message", text: "Uno." } },
    { type: "item.completed", item: { id: "item_4", type: "agent_message", text: "Dos." } },
    { type: "turn.completed", usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122 } },
  ]);
  assert.deepEqual(evs[0], { kind: "init", sessionId: "0199" });
  assert.deepEqual(evs.filter((e) => e.kind === "tool"), [
    { kind: "tool", name: "Shell", summary: "bash -lc ls" },
    { kind: "tool", name: "Edit", summary: "B.md" },
  ]);
  assert.equal(text(evs), "Uno.\n\nDos.");
  const r = result(evs)!.result;
  assert.equal(r.text, "Uno.\n\nDos.");
  assert.equal(r.sessionId, "0199");
  assert.equal(r.inputTokens, 24763);
  assert.equal(r.isError, false);
  assert.equal(evs.filter((e) => e.kind === "result").length, 1);
});

test("codex: a failed turn is an error result; a stream error without a turn is an error", () => {
  const failed = feed(AGENTS.codex.parser(req()), [{ type: "turn.failed", error: { message: "quota" } }], 1);
  assert.equal(result(failed)!.result.isError, true);
  assert.equal(result(failed)!.result.text, "quota");
  const broken = feed(AGENTS.codex.parser(req()), [{ type: "error", message: "Not logged in" }], 1);
  assert.deepEqual(broken, [{ kind: "error", message: "Not logged in" }]);
});

/* ---- Gemini ---- */

test("gemini: headless stream-json, read-only approval, folders one flag each", () => {
  const args = geminiArgs(req({ model: "flash", sessionId: "g-1", addDirs: ["/a, b", "/c"] }));
  assert.deepEqual(args.slice(0, 3), ["--output-format", "stream-json", "--skip-trust"]);
  assert.equal(args[args.indexOf("--approval-mode") + 1], "default");
  assert.equal(args[args.indexOf("-m") + 1], "flash");
  assert.equal(args[args.indexOf("--resume") + 1], "g-1");
  assert.deepEqual(args.filter((a, i) => args[i - 1] === "--include-directories"), ["/a, b", "/c"]);
  assert.ok(!args.includes("-p"), "the prompt goes on stdin, which makes the CLI headless");
});

test("gemini: a writing run uses auto_edit and no extra folders", () => {
  const args = geminiArgs(req({ access: "write", addDirs: ["/c"] }));
  assert.equal(args[args.indexOf("--approval-mode") + 1], "auto_edit");
  assert.ok(!args.includes("--include-directories"));
});

test("gemini: stream-json to events", () => {
  const evs = feed(AGENTS.gemini.parser(req()), [
    { type: "init", timestamp: "t", session_id: "g-9", model: "gemini-2.5-flash" },
    { type: "message", timestamp: "t", role: "user", content: "hola" },
    { type: "tool_use", timestamp: "t", tool_name: "read_file", tool_id: "1", parameters: { absolute_path: "/v/Notes/C.md" } },
    { type: "tool_result", timestamp: "t", tool_id: "1", status: "success" },
    { type: "message", timestamp: "t", role: "assistant", content: "Bue", delta: true },
    { type: "message", timestamp: "t", role: "assistant", content: "nas", delta: true },
    { type: "error", timestamp: "t", severity: "warning", message: "slow" },
    { type: "result", timestamp: "t", status: "success", stats: { input_tokens: 9, output_tokens: 4, duration_ms: 1200 } },
  ]);
  assert.deepEqual(evs[0], { kind: "init", sessionId: "g-9" });
  assert.deepEqual(evs.find((e) => e.kind === "tool"), { kind: "tool", name: "Read", summary: "C.md" });
  assert.equal(text(evs), "Buenas", "the user's own message is not echoed");
  const r = result(evs)!.result;
  assert.equal(r.text, "Buenas");
  assert.equal(r.durationMs, 1200);
  assert.equal(r.isError, false);
});

test("gemini: error result, and exit code 53 is the turn limit", () => {
  const err = feed(AGENTS.gemini.parser(req()), [{ type: "result", status: "error", error: { type: "x", message: "auth" } }], 1);
  assert.equal(result(err)!.result.isError, true);
  assert.equal(result(err)!.result.text, "auth");
  const limit = feed(AGENTS.gemini.parser(req()), [], 53);
  assert.equal(result(limit)!.result.turnLimit, true);
});

/* ---- shared ---- */

test("models: aliases per agent, Claude names mapped for the others", () => {
  const aliases = { fast: "flash", write: "", chat: "pro" };
  assert.equal(modelFor("gemini", "fast", aliases), "flash");
  assert.equal(modelFor("gemini", undefined, aliases), "flash");
  assert.equal(modelFor("gemini", "chat", aliases), "pro");
  assert.equal(modelFor("gemini", "haiku", aliases), "flash");
  assert.equal(modelFor("gemini", "claude-sonnet-4-5", aliases), "");
  assert.equal(modelFor("gemini", "gemini-2.5-pro", aliases), "gemini-2.5-pro");
  assert.equal(modelFor("claude", "opus", { fast: "haiku", write: "sonnet", chat: "sonnet" }), "opus");
});

test("environment: each agent's API keys are removed only with Use my subscription", () => {
  const base = { PATH: "/usr/bin", ANTHROPIC_API_KEY: "a", CODEX_API_KEY: "c", OPENAI_API_KEY: "o", GEMINI_API_KEY: "g", GOOGLE_API_KEY: "k" };
  const codex = agentEnv(base, AGENTS.codex, true, ["/home/x/.local/bin"], ":");
  assert.equal(codex.CODEX_API_KEY, undefined);
  assert.equal(codex.OPENAI_API_KEY, undefined);
  assert.equal(codex.ANTHROPIC_API_KEY, "a", "another agent's key is left alone");
  assert.equal(codex.PATH, "/home/x/.local/bin:/usr/bin");
  const gemini = agentEnv(base, AGENTS.gemini, true, [], ":");
  assert.equal(gemini.GEMINI_API_KEY, undefined);
  assert.equal(gemini.GOOGLE_API_KEY, undefined);
  assert.equal(agentEnv(base, AGENTS.claude, false, [], ":").ANTHROPIC_API_KEY, "a");
  assert.equal(base.CODEX_API_KEY, "c", "the process environment is not modified");
});

test("install paths per platform", () => {
  const win = AGENTS.gemini.installPaths({ home: "C:\\Users\\Ana", platform: "win32", appData: "C:\\Users\\Ana\\AppData\\Roaming" });
  assert.deepEqual(win, ["C:\\Users\\Ana\\AppData\\Roaming\\npm\\gemini.cmd"]);
  const mac = AGENTS.codex.installPaths({ home: "/Users/ana", platform: "darwin" });
  assert.ok(mac.includes("/opt/homebrew/bin/codex"));
  assert.ok(AGENTS.claude.installPaths({ home: "/home/a", platform: "linux" }).includes("/home/a/.local/bin/claude"));
});

test("cmd.exe quoting for Windows .cmd shims", () => {
  assert.equal(quoteForCmd("stream-json"), "stream-json");
  assert.equal(quoteForCmd(""), '""');
  assert.equal(quoteForCmd("C:\\My Vault"), '"C:\\My Vault"');
  assert.equal(quoteForCmd('{"a":1}'), '"{""a"":1}"');
  assert.equal(quoteForCmd("a&b"), '"a&b"');
});

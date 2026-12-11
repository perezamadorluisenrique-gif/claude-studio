import { App, FileSystemAdapter, TFile, getAllTags } from "obsidian";
import { t } from "./i18n";
import type { StudioSettings } from "./settings";
import { detectAgent, runAgent, resolveExecutable, type RateLimitInfo, type RunCallbacks, type RunHandle, type RunRequest } from "./runner";
import { accessOf, agentOf, modelFor, type Access, type AgentAdapter, type AgentId } from "./agents.ts";
import { agentSettings } from "./settings";
import { denyRules, isExcludedPath, parsePatterns } from "./util";

const NO_TOOLS =
  "You have no tools in this run: do not search, read files or call functions, and never write tool-call markup. Everything you need is in the request; if something is missing, work with what is there.";

export type RunSpec = Omit<RunRequest, "cwd" | "settings" | "access"> & {
  label?: string;
  /** Defaults to what `tools` implies (none, read or write). */
  access?: Access;
  /** Run with this agent instead of the one picked in settings (the usage check is Claude's). */
  agent?: AgentId;
};

/** Everything that talks to the CLI goes through here so exclusions and status are applied once. */
export class Core {
  private active = new Set<RunHandle>();
  private listeners = new Set<(running: string[]) => void>();
  private labels = new Map<RunHandle, string>();
  /** Paths found by Detect at startup, per agent, when the settings leave the path empty. */
  detected: Partial<Record<AgentId, string>> = {};
  /** Receives the usage-limit snapshot every run reports. */
  usageSink?: (info: RateLimitInfo) => void;

  constructor(
    private app: App,
    private getSettings: () => StudioSettings,
  ) {}

  get settings() {
    return this.getSettings();
  }

  vaultPath(): string {
    const a = this.app.vault.adapter;
    return a instanceof FileSystemAdapter ? a.getBasePath() : "";
  }

  vaultName(): string {
    return this.app.vault.getName();
  }

  /** The agent CLI picked in settings. */
  agent(id?: AgentId): AgentAdapter {
    return agentOf(id ?? this.settings.agent);
  }

  cliPath(id?: AgentId): string {
    const a = this.agent(id);
    return resolveExecutable(agentSettings(this.settings, a.id).path || this.detected[a.id] || a.command);
  }

  /** Looks for the picked agent's CLI once, when its path is left empty. */
  detectInBackground() {
    const a = this.agent();
    if (agentSettings(this.settings, a.id).path || this.detected[a.id]) return;
    void detectAgent(a).then((p) => {
      if (p) this.detected[a.id] = p;
    });
  }

  claudePath(): string {
    return this.cliPath("claude");
  }

  model(m?: string, id?: AgentId): string {
    const a = this.agent(id);
    return modelFor(a.id, m, agentSettings(this.settings, a.id).models);
  }

  patterns(): string[] {
    return parsePatterns(this.settings.exclude);
  }

  excludedTags(): string[] {
    return this.settings.excludeTags
      .split(",")
      .map((t) => t.trim().replace(/^#/, "").toLowerCase())
      .filter(Boolean);
  }

  isExcluded(file: TFile | string): boolean {
    const p = typeof file === "string" ? file : file.path;
    if (isExcludedPath(p, this.patterns())) return true;
    const f = typeof file === "string" ? this.app.vault.getAbstractFileByPath(file) : file;
    const tags = this.excludedTags();
    if (!tags.length || !(f instanceof TFile)) return false;
    const cache = this.app.metadataCache.getFileCache(f);
    const own = (cache ? getAllTags(cache) ?? [] : []).map((t) => t.replace(/^#/, "").toLowerCase());
    return own.some((t) => tags.includes(t));
  }

  /** Notes excluded by tag can't be expressed as a static pattern, so they're listed by path. */
  denySettings(): object {
    const tagged = this.excludedTags().length
      ? this.app.vault
          .getMarkdownFiles()
          .filter((f) => !isExcludedPath(f.path, this.patterns()) && this.isExcluded(f))
          .map((f) => f.path)
      : [];
    return { permissions: { deny: denyRules(this.patterns(), tagged) } };
  }

  run(spec: RunSpec, cb: RunCallbacks): RunHandle {
    // Filled in once `runAgent` returns; `onClose` can fire before that, when it is still empty.
    const started: { handle?: RunHandle } = {};
    const close = cb.onClose;
    const wrapped: RunCallbacks = {
      ...cb,
      onRateLimit: (i) => {
        this.usageSink?.(i);
        cb.onRateLimit?.(i);
      },
      onClose: () => {
        if (started.handle) {
          this.active.delete(started.handle);
          this.labels.delete(started.handle);
        }
        this.emit();
        close?.();
      },
    };
    const agent = this.agent(spec.agent);
    const access = spec.access ?? accessOf(spec.tools);
    const handle = (started.handle = runAgent(
      agent,
      this.cliPath(agent.id),
      {
        ...spec,
        access,
        // Without this, tool-less runs sometimes "call" tools as plain text (seen in recaps).
        // The other CLIs can't switch their tools off, so for them it is the only guard.
        system: access === "none" ? [spec.system, NO_TOOLS].filter(Boolean).join("\n\n") : spec.system,
        model: this.model(spec.model, agent.id),
        cwd: this.vaultPath(),
        // Only Claude Code takes deny rules per run; the others are told the list in the chat prompt.
        settings: agent.enforcesDenyRules ? this.denySettings() : undefined,
      },
      wrapped,
      { stripApiKey: agentSettings(this.settings, agent.id).stripApiKey },
    ));
    this.active.add(handle);
    this.labels.set(handle, spec.label ?? t("work.working"));
    this.emit();
    return handle;
  }

  /** Promise form for one-shot calls (API, tags, titles). */
  async complete(spec: RunSpec): Promise<string> {
    let text = "";
    let error = "";
    const h = this.run(spec, {
      onDelta: (t) => (text += t),
      onError: (m) => (error = m),
    });
    const r = await h.done;
    if (!r) throw new Error(error || t("error.noResult"));
    if (r.isError) throw new Error(r.text || error || t("error.claudeError"));
    return r.text || text;
  }

  stopAll() {
    for (const h of [...this.active]) h.cancel();
  }

  running(): string[] {
    return [...this.labels.values()];
  }

  onChange(fn: (running: string[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    const r = this.running();
    for (const l of this.listeners) l(r);
  }
}

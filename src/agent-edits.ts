import { TFile, normalizePath, type TAbstractFile } from "obsidian";
import { t } from "./i18n";
import type ClaudeStudio from "./main";
import { DiffModal } from "./ui/diff";
import { applyProposal, safeVaultPath, snapshotPlan, turnChanges, TEXT_EXT, type ApplyError, type FileChange, type FileState, type Proposal } from "./edits.ts";
import { findWikiLinks } from "./util";
import { brokenLinks } from "./editor/inline";

/** Text snapshotted before a direct-edit turn, in total. Larger vaults keep the rest as stamps only. */
const SNAPSHOT_BUDGET = 50 * 1024 * 1024;
/** Obsidian notices a file written by another process a moment later: wait at least this long, and until the vault is quiet. */
const SETTLE_MS = 700;
const QUIET_MS = 500;
const MAX_WAIT_MS = 3000;

const isText = (path: string) => (TEXT_EXT as readonly string[]).includes(path.split(".").pop()?.toLowerCase() ?? "");
const stamp = (f: TFile) => `${f.stat.mtime}:${f.stat.size}`;

async function readAll(plugin: ClaudeStudio, files: TFile[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (let i = 0; i < files.length; i += 64) {
    const batch = files.slice(i, i + 64);
    const texts = await Promise.all(batch.map((f) => plugin.app.vault.read(f).catch(() => undefined)));
    batch.forEach((f, k) => texts[k] !== undefined && out.set(f.path, texts[k]));
  }
  return out;
}

/**
 * Direct-edit mode: snapshot the vault before an agent turn, watch what it touches,
 * and list every file the turn added, changed or deleted, with its content before.
 */
export class TurnRecorder {
  private touched = new Set<string>();
  private refs: (() => void)[] = [];
  private lastEvent = 0;

  private constructor(
    private plugin: ClaudeStudio,
    private before: Map<string, FileState>,
  ) {
    const vault = plugin.app.vault;
    const add = (f: TAbstractFile) => {
      this.touched.add(f.path);
      this.lastEvent = Date.now();
    };
    const evs = [
      vault.on("create", add),
      vault.on("modify", add),
      vault.on("delete", add),
      vault.on("rename", (f, old) => {
        add(f);
        this.touched.add(old);
      }),
    ];
    this.refs = evs.map((r) => () => vault.offref(r));
  }

  static async start(plugin: ClaudeStudio): Promise<TurnRecorder> {
    const files = plugin.app.vault.getFiles();
    const plan = snapshotPlan(files.map((f) => ({ path: f.path, size: f.stat.size })), SNAPSHOT_BUDGET);
    const texts = await readAll(plugin, files.filter((f) => plan.has(f.path)));
    const before = new Map<string, FileState>();
    for (const f of files) before.set(f.path, { stamp: stamp(f), text: texts.get(f.path) });
    return new TurnRecorder(plugin, before);
  }

  /** Stops watching and returns what changed, each change logged in History so it can be reverted. */
  async finish(model: string): Promise<FileChange[]> {
    const t0 = Date.now();
    while (Date.now() - t0 < MAX_WAIT_MS) {
      await sleep(200);
      if (Date.now() - t0 >= SETTLE_MS && Date.now() - this.lastEvent >= QUIET_MS) break;
    }
    this.refs.forEach((off) => off());
    const files = this.plugin.app.vault.getFiles();
    const changed = files.filter((f) => {
      const b = this.before.get(f.path);
      return !b || b.stamp !== stamp(f) || this.touched.has(f.path);
    });
    const texts = await readAll(this.plugin, changed.filter((f) => isText(f.path)));
    const after = new Map<string, FileState>();
    for (const f of files) {
      const b = this.before.get(f.path);
      after.set(f.path, changed.includes(f) ? { stamp: stamp(f), text: texts.get(f.path) } : { stamp: stamp(f), text: b?.text });
    }
    const changes = turnChanges(this.before, after, this.touched);
    for (const c of changes) {
      const revertible = c.kind === "added" || c.before !== undefined;
      const entry = await this.plugin.history.add({
        action: t("edits.historyAction"),
        file: c.path,
        model,
        costUsd: 0,
        durationMs: 0,
        status: "applied",
        prompt: "",
        result: c.after ?? "",
        ...(revertible ? { before: c.kind === "added" ? "" : c.before, after: c.after ?? "" } : {}),
      });
      c.historyId = entry.id;
    }
    // Contents live in History (capped there); the chat keeps only the list.
    return changes.map(({ path, kind, historyId }) => ({ path, kind, historyId }));
  }

  cancel() {
    this.refs.forEach((off) => off());
  }
}

function sleep(ms: number) {
  return new Promise((r) => window.setTimeout(r, ms));
}

async function ensureFolder(plugin: ClaudeStudio, path: string) {
  const dir = path.split("/").slice(0, -1).join("/");
  if (!dir || plugin.app.vault.getAbstractFileByPath(dir)) return;
  const parts = dir.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const p = parts.slice(0, i).join("/");
    if (!plugin.app.vault.getAbstractFileByPath(p)) await plugin.app.vault.createFolder(p);
  }
}

/** Writes `text` to `path`, creating the note (and its folders) if needed; open editors keep undo. */
export async function writeNote(plugin: ClaudeStudio, path: string, text: string): Promise<void> {
  const file = plugin.app.vault.getAbstractFileByPath(path);
  if (file instanceof TFile) return plugin.actions.applyWholeNote(file, text);
  await ensureFolder(plugin, path);
  await plugin.app.vault.create(path, text);
}

export type ReviewOutcome = "accepted" | "cancelled" | "changed" | ApplyError;

/** Review mode: show one proposal's diff and write it only if the user accepts. */
export async function reviewProposal(plugin: ClaudeStudio, p: Proposal, model: string): Promise<ReviewOutcome> {
  const path = safeVaultPath(p.path);
  if (!path || !isText(path)) return "unsafePath";
  const norm = normalizePath(path);
  if (plugin.core.isExcluded(norm)) return "excluded";
  const file = plugin.app.vault.getAbstractFileByPath(norm);
  if (file && !(file instanceof TFile)) return "unsafePath";
  const current = file instanceof TFile ? await plugin.actions.readCurrent(file) : null;
  const r = applyProposal(current, p);
  if ("error" in r) return r.error;
  const oldLinks = new Set(findWikiLinks(current ?? "").map((l) => l.target));
  const newBroken = norm.endsWith(".md") ? brokenLinks(plugin.app, r.after, norm).filter((x) => !oldLinks.has(x)) : [];
  const ok = await new DiffModal(plugin.app, {
    title: t("edits.reviewTitle", { name: norm }),
    before: current ?? "",
    after: r.after,
    applyLabel: t("edits.accept"),
    note: current === null ? t("edits.newNote") : undefined,
    warning: newBroken.length ? t("diff.newBrokenLinks", { links: newBroken.join(", ") }) : undefined,
  }).open_();
  if (!ok) return "cancelled";
  // The note may have changed while the diff was open.
  const fileNow = plugin.app.vault.getAbstractFileByPath(norm);
  const now = fileNow instanceof TFile ? await plugin.actions.readCurrent(fileNow) : fileNow ? undefined : null;
  if (now !== current) return "changed";
  await writeNote(plugin, norm, r.after);
  const entry = await plugin.history.add({ action: t("edits.historyAction"), file: norm, model, costUsd: 0, durationMs: 0, status: "applied", prompt: "", result: r.after, before: current ?? "", after: r.after });
  p.historyId = entry.id;
  return "accepted";
}

/** Puts one History entry's file back as it was before (also recreating a deleted note). */
export async function revertEntry(plugin: ClaudeStudio, historyId: string): Promise<boolean> {
  await plugin.history.load();
  const e = plugin.history.entries.find((x) => x.id === historyId);
  if (!e?.file || e.before === undefined || e.status === "reverted") return false;
  const file = plugin.app.vault.getAbstractFileByPath(e.file);
  if (e.before === "") {
    if (file instanceof TFile) await plugin.app.fileManager.trashFile(file);
  } else await writeNote(plugin, e.file, e.before);
  await plugin.history.update(e.id, { status: "reverted" });
  return true;
}

/** Whether a History entry still has what a revert needs. */
export function canRevert(plugin: ClaudeStudio, historyId?: string): boolean {
  const e = historyId ? plugin.history.entries.find((x) => x.id === historyId) : undefined;
  return !!e && e.before !== undefined && e.status !== "reverted";
}

/** Short description of the never-send list for agents whose CLI can't take deny rules. */
export function exclusionNote(plugin: ClaudeStudio): string {
  const pats = plugin.core.patterns();
  const tags = plugin.core.excludedTags();
  if (!pats.length && !tags.length) return "";
  const tagged = tags.length
    ? plugin.app.vault
        .getMarkdownFiles()
        .filter((f) => plugin.core.isExcluded(f))
        .map((f) => f.path)
        .slice(0, 200)
    : [];
  const list = [...new Set([...pats, ...tagged])];
  return list.length
    ? `Never open, read, search inside, quote or change these private notes and folders, even if asked: ${list.join("; ")}.`
    : "";
}

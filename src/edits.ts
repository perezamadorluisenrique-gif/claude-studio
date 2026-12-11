// Agent edits made from the chat. Pure: no Obsidian, so parsing, applying and
// change detection are tested under plain Node.
//
// Two modes:
// - review (default): the agent keeps read-only access and writes its changes
//   as <cs-edit> blocks in its answer. Nothing touches the vault until the user
//   accepts a change after seeing its diff. This works the same for every CLI,
//   because no CLI ever gets write access.
// - direct: the agent edits with its own tools. Every note is snapshotted before
//   the turn, so the changed files are listed afterwards and can be reverted at once.

export type ChatEditMode = "off" | "review" | "direct";

export interface Patch {
  find: string;
  replace: string;
}

export interface RawProposal {
  path: string;
  /** Whole new content, or find/replace pairs applied to the current text. */
  content?: string;
  patches?: Patch[];
}

export type ProposalStatus = "pending" | "accepted" | "rejected" | "failed";

export interface Proposal extends RawProposal {
  id: string;
  status: ProposalStatus;
  /** Why it could not be applied, as a message key suffix. */
  error?: ApplyError;
  historyId?: string;
}

export type ApplyError = "unsafePath" | "notFound" | "ambiguous" | "missingFile" | "excluded" | "empty";

/** Told to the agent in review mode. English on purpose: it is a prompt, not interface text. */
export const PROPOSAL_INSTRUCTIONS = [
  "You cannot write files directly. To change a note or create one, propose the change in your answer with this exact format, and the user will review a diff and accept or reject it:",
  '<cs-edit path="Folder/Note name.md">',
  "<find>exact text currently in the note</find>",
  "<replace>the text that replaces it</replace>",
  "</cs-edit>",
  "Repeat <find>/<replace> pairs inside one block for several changes to the same note; each <find> must match the note exactly once, so include enough surrounding text. To create a note, or to rewrite a short note entirely, put the whole new content inside the block instead of <find>/<replace> pairs.",
  "Paths are relative to the vault root and use forward slashes. Read a note before proposing a change to it. Outside the blocks, say in one or two sentences what you changed and why; never claim a change is already saved.",
].join("\n");

const BLOCK = /<cs-edit\s+path\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\/cs-edit>/g;
const PAIR = /<find>([\s\S]*?)<\/find>\s*<replace>([\s\S]*?)<\/replace>/g;

/** One leading and one trailing newline belong to the tags, not to the text. */
function trimTagNewlines(s: string): string {
  return s.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}

/** Pulls the proposals out of an answer and returns the answer without them. */
export function parseProposals(text: string): { text: string; proposals: RawProposal[] } {
  const proposals: RawProposal[] = [];
  const cleaned = text.replace(BLOCK, (_m, rawPath: string, body: string) => {
    const pairs = [...body.matchAll(PAIR)].map((m) => ({ find: trimTagNewlines(m[1]), replace: trimTagNewlines(m[2]) }));
    if (pairs.length) proposals.push({ path: rawPath.trim(), patches: pairs });
    else {
      const content = trimTagNewlines(body);
      proposals.push({ path: rawPath.trim(), content: content.endsWith("\n") ? content : content + "\n" });
    }
    return "";
  });
  return { text: cleaned.replace(/\n{3,}/g, "\n\n").trim(), proposals };
}

/** What to show while an answer is still streaming: finished blocks and a half-written one are hidden. */
export function streamingView(text: string): string {
  const done = parseProposals(text).text;
  const open = done.search(/<cs-edit\b/);
  return open >= 0 ? done.slice(0, open).trimEnd() : done;
}

/** A vault-relative path the agent may write, or null (absolute, `..`, hidden folders like `.obsidian`). */
export function safeVaultPath(raw: string): string | null {
  let p = raw.trim().replace(/\\/g, "/");
  if (!p || p.startsWith("/") || /^[a-zA-Z]:/.test(p) || p.includes("\0")) return null;
  p = p.replace(/^(\.\/)+/, "").replace(/\/{2,}/g, "/");
  const parts = p.split("/");
  if (parts.some((s) => s === "" || s === "." || s === ".." || s.startsWith("."))) return null;
  return p;
}

function count(hay: string, needle: string): number {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

/**
 * The text a proposal leads to, given the note as it is now (`null` when it doesn't exist).
 * Find/replace pairs need an existing note and an exact, unique match each.
 */
export function applyProposal(current: string | null, p: RawProposal): { after: string } | { error: ApplyError } {
  if (p.content !== undefined) return p.content.trim() || current !== null ? { after: p.content } : { error: "empty" };
  if (current === null) return { error: "missingFile" };
  let text = current;
  for (const { find, replace } of p.patches ?? []) {
    if (!find) return { error: "notFound" };
    const n = count(text, find);
    if (n === 0) {
      // Models often drop or add trailing spaces and CRLF; retry on normalized line ends once.
      const norm = text.replace(/\r\n/g, "\n");
      if (norm !== text && count(norm, find) === 1) {
        text = norm.replace(find, () => replace);
        continue;
      }
      return { error: "notFound" };
    }
    if (n > 1) return { error: "ambiguous" };
    text = text.replace(find, () => replace);
  }
  return { after: text };
}

/* ------------------------------------------------------------------ */
/* Direct mode: what one agent turn changed                             */

export type ChangeKind = "added" | "modified" | "deleted";

export interface FileChange {
  path: string;
  kind: ChangeKind;
  /** Content before the turn; undefined when there was no snapshot (binary or over the size cap). */
  before?: string;
  after?: string;
  historyId?: string;
  reverted?: boolean;
}

/** One file as seen before or after a turn: its stamp (mtime and size) and, for text, its content. */
export interface FileState {
  stamp: string;
  text?: string;
}

/** Compares two views of the vault. A file counts as changed when its stamp or its text differs. */
export function turnChanges(before: Map<string, FileState>, after: Map<string, FileState>, touched: Iterable<string> = []): FileChange[] {
  const paths = new Set<string>([...touched]);
  for (const [p, s] of after) {
    const b = before.get(p);
    if (!b || b.stamp !== s.stamp) paths.add(p);
  }
  for (const p of before.keys()) if (!after.has(p)) paths.add(p);
  const out: FileChange[] = [];
  for (const p of [...paths].sort()) {
    const b = before.get(p);
    const a = after.get(p);
    if (!b && !a) continue;
    if (b && a && b.text !== undefined && a.text !== undefined && b.text === a.text) continue;
    if (b && a && b.text === undefined && b.stamp === a.stamp) continue;
    out.push({ path: p, kind: !b ? "added" : !a ? "deleted" : "modified", before: b?.text, after: a?.text });
  }
  return out;
}

/** Which files of a vault get a text snapshot before a direct-edit turn: text formats, smallest first, within a total budget. */
export function snapshotPlan(files: { path: string; size: number }[], budget: number, textExt: readonly string[] = TEXT_EXT): Set<string> {
  const picked = new Set<string>();
  let used = 0;
  const text = files.filter((f) => textExt.includes(ext(f.path))).sort((a, b) => a.size - b.size);
  for (const f of text) {
    if (used + f.size > budget) break;
    used += f.size;
    picked.add(f.path);
  }
  return picked;
}

export const TEXT_EXT = ["md", "canvas", "base", "txt", "csv", "json", "css", "js", "html", "svg", "yaml", "yml"] as const;

function ext(p: string): string {
  const i = p.lastIndexOf(".");
  return i < 0 ? "" : p.slice(i + 1).toLowerCase();
}

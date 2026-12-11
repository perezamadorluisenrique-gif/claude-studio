import { ICON } from "../icon";
import { t } from "../i18n";
import { Component, ItemView, Keymap, MarkdownRenderer, MarkdownView, Menu, Notice, TFile, WorkspaceLeaf, normalizePath, setIcon } from "obsidian";
import * as path from "path";
import type ClaudeStudio from "../main";
import type { Gathered } from "../context";
import type { RunHandle } from "../runner";
import { sanitizeFileName } from "../util";
import { clock } from "../time";
import { PROPOSAL_INSTRUCTIONS, parseProposals, streamingView, type ChatEditMode, type FileChange, type Proposal } from "../edits.ts";
import { TurnRecorder, canRevert, exclusionNote, reviewProposal, revertEntry } from "../agent-edits.ts";
import { ConfirmModal } from "./confirm";
import type { AgentId } from "../agents.ts";

export const CHAT_VIEW = "claude-studio-chat";

interface Msg {
  role: "user" | "assistant";
  text: string;
  tools?: string[];
  meta?: string;
  error?: boolean;
  /** Review mode: changes the agent proposed in this answer. */
  proposals?: Proposal[];
  /** Direct mode: files this turn changed (contents are in History). */
  changes?: FileChange[];
}

interface Chat {
  id: string;
  sessionId: string;
  title: string;
  updated: number;
  crossVault: boolean;
  messages: Msg[];
  /** The CLI whose session `sessionId` is. */
  agent?: AgentId;
}

const MAX_CHATS = 60;

/** Chat transcripts live in chats.json next to the plugin; the CLI keeps its own session for --resume. */
export class ChatStore {
  chats: Chat[] = [];
  private loaded = false;
  constructor(private plugin: ClaudeStudio) {}
  private get file() {
    return normalizePath(`${this.plugin.manifest.dir}/chats.json`);
  }
  async load() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const a = this.plugin.app.vault.adapter;
      if (await a.exists(this.file)) this.chats = JSON.parse(await a.read(this.file)) as typeof this.chats;
    } catch {
      this.chats = [];
    }
  }
  async save() {
    this.chats.sort((a, b) => b.updated - a.updated);
    this.chats = this.chats.slice(0, MAX_CHATS);
    await this.plugin.app.vault.adapter.write(this.file, JSON.stringify(this.chats));
  }
}

const SUGGESTIONS = ["chat.suggestion1", "chat.suggestion2", "chat.suggestion3"] as const;

const MODE_ICON: Record<ChatEditMode, string> = { off: "eye", review: "git-pull-request", direct: "pencil" };
const MODE_LABEL = { off: "chatEdits.off", review: "chatEdits.review", direct: "chatEdits.direct" } as const;

export class ChatView extends ItemView {
  private chat!: Chat;
  private list!: HTMLElement;
  private input!: HTMLTextAreaElement;
  private sendBtn!: HTMLButtonElement;
  private titleEl!: HTMLElement;
  private scopeBtn!: HTMLButtonElement;
  private modeBtn!: HTMLButtonElement;
  /** Set while a direct-edit turn takes its snapshot, before the CLI runs. */
  private busy = false;
  private noteChip!: HTMLElement;
  private includeNote = true;
  private handle: RunHandle | null = null;
  private comp = new Component();

  constructor(
    leaf: WorkspaceLeaf,
    private plugin: ClaudeStudio,
  ) {
    super(leaf);
  }

  getViewType() {
    return CHAT_VIEW;
  }
  getDisplayText() {
    return "Claude";
  }
  getIcon() {
    return ICON;
  }

  async onOpen() {
    await this.plugin.chats.load();
    this.comp.load();
    const root = this.contentEl;
    root.empty();
    root.addClass("cs-chat");

    const head = root.createDiv({ cls: "cs-chat-head" });
    this.titleEl = head.createDiv({ cls: "cs-chat-title" });
    this.titleEl.onclick = (e) => this.sessionMenu(e);
    const tools = head.createDiv({ cls: "cs-chat-tools" });
    this.scopeBtn = tools.createEl("button", { cls: "cs-scope" });
    this.scopeBtn.onclick = () => {
      this.chat.crossVault = !this.chat.crossVault;
      this.renderHead();
    };
    this.modeBtn = tools.createEl("button", { cls: "clickable-icon cs-mode" });
    this.modeBtn.onclick = (e) => this.modeMenu(e);
    const iconBtn = (icon: string, label: string, fn: () => void) => {
      const b = tools.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      b.onclick = fn;
    };
    iconBtn("history", t("chat.history"), () => void this.plugin.openHistory());
    iconBtn("square-pen", t("chat.new"), () => this.newChat());

    this.list = root.createDiv({ cls: "cs-chat-list" });
    this.list.addEventListener("click", (e) => this.onLinkClick(e));

    const composer = root.createDiv({ cls: "cs-composer" });
    const chips = composer.createDiv({ cls: "cs-chips" });
    this.noteChip = chips.createEl("button", { cls: "cs-chip is-on" });
    this.noteChip.onclick = () => {
      this.includeNote = !this.includeNote;
      this.renderNoteChip();
    };
    const row = composer.createDiv({ cls: "cs-composer-row" });
    this.input = row.createEl("textarea", { attr: { rows: "1", placeholder: t("chat.placeholder") } });
    this.input.addEventListener("input", () => this.autosize());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.submit();
      }
    });
    this.sendBtn = row.createEl("button", { cls: "cs-send", attr: { "aria-label": t("chat.send") } });
    this.sendBtn.onclick = () => (this.handle ? this.handle.cancel() : this.busy ? undefined : this.submit());

    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.renderNoteChip()));
    const last = this.plugin.chats.chats[0];
    if (last && last.messages.length && Date.now() - last.updated < 6 * 3600_000) this.loadChat(last);
    else this.newChat();
  }

  onClose(): Promise<void> {
    this.handle?.cancel();
    this.comp.unload();
    return Promise.resolve();
  }

  private autosize() {
    this.input.setCssProps({ height: "auto" });
    this.input.setCssProps({ height: Math.min(this.input.scrollHeight, 220) + "px" });
  }

  private siblings() {
    return this.plugin.settings.siblingVaults;
  }

  private renderHead() {
    this.titleEl.empty();
    this.titleEl.createSpan({ text: this.chat.title || t("chat.new") });
    setIcon(this.titleEl.createSpan({ cls: "cs-chev" }), "chevron-down");
    const n = this.siblings().length;
    this.scopeBtn.empty();
    setIcon(this.scopeBtn.createSpan(), n && this.chat.crossVault ? "library" : "book");
    this.scopeBtn.createSpan({ text: n && this.chat.crossVault ? `${this.plugin.core.vaultName()} + ${n}` : this.plugin.core.vaultName() });
    this.scopeBtn.setAttr("aria-label", n ? t("chat.toggleSiblings") : t("chat.addSiblings"));
    this.scopeBtn.toggleClass("is-on", !!n && this.chat.crossVault);
    const mode = this.mode();
    this.modeBtn.empty();
    setIcon(this.modeBtn, MODE_ICON[mode]);
    this.modeBtn.setAttr("aria-label", t("chat.editMode", { mode: t(MODE_LABEL[mode]) }));
    this.modeBtn.toggleClass("is-direct", mode === "direct");
  }

  private mode(): ChatEditMode {
    const m = this.plugin.settings.chatEdits;
    return m === "off" || m === "direct" ? m : "review";
  }

  private modeMenu(e: MouseEvent) {
    const menu = new Menu();
    for (const m of ["review", "direct", "off"] as const)
      menu.addItem((i) =>
        i
          .setTitle(t(MODE_LABEL[m]))
          .setIcon(MODE_ICON[m])
          .setChecked(this.mode() === m)
          .onClick(async () => {
            this.plugin.settings.chatEdits = m;
            await this.plugin.saveSettings();
            this.renderHead();
            if (!this.chat.messages.length) this.renderAll();
          }),
      );
    menu.showAtMouseEvent(e);
  }

  private currentNote() {
    const f = this.plugin.lastMarkdownFile();
    return f && !this.plugin.core.isExcluded(f) ? f : null;
  }

  private renderNoteChip() {
    const f = this.currentNote();
    this.noteChip.empty();
    this.noteChip.toggle(!!f);
    if (!f) return;
    setIcon(this.noteChip.createSpan({ cls: "cs-chip-icon" }), "file-text");
    this.noteChip.createSpan({ text: f.basename });
    this.noteChip.toggleClass("is-on", this.includeNote);
  }

  private renderSend() {
    this.sendBtn.empty();
    setIcon(this.sendBtn, this.handle ? "square" : "arrow-up");
    this.sendBtn.toggleClass("is-running", !!this.handle);
    this.sendBtn.setAttr("aria-label", this.handle ? t("chat.stop") : t("chat.send"));
  }

  newChat() {
    this.handle?.cancel();
    this.chat = { id: Date.now().toString(36), sessionId: "", title: "", updated: Date.now(), crossVault: true, messages: [] };
    this.renderAll();
  }

  private loadChat(c: Chat) {
    this.handle?.cancel();
    this.chat = c;
    this.renderAll();
  }

  private renderAll() {
    this.renderHead();
    this.renderNoteChip();
    this.renderSend();
    this.list.empty();
    if (!this.chat.messages.length) return this.renderEmpty();
    for (const m of this.chat.messages) this.renderMsg(m);
    this.list.scrollTop = this.list.scrollHeight;
  }

  private renderEmpty() {
    const e = this.list.createDiv({ cls: "cs-chat-empty" });
    setIcon(e.createDiv({ cls: "cs-chat-logo" }), ICON);
    e.createDiv({ cls: "cs-chat-hello", text: t("chat.helloTitle") });
    const mode = this.mode();
    e.createDiv({ cls: "cs-chat-sub", text: mode === "review" ? t("chat.helloSubReview") : mode === "direct" ? t("chat.helloSubDirect") : t("chat.helloSub") });
    const agent = this.plugin.core.agent();
    if (!agent.enforcesDenyRules && exclusionNote(this.plugin)) {
      const w = e.createDiv({ cls: "cs-card-warn cs-chat-warn" });
      setIcon(w.createSpan({ cls: "cs-warn-icon" }), "triangle-alert");
      w.createSpan({ text: t("chat.privacyWarning", { agent: agent.label }) });
    }
    const sug = e.createDiv({ cls: "cs-suggestions" });
    for (const key of SUGGESTIONS) {
      const s = t(key);
      const b = sug.createEl("button", { cls: "cs-suggestion", text: s.endsWith(" ") ? s + "…" : s });
      b.onclick = () => {
        this.input.value = s;
        this.input.focus();
        if (!s.endsWith(" ")) this.submit();
      };
    }
  }

  private sessionMenu(e: MouseEvent) {
    const menu = new Menu();
    menu.addItem((i) => i.setTitle(t("chat.new")).setIcon("square-pen").onClick(() => this.newChat()));
    menu.addSeparator();
    for (const c of this.plugin.chats.chats.slice(0, 20))
      menu.addItem((i) =>
        i
          .setTitle(`${c.title || t("chat.untitled")} · ${clock(c.updated).fromNow()}`)
          .setChecked(c.id === this.chat.id)
          .onClick(() => this.loadChat(c)),
      );
    menu.showAtMouseEvent(e);
  }

  private renderMsg(m: Msg): { body: HTMLElement; toolsEl: HTMLElement; footer: HTMLElement; edits: HTMLElement } {
    const wrap = this.list.createDiv({ cls: `cs-msg cs-msg-${m.role}${m.error ? " is-error" : ""}` });
    const body = wrap.createDiv({ cls: "cs-msg-body markdown-rendered" });
    const toolsEl = wrap.createDiv({ cls: "cs-msg-tools" });
    for (const t of m.tools ?? []) toolsEl.createSpan({ cls: "cs-tool", text: t });
    const edits = wrap.createDiv({ cls: "cs-edits" });
    const footer = wrap.createDiv({ cls: "cs-msg-foot" });
    this.renderEdits(edits, m);
    if (m.role === "user") body.setText(m.text);
    else {
      this.renderMarkdown(body, m.text);
      if (m.text && !m.error) this.renderFooter(footer, m);
    }
    return { body, toolsEl, footer, edits };
  }

  /* ---- agent edits ------------------------------------------------ */

  private renderEdits(el: HTMLElement, m: Msg) {
    el.empty();
    if (m.proposals?.length) this.renderProposals(el, m);
    if (m.changes?.length) this.renderChanges(el, m);
  }

  private persist() {
    this.chat.updated = Date.now();
    void this.plugin.chats.save();
  }

  private fileLink(parent: HTMLElement, path: string) {
    const a = parent.createEl("a", { cls: "cs-edit-path", text: path });
    a.onclick = () => {
      if (this.app.vault.getAbstractFileByPath(path) instanceof TFile) void this.app.workspace.openLinkText(path, "", false);
    };
  }

  private renderProposals(el: HTMLElement, m: Msg) {
    const props = m.proposals!;
    const pending = props.filter((p) => p.status === "pending");
    const card = el.createDiv({ cls: "cs-edit-card" });
    const head = card.createDiv({ cls: "cs-edit-head" });
    setIcon(head.createSpan({ cls: "cs-edit-icon" }), "git-pull-request");
    head.createSpan({ cls: "cs-edit-title", text: props.length === 1 ? t("edits.proposed.one") : t("edits.proposed.other", { count: props.length }) });
    if (pending.length > 1) {
      head.createEl("button", { text: t("edits.reviewAll") }).onclick = async () => {
        for (const p of pending) if (p.status === "pending" && !(await this.review(p, el, m))) break;
      };
      head.createEl("button", { text: t("edits.rejectAll") }).onclick = () => {
        for (const p of pending) p.status = "rejected";
        this.persist();
        this.renderEdits(el, m);
      };
    }
    for (const p of props) {
      const row = card.createDiv({ cls: `cs-edit-row is-${p.status}` });
      const exists = this.app.vault.getAbstractFileByPath(p.path) instanceof TFile;
      row.createSpan({ cls: "cs-edit-kind", text: p.status === "accepted" || exists ? t("edits.kind.modified") : t("edits.kind.added") });
      this.fileLink(row, p.path);
      const right = row.createDiv({ cls: "cs-edit-actions" });
      if (p.status === "pending") {
        const review = right.createEl("button", { cls: "mod-cta", text: t("edits.review") });
        review.onclick = () => void this.review(p, el, m);
        right.createEl("button", { text: t("edits.reject") }).onclick = () => {
          p.status = "rejected";
          this.persist();
          this.renderEdits(el, m);
        };
      } else {
        const reverted = p.status === "accepted" && !!p.historyId && this.isReverted(p.historyId);
        right.createSpan({ cls: "cs-edit-status", text: reverted ? t("edits.status.reverted") : t(`edits.status.${p.status}` as "edits.status.accepted") });
        if (p.status === "failed" && p.error) row.setAttr("aria-label", t(`edits.error.${p.error}` as "edits.error.notFound"));
        if (p.status === "accepted" && canRevert(this.plugin, p.historyId)) {
          right.createEl("button", { text: t("edits.undo") }).onclick = async () => {
            if (await revertEntry(this.plugin, p.historyId!)) new Notice(t("edits.reverted.one"));
            this.renderEdits(el, m);
          };
        }
      }
    }
  }

  private isReverted(historyId: string): boolean {
    return this.plugin.history.entries.some((e) => e.id === historyId && e.status === "reverted");
  }

  /** Opens one proposal's diff. Returns false when the user closed it without deciding. */
  private async review(p: Proposal, el: HTMLElement, m: Msg): Promise<boolean> {
    const out = await reviewProposal(this.plugin, p, this.plugin.core.model("chat") || this.plugin.core.agent().label);
    if (out === "cancelled") return false;
    if (out === "accepted") p.status = "accepted";
    else if (out === "changed") new Notice(t("edits.error.changed"));
    else {
      p.status = "failed";
      p.error = out;
      new Notice(t(`edits.error.${out}`));
    }
    this.persist();
    this.renderEdits(el, m);
    return true;
  }

  private renderChanges(el: HTMLElement, m: Msg) {
    const changes = m.changes!;
    const card = el.createDiv({ cls: "cs-edit-card" });
    const head = card.createDiv({ cls: "cs-edit-head" });
    setIcon(head.createSpan({ cls: "cs-edit-icon" }), "file-diff");
    head.createSpan({ cls: "cs-edit-title", text: changes.length === 1 ? t("edits.changed.one") : t("edits.changed.other", { count: changes.length }) });
    const revertible = changes.filter((c) => !c.reverted && canRevert(this.plugin, c.historyId));
    if (revertible.length) {
      const b = head.createEl("button", { cls: "mod-warning", text: t("edits.revertAll") });
      b.onclick = async () => {
        const ok = await new ConfirmModal(this.app, {
          title: t("edits.revertTitle"),
          message: t("edits.revertMessage", { count: revertible.length }),
          confirmLabel: t("edits.revertAll"),
          danger: true,
        }).ask();
        if (!ok) return;
        let n = 0;
        for (const c of revertible)
          if (await revertEntry(this.plugin, c.historyId!)) {
            c.reverted = true;
            n++;
          }
        new Notice(n === 1 ? t("edits.reverted.one") : t("edits.reverted.other", { count: n }));
        this.persist();
        this.renderEdits(el, m);
      };
    }
    for (const c of changes) {
      const row = card.createDiv({ cls: `cs-edit-row is-${c.kind}` });
      row.createSpan({ cls: "cs-edit-kind", text: t(`edits.kind.${c.kind}`) });
      this.fileLink(row, c.path);
      const right = row.createDiv({ cls: "cs-edit-actions" });
      if (c.reverted || (c.historyId && this.isReverted(c.historyId))) right.createSpan({ cls: "cs-edit-status", text: t("edits.status.reverted") });
      else if (!canRevert(this.plugin, c.historyId)) right.createSpan({ cls: "cs-edit-status", text: t("edits.noSnapshot") });
    }
  }

  private renderMarkdown(el: HTMLElement, text: string) {
    const tmp = createDiv();
    void MarkdownRenderer.render(this.app, text, tmp, this.currentNote()?.path ?? "", this.comp).then(() => {
      el.empty();
      el.append(...Array.from(tmp.childNodes));
    });
  }

  private renderFooter(footer: HTMLElement, m: Msg) {
    footer.empty();
    if (m.meta) footer.createSpan({ cls: "cs-msg-meta", text: m.meta });
    const btn = (icon: string, label: string, fn: () => void) => {
      const b = footer.createEl("button", { cls: "clickable-icon", attr: { "aria-label": label } });
      setIcon(b, icon);
      b.onclick = fn;
    };
    btn("copy", t("common.copy"), () => {
      void navigator.clipboard.writeText(m.text);
      new Notice(t("common.copied"));
    });
    btn("text-cursor-input", t("chat.insertAtCursor"), () => this.insertAtCursor(m.text));
    btn("file-plus", t("chat.saveAsNote"), () => void this.saveAsNote(m.text));
  }

  private insertAtCursor(text: string) {
    const leaf = this.plugin.lastMarkdownLeaf();
    const view = leaf?.view instanceof MarkdownView ? leaf.view : null;
    if (!view) return new Notice(t("chat.noNoteToInsert"));
    view.editor.replaceSelection(text);
    this.app.workspace.setActiveLeaf(leaf!, { focus: true });
  }

  private async saveAsNote(text: string) {
    const name = sanitizeFileName(this.chat.title || `Claude ${clock().format("YYYY-MM-DD HH.mm")}`);
    const file = await this.plugin.actions.createNote(name, text, this.currentNote());
    await this.app.workspace.getLeaf("tab").openFile(file);
  }

  private onLinkClick(e: MouseEvent) {
    const a = (e.target as HTMLElement).closest<HTMLAnchorElement>("a.internal-link");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttr("data-href") ?? a.getAttr("href") ?? "";
    void this.app.workspace.openLinkText(href, this.currentNote()?.path ?? "", Keymap.isModEvent(e));
  }

  private systemPrompt(mode: ChatEditMode): string {
    const sib = this.chat.crossVault && mode !== "direct" ? this.siblings() : [];
    const edit =
      mode === "review"
        ? PROPOSAL_INSTRUCTIONS
        : mode === "direct"
          ? "You may edit and create notes in this vault with your file tools when the user asks for changes. Change only what was asked, keep the user's formatting, never delete or rename notes unless asked, and never touch hidden folders such as " +
            `${this.app.vault.configDir}. Afterwards say which notes you changed; the user can revert the whole turn.`
          : "You cannot edit files.";
    const lines = [
      "You are Claude Studio's vault assistant inside Obsidian. The working directory is the root of the user's vault " +
        `"${this.plugin.core.vaultName()}". Search and read the notes to find what they actually say before answering. ${edit}`,
      "Cite the notes you used: for this vault as [[Exact note name]] (file name without .md).",
      "Answer in the user's language, concisely, in Markdown. If the notes don't contain the answer, say so instead of guessing.",
    ];
    if (sib.length) {
      lines.push("You may also search these other vaults of the same user (read-only). Cite their notes as [Name ↗](obsidian://open?vault=<vault name URL-encoded>&file=<path inside that vault without .md, URL-encoded>):");
      for (const p of sib) lines.push(`- vault "${path.basename(p)}" at ${p}`);
    }
    // Claude Code gets the never-send list as deny rules; the other CLIs can only be asked.
    if (!this.plugin.core.agent().enforcesDenyRules) {
      const note = exclusionNote(this.plugin);
      if (note) lines.push(note);
    }
    return lines.join("\n");
  }

  /** Called by the palette and the API: fill and send. */
  send(text: string, g?: Gathered) {
    if (this.handle || this.busy) return new Notice(t("chat.stillAnswering"));
    this.input.value = text;
    if (g?.chips.some((c) => c.kind === "selection" && c.on)) {
      const sel = g.chips.find((c) => c.kind === "selection")!.text;
      this.input.value = `${text}\n\n> ${sel.split("\n").join("\n> ")}`;
    }
    this.submit();
  }

  private submit() {
    const text = this.input.value.trim();
    if (!text || this.handle || this.busy) return;
    this.input.value = "";
    this.autosize();
    if (!this.chat.messages.length) this.list.empty();
    const user: Msg = { role: "user", text };
    this.chat.messages.push(user);
    if (!this.chat.title) this.chat.title = text.split("\n")[0].slice(0, 60);
    this.renderMsg(user);
    this.renderHead();

    const note = this.includeNote ? this.currentNote() : null;
    const prompt = note ? `${text}\n\n(The user is looking at the note "${note.path}".)` : text;
    const reply: Msg = { role: "assistant", text: "", tools: [] };
    const ui = this.renderMsg(reply);
    ui.body.createDiv({ cls: "cs-shimmer" });
    this.list.scrollTop = this.list.scrollHeight;

    void this.run(prompt, reply, ui);
  }

  private toolLabel(name: string, summary: string): string {
    const key =
      name === "Read" ? "chat.toolReading" : name === "Grep" ? "chat.toolSearching" : name === "Glob" ? "chat.toolListing" : name === "Edit" || name === "Write" || name === "MultiEdit" ? "chat.toolEditing" : name === "Shell" ? "chat.toolRunning" : null;
    return (key ? t(key, { summary }) : `${name} ${summary}`).trim();
  }

  private async run(prompt: string, reply: Msg, ui: ReturnType<ChatView["renderMsg"]>) {
    const mode = this.mode();
    const agent = this.plugin.core.agent();
    // A session belongs to the CLI that started it; another agent starts fresh.
    if (this.chat.agent && this.chat.agent !== agent.id) this.chat.sessionId = "";
    this.chat.agent = agent.id;

    let recorder: TurnRecorder | null = null;
    if (mode === "direct") {
      this.busy = true;
      this.renderSend();
      ui.toolsEl.createSpan({ cls: "cs-tool", text: t("chat.snapshotting") });
      try {
        recorder = await TurnRecorder.start(this.plugin);
      } finally {
        this.busy = false;
        ui.toolsEl.empty();
      }
    }

    let timer: number | null = null;
    const t0 = Date.now();
    const shown = () => (mode === "review" ? streamingView(reply.text) : reply.text);
    const model = this.plugin.core.model("chat");
    this.handle = this.plugin.core.run(
      {
        prompt,
        system: this.systemPrompt(mode),
        model: "chat",
        tools: mode === "direct" ? ["Read", "Grep", "Glob", "Edit", "Write"] : ["Read", "Grep", "Glob"],
        access: mode === "direct" ? "write" : "read",
        sessionId: this.chat.sessionId || undefined,
        addDirs: this.chat.crossVault && mode !== "direct" ? this.siblings() : [],
        maxTurns: 30,
        label: "Chat",
      },
      {
        onInit: (id) => (this.chat.sessionId = id),
        onTool: (name, summary) => {
          const label = this.toolLabel(name, summary);
          reply.tools!.push(label);
          ui.toolsEl.createSpan({ cls: "cs-tool", text: label });
        },
        onDelta: (t) => {
          reply.text += t;
          if (timer == null)
            timer = window.setTimeout(() => {
              timer = null;
              this.renderMarkdown(ui.body, shown());
              this.stickToBottom();
            }, 120);
        },
        onResult: (r) => {
          if (r.text) reply.text = r.text;
          reply.error = r.isError;
          reply.meta = `${model || agent.label} · ${((r.durationMs || Date.now() - t0) / 1000).toFixed(1)}s${r.costUsd ? ` · $${r.costUsd.toFixed(3)}` : ""}`;
          if (r.sessionId) this.chat.sessionId = r.sessionId;
        },
        onError: (m) => {
          reply.text = reply.text ? `${reply.text}\n\n_${m}_` : m;
          reply.error = !reply.text || m !== t("error.stopped");
        },
        onClose: () => {
          if (timer != null) window.clearTimeout(timer);
          void this.finish(reply, ui, mode, recorder, model || agent.label);
        },
      },
    );
    this.renderSend();
  }

  /** After a turn: pull out proposed edits (review) or list what the agent changed (direct), then save the chat. */
  private async finish(reply: Msg, ui: ReturnType<ChatView["renderMsg"]>, mode: ChatEditMode, recorder: TurnRecorder | null, model: string) {
    if (mode === "review") {
      const parsed = parseProposals(reply.text);
      if (parsed.proposals.length) {
        reply.text = parsed.text;
        reply.proposals = parsed.proposals.map((p, i) => ({ ...p, id: String(i), status: "pending" }));
      }
    }
    if (recorder) {
      try {
        const changes = await recorder.finish(model);
        if (changes.length) reply.changes = changes;
      } catch (e) {
        recorder.cancel();
        new Notice((e as Error).message);
      }
    }
    this.handle = null;
    this.chat.messages.push(reply);
    this.chat.updated = Date.now();
    ui.body.parentElement?.toggleClass("is-error", !!reply.error);
    this.renderMarkdown(ui.body, reply.text || (reply.proposals?.length ? "" : `_${t("chat.noAnswer")}_`));
    this.renderEdits(ui.edits, reply);
    if (!reply.error) this.renderFooter(ui.footer, reply);
    this.renderSend();
    this.stickToBottom();
    const store = this.plugin.chats;
    if (!store.chats.includes(this.chat)) store.chats.unshift(this.chat);
    void store.save();
  }

  private stickToBottom() {
    const l = this.list;
    if (l.scrollHeight - l.scrollTop - l.clientHeight < 160) l.scrollTop = l.scrollHeight;
  }
}

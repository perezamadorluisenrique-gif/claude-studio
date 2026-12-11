import { App, Notice, PluginSettingTab, Setting, type SettingDefinitionItem, type SettingGroupItem } from "obsidian";
import { t } from "./i18n";
import * as fs from "fs";
import * as path from "path";
import type ClaudeStudio from "./main";
import { agentVersion, detectAgent } from "./runner";
import { moreDefinitions } from "./more-link.ts";
import { AGENT_IDS, AGENTS, type AgentId, type ModelAliases } from "./agents.ts";
import type { ChatEditMode } from "./edits.ts";

export interface StudioSettings {
  /** The CLI every run goes through. */
  agent: AgentId;
  claudePath: string;
  /** "Use my subscription" for Claude Code (name kept from the single-CLI versions). */
  stripApiKey: boolean;
  fastModel: string;
  writeModel: string;
  chatModel: string;
  codexPath: string;
  codexStripApiKey: boolean;
  codexFastModel: string;
  codexWriteModel: string;
  codexChatModel: string;
  geminiPath: string;
  geminiStripApiKey: boolean;
  geminiFastModel: string;
  geminiWriteModel: string;
  geminiChatModel: string;
  /** What the chat may do to notes: nothing, propose changes for review, or edit directly with a revert per turn. */
  chatEdits: ChatEditMode;
  libraryFolder: string;
  notesFolder: string;
  hubFolder: string;
  basesFolder: string;
  exclude: string;
  excludeTags: string;
  siblingVaults: string[];
  contextChars: number;
  linkedNotes: number;
  linkedNoteChars: number;
  selectionBubble: boolean;
  clippingsEnabled: boolean;
  clippingsFolder: string;
  clippingsProperty: string;
  recentPrompts: string[];
  starterInstalled: boolean;
}

export const DEFAULT_SETTINGS: StudioSettings = {
  agent: "claude",
  claudePath: "",
  stripApiKey: true,
  fastModel: "haiku",
  writeModel: "sonnet",
  chatModel: "sonnet",
  codexPath: "",
  codexStripApiKey: true,
  // Empty: the model set in Codex's own config.toml.
  codexFastModel: "",
  codexWriteModel: "",
  codexChatModel: "",
  geminiPath: "",
  geminiStripApiKey: true,
  // `flash` is one of the Gemini CLI's documented aliases; empty means its default (`auto`).
  geminiFastModel: "flash",
  geminiWriteModel: "",
  geminiChatModel: "",
  chatEdits: "review",
  libraryFolder: "Templates/AI",
  notesFolder: "Notes",
  hubFolder: "Notes/Project Roots",
  basesFolder: "Templates/Bases",
  exclude: "",
  excludeTags: "private",
  siblingVaults: [],
  contextChars: 2500,
  linkedNotes: 3,
  linkedNoteChars: 1500,
  selectionBubble: true,
  clippingsEnabled: false,
  clippingsFolder: "Clippings",
  clippingsProperty: "summary",
  recentPrompts: [],
  starterInstalled: false,
};

export interface KnownVault {
  name: string;
  path: string;
}

/** Other vaults registered in this Obsidian install (from %APPDATA%/obsidian/obsidian.json). */
export function knownVaults(currentPath: string): KnownVault[] {
  const base =
    process.platform === "win32"
      ? path.join(process.env.APPDATA ?? "", "obsidian")
      : process.platform === "darwin"
        ? path.join(process.env.HOME ?? "", "Library", "Application Support", "obsidian")
        : path.join(process.env.HOME ?? "", ".config", "obsidian");
  try {
    const json = JSON.parse(fs.readFileSync(path.join(base, "obsidian.json"), "utf8")) as { vaults?: Record<string, { path?: unknown }> };
    return Object.values(json.vaults ?? {})
      .map((v) => String(v.path))
      .filter((p) => path.resolve(p) !== path.resolve(currentPath) && fs.existsSync(p))
      .map((p) => ({ name: path.basename(p), path: p }));
  } catch {
    return [];
  }
}

/** The setting keys that belong to one agent. Claude keeps the names it had before there were other agents. */
export function agentKeys(id: AgentId) {
  if (id === "claude") return { path: "claudePath", strip: "stripApiKey", fast: "fastModel", write: "writeModel", chat: "chatModel" } as const;
  return { path: `${id}Path`, strip: `${id}StripApiKey`, fast: `${id}FastModel`, write: `${id}WriteModel`, chat: `${id}ChatModel` } as const;
}

export function agentSettings(s: StudioSettings, id: AgentId): { path: string; stripApiKey: boolean; models: ModelAliases } {
  const k = agentKeys(id);
  const r = s as unknown as Record<string, unknown>;
  const str = (key: string) => {
    const v = r[key];
    return typeof v === "string" ? v : "";
  };
  return { path: str(k.path), stripApiKey: r[k.strip] !== false, models: { fast: str(k.fast), write: str(k.write), chat: str(k.chat) } };
}

const AGENT_TEXT_KEYS = AGENT_IDS.flatMap((id) => {
  const k = agentKeys(id);
  return [k.path, k.fast, k.write, k.chat];
});

type NumberKey = "contextChars" | "linkedNotes" | "linkedNoteChars";
const FOLDER_KEYS = ["libraryFolder", "notesFolder", "hubFolder", "basesFolder", "clippingsFolder"];
const TRIMMED_KEYS = [...AGENT_TEXT_KEYS, "clippingsProperty"];

/** The slice of the 1.13 definitions the pre-1.13 renderer reads, typed locally so the review linter doesn't mistake it for use of the new API. */
interface LegacyItem {
  name?: string;
  desc?: string;
  render?: (setting: Setting) => void;
  control?: { type: string; key: string; rows?: number; min?: number; placeholder?: string };
}
interface LegacyGroup {
  type: string;
  heading?: string;
  items?: LegacyItem[];
}

/** Settings are described once; Obsidian 1.13+ renders and indexes them, older versions get the same list drawn by `draw()`. */
export class StudioSettingTab extends PluginSettingTab {
  /** Set once Obsidian has drawn the tab through `display()`, which it only does before 1.13. */
  private legacy = false;

  constructor(app: App, private plugin: ClaudeStudio) {
    super(app, plugin);
  }

  getControlValue(key: string): unknown {
    return (this.plugin.settings as unknown as Record<string, unknown>)[key];
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.plugin.settings as unknown as Record<string, unknown>;
    if (typeof value === "string") {
      if (FOLDER_KEYS.includes(key)) value = value.trim().replace(/\/+$/, "");
      else if (TRIMMED_KEYS.includes(key)) value = value.trim();
      if (key === "clippingsProperty" && !value) value = "summary";
    }
    s[key] = value;
    await this.plugin.saveSettings();
    if (key === "libraryFolder") this.plugin.library.reload();
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const s = this.plugin.settings;
    const agent = AGENTS[s.agent] ?? AGENTS.claude;
    const keys = agentKeys(agent.id);
    const model = (name: string, desc: string, key: string) => ({
      name,
      desc,
      control: { type: "text" as const, key, defaultValue: (DEFAULT_SETTINGS as unknown as Record<string, string>)[key] ?? "", placeholder: t("settings.modelDefault") },
    });
    const folder = (name: string, desc: string, key: string) => ({ name, desc, control: { type: "text" as const, key, defaultValue: DEFAULT_SETTINGS[key as "libraryFolder"] } });
    const num = (name: string, desc: string, key: NumberKey) => ({
      name,
      desc,
      control: {
        type: "number" as const,
        key,
        min: 0,
        defaultValue: DEFAULT_SETTINGS[key],
        validate: (v: number) => (Number.isInteger(v) && v >= 0 ? undefined : t("settings.wholeNumber")),
      },
    });
    const vaults = knownVaults(this.plugin.vaultPath());
    const vaultItems: SettingGroupItem[] = vaults.length
      ? vaults.map((v) => ({
          name: v.name,
          desc: t("settings.siblingDesc"),
          render: (setting: Setting) => {
            setting.setName(v.name).setDesc(t("settings.siblingDesc"));
            setting.addToggle((tx) =>
              tx.setValue(s.siblingVaults.includes(v.path)).onChange((on) => {
                s.siblingVaults = on ? [...new Set([...s.siblingVaults, v.path])] : s.siblingVaults.filter((p) => p !== v.path);
                void this.plugin.saveSettings();
              }),
            );
          },
        }))
      : [{ name: t("settings.noOtherVaults") }];

    return [
      {
        type: "group",
        heading: t("settings.cliHeading"),
        items: [
          { name: t("settings.agent"), desc: t("settings.agentDesc"), aliases: ["codex", "gemini", "claude", "agent"], render: (setting: Setting) => this.agentRow(setting) },
          { name: t("settings.cliPath"), desc: t("settings.cliPathDesc", { command: agent.command }), aliases: ["claude", "codex", "gemini", "detect", "test"], render: (setting: Setting) => this.cliPathRow(setting) },
          {
            name: t("settings.subscription"),
            desc: t("settings.subscriptionDesc", { keys: agent.apiKeyEnv.join(", ") }),
            control: { type: "toggle", key: keys.strip, defaultValue: true },
          },
          ...(agent.enforcesDenyRules ? [] : [{ name: t("settings.privacyLimit"), desc: t("settings.privacyLimitDesc", { agent: agent.label }) }]),
        ],
      },
      {
        type: "group",
        heading: t("settings.modelsHeading"),
        items: [
          model(t("settings.modelFast"), t("settings.modelFastDesc"), keys.fast),
          model(t("settings.modelWrite"), t("settings.modelWriteDesc"), keys.write),
          model(t("settings.modelChat"), t("settings.modelChatDesc"), keys.chat),
        ],
      },
      {
        type: "group",
        heading: t("settings.chatEditsHeading"),
        items: [{ name: t("settings.chatEdits"), desc: t("settings.chatEditsDesc"), aliases: ["review", "approve", "edit", "revert"], render: (setting: Setting) => this.chatEditsRow(setting) }],
      },
      {
        type: "group",
        heading: t("settings.layoutHeading"),
        items: [
          folder(t("settings.libraryFolder"), t("settings.libraryFolderDesc"), "libraryFolder"),
          folder(t("settings.notesFolder"), t("settings.notesFolderDesc"), "notesFolder"),
          folder(t("settings.hubFolder"), t("settings.hubFolderDesc"), "hubFolder"),
          folder(t("settings.basesFolder"), t("settings.basesFolderDesc"), "basesFolder"),
        ],
      },
      {
        type: "group",
        heading: t("settings.privacyHeading"),
        items: [
          {
            name: t("settings.exclude"),
            desc: t("settings.excludeDesc"),
            control: { type: "textarea", key: "exclude", rows: 5, defaultValue: DEFAULT_SETTINGS.exclude },
          },
          {
            name: t("settings.excludeTags"),
            desc: t("settings.excludeTagsDesc"),
            control: { type: "text", key: "excludeTags", defaultValue: DEFAULT_SETTINGS.excludeTags },
          },
        ],
      },
      {
        type: "group",
        heading: t("settings.contextHeading"),
        items: [
          num(t("settings.contextChars"), t("settings.contextCharsDesc"), "contextChars"),
          num(t("settings.linkedNotes"), t("settings.linkedNotesDesc"), "linkedNotes"),
          num(t("settings.linkedNoteChars"), t("settings.linkedNoteCharsDesc"), "linkedNoteChars"),
        ],
      },
      { type: "group", heading: t("settings.siblingHeading"), items: vaultItems },
      {
        type: "group",
        heading: t("settings.editorHeading"),
        items: [{ name: t("settings.bubble"), desc: t("settings.bubbleDesc"), control: { type: "toggle", key: "selectionBubble", defaultValue: DEFAULT_SETTINGS.selectionBubble } }],
      },
      {
        type: "group",
        heading: t("settings.clippingsHeading"),
        items: [
          {
            name: t("settings.clippings"),
            desc: t("settings.clippingsDesc"),
            control: { type: "toggle", key: "clippingsEnabled", defaultValue: DEFAULT_SETTINGS.clippingsEnabled },
          },
          { name: t("settings.clippingsFolder"), control: { type: "text", key: "clippingsFolder", defaultValue: DEFAULT_SETTINGS.clippingsFolder } },
          { name: t("settings.clippingsProperty"), control: { type: "text", key: "clippingsProperty", defaultValue: DEFAULT_SETTINGS.clippingsProperty } },
        ],
      },
      ...(moreDefinitions() as SettingDefinitionItem[]),
    ];
  }

  private agentRow(setting: Setting) {
    const s = this.plugin.settings;
    setting
      .setName(t("settings.agent"))
      .setDesc(t("settings.agentDesc"))
      .addDropdown((d) => {
        for (const id of AGENT_IDS) d.addOption(id, AGENTS[id].label);
        d.setValue(s.agent).onChange(async (v) => {
          await this.setControlValue("agent", v);
          this.plugin.core.detectInBackground();
          this.refresh();
        });
      });
  }

  private chatEditsRow(setting: Setting) {
    const s = this.plugin.settings;
    setting
      .setName(t("settings.chatEdits"))
      .setDesc(t("settings.chatEditsDesc"))
      .addDropdown((d) =>
        d
          .addOption("review", t("chatEdits.review"))
          .addOption("direct", t("chatEdits.direct"))
          .addOption("off", t("chatEdits.off"))
          .setValue(s.chatEdits)
          .onChange((v) => void this.setControlValue("chatEdits", v)),
      );
  }

  private cliPathRow(setting: Setting) {
    const s = this.plugin.settings;
    const agent = AGENTS[s.agent] ?? AGENTS.claude;
    const key = agentKeys(agent.id).path;
    setting
      .setName(t("settings.cliPath"))
      .setDesc(t("settings.cliPathDesc", { command: agent.command }))
      .addText((tx) =>
        tx
          .setPlaceholder(t("settings.cliPathPlaceholder"))
          .setValue(agentSettings(s, agent.id).path)
          .onChange((v) => void this.setControlValue(key, v)),
      )
      .addButton((b) =>
        b.setButtonText(t("settings.detect")).onClick(async () => {
          const found = await detectAgent(agent);
          if (!found) return new Notice(t("settings.cliNotFound", { agent: agent.label, command: agent.command }));
          await this.setControlValue(key, found);
          this.refresh();
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(t("settings.test"))
          .setCta()
          .onClick(async () => {
            const exe = this.plugin.core.cliPath(agent.id);
            try {
              const v = await agentVersion(agent, exe);
              setting.setDesc(t("settings.connected", { version: v }));
              new Notice(t("notice.cliVersion", { version: v, path: exe }));
            } catch (e) {
              setting.setDesc(t("settings.failed", { error: (e as Error).message }));
            }
          }),
      );
  }

  /** Redraws after a change Obsidian can't see. `update` only exists from 1.13. */
  private refresh() {
    if (this.legacy) this.draw();
    else (this as unknown as { update?: () => void }).update?.();
  }

  /** The pre-1.13 rendering. Obsidian skips it once `getSettingDefinitions()` returns anything. */
  display(): void {
    this.legacy = true;
    this.draw();
  }

  private draw() {
    const { containerEl } = this;
    containerEl.empty();
    for (const group of this.getSettingDefinitions() as unknown as LegacyGroup[]) {
      if (group.type !== "group") continue;
      if (group.heading) new Setting(containerEl).setName(group.heading).setHeading();
      for (const item of group.items ?? []) this.drawItem(item);
    }
  }

  private drawItem(item: LegacyItem) {
    const { containerEl } = this;
    if (item.render) return item.render(new Setting(containerEl));
    const setting = new Setting(containerEl).setName(item.name ?? "");
    if (item.desc) setting.setDesc(item.desc);
    const c = item.control;
    if (!c) return;
    const value = this.getControlValue(c.key);
    const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
    if (c.type === "toggle") setting.addToggle((tx) => tx.setValue(value === true).onChange((v) => void this.setControlValue(c.key, v)));
    else if (c.type === "textarea")
      setting.addTextArea((tx) => {
        tx.setValue(text).onChange((v) => void this.setControlValue(c.key, v));
        tx.inputEl.rows = c.rows ?? 5;
      });
    else if (c.type === "number")
      setting.addText((tx) =>
        tx.setValue(text).onChange((v) => {
          const n = Number(v);
          if (v.trim() !== "" && Number.isInteger(n) && n >= (c.min ?? 0)) void this.setControlValue(c.key, n);
        }),
      );
    else if (c.type === "text") setting.addText((tx) => tx.setPlaceholder(c.placeholder ?? "").setValue(text).onChange((v) => void this.setControlValue(c.key, v)));
  }
}

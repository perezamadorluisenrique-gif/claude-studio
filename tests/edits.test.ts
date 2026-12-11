import { test } from "node:test";
import assert from "node:assert/strict";
import { applyProposal, parseProposals, safeVaultPath, snapshotPlan, streamingView, turnChanges, type FileState } from "../src/edits.ts";

const answer = `Cambié el título y creé una nota.

<cs-edit path="Notes/Plan.md">
<find># Plan viejo</find>
<replace># Plan nuevo</replace>
<find>- [ ] tarea</find>
<replace>- [x] tarea</replace>
</cs-edit>

<cs-edit path="Notes/Nueva.md">
# Nueva

Texto.
</cs-edit>

Listo.`;

test("proposals are pulled out of the answer, with find/replace pairs or whole content", () => {
  const { text, proposals } = parseProposals(answer);
  assert.equal(text, "Cambié el título y creé una nota.\n\nListo.");
  assert.equal(proposals.length, 2);
  assert.deepEqual(proposals[0], {
    path: "Notes/Plan.md",
    patches: [
      { find: "# Plan viejo", replace: "# Plan nuevo" },
      { find: "- [ ] tarea", replace: "- [x] tarea" },
    ],
  });
  assert.deepEqual(proposals[1], { path: "Notes/Nueva.md", content: "# Nueva\n\nTexto.\n" });
});

test("an answer without blocks is left alone", () => {
  assert.deepEqual(parseProposals("Solo texto."), { text: "Solo texto.", proposals: [] });
});

test("while streaming, finished and half-written blocks are hidden", () => {
  assert.equal(streamingView('Hola\n\n<cs-edit path="A.md">\n<find>x'), "Hola");
  assert.equal(streamingView(answer), "Cambié el título y creé una nota.\n\nListo.");
});

test("find/replace applies each pair once and refuses missing or repeated text", () => {
  const note = "# Plan viejo\n\n- [ ] tarea\n- [ ] otra\n";
  const [plan] = parseProposals(answer).proposals;
  assert.deepEqual(applyProposal(note, plan), { after: "# Plan nuevo\n\n- [x] tarea\n- [ ] otra\n" });
  assert.deepEqual(applyProposal("nada\n", plan), { error: "notFound" });
  assert.deepEqual(applyProposal("x\nx\n", { path: "a.md", patches: [{ find: "x", replace: "y" }] }), { error: "ambiguous" });
  assert.deepEqual(applyProposal(null, plan), { error: "missingFile" });
  assert.deepEqual(applyProposal("a\n", { path: "a.md", patches: [{ find: "", replace: "y" }] }), { error: "notFound" });
});

test("replacement text with $ signs is inserted literally", () => {
  assert.deepEqual(applyProposal("precio: X\n", { path: "a.md", patches: [{ find: "X", replace: "$& $1 $$" }] }), { after: "precio: $& $1 $$\n" });
});

test("CRLF notes still match a find written with LF", () => {
  assert.deepEqual(applyProposal("uno\r\ndos\r\n", { path: "a.md", patches: [{ find: "uno\ndos", replace: "tres" }] }), { after: "tres\n" });
});

test("whole content creates a note; an empty new note is refused", () => {
  assert.deepEqual(applyProposal(null, { path: "n.md", content: "# Hola\n" }), { after: "# Hola\n" });
  assert.deepEqual(applyProposal(null, { path: "n.md", content: "\n" }), { error: "empty" });
  assert.deepEqual(applyProposal("old\n", { path: "n.md", content: "\n" }), { after: "\n" });
});

test("only plain vault-relative paths are writable", () => {
  assert.equal(safeVaultPath("Notes/A.md"), "Notes/A.md");
  assert.equal(safeVaultPath("./Notes//A.md"), "Notes/A.md");
  assert.equal(safeVaultPath("Notes\\A.md"), "Notes/A.md");
  for (const bad of ["/etc/passwd", "C:/x.md", "../out.md", "Notes/../../x.md", ".obsidian/plugins/x/data.json", "Notes/.hidden/a.md", "", "a\0.md"])
    assert.equal(safeVaultPath(bad), null, bad);
});

test("turn changes: added, modified, deleted; same stamp and text is unchanged", () => {
  const before = new Map<string, FileState>([
    ["a.md", { stamp: "1:3", text: "aaa" }],
    ["b.md", { stamp: "1:3", text: "bbb" }],
    ["c.md", { stamp: "1:3", text: "ccc" }],
    ["img.png", { stamp: "1:900" }],
    ["touched.md", { stamp: "1:1", text: "t" }],
  ]);
  const after = new Map<string, FileState>([
    ["a.md", { stamp: "1:3", text: "aaa" }],
    ["b.md", { stamp: "2:4", text: "bbbb" }],
    ["img.png", { stamp: "2:901" }],
    ["touched.md", { stamp: "2:1", text: "t" }],
    ["new.md", { stamp: "2:1", text: "n" }],
  ]);
  const changes = turnChanges(before, after, ["touched.md"]);
  assert.deepEqual(
    changes.map((c) => [c.path, c.kind, c.before, c.after]),
    [
      ["b.md", "modified", "bbb", "bbbb"],
      ["c.md", "deleted", "ccc", undefined],
      ["img.png", "modified", undefined, undefined],
      ["new.md", "added", undefined, "n"],
    ],
  );
});

test("snapshot plan takes text files, smallest first, within the budget", () => {
  const files = [
    { path: "big.md", size: 80 },
    { path: "small.md", size: 10 },
    { path: "mid.canvas", size: 30 },
    { path: "photo.jpg", size: 1 },
  ];
  assert.deepEqual([...snapshotPlan(files, 50)].sort(), ["mid.canvas", "small.md"]);
  assert.deepEqual([...snapshotPlan(files, 1000)].sort(), ["big.md", "mid.canvas", "small.md"]);
});

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { renderIndex, renderSession, sessionEntry, sessionLines } from "../src/archive/claude.js";
import { SessionSkip } from "../src/archive/session-page.js";
import { runArchive } from "../src/archive/run.js";
import { parseArchiveConfig } from "../src/config.js";

const fixtures = path.resolve("test/fixtures/sessions");
const first = "00000000-0000-4000-8000-000000000001";
const second = "00000000-0000-4000-8000-000000000002";
const read = (file: string) => readFileSync(file, "utf8");
const user = (content: string) => JSON.stringify({ type: "user", message: { content } });

test("order is preserved across split messages and mixed user blocks", () => {
  const render = (id: string, lines: number) =>
    renderSession(read(path.join(fixtures, "garden", id + ".jsonl")).split("\n"), 4096, lines);
  const page = render(first, 2);
  assert.equal(sessionEntry("a.md", page).title, "Which colors are in the garden?");
  assert.match(page.toString(), /I will check the list\.[\s\S]*## Tool\n\n    Read/);
  assert.match(page.toString(), /    blue\n    red\n\n\*Omitted 4 lines\.\*/);
  assert.doesNotMatch(page.toString(), /example context|colors\.txt|green/);
  assert.match(page.toString(), /Six colors, including blue and orange/);
  assert.match(render(second, 5).toString(), /## Tool result\n\n    yellow\n\n## User\n\n    Count yellow twice\./);
  assert.match(render(first, 0).toString(), /Omitted 6 lines/);
});

test("pasted markup stays inside code and cannot create links in the index", () => {
  const page = renderSession([user("[link](elsewhere) | <tag>\r\n~~~\n## User")], 4096);
  assert.match(page.toString(), /\n    ~~~\n    ## User/);
  const a = sessionEntry("a b(1)#.md", page);
  const b = sessionEntry("b.md", page);
  const index = renderIndex([b, a]);
  assert.deepEqual(index, renderIndex([a, b]));
  assert.match(index.toString(), /\(\.\/a%20b%281%29%23\.md\)/);
  assert.doesNotMatch(index.toString(), /\[link\]|<tag>/);
  assert.ok(index.toString().includes("| " + page.length + " |"));
});

test("reader handles split UTF-8, CRLF, no trailing newline and malformed records", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "vefkit-lines-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "sample.jsonl");
  // The first byte of the tree is the last byte of a 64 KiB read.
  const long = user("x".repeat(65535 - user("🌳").indexOf("🌳")) + "🌳");
  writeFileSync(file, long + "\r\n" + user("done"));
  assert.deepEqual([...sessionLines(file)], [long + "\r", user("done")]);
  writeFileSync(file, Buffer.from([0xff]));
  assert.throws(() => [...sessionLines(file)], /invalid UTF-8/);
  writeFileSync(file, Buffer.alloc(16 * 1024 * 1024 + 1, 97));
  assert.throws(() => [...sessionLines(file)], /record exceeds/);
  assert.throws(() => renderSession([user("ok"), "{"], 4096), SessionSkip);
  assert.throws(() => renderSession(['{"type":"summary"}'], 4096), /no supported/);
});

test("session options are opt-in and validated per source", () => {
  const parse = (extra: object) =>
    parseArchiveConfig({ sources: [{ from: "a", to: "b", ...extra }] }, ".").sources[0]!;
  assert.equal(parse({ sessions: "markdown" }).toolResultLines, 20);
  assert.equal(parse({ sessions: "markdown", toolResultLines: 0 }).toolResultLines, 0);
  assert.throws(() => parse({ sessions: "raw" }), /sessions/);
  assert.throws(() => parse({ toolResultLines: 2 }), /requires/);
  for (const value of [null, -1, 1.5, "5"]) {
    assert.throws(() => parse({ sessions: "markdown", toolResultLines: value }), /toolResultLines/);
  }
});

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "vefkit-sessions-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, "archive");
  const from = path.join(root, "input");
  const garden = path.join(from, "garden");
  const dest = path.join(repo, "sessions", "garden");
  mkdirSync(repo);
  cpSync(fixtures, from, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  const config = parseArchiveConfig({
    repo, sources: [{ from, to: "sessions", sessions: "markdown", toolResultLines: 2 }],
  }, root);
  const lines: string[] = [];
  const run = (options = {}) => runArchive(config, options, line => lines.push(line));
  return { run, config, lines, git, from, garden, dest, repo };
}

Object.assign(process.env, {
  GIT_AUTHOR_NAME: "vefkit test", GIT_AUTHOR_EMAIL: "test@vefkit.invalid",
  GIT_COMMITTER_NAME: "vefkit test", GIT_COMMITTER_EMAIL: "test@vefkit.invalid",
  GIT_CONFIG_GLOBAL: path.join(tmpdir(), "vefkit-no-global-gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
});

test("dry run, first commit, unchanged rerun and one changed session", t => {
  const { run, git, garden, dest, lines } = setup(t);
  const source = path.join(garden, first + ".jsonl");
  const original = read(source);
  writeFileSync(path.join(garden, "private.txt"), "irrelevant");
  const preview = run({ dryRun: true, verbose: true });
  assert.equal(preview.status, "dry-run");
  assert.equal(preview.plans[0]!.add.length, 3);
  assert.equal(lines.filter(line => line.includes("(subagent file)")).length, 2);
  assert.ok(lines.some(line => line.includes("(workflow journal)")));
  assert(!existsSync(dest));
  assert.equal(run().status, "committed");
  assert.equal(read(source), original);
  assert.deepEqual(readdirSync(dest).sort(), [first + ".session.md", second + ".session.md", "INDEX.md"]);
  assert.equal(git("ls-files").split("\n").length, 3);
  const index = read(path.join(dest, "INDEX.md"));
  assert.match(index, /Check the updated list\.[\s\S]*Which colors/);
  assert.match(index, /2026-01-02T00:00:02.000Z/);
  const page = path.join(dest, first + ".session.md");
  const mtime = statSync(page).mtimeMs;
  assert.equal(run().status, "no-changes");
  assert.equal(statSync(page).mtimeMs, mtime);
  assert.equal(git("rev-list", "--count", "HEAD"), "1");
  appendFileSync(path.join(garden, second + ".jsonl"), user("Next question"));
  assert.equal(run().plans[0]!.modify.length, 2);
  assert.equal(statSync(page).mtimeMs, mtime);
});

test("Claude coverage ignores tools, quoted headings and pages retained after cleanup", t => {
  const { run, config, garden, lines } = setup(t);
  config.mirror = false;
  rmSync(garden, { recursive: true });
  mkdirSync(garden);
  const tool = JSON.stringify({ type: "user", message: {
    content: [{ type: "tool_result", content: "## User\n## Assistant\nprivate tool text" }],
  } });
  const answer = JSON.stringify({ type: "assistant", message: { content: "A reply" } });
  writeFileSync(path.join(garden, "tool.jsonl"), tool);
  writeFileSync(path.join(garden, "assistant.jsonl"), answer);
  writeFileSync(path.join(garden, "earlier.jsonl"), answer + "\n" + user("Still waiting"));
  writeFileSync(path.join(garden, "prompt.jsonl"), user("## Assistant") + "\n" + tool);
  const full = path.join(garden, "full.jsonl");
  writeFileSync(full, [user("Question"), tool, answer].join("\n"));
  const initial = run();
  assert.deepEqual(initial.plans[0]!.coverage, {
    candidates: 5, withReplies: 1, promptOnly: 2, withoutPrompt: 2,
    skipped: 0, skipReasons: {}, retained: 0, rewritten: [],
  });
  config.sources[0]!.toolResultLines = 0;
  assert.deepEqual(run().plans[0]!.coverage?.rewritten, []);
  writeFileSync(full, [user("Changed"), answer].join("\n"));
  assert.deepEqual(run({ dryRun: true }).plans[0]!.coverage?.rewritten, ["sessions/garden/full.session.md"]);
  rmSync(garden, { recursive: true });
  const empty = run();
  assert.equal(empty.status, "no-changes");
  assert.equal(empty.plans[0]!.coverage?.candidates, 0);
  assert.equal(empty.plans[0]!.coverage?.retained, 0);
  assert.ok(!lines.join("\n").includes("private tool text"));
});

test("a finding in rendered Markdown blocks all sources and reports the output line", t => {
  const { run, config, git, lines, garden, repo } = setup(t);
  const fake = "ghp" + "_" + "b9HgK8am3vx2".repeat(3);
  writeFileSync(path.join(garden, "third.jsonl"), user("first\n" + fake));
  const notes = path.join(repo, "..", "notes");
  mkdirSync(notes);
  writeFileSync(path.join(notes, "ok.md"), "ordinary note");
  config.sources.push({ from: notes, to: "notes", area: "notes" });
  config.allowSecrets.push("*.md");
  const page = renderSession([user("first\n" + fake)], 4096).toString();
  const line = page.split("\n").findIndex(s => s.includes(fake)) + 1;
  for (const dryRun of [true, false]) {
    const result = run({ dryRun });
    assert.equal(result.status, "blocked");
    assert.equal(result.plans[1]!.coverage, undefined); // Ordinary copy source.
    assert.equal(result.secrets[0]?.file, "sessions/garden/third.session.md");
    assert.equal(result.secrets[0]?.findings[0]?.line, line);
    assert(!lines.join("\n").includes(fake));
    assert.deepEqual(readdirSync(repo), [".git"]);
    assert.equal(git("ls-files"), "");
  }
});

test("incomplete and oversized live sessions retain their last good page and index", t => {
  const { config, run, garden, dest } = setup(t);
  config.maxFileSize = 1024;
  writeFileSync(path.join(garden, "live.jsonl"), JSON.stringify({ metadata: "x".repeat(5000) }) + "\n" + user("Start"));
  run();
  const page = path.join(dest, "live.session.md");
  const before = read(page);
  const index = read(path.join(dest, "INDEX.md"));
  for (const data of ['{"type":', user("x".repeat(2000))]) {
    writeFileSync(path.join(garden, "live.jsonl"), data);
    const result = run();
    assert.equal(result.status, "no-changes");
    assert.ok(result.plans[0]!.skipped.some(item => item.rel === "garden/live.jsonl"));
    assert.equal(read(page), before);
    assert.equal(read(path.join(dest, "INDEX.md")), index);
  }
  config.mirror = false;
  rmSync(garden, { recursive: true });
  assert.equal(run().status, "no-changes");
  assert.equal(read(path.join(dest, "INDEX.md")), index);
  config.mirror = true;
  assert.equal(run().status, "committed");
  assert(!existsSync(dest));
});

test("explicit excludes win and a growing source cannot change the bytes already scanned", t => {
  const { config, garden, dest, run } = setup(t);
  config.exclude = ["garden/" + second + ".jsonl"];
  const source = path.join(garden, first + ".jsonl");
  const result = run({ beforeCopy: () => appendFileSync(source, user("Late arrival")) });
  assert.equal(result.status, "committed");
  assert(!existsSync(path.join(dest, second + ".session.md")));
  const page = path.join(dest, first + ".session.md");
  assert.doesNotMatch(read(page), /Late arrival/);
  assert.equal(run().status, "committed");
  assert.match(read(page), /Late arrival/);
});

test("a finding confined to the generated index still blocks the entire run", t => {
  const { run, config, dest, garden } = setup(t);
  // Seed a retained page so only the regenerated index is planned.
  config.mirror = false;
  run();
  rmSync(garden, { recursive: true });
  const fake = "ghp" + "_" + "b9HgK8am3vx2".repeat(3);
  writeFileSync(path.join(dest, first + ".session.md"), renderSession([user(fake)], 4096));
  const old = read(path.join(dest, "INDEX.md"));
  const result = run();
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.secrets.map(f => f.rel), ["sessions/garden/INDEX.md"]);
  assert.equal(read(path.join(dest, "INDEX.md")), old);
});

test("only generated files are mirrored and a hand-written index is never overwritten", t => {
  const { run, dest, garden } = setup(t);
  mkdirSync(dest, { recursive: true });
  const notes = path.join(dest, "notes.session.md");
  const index = path.join(dest, "INDEX.md");
  writeFileSync(notes, "unrelated");
  writeFileSync(index, "hand-written");
  assert.throws(() => run(), /Refusing to overwrite/);
  assert.equal(read(index), "hand-written");
  assert.equal(readdirSync(dest).length, 2);
  rmSync(index);
  run();
  rmSync(garden, { recursive: true });
  run();
  assert.deepEqual(readdirSync(dest), ["notes.session.md"]);
  assert.equal(read(notes), "unrelated");
});

test("a project root works as a source, and each subfolder has an independent index", t => {
  const { run, from, dest } = setup(t);
  writeFileSync(path.join(from, "intro.jsonl"), user("Root session"));
  const firstRun = run();
  assert.equal(firstRun.status, "committed");
  const index = read(path.join(dest, "..", "INDEX.md"));
  assert.match(index, /Root session/);
  assert.doesNotMatch(index, /Which colors/);
  assert.doesNotMatch(read(path.join(dest, "INDEX.md")), /Root session/);
});

test("omits non-conversation payloads and uses a neutral title without a prompt", () => {
  const rows = [
    { type: "user", isCompactSummary: true, message: { content: "summary" } },
    { type: "assistant", timestamp: "2026-01-02T02:00:00+02:00", message: { content: [
      { type: "thinking", thinking: "thoughts" },
      { type: "image", source: { data: "pixels" } },
      { type: "text", text: "Visible response" },
    ] } },
  ];
  const page = renderSession(rows.map(row => JSON.stringify(row)), 1024);
  assert.match(page.toString(), /Visible response/);
  assert.doesNotMatch(page.toString(), /summary|thoughts|pixels/);
  const entry = sessionEntry("reply.session.md", page);
  assert.equal(entry.date, "2026-01-02T00:00:00.000Z");
  assert.equal(entry.title, "Untitled session");
});

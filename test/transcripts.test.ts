import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { runArchive } from "../src/archive/run.js";
import { SessionSkip } from "../src/archive/session-page.js";
import { MAX_EXPORT_BYTES, readExport, renderAntigravity, renderMuse, renderOpenCode } from "../src/archive/transcripts.js";
import { parseArchiveConfig } from "../src/config.js";

const prompt = "Which trees grow here?";
const answer = "Two birches.";
const hidden = "omitted data";
const instant = "2026-01-02T03:04:05.000Z";
const time = Date.parse(instant);
const max = 4096;

function agy(text = prompt) {
  const user = {
    type: "USER_INPUT", source: "USER_EXPLICIT", status: "DONE", created_at: instant,
    content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>${hidden}</ADDITIONAL_METADATA>`,
  };
  const reply = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: answer, thinking: hidden };
  return [
    { ...reply, content: hidden }, user,
    { ...user, source: "SYSTEM", content: hidden },
    { ...reply, status: "RUNNING", content: hidden },
    { ...reply, type: "RUN_COMMAND", content: hidden },
    { ...reply, tool_calls: [hidden] },
  ].map(row => JSON.stringify(row));
}

function opencode(text = prompt) {
  return {
    info: { id: "ses_example", title: hidden },
    messages: [
      { type: "synthetic", text: hidden }, { type: "user", time: { created: time }, text, files: [hidden] },
      { type: "assistant", content: [
        { type: "reasoning", text: hidden }, { type: "tool", state: hidden }, { type: "text", text: answer },
      ] },
      { type: "compaction", summary: hidden },
    ],
  };
}

function muse(text = prompt) {
  const record = (payload_type: string, payload: object, id = "root") => ({
    kind: "record", envelope: { stream: { kind: "session", id }, recorded_at: time * 1000, payload_type, payload },
  });
  const intent = {
    surface: "main", semantic_kind: { kind: "chat" }, source_session_id: "root",
    refill_blocks: [{ kind: "text", text }, { kind: "image", text: hidden }], model_messages: [hidden],
  };
  const reply = { kind: "assistant_message_committed", text: answer };
  const run = (event: object, id?: string) => record("runtime.session", { kind: "run", event }, id);
  return {
    export_schema_version: 1,
    sessions: [{ session_id: "child", root_session_id: "root" }, { session_id: "root", root_session_id: "root" }],
    events: [
      record("runtime.user_intent.accepted", intent),
      record("runtime.user_intent.materialized", intent),
      run({ kind: "reasoning_committed", encrypted_content: hidden, text: hidden }),
      run({ ...reply, text: hidden }, "child"),
      run({ ...reply, text: hidden, phase: "commentary" }),
      run(reply),
    ],
  };
}

test("each reader selects only conversation text, in order, with UTC dates", () => {
  for (const page of [
    renderAntigravity(agy(), max), renderOpenCode(opencode(), max), renderMuse(muse(), max),
  ]) {
    assert.ok(page.toString().endsWith(`${instant}\n\n## User\n\n    ${prompt}\n\n## Assistant\n\n    ${answer}\n`));
    assert.ok(!page.includes(hidden));
  }
});

test("Antigravity marks shortened replies and skips echoed workspace metadata", () => {
  const response = { type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content: answer };
  const short = JSON.stringify({ ...response, truncated_fields: ["content"] });
  const echo = JSON.stringify({ ...response, content: "<ADDITIONAL_METADATA>" + hidden });
  assert.match(renderAntigravity([...agy(), short], max).toString(), /shortened this response/);
  assert.throws(() => renderAntigravity([...agy(), echo], max), /metadata/);
});

test("incomplete, empty, ambiguous and unsupported inputs are skipped", () => {
  assert.throws(() => renderAntigravity([...agy(), "{"], max), SessionSkip);
  assert.throws(() => renderAntigravity(agy().slice(0, 1), max), SessionSkip);
  assert.throws(() => renderAntigravity(agy().map(s => s.replace("</USER_REQUEST>", "")), max), /incomplete/);
  assert.throws(() => renderOpenCode(opencode("[redacted:text:msg_example]"), max), /placeholders/);
  assert.throws(() => renderOpenCode(muse(), max), SessionSkip);
  assert.throws(() => renderMuse({ ...muse(), export_schema_version: 2 }, max), SessionSkip);
  assert.throws(() => renderMuse({ ...muse(), sessions: [] }, max), SessionSkip);
  assert.throws(() => renderMuse({ ...muse(), diagnostics: { unparseable_lines: 2 } }, max), SessionSkip);
  assert.throws(() => renderMuse(muse(), 20), /maxFileSize/);
});

Object.assign(process.env, {
  GIT_AUTHOR_NAME: "vefkit test", GIT_AUTHOR_EMAIL: "test@vefkit.invalid",
  GIT_COMMITTER_NAME: "vefkit test", GIT_COMMITTER_EMAIL: "test@vefkit.invalid",
  GIT_CONFIG_GLOBAL: path.join(tmpdir(), "vefkit-no-global-gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
});

function setup(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "vefkit-readers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (rel: string, data: string | Buffer) => {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, data);
    return file;
  };
  const repo = path.join(root, "archive");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  const config = parseArchiveConfig({
    repo, sources: ["antigravity", "opencode", "muse"].map(sessionFormat => ({
      from: "input/" + sessionFormat, to: sessionFormat, sessions: "markdown", sessionFormat,
    })),
  }, root);
  const lines: string[] = [];
  const run = (dryRun = false, verbose = false) => runArchive(config, { dryRun, verbose }, line => lines.push(line));
  return { repo, config, run, git, write, lines };
}

const logs = "input/antigravity/tree/.system_generated/logs/";
const read = (file: string) => readFileSync(file, "utf8");

test("three sources produce only Markdown and separate indexes, with no churn on rerun", t => {
  const { repo, config, run, git, write } = setup(t);
  const original = agy().join("\r\n");
  const file = write(logs + "transcript.jsonl", original);
  write(logs + "transcript_full.jsonl", original);
  write(logs + "subagents/other/transcript.jsonl", original);
  write("input/antigravity/notes.md", hidden);
  write("input/opencode/opencode.db", hidden);
  write("input/opencode/park/tree.json", JSON.stringify(opencode()));
  write("input/opencode/park/skip.json", JSON.stringify(opencode()));
  write("input/muse/tree.json", JSON.stringify(muse()));
  write("input/muse/tree.jsonl", hidden);
  config.exclude = ["park/skip.json"];
  assert.equal(run(true).status, "dry-run");
  assert.ok(!existsSync(path.join(repo, "muse")));
  assert.equal(run().status, "committed");
  assert.equal(read(file), original);
  const targets = ["antigravity", "muse", "opencode/park"];
  assert.deepEqual(git("ls-files").split("\n"), targets.flatMap(d => [d + "/INDEX.md", d + "/tree.session.md"]));
  for (const dir of targets) {
    const index = read(path.join(repo, dir, "INDEX.md"));
    assert.ok(index.includes(`| ${instant} | [${prompt}](./tree.session.md)`));
  }
  assert.equal(run().status, "no-changes");
  assert.equal(git("rev-list", "--count", "HEAD"), "1");
});

test("coverage counts each candidate once, including unchanged pages and skipped conversions", t => {
  const { config, write, lines, run, git } = setup(t);
  config.exclude = ["ignore.json"];
  write("input/opencode/full.json", JSON.stringify(opencode()));
  write("input/opencode/prompt.json", JSON.stringify({
    ...opencode(), messages: [{ type: "user", text: "Example\n## Assistant\nA pasted heading" }],
  }));
  write("input/opencode/bad.json", "{");
  write("input/opencode/broken.json", "[");
  write("input/opencode/other.json", JSON.stringify(muse()));
  write("input/opencode/ignore.json", JSON.stringify(opencode()));
  write("input/opencode/notes.md", "Unrelated file");
  const expected = {
    candidates: 5, withReplies: 1, promptOnly: 1, withoutPrompt: 0, skipped: 3,
    skipReasons: { "invalid or incomplete session export JSON": 2, "expected an OpenCode 2.x session export": 1 },
    retained: 0, rewritten: [],
  };
  const preview = run(true);
  assert.equal(preview.plans[0]!.coverage, undefined); // Missing source.
  assert.deepEqual(preview.plans[1]!.coverage, expected);
  assert.ok(lines.some(line => line.includes("2 excluded")));
  assert.ok(lines.some(line => line.includes("OpenCode: 5 candidates, 1 with replies, 1 prompt only, 0 without a prompt, 3 skipped")));
  assert.ok(lines.some(line => line.includes("skipped sessions: 2 invalid or incomplete session export JSON, 1 expected")));
  assert.ok(!lines.join("\n").includes("pasted heading"));
  assert.equal(git("ls-files"), "");
  assert.deepEqual(run().plans[1]!.coverage, expected);
  const repeat = run();
  assert.equal(repeat.status, "no-changes");
  assert.deepEqual(repeat.plans[1]!.coverage, expected);
});

test("Antigravity notices neither count as replies nor change the conversation", t => {
  const { run, write } = setup(t);
  const notice = (content: string) => JSON.stringify({
    type: "PLANNER_RESPONSE", source: "MODEL", status: "DONE", content, truncated_fields: ["content"],
  });
  const file = logs + "transcript.jsonl";
  for (const text of ["", "   "]) {
    write(file, [...agy().slice(0, 2), notice(text)].join("\n"));
    assert.equal(run(true).plans[0]!.coverage?.promptOnly, 1);
  }
  write(file, [...agy().slice(0, 2), notice(answer)].join("\n"));
  assert.equal(run().plans[0]!.coverage?.withReplies, 1);
  write(file, agy().join("\n"));
  assert.deepEqual(run(true).plans[0]!.coverage?.rewritten, []);
});

test("rewrite warnings separate exclusions and skip details from the bounded page list", t => {
  const { run, lines, write } = setup(t);
  const populate = (text: string) => {
    for (let i = 0; i < 9; i++) write(`input/opencode/${i}.json`, JSON.stringify(opencode(text)));
  };
  populate(prompt);
  run();
  populate("Updated prompt");
  write("input/opencode/ignored.md", "Unrelated file");
  write("input/opencode/broken.json", "{");
  for (const verbose of [false, true]) {
    lines.length = 0;
    const result = run(true, verbose);
    assert.equal(result.plans[1]!.coverage?.rewritten.length, 9);
    const warning = lines.findIndex(s => s.includes("disappeared in 9 OpenCode sessions"));
    assert.ok(warning > 0);
    const before = lines.slice(0, warning).join("\n");
    assert.match(before, verbose ? /ignored\.md/ : /excluded: 1 not a session export/);
    if (verbose) assert.match(before, /broken\.json/);
    const after = lines.slice(warning + 1);
    assert.equal(after.filter(s => s.startsWith("    ! ")).length, verbose ? 9 : 8);
    assert.equal(after.some(s => s.includes("more (use --verbose)")), !verbose);
    assert.doesNotMatch(after.join("\n"), /broken\.json|ignored\.md|excluded:/);
  }
});

test("removing the final answer warns even when the remaining messages match", t => {
  const { run, write, lines } = setup(t);
  const name = "input/muse/tree.json";
  write(name, JSON.stringify(muse()));
  run();
  const data = muse();
  data.events.pop();
  write(name, JSON.stringify(data));
  const coverage = run(true).plans[2]!.coverage!;
  assert.deepEqual(coverage.rewritten, ["muse/tree.session.md"]);
  assert.equal(coverage.promptOnly, 1);
  assert.ok(lines.some(line => line.includes("1 Muse Code session.")));
  assert.ok(!lines.join("\n").includes(prompt));
  assert.ok(!lines.join("\n").includes(answer));
});

test("Antigravity warns on rewritten messages, including longer and same-size replacements", t => {
  const { run, repo, write, lines, git, config } = setup(t);
  config.mirror = false;
  const transcript = logs + "transcript.jsonl";
  const page = "antigravity/tree.session.md";
  const first = agy("First question");
  const second = agy("Second question");
  const original = [...first, ...second].join("\n");
  write(transcript, original);
  assert.equal(run().status, "committed");
  const old = git("rev-parse", "HEAD");
  const warned = () => lines.some(line => line.includes("Earlier messages changed or disappeared"));
  for (const replacement of [
    second.join("\n"), original.replace("First", "Other"),
    first.join("\n"), original.replace("Second question", "Change after first reply"),
    [...second, ...agy("A third question that makes the new log larger")].join("\n"),
    original.replace(answer, "A different response"),
  ]) {
    lines.length = 0;
    write(transcript, replacement);
    assert.equal(run(true).status, "dry-run");
    assert.ok(warned());
    assert.ok(lines.some(line => line.includes(page)));
    assert.ok(!lines.join("\n").includes("question"));
    assert.equal(git("rev-parse", "HEAD"), old);
    assert.ok(read(path.join(repo, page)).includes("First question"));
  }
  lines.length = 0;
  assert.equal(run().status, "committed");
  assert.ok(warned());
  assert.ok(read(path.join(repo, page)).includes("A different response"));
  assert.ok(git("show", old + ":" + page).includes(answer));
});

test("Antigravity appends and date corrections are quiet, including quoted headings", t => {
  const { run, write, lines } = setup(t);
  const transcript = logs + "transcript.jsonl";
  const first = agy("One\n## Assistant\nTwo").join("\n").replace(answer, answer + "   ");
  write(transcript, first);
  assert.equal(run().status, "committed");
  const next = first.replace(instant, "2026-01-02T03:04:06.000Z");
  write(transcript, next);
  assert.equal(run().status, "committed");
  write(transcript, next + "\n" + agy("A new question").join("\n"));
  assert.equal(run().status, "committed");
  assert.equal(run().status, "no-changes");
  assert.ok(!lines.some(line => line.includes("Earlier messages changed or disappeared")));
});

test("invalid replacements keep prior pages, including in mirror mode", t => {
  const { repo, run, git, write, lines } = setup(t);
  const file = write("input/muse/tree.json", JSON.stringify(muse()));
  write(logs + "transcript.jsonl", agy().join("\n"));
  write("input/opencode/tree.json", JSON.stringify(opencode()));
  run();
  const before = git("rev-parse", "HEAD");
  const size = statSync(file).size;
  assert.throws(() => readExport(file, size - 1), /changed/);
  assert.throws(() => readExport(file, MAX_EXPORT_BYTES + 1), /32 MiB/);
  write("input/muse/tree.json", Buffer.from([0xff]));
  write("input/opencode/tree.json", "{");
  write(logs + "transcript.jsonl", agy().map(s => s.replace("</USER_REQUEST>", "")).join("\n"));
  const result = run();
  assert.equal(result.status, "no-changes");
  for (const { coverage } of result.plans) {
    assert.equal(coverage?.candidates, 1);
    assert.equal(coverage?.skipped, 1);
    assert.equal(coverage?.retained, 1);
    assert.equal(coverage?.withReplies, 0);
    assert.deepEqual(coverage?.rewritten, []);
  }
  assert.equal(lines.filter(line => line.includes("keeping 1 previous page")).length, 3);
  assert.equal(git("rev-parse", "HEAD"), before);
  assert.ok(read(path.join(repo, "muse/INDEX.md")).includes(prompt));
  rmSync(file);
  assert.equal(run().status, "committed");
  assert.ok(!existsSync(path.join(repo, "muse/tree.session.md")));
});

test("changing readers cannot remove or overwrite another reader's pages", t => {
  const { repo, config, run, git, write } = setup(t);
  const name = "input/opencode/tree.json";
  const file = write(name, JSON.stringify(opencode()));
  assert.equal(run().status, "committed");
  const before = git("rev-parse", "HEAD");
  config.sources[1]!.sessionFormat = "muse";
  rmSync(file);
  assert.equal(run().status, "no-changes");
  write(name, JSON.stringify(muse("New conversation")));
  assert.throws(() => run(), /Refusing to overwrite/);
  assert.ok(read(path.join(repo, "opencode/tree.session.md")).includes(prompt));
  assert.ok(read(path.join(repo, "opencode/INDEX.md")).includes(prompt));
  assert.equal(git("rev-parse", "HEAD"), before);
});

test("a finding in an exported message blocks the entire archive even with allowSecrets", t => {
  const { repo, run, config, write, lines, git } = setup(t);
  const token = "ghp" + "_" + "b9HgK8am3vx2".repeat(3);
  config.allowSecrets = ["*.md"];
  write("input/opencode/tree.json", JSON.stringify(opencode()));
  assert.equal(run().status, "committed");
  const previous = git("rev-parse", "HEAD");
  write(logs + "transcript.jsonl", agy().join("\n"));
  write("input/opencode/tree.json", JSON.stringify(opencode(token)));
  write("input/muse/tree.json", JSON.stringify(muse(token)));
  for (const dry of [true, false]) {
    lines.length = 0;
    const result = run(dry);
    assert.equal(result.status, "blocked");
    assert.deepEqual(result.plans.map(p => p.coverage?.withReplies), [1, 1, 1]);
    assert.ok(lines.some(line => line.includes("OpenCode: 1 candidate, 1 with replies")));
    assert.ok(lines.some(line => line.includes("disappeared in 1 OpenCode session")));
    assert.ok(!lines.join("\n").includes(token));
    assert.equal(result.secrets.length, 4);
  }
  assert.ok(!existsSync(path.join(repo, "antigravity")));
  assert.ok(!existsSync(path.join(repo, "muse")));
  assert.ok(read(path.join(repo, "opencode/tree.session.md")).includes(prompt));
  assert.equal(git("rev-parse", "HEAD"), previous);
  assert.equal(git("status", "--porcelain"), "");
});

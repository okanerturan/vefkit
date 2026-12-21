import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ArchiveConfig } from "../config.js";
import {
  MAX_SESSION_BYTES, renderIndex, renderSession, sessionEntry, sessionLines, type SessionEntry,
} from "./claude.js";
import { recordSession, sessionCoverage } from "./session-coverage.js";
import { sessionHeaders, SessionSkip } from "./session-page.js";
import { readExport, renderAntigravity, renderMuse, renderOpenCode } from "./transcripts.js";
import type { SourcePlan } from "./sync.js";

export interface SessionInput {
  rel: string;
  abs: string;
  size: number;
}

/** Plan only generated pages and indexes. Never mirror-delete unrelated files. */
export function planSessions(
  config: ArchiveConfig,
  plan: SourcePlan,
  root: string,
  inputs: SessionInput[],
  existing: string[],
): void {
  const { source } = plan;
  const headers = sessionHeaders(source.sessionFormat);
  const coverage = sessionCoverage(inputs.length);
  plan.coverage = coverage;
  const render = ({ abs, size }: SessionInput) => {
    const max = config.maxFileSize;
    switch (source.sessionFormat) {
      case "opencode": return renderOpenCode(readExport(abs, size), max);
      case "muse": return renderMuse(readExport(abs, size), max);
      case "antigravity": return renderAntigravity(sessionLines(abs), max);
      default: return renderSession(sessionLines(abs), max, source.toolResultLines);
    }
  };
  const projects = new Map<string, SessionEntry[]>();
  const pending = new Set(existing);
  const retain = new Set<string>();
  const addEntry = (rel: string, content: Buffer) => {
    const dir = path.posix.dirname(rel);
    const entries = projects.get(dir) ?? [];
    entries.push(sessionEntry(path.posix.basename(rel), content, headers.page));
    projects.set(dir, entries);
  };

  const schedule = (rel: string, content: Buffer, header: string) => {
    const dest = path.join(root, rel);
    const parent = lstatSync(path.dirname(dest), { throwIfNoEntry: false });
    if (parent && !parent.isDirectory()) throw new Error("Expected a session directory at " + path.dirname(dest));
    const stat = lstatSync(dest, { throwIfNoEntry: false });
    let previous: Buffer | undefined;
    if (stat) {
      if (!stat.isFile() || !pending.delete(rel)) throw new Error("Session output conflict at " + dest);
      const old = readFileSync(dest);
      if (!old.subarray(0, header.length).equals(Buffer.from(header))) {
        throw new Error("Refusing to overwrite an existing file at " + dest);
      }
      if (content.equals(old)) {
        plan.unchanged++;
        return;
      }
      previous = old;
    }
    const changes = stat ? plan.modify : plan.add;
    changes.push({ rel: source.to + "/" + rel, dest, size: content.length, content });
    return previous;
  };

  for (const input of inputs) {
    const { rel, size } = input;
    const output = source.sessionFormat === "antigravity"
      ? rel.split("/")[0] + ".session.md"
      : rel.replace(/\.jsonl?$/, ".session.md");
    try {
      if (size > MAX_SESSION_BYTES) throw new SessionSkip("session exceeds 1 GiB");
      const content = render(input);
      const previous = schedule(output, content, headers.page);
      recordSession(coverage, source.to + "/" + output, content, previous);
      addEntry(output, content);
    } catch (err) {
      if (!(err instanceof SessionSkip)) throw err;
      plan.skipped.push({ rel, reason: err.message, conversion: true });
      coverage.skipped++;
      coverage.skipReasons[err.message] = (coverage.skipReasons[err.message] ?? 0) + 1;
      // A failed conversion is not a source deletion, even with mirror on.
      retain.add(output);
    }
  }

  // Rebuild indexes from the resulting tree. A retained page must remain discoverable.
  for (const rel of pending) {
    if (!rel.endsWith(".session.md")) continue;
    const file = path.join(root, rel);
    if (!lstatSync(file).isFile()) continue;
    const old = readFileSync(file);
    if (!old.subarray(0, headers.page.length).equals(Buffer.from(headers.page))) continue;
    if (retain.has(rel)) coverage.retained++;
    if (!config.mirror || retain.has(rel)) addEntry(rel, old);
    else plan.remove.push(source.to + "/" + rel);
  }
  for (const [dir, entries] of projects) {
    const rel = path.posix.join(dir, "INDEX.md");
    const content = renderIndex(entries, headers.index);
    if (content.length > config.maxFileSize) throw new Error(rel + " exceeds maxFileSize");
    schedule(rel, content, headers.index);
  }
  if (config.mirror) {
    for (const rel of pending) {
      if (path.posix.basename(rel) !== "INDEX.md") continue;
      const file = path.join(root, rel);
      if (lstatSync(file).isFile() && readFileSync(file, "utf8").startsWith(headers.index)) {
        plan.remove.push(source.to + "/" + rel);
      }
    }
    plan.remove.sort();
  }
}

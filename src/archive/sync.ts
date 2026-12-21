import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ConfigError, type ArchiveConfig, type ArchiveSource } from "../config.js";
import { createExcludeMatcher, formatSize, isProtectedPath, type ExcludeMatcher } from "./exclude.js";
import { scanFile, type SecretFinding } from "./secrets.js";
import type { SessionCoverage } from "./session-coverage.js";
import { planSessions, type SessionInput } from "./session-plan.js";

/** An archive destination passes through a symlink. Not a ConfigError: the CLI maps it to exit code 3. */
export class SymlinkError extends Error {
  override name = "SymlinkError";
}

export type PlannedFile = {
  /** path relative to the archive repo, `/`-separated */
  rel: string;
  dest: string;
  size: number;
} & ({ src: string; content?: never } | { content: Buffer; src?: never });

export interface SkippedEntry {
  /** path relative to the source root */
  rel: string;
  reason: string;
  /** A selected session failed to convert, distinct from a walk exclusion. */
  conversion?: true;
}

export interface SourcePlan {
  source: ArchiveSource;
  missing: boolean;
  add: PlannedFile[];
  modify: PlannedFile[];
  /** Only present for a Markdown source that was actually visited. */
  coverage?: SessionCoverage;
  /** files to delete from the archive (mirror mode), relative to the repo */
  remove: string[];
  unchanged: number;
  skipped: SkippedEntry[];
}

export interface FileFindings {
  /** path relative to the archive repo */
  rel: string;
  /** where the content was read from */
  file: string;
  findings: SecretFinding[];
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function sameContent(a: string, b: string): boolean {
  return readFileSync(a).equals(readFileSync(b));
}

/** Walks a folder in name order, reporting kept files to `onFile` and everything left out to `skipped`. */
export function walkSource(
  root: string,
  matcher: ExcludeMatcher,
  maxFileSize: number,
  onFile: (rel: string, abs: string, size: number, mtimeMs: number) => void,
  skipped: SkippedEntry[],
  /** when given, a folder that cannot be listed is reported here and the walk goes on; otherwise it throws */
  onUnreadableDir?: (rel: string, err: NodeJS.ErrnoException) => void,
  /**
   * Enforce the hard excludes that config cannot override (see HARD_EXCLUDES).
   * On by default: any caller that walks a folder has to opt out deliberately,
   * so a new command cannot accidentally archive or copy a protected file.
   * Only `scan` opts out, letting `!` re-includes bring names like `.env` or
   * `*.pem` back into a folder walk.
   */
  enforceProtected = true,
  /**
   * Optional override for the skip reason of an ordinary exclude match. The
   * default is `excluded by <pattern>`; callers that layer another source of
   * patterns on top (such as scan's `--gitignore`) can label those matches
   * differently, e.g. `ignored by .gitignore`.
   */
  reasonForExclude?: (pattern: string) => string,
  /**
   * Called for a directory left out by an ordinary exclude match, so a caller
   * can inspect it without changing the walk. `scan --gitignore` uses this to
   * look for protected credential files inside an ignored folder. The normal
   * behaviour (prune it) is unchanged when this is not supplied.
   */
  onExcludedDir?: (rel: string, abs: string, pattern: string) => void,
): void {
  const visit = (dir: string, relDir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      if (!onUnreadableDir) throw err;
      onUnreadableDir(relDir, err as NodeJS.ErrnoException);
      return;
    }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        skipped.push({ rel, reason: "symlink" });
        continue;
      }
      const isDir = entry.isDirectory();
      if (!isDir && !entry.isFile()) continue;
      // Hard excludes are on by default: they are checked first, override any
      // user pattern and can never be negated. Only callers that opt out (the
      // secret scan) skip them to look at `.env`, `*.pem`, `id_rsa*`, etc.
      if (enforceProtected) {
        const protectedBy = matcher.matchProtected(rel, isDir);
        if (protectedBy) {
          skipped.push({ rel: isDir ? `${rel}/` : rel, reason: `protected (${protectedBy})` });
          continue;
        }
      }
      const pattern = matcher.match(rel, isDir);
      if (pattern) {
        const reason = reasonForExclude ? reasonForExclude(pattern) : `excluded by ${pattern}`;
        skipped.push({ rel: isDir ? `${rel}/` : rel, reason });
        if (isDir) onExcludedDir?.(rel, abs, pattern);
        continue;
      }
      if (isDir) {
        visit(abs, rel);
        continue;
      }
      const stat = lstatSync(abs);
      if (stat.size > maxFileSize) {
        skipped.push({ rel, reason: `larger than ${formatSize(maxFileSize)} (${formatSize(stat.size)})` });
        continue;
      }
      onFile(rel, abs, stat.size, stat.mtimeMs);
    }
  };
  visit(root, "");
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string, relDir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(path.join(dir, entry.name), rel);
      else out.push(rel);
    }
  };
  if (existsSync(root)) visit(root, "");
  return out;
}

/** Works out what a run would copy and delete. Does not touch the disk. */
export function planArchive(config: ArchiveConfig): SourcePlan[] {
  const matcher = createExcludeMatcher(config.exclude);

  return config.sources.map((source): SourcePlan => {
    const plan: SourcePlan = {
      source,
      missing: false,
      add: [],
      modify: [],
      remove: [],
      unchanged: 0,
      skipped: [],
    };
    if (!existsSync(source.from) || !lstatSync(source.from).isDirectory()) {
      plan.missing = true;
      return plan;
    }
    // Refuse a source whose path contains a git/SSH metadata folder at any
    // depth, even if a config reached here without parseArchiveConfig's
    // validation (the hard excludes only protect entries below the root).
    if (isProtectedPath(source.from)) {
      throw new ConfigError(`source must not contain a .git or .ssh folder: ${source.from}`);
    }

    const destRoot = path.join(config.repo, source.to);
    if (isInside(destRoot, source.from) || isInside(source.from, destRoot)) {
      throw new Error(
        `source "${source.from}" and its archive target "${destRoot}" contain each other; ` +
          `move the archive repo outside the source folder`,
      );
    }

    if (source.sessions === "markdown") {
      let target = config.repo;
      for (const segment of source.to.split("/")) {
        target = path.join(target, segment);
        const stat = lstatSync(target, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error("Expected a session directory at " + target);
      }
      const inputs: SessionInput[] = [];
      // Opt in before applying user exclusions. Only the rendered size is
      // subject to maxFileSize. The session reader bounds raw input separately.
      const format = source.sessionFormat ?? "claude-code";
      const exports = format === "muse" || format === "opencode";
      const rules = createExcludeMatcher(exports ? config.exclude : ["!*.jsonl", ...config.exclude]);
      // Prune everything except the fixed Antigravity log path. A brain
      // folder also contains artifacts, media and nested agent transcripts.
      const sessions: ExcludeMatcher = {
        ...rules,
        match(rel, directory) {
          if (directory && format === "antigravity" &&
              !/^[^/]+(?:\/\.system_generated(?:\/logs)?)?$/.test(rel)) return "outside the transcript path";
          if (directory && exports && rel.includes("/")) return "outside the export folder";
          return rules.match(rel, directory);
        },
      };
      walkSource(source.from, sessions, Infinity, (rel, abs, size) => {
        if (format === "antigravity") {
          if (/^[^/]+\/\.system_generated\/logs\/transcript\.jsonl$/.test(rel)) inputs.push({ rel, abs, size });
          else plan.skipped.push({ rel, reason: "not an Antigravity transcript" });
        } else if (exports) {
          if (rel.endsWith(".json")) inputs.push({ rel, abs, size });
          else plan.skipped.push({ rel, reason: "not a session export" });
        } else if (rel.split("/").includes("subagents") || /^agent-[^/]+\.jsonl$/.test(path.posix.basename(rel))) {
          plan.skipped.push({ rel, reason: rel.endsWith("/journal.jsonl") ? "workflow journal" : "subagent file" });
        } else if (/^(?:[^/]+\/)?[^/]+\.jsonl$/.test(rel)) {
          inputs.push({ rel, abs, size });
        } else {
          plan.skipped.push({ rel, reason: "not a top-level session" });
        }
      }, plan.skipped);
      planSessions(config, plan, destRoot, inputs, listFiles(destRoot));
      return plan;
    }

    const kept = new Set<string>();
    walkSource(
      source.from,
      matcher,
      config.maxFileSize,
      (rel, abs, size, mtimeMs) => {
        kept.add(rel);
        const dest = path.join(destRoot, rel);
        const file: PlannedFile = { rel: `${source.to}/${rel}`, src: abs, dest, size };
        const destStat = lstatSync(dest, { throwIfNoEntry: false });
        if (!destStat) {
          plan.add.push(file);
        } else if (!destStat.isFile()) {
          plan.modify.push(file);
        } else if (
          destStat.size === size &&
          (Math.abs(destStat.mtimeMs - mtimeMs) < 2 || sameContent(abs, dest))
        ) {
          plan.unchanged++;
        } else {
          plan.modify.push(file);
        }
      },
      plan.skipped,
      undefined, // archive never tolerates an unreadable source folder: throw instead
      // enforceProtected is left at its safe default: archive must never copy a
      // protected file, whatever the config says.
    );

    if (config.mirror) {
      for (const rel of listFiles(destRoot)) {
        if (!kept.has(rel)) plan.remove.push(`${source.to}/${rel}`);
      }
      plan.remove.sort();
    }
    return plan;
  });
}

export interface ScanResult {
  secrets: FileFindings[];
  /** repo-relative paths that skipped the scan because of `allowSecrets` */
  allowed: string[];
  /** repo-relative paths that could not be read by the scanner, with the reason */
  unscanned: { rel: string; reason: string }[];
}

/** Matches repo-relative paths against `archive.allowSecrets`. */
export function createAllowMatcher(config: ArchiveConfig): (repoRel: string) => boolean {
  if (config.allowSecrets.length === 0) return () => false;
  const matcher = createExcludeMatcher(config.allowSecrets, []);
  return (repoRel) => {
    const source = config.sources.find((s) => repoRel.startsWith(`${s.to}/`));
    return source !== undefined && !source.sessions && matcher.match(repoRel.slice(source.to.length + 1), false) !== null;
  };
}

/** Scans every file that is about to be added or changed. */
export function scanPlan(
  plans: readonly SourcePlan[],
  isAllowed: (repoRel: string) => boolean = () => false,
  maxBytes: number,
): ScanResult {
  const result: ScanResult = { secrets: [], allowed: [], unscanned: [] };
  for (const plan of plans) {
    for (const file of [...plan.add, ...plan.modify]) {
      if (isAllowed(file.rel)) {
        result.allowed.push(file.rel);
        continue;
      }
      const scan = scanFile(file.content ?? readFileSync(file.src), maxBytes);
      if (scan.unscanned) result.unscanned.push({ rel: file.rel, reason: scan.unscanned });
      if (scan.findings.length) result.secrets.push({ rel: file.rel, file: file.src ?? file.rel, findings: scan.findings });
    }
  }
  return result;
}

function pruneEmptyDirs(dir: string, stopAt: string): void {
  let current = dir;
  while (current !== stopAt && isInside(current, stopAt)) {
    try {
      rmdirSync(current); // fails when not empty, which ends the walk
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

/**
 * First existing path component of `target` below `repo` that is a symlink.
 * The repo root itself is not checked: it may legitimately be reached through a
 * symlinked home directory, and only paths *inside* the repo are ours to guard.
 */
function firstSymlinkBelow(repo: string, target: string): string | undefined {
  const rel = path.relative(repo, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  let current = repo;
  for (const segment of rel.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return current;
  }
  return undefined;
}

/**
 * Refuse to write or delete through a symlink inside the archive repo. Called
 * at the start of applyPlan, before any mkdir/copy/rm, so a link left behind by
 * an earlier manual setup cannot redirect a write or a mirror deletion outside
 * the repo. Both the target folders and every planned file/removal are checked.
 */
export function assertNoDestSymlinks(config: ArchiveConfig, plans: readonly SourcePlan[]): void {
  for (const plan of plans) {
    if (plan.missing) continue;
    const destRoot = path.join(config.repo, plan.source.to);
    const targets = [destRoot, ...plan.remove.map((rel) => path.join(config.repo, rel))];
    targets.push(...[...plan.add, ...plan.modify].map((file) => file.dest));
    for (const target of targets) {
      const symlink = firstSymlinkBelow(config.repo, target);
      if (symlink) {
        throw new SymlinkError(
          `archive destination passes through a symlink: ${symlink}\n` +
            `  remove that symlink and run vefkit archive again; ` +
            `vefkit never writes or deletes through a symlink inside the archive repo`,
        );
      }
    }
  }
}

/** Copies and deletes files according to the plan. */
export function applyPlan(config: ArchiveConfig, plans: readonly SourcePlan[]): void {
  // Whole-run pre-flight: one bad link aborts before a single byte is written.
  assertNoDestSymlinks(config, plans);
  for (const plan of plans) {
    if (plan.missing) continue;
    const destRoot = path.join(config.repo, plan.source.to);
    mkdirSync(destRoot, { recursive: true });

    for (const rel of plan.remove) {
      const abs = path.join(config.repo, rel);
      rmSync(abs, { force: true });
      pruneEmptyDirs(path.dirname(abs), destRoot);
    }
    for (const file of [...plan.add, ...plan.modify]) {
      const destStat = lstatSync(file.dest, { throwIfNoEntry: false });
      if (destStat && !destStat.isFile()) rmSync(file.dest, { recursive: true, force: true });
      mkdirSync(path.dirname(file.dest), { recursive: true });
      if (file.content) {
        // Use exactly the bytes that passed the scan, even if a live session grew.
        writeFileSync(file.dest, file.content, { mode: 0o600 });
        continue;
      }
      copyFileSync(file.src, file.dest);
      const srcStat = lstatSync(file.src);
      if (process.platform !== "win32") {
        // The archive stores notes and logs, not programs: never carry over
        // executable bits. Private sources (no read bit for group or others)
        // stay 0600; everything else becomes 0644.
        chmodSync(file.dest, (srcStat.mode & 0o044) === 0 ? 0o600 : 0o644);
      }
      utimesSync(file.dest, srcStat.atime, srcStat.mtime);
    }
  }
}

import { existsSync, lstatSync } from "node:fs";
import path from "node:path";
import { ConfigError, type ArchiveConfig, type ArchiveSource } from "../config.js";
import * as git from "./git.js";
import { sessionNames } from "./session-page.js";
import { scanFile } from "./secrets.js";
import {
  applyPlan,
  createAllowMatcher,
  planArchive,
  scanPlan,
  type FileFindings,
  type SkippedEntry,
  type SourcePlan,
} from "./sync.js";

export interface ArchiveOptions {
  dryRun?: boolean;
  push?: boolean;
  /** run `git pull --rebase` in the archive repo before planning (a dry run only announces it) */
  pull?: boolean;
  /** overrides the generated commit message */
  message?: string;
  verbose?: boolean;
  /** path of the config file, named in messages that tell the user what to edit */
  configFile?: string;
  /** true when the sources are still the ones `vefkit init` wrote */
  starterConfig?: boolean;
  /** test seam: runs after the pre-copy scan and before any file is copied */
  beforeCopy?: () => void;
}

export type ArchiveStatus = "committed" | "no-changes" | "dry-run" | "blocked";

export interface ArchiveResult {
  status: ArchiveStatus;
  plans: SourcePlan[];
  secrets: FileFindings[];
  /** repo-relative paths that skipped the secret scan (`archive.allowSecrets`) */
  allowed: string[];
  /** files archived without a readable scan (binary, or gzip that is corrupt or too large), with the reason */
  unscanned: { rel: string; reason: string }[];
  commit?: { hash: string; message: string };
  pushed: boolean;
}

export type Logger = (line: string) => void;

const LIST_LIMIT = 8;

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function printList(log: Logger, sign: string, items: readonly string[], verbose: boolean): void {
  const shown = verbose ? items : items.slice(0, LIST_LIMIT);
  for (const item of shown) log(`    ${sign} ${item}`);
  if (items.length > shown.length) log(`    … ${items.length - shown.length} more (use --verbose)`);
}

const REASON_LIMIT = 4;

/** One line that explains what was left out, the most common reason first. */
export function formatSkippedSummary(skipped: readonly SkippedEntry[]): string {
  const counts = new Map<string, number>();
  for (const entry of skipped) {
    // oversize reasons carry each file's own size; group them under the limit
    const reason = entry.reason.startsWith("larger than ")
      ? entry.reason.replace(/ \([^)]*\)$/, "")
      : entry.reason.replace(/^excluded /, "");
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const parts = sorted.slice(0, REASON_LIMIT).map(([reason, count]) => `${count} ${reason}`);
  const rest = sorted.length - REASON_LIMIT;
  if (rest > 0) parts.push(`… ${plural(rest, "more reason")}`);
  return `    excluded: ${parts.join(", ")}`;
}

function printCoverage(log: Logger, plan: SourcePlan, verbose: boolean): void {
  const c = plan.coverage;
  if (!c) return;
  const name = sessionNames[plan.source.sessionFormat ?? "claude-code"];
  log(`    ${name}: ${plural(c.candidates, "candidate")}, ${c.withReplies} with replies, ` +
    `${c.promptOnly} prompt only, ${c.withoutPrompt} without a prompt, ${c.skipped} skipped`);
  if (c.skipped) {
    const reasons = Object.entries(c.skipReasons)
      .sort(([a, countA], [b, countB]) => countB - countA || a.localeCompare(b))
      .map(([reason, count]) => `${count} ${reason}`);
    log("    skipped sessions: " + reasons.join(", "));
    if (c.retained) log(`    keeping ${plural(c.retained, "previous page")} for skipped inputs`);
  }
  if (c.rewritten.length) {
    log(`! Earlier messages changed or disappeared in ${plural(c.rewritten.length, name + " session")}. ` +
      "Check Git history for earlier committed versions.");
    printList(log, "!", c.rewritten, verbose);
  }
}

function printPlans(log: Logger, plans: readonly SourcePlan[], verbose: boolean): void {
  for (const plan of plans) {
    if (plan.missing) {
      log(`- ${plan.source.from} → ${plan.source.to}/  skipped (source folder missing)`);
      continue;
    }
    // Source-side symlinks are counted next to the ordinary excludes so a
    // skipped link is visible even without --verbose (see walkSource).
    const excluded = plan.coverage ? plan.skipped.filter(s => !s.conversion) : plan.skipped;
    const symlinks = excluded.filter((s) => s.reason === "symlink").length;
    log(
      `✓ ${plan.source.from} → ${plan.source.to}/  ` +
        `+${plan.add.length} ~${plan.modify.length} -${plan.remove.length}, ` +
        `${plan.unchanged} unchanged, ${excluded.length} excluded, ` +
        `${plural(symlinks, "symlink")} skipped`,
    );
    printList(log, "+", plan.add.map((f) => f.rel), verbose);
    printList(log, "~", plan.modify.map((f) => f.rel), verbose);
    printList(log, "-", plan.remove, verbose);
    if (!verbose && excluded.length > 0) log(formatSkippedSummary(excluded));
    if (verbose) {
      for (const s of plan.skipped) log(`    ! ${plan.source.to}/${s.rel}  (${s.reason})`);
    }
    printCoverage(log, plan, verbose);
  }
}

function printSecrets(log: Logger, result: ArchiveResult, afterCopy: boolean): void {
  const { secrets } = result;
  const total = secrets.reduce((n, f) => n + f.findings.length, 0);
  log("");
  log(`✗ Secret scan blocked the commit: ${plural(total, "finding")} in ${plural(secrets.length, "file")}.`);
  const seenRotate = new Set<string>();
  for (const file of secrets) {
    log(`  ${file.file}`);
    for (const f of file.findings) log(`    line ${f.line}: ${f.description} [${f.rule}]  ${f.preview}`);
  }
  for (const file of secrets) {
    for (const f of file.findings) {
      if (f.rotate && !seenRotate.has(f.rule)) {
        seenRotate.add(f.rule);
        log(`    rotate ${f.description}: ${f.rotate}`);
      }
    }
  }
  log("");
  if (afterCopy) {
    log("  Nothing was committed. These files changed between the scan and the copy, and the");
    log("  copies already written to the working tree stay there, unstaged. To fix it:");
  } else {
    log("  Nothing was copied or committed. To fix it:");
  }
  log("    - remove or rotate the secret in the source file, or");
  log(`    - add the file to "archive.exclude" in your config, or`);
  if (!result.plans.some((p) => p.source.sessions)) {
    log(`    - to archive it anyway, add the file to "archive.allowSecrets", or`);
  }
  log(`    - if it is a false positive, put "vefkit-allow" on that line or "vefkit-allow-next-line" on the line above.`);
}

/** Builds the default `<area>: <what>` commit message from what was staged. */
export function buildCommitMessage(
  config: ArchiveConfig,
  changes: readonly git.StagedChange[],
): string {
  const counts = { A: 0, M: 0, D: 0 };
  const areas: string[] = [];
  for (const change of changes) {
    counts[change.status]++;
    const source = config.sources.find((s) => change.path.startsWith(`${s.to}/`));
    const area = source?.area ?? "archive";
    if (!areas.includes(area)) areas.push(area);
  }
  const stats = `(+${counts.A} ~${counts.M} -${counts.D})`;
  if (areas.length === 1) return `${areas[0]}: sync ${plural(changes.length, "file")} ${stats}`;
  return `archive: sync ${areas.join(", ")} ${stats}`;
}

/** Same missing-source test planArchive uses, available before any git command runs. */
function missingSource(source: ArchiveSource): boolean {
  return !existsSync(source.from) || !lstatSync(source.from).isDirectory();
}

function noSourcesMessage(config: ArchiveConfig, options: ArchiveOptions): string {
  const where = options.configFile ?? "your config";
  const lines = [
    `none of the source folders in ${where} exist:`,
    ...config.sources.map((source) => `    ${source.from}`),
  ];
  if (options.starterConfig) lines.push("  this looks like the unedited starter config from \"vefkit init\"");
  lines.push(
    "  edit \"archive.sources\" so that every \"from\" points at a folder that exists,",
    "  then run: vefkit archive --dry-run",
  );
  return lines.join("\n");
}

export function runArchive(
  config: ArchiveConfig,
  options: ArchiveOptions = {},
  log: Logger = console.log,
): ArchiveResult {
  // Nothing to archive is a configuration problem: say what to edit, before any git command runs.
  if (config.sources.every(missingSource)) throw new ConfigError(noSourcesMessage(config, options));

  if (!git.isGitRepo(config.repo)) {
    throw new git.GitError(
      `archive repo is not a git repository: ${config.repo}\n  create it with: git init "${config.repo}"`,
    );
  }

  // Pull before planning: the plan, including mirror deletions, must see the
  // files another machine pushed. A dry run only announces the pull.
  let pulled = false;
  if (options.pull) {
    if (options.dryRun) {
      log(`Dry run: would run git pull --rebase in ${config.repo} (nothing pulled).`);
      pulled = true;
    } else {
      const targets = config.sources.map((s) => s.to);
      const dirty = git.dirtyPaths(config.repo, targets);
      if (dirty.length) {
        throw new git.GitError(
          `archive repo ${config.repo} has uncommitted changes in the folders vefkit archives (${targets.join(", ")}):\n` +
            dirty.map((line) => `    ${line}`).join("\n") +
            "\n  commit or stash them, then retry: vefkit archive --pull",
        );
      }
      if (!git.upstream(config.repo)) {
        log(`! archive repo ${config.repo} has no upstream; skipping git pull --rebase.`);
      } else {
        try {
          git.pullRebase(config.repo);
          pulled = true;
          log(`✓ pulled in ${config.repo}`);
        } catch (err) {
          const stopped = git.isRebasing(config.repo);
          if (stopped) git.abortRebase(config.repo);
          throw new git.GitError(
            `git pull --rebase failed in ${config.repo}: ${(err as Error).message}\n` +
              `  ${stopped ? "The rebase was aborted and nothing was changed." : "Nothing was changed."} ` +
              `Resolve or stash your local changes, or run "git pull --rebase" by hand in that repo, then retry: vefkit archive --pull`,
          );
        }
      }
    }
  }

  const plans = planArchive(config);
  const result: ArchiveResult = { status: "no-changes", plans, secrets: [], allowed: [], unscanned: [], pushed: false };
  if (options.dryRun) log("Dry run: nothing will be copied, committed or pushed.");
  if (pulled && config.mirror) {
    log('! "mirror": true removes files that exist only on the other machine; use "mirror": false or per-machine "to" folders (see README "Two machines").');
  }
  printPlans(log, plans, options.verbose ?? false);

  // 1. Scan what is about to enter the archive, before a single byte is written.
  const isAllowed = createAllowMatcher(config);
  const scan = scanPlan(plans, isAllowed, config.maxFileSize);
  result.secrets = scan.secrets;
  result.allowed = scan.allowed;
  result.unscanned = scan.unscanned;
  if (result.allowed.length) {
    log(`! Secret scan skipped for ${plural(result.allowed.length, "file")} (archive.allowSecrets):`);
    printList(log, "!", result.allowed, options.verbose ?? false);
  }
  if (result.unscanned.length) {
    log(`! ${plural(result.unscanned.length, "file")} archived without a secret scan (binary, or gzip that is corrupt or too large once unpacked):`);
    printList(log, "!", result.unscanned.map((u) => u.rel), options.verbose ?? false);
  }
  if (result.secrets.length) {
    printSecrets(log, result, false);
    result.status = "blocked";
    return result;
  }

  if (options.dryRun) {
    const pending = plans.reduce((n, p) => n + p.add.length + p.modify.length + p.remove.length, 0);
    log(pending ? `Secret scan: clean. ${plural(pending, "change")} would be committed.` : "Secret scan: clean. No changes.");
    result.status = "dry-run";
    return result;
  }

  // 2. Copy, then stage only the configured target folders.
  options.beforeCopy?.();
  applyPlan(config, plans);
  const targets = plans.filter((p) => !p.missing).map((p) => p.source.to);
  const staged = git.stage(config.repo, targets);

  // 3. Scan the bytes that will be committed: the index, not the working tree, and
  //    planned files too. A source file can change between step 1 and the copy.
  for (const change of staged) {
    if (change.status === "D" || isAllowed(change.path)) continue;
    const file = path.join(config.repo, change.path);
    const scan = scanFile(git.stagedBytes(config.repo, change.path), config.maxFileSize);
    result.unscanned = result.unscanned.filter((u) => u.rel !== change.path);
    if (scan.unscanned) result.unscanned.push({ rel: change.path, reason: scan.unscanned });
    if (scan.findings.length) result.secrets.push({ rel: change.path, file, findings: scan.findings });
  }
  if (result.secrets.length) {
    git.unstage(config.repo, targets);
    printSecrets(log, result, true);
    result.status = "blocked";
    return result;
  }

  if (staged.length === 0) {
    log("No changes to commit.");
  } else {
    const message = options.message?.trim() || buildCommitMessage(config, staged);
    const hash = git.commit(config.repo, message, targets);
    result.commit = { hash, message };
    result.status = "committed";
    log(`✓ commit ${hash}  ${message}`);
  }

  if (options.push) {
    git.push(config.repo);
    result.pushed = true;
    log("✓ pushed");
  }
  return result;
}

/** Count only Markdown that passed the reader's filters. Each candidate has
 * one outcome. Retention and rewrites are additional facts about that outcome. */
export interface SessionCoverage {
  candidates: number;
  withReplies: number;
  promptOnly: number;
  withoutPrompt: number;
  skipped: number;
  skipReasons: Record<string, number>;
  retained: number;
  rewritten: string[];
}

export function sessionCoverage(candidates: number): SessionCoverage {
  return {
    candidates, withReplies: 0, promptOnly: 0, withoutPrompt: 0,
    skipped: 0, skipReasons: {}, retained: 0, rewritten: [],
  };
}

// SessionPage indents every line of user-supplied text. Only unindented
// headings can start a turn. Ignore generated dates, tool blocks and notes.
function* messages(page: Buffer): Generator<string> {
  const text = page.toString("utf8").replaceAll("\r\n", "\n");
  let start = text.indexOf("\n## ");
  while (start !== -1) {
    const end = text.indexOf("\n## ", start + 1);
    const section = text.slice(start + 1, end === -1 ? undefined : end);
    start = end;
    if (!section.startsWith("## User\n\n    ") && !section.startsWith("## Assistant\n\n    ")) continue;
    const note = section.indexOf("\n\n*");
    const message = (note === -1 ? section : section.slice(0, note)).trimEnd();
    if (message.includes("\n")) yield message;
  }
}

/** Compaction can remove early turns even as a file grows. Compare the old
 * conversation against the new prefix without storing a second message list. */
export function recordSession(
  coverage: SessionCoverage, rel: string, page: Buffer, previous?: Buffer,
): void {
  const prior = previous && messages(previous);
  let comparing = !!prior;
  let changed = false;
  let prompt = false;
  let reply = false;
  for (const message of messages(page)) {
    if (message.startsWith("## User\n")) prompt = true;
    else if (prompt) reply = true;
    if (prior && comparing) {
      const old = prior.next();
      if (old.done) comparing = false;
      else if (old.value !== message) {
        changed = true;
        comparing = false;
      }
    }
    if (reply && !comparing) break;
  }
  if (changed || (prior && comparing && !prior.next().done)) coverage.rewritten.push(rel);
  if (reply) coverage.withReplies++;
  else if (prompt) coverage.promptOnly++;
  else coverage.withoutPrompt++;
}

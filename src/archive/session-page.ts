import type { SessionFormat } from "../config.js";

export const sessionNames: Record<SessionFormat, string> = {
  "claude-code": "Claude Code", antigravity: "Antigravity", opencode: "OpenCode", muse: "Muse Code",
};

/** Markers distinguish each reader's output, including when mirror mode is on. */
export function sessionHeaders(format: SessionFormat = "claude-code") {
  const key = format === "claude-code" ? "claude" : format;
  const name = sessionNames[format];
  return {
    page: `<!-- vefkit:${key}-session -->\n# ${name} session\n\n`,
    index: `<!-- vefkit:${key}-index -->\n# ${name} sessions\n\n`,
  };
}

export class SessionSkip extends Error {}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function* sessionRecords(lines: Iterable<string>): Generator<unknown> {
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line);
    } catch {
      throw new SessionSkip("invalid or incomplete session JSONL");
    }
  }
}

/** Only explicitly selected text enters the page, regardless of the input format. */
export class SessionPage {
  private readonly sections: string[] = [];
  private bytes = 0;
  private date = "";

  constructor(private readonly format: SessionFormat, private readonly maxBytes: number) {}

  start(timestamp: unknown): void {
    if (this.date) return;
    // Dates without an offset would make the result depend on the local timezone.
    if (typeof timestamp === "string" && /(?:Z|[+-]\d\d:\d\d)$/.test(timestamp)) timestamp = Date.parse(timestamp);
    if (typeof timestamp !== "number") return;
    const date = new Date(timestamp);
    if (Number.isFinite(date.getTime())) this.date = date.toISOString();
  }

  append(heading: "User" | "Assistant" | "Tool" | "Tool result", text: string, note = ""): void {
    if (!text.trim() && !note) return;
    // Indented code keeps pasted Markdown, including arbitrary fences, inert.
    const body = text ? "    " + text.replace(/\r\n?|\n/g, "\n    ") + "\n\n" : "";
    const section = "## " + heading + "\n\n" + body + (note ? note + "\n\n" : "");
    this.bytes += Buffer.byteLength(section);
    if (this.bytes > this.maxBytes) throw new SessionSkip("session Markdown exceeds maxFileSize");
    this.sections.push(section);
  }

  finish(): Buffer {
    if (!this.sections.length) throw new SessionSkip("no supported session content");
    const page = sessionHeaders(this.format).page + (this.date || "Undated") + "\n\n" + this.sections.join("").trimEnd() + "\n";
    const output = Buffer.from(page.replaceAll("\0", ""));
    if (output.length > this.maxBytes) throw new SessionSkip("session Markdown exceeds maxFileSize");
    return output;
  }
}

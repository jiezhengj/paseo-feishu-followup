/**
 * Reads the tool calls an agent already made and decides whether any of them
 * actually sent a Feishu message through the official `lark-cli`.
 *
 * The detector is deliberately a pair of pure functions: the turn hook only
 * hands it a command string and the CLI output, so the parsing rules stay
 * testable without a daemon, a shell or a Feishu tenant.
 */

export interface OutboundSend {
  kind: "send" | "reply";
  /** Target chat from `--chat-id`, empty when the message was sent by user id. */
  chatId: string;
  /** Target user from `--user-id`, empty when the message was sent to a chat. */
  userId: string;
  /** Message being replied to (`--message-id`), empty for a plain send. */
  messageId: string;
  replyInThread: boolean;
  /** Message ids parsed out of the CLI output. */
  sentMessageIds: string[];
  asIdentity: "user" | "bot" | "";
}

/** Flags that never take a value, so the token after them is not swallowed. */
const BOOLEAN_FLAGS = new Set([
  "--dry-run",
  "--reply-in-thread",
  "--json",
  "--no-reactions",
  "--no-thread",
  "--download-resources",
]);

/**
 * Flags whose value is message body text. A body may quote example ids such as
 * `om_xxx` or `om_da5****************dfe`; those are never real messages, so
 * body values are removed from the output before any id is read from it.
 */
const BODY_FLAGS = new Set(["--text", "--markdown", "--post", "--content"]);

/** A real open_message_id: `om_` plus 20 or more hex-ish characters, no `*`. */
const MESSAGE_ID_PATTERN = /^om_[0-9a-z]{20,}$/i;

const SEND_COMMANDS: Record<string, "send" | "reply"> = {
  "+messages-send": "send",
  "+messages-reply": "reply",
};

interface PendingHeredoc {
  delimiter: string;
  /** `<<-EOF`: a leading-tab-indented delimiter line still ends the body. */
  stripTabs: boolean;
}

/** Reads a `<<EOF` / `<<'EOF'` / `<<"EOF"` / `<<-EOF` opener starting after `<<`. */
function parseHeredocHeader(
  command: string,
  start: number,
): { heredoc: PendingHeredoc; end: number } | null {
  let cursor = start;
  let stripTabs = false;
  if (command[cursor] === "-") {
    stripTabs = true;
    cursor += 1;
  }
  while (command[cursor] === " " || command[cursor] === "\t") cursor += 1;
  if (cursor >= command.length) return null;
  const first = command[cursor] ?? "";
  if (first === "'" || first === '"') {
    const quote = first;
    cursor += 1;
    const begin = cursor;
    while (cursor < command.length && command[cursor] !== quote) cursor += 1;
    if (cursor >= command.length) return null;
    const delimiter = command.slice(begin, cursor);
    if (!delimiter) return null;
    return { heredoc: { delimiter, stripTabs }, end: cursor + 1 };
  }
  if (first === "<" || first === "&" || /\s/.test(first)) return null;
  const begin = cursor;
  while (cursor < command.length && !/[\s;|&<>()]/.test(command[cursor] ?? "")) cursor += 1;
  const delimiter = command.slice(begin, cursor).replace(/^\\/, "");
  if (!delimiter) return null;
  return { heredoc: { delimiter, stripTabs }, end: cursor };
}

/**
 * Splits a shell command line into command segments. Quotes keep their spaces,
 * and `;`, `&&`, `||`, `|` and newlines start a new segment.
 *
 * A backslash immediately followed by `\n` / `\r\n` is a line continuation: it
 * ends the current token, never gets embedded into it, and keeps the next line
 * in the same segment.
 *
 * Heredoc bodies (`<<EOF`, `<<'EOF'`, `<<"EOF"`, `<<-EOF`) are skipped line by
 * line after the header line, so quotes or separators inside the body can never
 * break the parsing of later `lark-cli` commands.
 */
export function splitCommand(command: string): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  let token = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  let pendingHeredocs: PendingHeredoc[] = [];

  const endToken = () => {
    if (!hasToken) return;
    current.push(token);
    token = "";
    hasToken = false;
  };
  const endSegment = () => {
    endToken();
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
  };

  /** Skips every pending heredoc body starting at `start`; returns the next index after them. */
  const skipHeredocBodies = (start: number): number => {
    let cursor = start;
    for (const doc of pendingHeredocs) {
      while (cursor < command.length) {
        const lineEnd = command.indexOf("\n", cursor);
        const raw = lineEnd < 0 ? command.slice(cursor) : command.slice(cursor, lineEnd);
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        const candidate = doc.stripTabs ? line.replace(/^\t+/, "") : line;
        cursor = lineEnd < 0 ? command.length : lineEnd + 1;
        if (candidate === doc.delimiter) break;
      }
    }
    pendingHeredocs = [];
    return cursor;
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";

    // Line continuation: `\` right before newline (LF or CRLF).
    const continuationSkip =
      command[index + 1] === "\n"
        ? 1
        : command[index + 1] === "\r" && command[index + 2] === "\n"
          ? 2
          : 0;
    if (quote !== "'" && char === "\\" && continuationSkip > 0) {
      endToken();
      index += continuationSkip;
      continue;
    }

    if (quote !== null) {
      if (char === quote) {
        quote = null;
      } else if (char === "\\" && quote === '"' && index + 1 < command.length) {
        index += 1;
        token += command[index] ?? "";
        hasToken = true;
      } else {
        token += char;
        hasToken = true;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }
    if (char === "<" && command[index + 1] === "<" && command[index + 2] !== "<") {
      const parsed = parseHeredocHeader(command, index + 2);
      if (parsed) {
        pendingHeredocs.push(parsed.heredoc);
        index = parsed.end - 1;
        continue;
      }
    }
    if (char === "\\" && index + 1 < command.length) {
      index += 1;
      token += command[index] ?? "";
      hasToken = true;
      continue;
    }
    if (char === "\n" || char === ";" || char === "|" || char === "&") {
      endSegment();
      if (char === "\n" && pendingHeredocs.length > 0) {
        index = skipHeredocBodies(index + 1) - 1;
      }
      continue;
    }
    if (/\s/.test(char)) {
      endToken();
      continue;
    }
    token += char;
    hasToken = true;
  }
  endSegment();
  return segments;
}

function baseName(token: string): string {
  const normalized = token.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function parseFlags(tokens: readonly string[]): Map<string, string> {
  const flags = new Map<string, string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (!token.startsWith("--")) continue;
    const equals = token.indexOf("=");
    if (equals > 0) {
      flags.set(token.slice(0, equals), token.slice(equals + 1));
      continue;
    }
    const next = tokens[index + 1];
    if (BOOLEAN_FLAGS.has(token)) {
      flags.set(token, "");
      continue;
    }
    if (typeof next === "string" && !next.startsWith("-")) {
      flags.set(token, next);
      index += 1;
      continue;
    }
    flags.set(token, "");
  }
  return flags;
}

interface ParsedSegment {
  send: Omit<OutboundSend, "sentMessageIds">;
  /** Values of body flags, never a source of message ids. */
  bodyValues: string[];
}

function parseSegment(tokens: readonly string[]): ParsedSegment | null {
  const start = tokens.findIndex((token) => baseName(token) === "lark-cli");
  if (start < 0) return null;

  let kind: "send" | "reply" | null = null;
  for (let index = start; index + 1 < tokens.length; index += 1) {
    if (tokens[index] !== "im") continue;
    const mapped = SEND_COMMANDS[tokens[index + 1] ?? ""];
    if (!mapped) continue;
    kind = mapped;
    break;
  }
  if (kind === null) return null;

  // `--profile` / `--as` sit before `im`, so every flag from the binary wins.
  const flags = parseFlags(tokens.slice(start));
  // A dry run never reaches Feishu, so it must not create a follow-up.
  if (flags.has("--dry-run")) return null;

  const identity = (flags.get("--as") ?? "").trim().toLowerCase();
  const bodyValues: string[] = [];
  for (const [flag, value] of flags) {
    if (!BODY_FLAGS.has(flag)) continue;
    const trimmed = value.trim();
    if (trimmed.length >= 4) bodyValues.push(trimmed);
  }
  return {
    send: {
      kind,
      chatId: (flags.get("--chat-id") ?? "").trim(),
      userId: (flags.get("--user-id") ?? "").trim(),
      messageId: (flags.get("--message-id") ?? "").trim(),
      replyInThread: flags.has("--reply-in-thread"),
      asIdentity: identity === "bot" ? "bot" : identity === "user" ? "user" : "",
    },
    bodyValues,
  };
}

/** Drops quoted message bodies so an example id inside one is never read as a send. */
function withoutBodyValues(output: string, bodyValues: readonly string[]): string {
  let text = output;
  for (const value of bodyValues) {
    if (!text.includes(value)) continue;
    text = text.split(value).join(" ");
  }
  return text;
}

/**
 * Every distinct real message id in the CLI output, in order of appearance.
 * Placeholders (`om_xxx`, masked ids with `*`) and anything shorter than a real
 * open_message_id are ignored.
 */
export function extractSentMessageIds(output: string): string[] {
  const matches = output.match(/om_[A-Za-z0-9_]+/g) ?? [];
  const real = matches.filter((id) => MESSAGE_ID_PATTERN.test(id));
  return [...new Set(real)];
}

/**
 * Ids in the output belong to the whole shell command. With a single send they
 * all belong to it; with several, they are handed out in order.
 */
function idsFor(ids: readonly string[], index: number, count: number): string[] {
  if (count <= 1) return [...ids];
  if (ids.length <= count) return ids[index] ? [ids[index]] : [];
  if (index === count - 1) return ids.slice(index);
  return ids[index] ? [ids[index]] : [];
}

export function detectOutboundSends(command: string, output: string): OutboundSend[] {
  const segments = splitCommand(command)
    .map(parseSegment)
    .filter((entry): entry is ParsedSegment => entry !== null);
  if (segments.length === 0) return [];
  const sends = segments.map((entry) => entry.send);
  // Ids come from the CLI output only; a body value echoed into it is dropped.
  const ids = extractSentMessageIds(
    withoutBodyValues(
      output,
      segments.flatMap((entry) => entry.bodyValues),
    ),
  );
  return sends.map((send, index) => ({ ...send, sentMessageIds: idsFor(ids, index, sends.length) }));
}

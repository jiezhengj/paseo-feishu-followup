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

const SEND_COMMANDS: Record<string, "send" | "reply"> = {
  "+messages-send": "send",
  "+messages-reply": "reply",
};

/**
 * Splits a shell command line into command segments. Quotes keep their spaces,
 * and `;`, `&&`, `||`, `|` and newlines start a new segment.
 */
export function splitCommand(command: string): string[][] {
  const segments: string[][] = [];
  let current: string[] = [];
  let token = "";
  let hasToken = false;
  let quote: '"' | "'" | null = null;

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

  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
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
    if (char === "\\" && index + 1 < command.length) {
      index += 1;
      token += command[index] ?? "";
      hasToken = true;
      continue;
    }
    if (char === "\n" || char === ";" || char === "|" || char === "&") {
      endSegment();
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

function parseSegment(tokens: readonly string[]): Omit<OutboundSend, "sentMessageIds"> | null {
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
  return {
    kind,
    chatId: (flags.get("--chat-id") ?? "").trim(),
    userId: (flags.get("--user-id") ?? "").trim(),
    messageId: (flags.get("--message-id") ?? "").trim(),
    replyInThread: flags.has("--reply-in-thread"),
    asIdentity: identity === "bot" ? "bot" : identity === "user" ? "user" : "",
  };
}

/** Every distinct `om_` message id in the CLI output, in order of appearance. */
export function extractSentMessageIds(output: string): string[] {
  const matches = output.match(/om_[A-Za-z0-9_]+/g) ?? [];
  return [...new Set(matches)];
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
  const sends = splitCommand(command)
    .map(parseSegment)
    .filter((entry): entry is Omit<OutboundSend, "sentMessageIds"> => entry !== null);
  if (sends.length === 0) return [];
  const ids = extractSentMessageIds(output);
  return sends.map((send, index) => ({ ...send, sentMessageIds: idsFor(ids, index, sends.length) }));
}

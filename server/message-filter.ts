import type { RawLarkMessage } from "../shared/types.ts";

/**
 * Feishu message types that are system / lifecycle events rather than a person
 * or a real business card talking in a conversation.
 */
const NON_CONVERSATIONAL_MSG_TYPES = new Set([
  "system",
  "recall",
  "deleted",
  "read",
  "message_reaction",
  "message_recall",
  "divider",
  "hongbao",
  "todo",
  "group_change",
  "member_change",
  "conversation_change",
]);

/**
 * Message types that can carry real conversation content (human text, files,
 * images, referenced conversations/people, interactive business cards, ...).
 */
const CONVERSATIONAL_MSG_TYPES = new Set([
  "text",
  "post",
  "image",
  "file",
  "audio",
  "media",
  "sticker",
  "interactive",
  "share_chat",
  "share_user",
  "merge_forward",
  "video_chat",
  "location",
]);

export type MessageFilterReason =
  | "ok"
  | "deleted"
  | "non_conversational_type"
  | "unknown_type"
  | "system_placeholder"
  | "empty_content";

export interface MessageClassification {
  conversational: boolean;
  reason: MessageFilterReason;
}

function normalizedMsgType(message: RawLarkMessage): string {
  return (message.msgType ?? "").trim().toLowerCase();
}

/**
 * Classifies a normalized Feishu message as conversational or not, returning a
 * stable reason so callers can log or assert why a message was dropped.
 */
export function classifyConversationalMessage(message: RawLarkMessage): MessageClassification {
  if (message.deleted === true) {
    return { conversational: false, reason: "deleted" };
  }

  const msgType = normalizedMsgType(message);
  if (msgType !== "" && NON_CONVERSATIONAL_MSG_TYPES.has(msgType)) {
    return { conversational: false, reason: "non_conversational_type" };
  }
  if (msgType !== "" && !CONVERSATIONAL_MSG_TYPES.has(msgType)) {
    return { conversational: false, reason: "unknown_type" };
  }

  const senderId = (message.senderId ?? "").trim();
  const senderType = (message.senderType ?? "").trim();
  // Missing msgType/type + no sender identity is the shape of Feishu's system
  // placeholder records (empty sender object, bare body template).
  if (msgType === "" && senderId === "" && senderType === "") {
    return { conversational: false, reason: "system_placeholder" };
  }

  const content = (message.content ?? "").trim();
  if (content === "" && (msgType === "" || msgType === "text")) {
    return { conversational: false, reason: "empty_content" };
  }

  return { conversational: true, reason: "ok" };
}

/** `true` only for messages that represent real conversation content. */
export function isConversationalMessage(message: RawLarkMessage): boolean {
  return classifyConversationalMessage(message).conversational;
}

/**
 * Parses a user-supplied list of sender ids separated by commas, semicolons,
 * newlines or whitespace into a trimmed, de-duplicated set.
 */
export function parseIgnoredSenderIds(raw?: string): Set<string> {
  const result = new Set<string>();
  if (!raw) return result;
  for (const token of raw.split(/[,，;；\s]+/)) {
    const trimmed = token.trim();
    if (trimmed !== "") result.add(trimmed);
  }
  return result;
}

/** Whether the message was sent by one of the explicitly ignored senders. */
export function isIgnoredSender(
  message: RawLarkMessage,
  ignoredSenderIds: ReadonlySet<string>,
): boolean {
  if (ignoredSenderIds.size === 0) return false;
  const senderId = (message.senderId ?? "").trim();
  return senderId !== "" && ignoredSenderIds.has(senderId);
}

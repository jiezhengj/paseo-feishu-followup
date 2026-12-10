import type { PublicGroupBinding, PublicState } from "./contracts.ts";

export type BadgeTone = "success" | "info" | "warning";

export interface WorkspaceBadge {
  followupCount: number;
  bindingCount: number;
  total: number;
  label: string;
  tone: BadgeTone;
}

export interface ComposerBadge {
  followupCount: number;
  bindingCount: number;
  total: number;
  label: string;
}

function isActiveFollowup(followup: PublicState["followups"][number]): boolean {
  return followup.status === "active";
}

function scopedFollowups(
  state: PublicState,
  match: (followup: PublicState["followups"][number]) => boolean,
): PublicState["followups"] {
  return state.followups.filter((followup) => isActiveFollowup(followup) && match(followup));
}

function scopedBindings(
  state: PublicState,
  match: (binding: PublicGroupBinding) => boolean,
): PublicGroupBinding[] {
  return state.groupBindings.filter((binding) => binding.enabled && match(binding));
}

function hasAttention(
  state: PublicState,
  match: (followup: PublicState["followups"][number]) => boolean,
): boolean {
  if (state.connection.status === "error") return true;
  return state.followups.some((followup) => followup.status === "timed_out" && match(followup));
}

function workspaceLabel(followupCount: number, bindingCount: number, total: number): string {
  if (followupCount > 0 && bindingCount > 0) return `飞书 ${total}`;
  if (followupCount === 1) return "飞书";
  if (followupCount > 1) return `飞书 ${followupCount}`;
  return bindingCount === 1 ? "群绑" : `群绑 ${bindingCount}`;
}

function composerLabel(followupCount: number, bindingCount: number, total: number): string {
  if (followupCount > 0 && bindingCount > 0) return `飞书跟进 · ${total}`;
  if (bindingCount > 0) return bindingCount === 1 ? "群绑定" : `群绑定 · ${bindingCount}`;
  return followupCount === 1 ? "飞书跟进" : `飞书跟进 · ${followupCount}`;
}

/** Counts what the workspace row should show, or null when there is nothing to show. */
export function computeWorkspaceBadge(
  state: PublicState,
  input: { workspaceId: string; agentIds: readonly string[] },
): WorkspaceBadge | null {
  const inWorkspace = (followup: PublicState["followups"][number]): boolean =>
    (input.workspaceId !== "" && followup.targetWorkspaceId === input.workspaceId) ||
    (followup.targetAgentId !== "" && input.agentIds.includes(followup.targetAgentId));

  const followups = scopedFollowups(state, inWorkspace);
  const bindings = scopedBindings(
    state,
    (binding) => binding.targetAgentId !== "" && input.agentIds.includes(binding.targetAgentId),
  );
  const total = followups.length + bindings.length;
  if (total === 0) return null;

  return {
    followupCount: followups.length,
    bindingCount: bindings.length,
    total,
    label: workspaceLabel(followups.length, bindings.length, total),
    tone: hasAttention(state, inWorkspace) ? "warning" : "success",
  };
}

/** Counts what the composer pill should show for one conversation. */
export function computeComposerBadge(state: PublicState, agentId: string): ComposerBadge | null {
  if (agentId === "") return null;
  const followups = scopedFollowups(state, (followup) => followup.targetAgentId === agentId);
  const bindings = scopedBindings(state, (binding) => binding.targetAgentId === agentId);
  const total = followups.length + bindings.length;
  if (total === 0) return null;

  return {
    followupCount: followups.length,
    bindingCount: bindings.length,
    total,
    label: composerLabel(followups.length, bindings.length, total),
  };
}

/** Follow-ups owned by a conversation, newest first, for the pill popover. */
export function followupsForAgent(
  state: PublicState,
  agentId: string,
): PublicState["followups"] {
  return scopedFollowups(state, (followup) => followup.targetAgentId === agentId).sort(
    (left, right) => right.updatedAt - left.updatedAt,
  );
}

/** Enabled group bindings owned by a conversation, newest first, for the pill popover. */
export function bindingsForAgent(state: PublicState, agentId: string): PublicGroupBinding[] {
  return scopedBindings(state, (binding) => binding.targetAgentId === agentId).sort(
    (left, right) => right.updatedAt - left.updatedAt,
  );
}

/** The most recent Feishu link known for a chat, used by the popover when available. */
export function linkForChat(state: PublicState, chatId: string): string {
  const item = [...state.inboxItems]
    .filter((entry) => entry.chatId === chatId && entry.appLink !== "")
    .sort((left, right) => right.seenAt - left.seenAt)[0];
  return item?.appLink ?? "";
}

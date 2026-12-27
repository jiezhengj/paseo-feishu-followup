/** Which Paseo agent receives a Feishu follow-up wake-up. */

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

/** Session label marking a subagent as the dedicated owner for its watches. */
export const WATCH_OWNER_LABEL = "feishu.watch-owner";

export function prefersSelfWatchOwner(
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  const value = labels?.[WATCH_OWNER_LABEL];
  return typeof value === "string" && value.trim().toLowerCase() === "self";
}

/** Only `auto-send` is an automatic fallback; every other recorded source is explicit. */
export function isExplicitTargetSource(source: string): boolean {
  const trimmed = source.trim();
  return trimmed !== "" && trimmed !== "auto-send";
}

export type TargetSource = "explicit" | "parent-label" | "parent-context" | "caller";

export interface TargetResolutionInput {
  /** Value passed by the tool caller. */
  targetAgentId?: string | null;
  /** Default `true`: bind to the parent agent when the caller is a subagent. */
  wakeParent?: boolean | null;
  /** The agent that invoked the tool. */
  callerAgentId: string;
  /** `parentAgentId` of the caller. */
  parentAgentId?: string | null;
  /** Session labels captured when the calling agent opened. */
  labels?: Readonly<Record<string, string>> | null;
}

export interface TargetResolution {
  targetAgentId: string;
  source: TargetSource;
  /** Present when a parent was requested but there is none. */
  note?: string;
}

function clean(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export function parentAgentIdFromLabels(
  labels: Readonly<Record<string, string>> | null | undefined,
): string {
  if (!labels) return "";
  return clean(labels[PARENT_AGENT_ID_LABEL]);
}

export function resolveTargetAgent(input: TargetResolutionInput): TargetResolution {
  const explicit = clean(input.targetAgentId);
  if (explicit) return { targetAgentId: explicit, source: "explicit" };

  const caller = clean(input.callerAgentId);
  if (input.wakeParent === false) return { targetAgentId: caller, source: "caller" };
  if (input.wakeParent !== true && prefersSelfWatchOwner(input.labels)) {
    return { targetAgentId: caller, source: "caller" };
  }

  const labeled = parentAgentIdFromLabels(input.labels);
  if (labeled) return { targetAgentId: labeled, source: "parent-label" };

  const parent = clean(input.parentAgentId);
  if (parent) return { targetAgentId: parent, source: "parent-context" };

  return {
    targetAgentId: caller,
    source: "caller",
    note: "没有可用的父级会话，跟进结果会回到调用方会话。",
  };
}

export interface AutoFollowTargetInput {
  /** The agent whose turn sent the Feishu message. */
  senderAgentId: string;
  /** `agent.parentAgentId` from the turn hook payload. */
  parentAgentId?: string | null;
  /** Session labels captured when the sending agent opened. */
  labels?: Readonly<Record<string, string>> | null;
}

/**
 * Ownership for `autoFollowAfterSend`: a subagent that sends a Feishu message on
 * its parent's behalf must bind the follow-up to the top-level parent session,
 * matching `watch_feishu_followup`'s default `wakeParent: true`, so the follow-up
 * is not released when the short-lived subagent is archived.
 */
export function resolveAutoFollowTarget(input: AutoFollowTargetInput): TargetResolution {
  return resolveTargetAgent({
    callerAgentId: input.senderAgentId,
    parentAgentId: input.parentAgentId,
    labels: input.labels ?? null,
    wakeParent: !prefersSelfWatchOwner(input.labels),
  });
}

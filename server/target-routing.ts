/** Which Paseo agent receives a Feishu follow-up wake-up. */

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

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

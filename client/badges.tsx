import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useAgents, useRpc, useSubscription } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  ComposerPill,
  ExternalLink,
  Modal,
  WorkspaceRowBadge,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  bindingsForAgent,
  computeComposerBadge,
  computeWorkspaceBadge,
  followupsForAgent,
  linkForChat,
} from "../shared/attribution.ts";
import type { PublicState } from "../shared/contracts.ts";
import {
  closeFollowup,
  getState,
  removeGroupBinding,
  stateStream,
} from "../shared/contracts.ts";
import { formatRelativeTime } from "./format.ts";

/** Live plugin state for ribbons: the stream is authoritative, getState covers the first paint. */
function useFeishuState(): PublicState | null {
  const [state, setState] = useState<PublicState | null>(null);
  const fetchState = useRpc(getState);
  useSubscription(stateStream, {}, (event) => setState(event));

  useEffect(() => {
    let alive = true;
    void fetchState({})
      .then((next) => {
        if (alive && next) setState(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
    // The RPC handle is stable for the lifetime of the surface.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return state;
}

export function FeishuWorkspaceBadge({ workspaceId }: { workspaceId: string }) {
  const state = useFeishuState();
  const agents = useAgents({ where: (agent) => agent.workspaceId === workspaceId });
  if (state === null) return null;

  const badge = computeWorkspaceBadge(state, {
    workspaceId,
    agentIds: agents.map((agent) => agent.id),
  });
  if (badge === null) return null;

  return (
    <WorkspaceRowBadge
      icon="MessageSquareDot"
      label={badge.label}
      tone={badge.tone}
      accessibilityLabel={`飞书：${badge.followupCount} 条跟进，${badge.bindingCount} 个群绑定`}
    />
  );
}

export function FeishuComposerPill({
  agentId,
  theme,
}: {
  agentId: string;
  theme: PluginTheme;
}) {
  const state = useFeishuState();
  const [open, setOpen] = useState(false);
  const toast = useToast();
  const closeRpc = useRpc(closeFollowup);
  const unbindRpc = useRpc(removeGroupBinding);

  if (state === null) return null;
  const badge = computeComposerBadge(state, agentId);
  if (badge === null) return null;

  const followups = followupsForAgent(state, agentId);
  const bindings = bindingsForAgent(state, agentId);

  const closeOne = (id: string) => {
    void closeRpc({ id })
      .then((result) => {
        if (!result.ok) {
          toast.error(result.message);
          return;
        }
        toast.show(result.message, { variant: "success" });
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
  };

  const unbindOne = (chatId: string) => {
    void unbindRpc({ chatId })
      .then((result) => {
        if (!result.ok) {
          toast.error(result.message);
          return;
        }
        toast.show(result.message, { variant: "success" });
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
  };

  return (
    <>
      <ComposerPill
        icon="MessageSquareDot"
        label={badge.label}
        title={`飞书跟进：${badge.followupCount} 条跟进，${badge.bindingCount} 个群绑定`}
        onPress={() => setOpen(true)}
      />
      <Modal title="飞书跟进" open={open} onOpenChange={setOpen}>
        <Modal.Content scrollable>
          {followups.length > 0 ? (
            <View style={{ gap: 10 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                本会话正在跟进的对话
              </Text>
              {followups.map((followup) => {
                const link = linkForChat(state, followup.chatId);
                return (
                  <View
                    key={followup.id}
                    style={{
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      borderRadius: 10,
                      padding: 12,
                      gap: 6,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }} numberOfLines={1}>
                      {followup.label || followup.chatName || followup.chatId}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={1}>
                      {followup.chatType === "group" ? "群聊" : followup.chatType === "p2p" ? "私聊" : "会话"}
                      {followup.threadId ? " · 话题" : ""}
                      {followup.targetSource === "auto-send" ? " · 发消息后自动跟进" : ""}
                      {` · 已回复 ${followup.replyCount} 次`}
                      {` · 更新于 ${formatRelativeTime(followup.updatedAt)}`}
                    </Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
                      {link !== "" ? (
                        <ExternalLink href={link}>
                          <Text style={{ color: theme.colors.accent, fontSize: 12 }}>打开飞书</Text>
                        </ExternalLink>
                      ) : null}
                      <Pressable onPress={() => closeOne(followup.id)} hitSlop={6}>
                        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>结束跟进</Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}

          {bindings.length > 0 ? (
            <View style={{ gap: 10 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                本会话绑定的群
              </Text>
              {bindings.map((binding) => (
                <View
                  key={binding.id}
                  style={{
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderRadius: 10,
                    padding: 12,
                    gap: 6,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }} numberOfLines={1}>
                    {binding.chatName || binding.chatId}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {[
                      binding.triggerOnMention ? "@我 时唤醒" : "",
                      binding.triggerOnAllMessages ? "未 @我 也唤醒" : "",
                      binding.replyMode === "agent_can_reply" ? "允许直接回复" : "仅拟草稿",
                      `已触发 ${binding.triggerCount} 次`,
                    ]
                      .filter((part) => part !== "")
                      .join(" · ")}
                  </Text>
                  <Pressable onPress={() => unbindOne(binding.chatId)} hitSlop={6}>
                    <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>解除绑定</Text>
                  </Pressable>
                </View>
              ))}
            </View>
          ) : null}
        </Modal.Content>
      </Modal>
    </>
  );
}

import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useAgent, useAgents, useRpc, useSubscription, useWorkspace, useWorkspaces } from "@getpaseo/plugin/client";
import type { AgentRef, PluginScreenProps, WorkspaceRef } from "@getpaseo/plugin/client";
import {
  ExternalLink,
  Icon,
  Loading,
  Modal,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  closeFollowup,
  deleteFollowup,
  dispatchInboxToAgent,
  dispatchInboxToNewAgent,
  getState,
  markInboxItem,
  refreshNow,
  runAiTriage,
  stateStream,
} from "../shared/contracts.ts";
import type { PublicFollowup, PublicInboxItem, PublicState } from "../shared/contracts.ts";
import type { ActionOutcome } from "../shared/types.ts";
import {
  chatKindLabel,
  followupStatusLabel,
  formatClock,
  formatRelativeTime,
  inboxStatusLabel,
  previewText,
  sourceLabel,
} from "./format.ts";

type Tab = "inbox" | "followups";
type Filter = "all" | "high" | "mention" | "handled";

const SURFACE_GAP = 10;

function Badge({
  theme,
  text,
  tone = "muted",
}: {
  theme: PluginTheme;
  text: string;
  tone?: "muted" | "accent" | "warning" | "success";
}) {
  const color =
    tone === "accent"
      ? theme.colors.accent
      : tone === "warning"
        ? theme.colors.statusWarning
        : tone === "success"
          ? theme.colors.statusSuccess
          : theme.colors.foregroundMuted;
  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: color,
      }}
    >
      <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{text}</Text>
    </View>
  );
}

function ActionButton({
  theme,
  label,
  icon,
  onPress,
  disabled,
  tone,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  onPress(): void;
  disabled?: boolean;
  tone?: "primary" | "muted" | "danger";
}) {
  const color =
    tone === "primary"
      ? theme.colors.accentForeground
      : tone === "danger"
        ? theme.colors.statusDanger
        : theme.colors.foreground;
  const background =
    tone === "primary" ? theme.colors.accent : theme.colors.surface2;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        backgroundColor: background,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon ? <Icon name={icon} size={13} color={color} /> : null}
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

function Chip({
  theme,
  label,
  active,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  active: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
      }}
    >
      <Text
        style={{
          color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function AgentOption({
  theme,
  agentRef,
  onPress,
}: {
  theme: PluginTheme;
  agentRef: AgentRef;
  onPress(): void;
}) {
  const agent = useAgent(agentRef);
  const title = agent?.title?.trim() || agentRef.id;
  const detail = [agent?.provider, agent?.cwd].filter((part) => Boolean(part)).join(" · ");
  return (
    <Pressable
      onPress={onPress}
      style={{
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        gap: 3,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 14 }} numberOfLines={1}>
        {title}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }} numberOfLines={1}>
        {detail || agentRef.id}
      </Text>
    </Pressable>
  );
}

function WorkspaceOption({
  theme,
  workspaceRef,
  onPress,
}: {
  theme: PluginTheme;
  workspaceRef: WorkspaceRef;
  onPress(): void;
}) {
  const workspace = useWorkspace(workspaceRef);
  const title = workspace?.title?.trim() || workspace?.name || workspaceRef.id;
  const detail = workspace
    ? [workspace.projectDisplayName, workspace.directory].filter(Boolean).join(" · ")
    : "";
  return (
    <Pressable
      onPress={onPress}
      style={{
        padding: 12,
        borderRadius: 10,
        backgroundColor: theme.colors.surface1,
        gap: 3,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 14 }} numberOfLines={1}>
        {title}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }} numberOfLines={1}>
        {detail || workspaceRef.id}
      </Text>
    </Pressable>
  );
}

export function FeishuFollowupScreen({ theme, layout, host, navigation }: PluginScreenProps) {
  const [state, setState] = useState<PublicState | null>(null);
  const [tab, setTab] = useState<Tab>("inbox");
  const [filter, setFilter] = useState<Filter>("all");
  const [pickTargets, setPickTargets] = useState<string[]>([]);
  const [triagePicker, setTriagePicker] = useState(null as "agent" | "workspace" | null);
  const [selected, setSelected] = useState<string[]>([]);
  const [picker, setPicker] = useState(null as "agent" | "workspace" | null);
  const [busy, setBusy] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const toast = useToast();

  useSubscription(stateStream, {}, setState);

  const getStateRpc = useRpc(getState);
  const refreshRpc = useRpc(refreshNow);
  const markRpc = useRpc(markInboxItem);
  const triageRpc = useRpc(runAiTriage);
  const dispatchAgentRpc = useRpc(dispatchInboxToAgent);
  const dispatchNewRpc = useRpc(dispatchInboxToNewAgent);
  const closeRpc = useRpc(closeFollowup);
  const deleteRpc = useRpc(deleteFollowup);

  const agents = useAgents({ where: (agent) => agent.status !== "closed" });
  const workspaces = useWorkspaces();

  useEffect(() => {
    let alive = true;
    void getStateRpc({})
      .then((next) => {
        if (alive) setState(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const run = async (
    key: string,
    action: () => Promise<{ ok?: boolean; message: string }>,
    done?: () => void,
  ): ActionOutcome => {
    if (busy) return false;
    setBusy(key);
    try {
      const result = await action();
      if (result.ok === false) {
        toast.error(result.message);
        return false;
      }
      toast.show(result.message, { variant: "success" });
      done?.();
      return true;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy("");
    }
  };

  /** Tries the saved triage target first, then asks the user to pick one. */
  const startTriage = async () => {
    if (busy) return;
    setBusy("triage");
    try {
      const result = await triageRpc({});
      if (result.ok) {
        toast.show(result.message, { variant: "success" });
      } else {
        setTriagePicker("agent");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  };

  if (!state) {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
        <Loading />
      </View>
    );
  }

  const inbox = state.inboxItems;
  const followups = state.followups;
  const activeFollowups = followups.filter((item) => item.status === "active");
  const historyFollowups = followups.filter((item) => item.status !== "active");

  const isHandled = (item: PublicInboxItem): boolean =>
    item.status !== "new" || item.dispatchedAt !== null;

  const filteredInbox = inbox.filter((item) => {
    if (filter === "handled") return isHandled(item);
    if (isHandled(item)) return false;
    if (filter === "high") return item.priority === "high";
    if (filter === "mention") return item.isMention;
    return true;
  });

  const toggleSelected = (messageId: string) => {
    setSelected((current) =>
      current.includes(messageId)
        ? current.filter((id) => id !== messageId)
        : [...current, messageId],
    );
  };

  const renderInboxItem = (item: PublicInboxItem) => {
    const checked = selected.includes(item.messageId);
    return (
      <View
        key={item.messageId}
        style={{
          backgroundColor: theme.colors.surface1,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: checked ? theme.colors.accent : theme.colors.border,
          padding: 12,
          gap: 8,
        }}
      >
        <Pressable onPress={() => toggleSelected(item.messageId)} style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Badge
              theme={theme}
              text={chatKindLabel(item.chatType, item.isMention)}
              tone={item.priority === "high" ? "accent" : "muted"}
            />
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }} numberOfLines={1}>
              {item.chatName || item.chatId}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginLeft: "auto" }}>
              {formatRelativeTime(item.seenAt)}
            </Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {item.senderName || item.senderId || "未知成员"}
            {item.dispatchedAgentId ? ` · 已派给 ${item.dispatchedAgentId}` : ""}
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}>
            {previewText(item.content, 240)}
          </Text>
        </Pressable>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {item.appLink ? (
            <ExternalLink href={item.appLink} accessibilityLabel="在飞书中打开">
              <Text style={{ color: theme.colors.accent, fontSize: 12 }}>在飞书中打开</Text>
            </ExternalLink>
          ) : null}
          {isHandled(item) ? (
            <View style={{ flexDirection: "row", gap: 6, marginLeft: "auto" }}>
              {item.status !== "new" ? (
                <Badge
                  theme={theme}
                  text={inboxStatusLabel(item.status)}
                  tone={item.status === "done" ? "success" : "muted"}
                />
              ) : null}
              {item.dispatchedAt !== null ? (
                <Badge theme={theme} text="已派发" tone="accent" />
              ) : null}
              <ActionButton
                theme={theme}
                label="恢复待处理"
                icon="RotateCcw"
                disabled={busy !== ""}
                onPress={() =>
                  void run(`restore-${item.messageId}`, () =>
                    markRpc({ messageId: item.messageId, status: "new" }),
                  )
                }
              />
            </View>
          ) : (
            <View style={{ flexDirection: "row", gap: 6, marginLeft: "auto", flexWrap: "wrap" }}>
              <ActionButton
                theme={theme}
                label="派给会话"
                icon="Send"
                tone="primary"
                disabled={busy !== ""}
                onPress={() => {
                  setPickTargets([item.messageId]);
                  setPicker("agent");
                }}
              />
              <ActionButton
                theme={theme}
                label="新建会话"
                icon="Plus"
                disabled={busy !== ""}
                onPress={() => {
                  setPickTargets([item.messageId]);
                  setPicker("workspace");
                }}
              />
              <ActionButton
                theme={theme}
                label="标为已办"
                icon="Check"
                disabled={busy !== ""}
                onPress={() =>
                  void run(`done-${item.messageId}`, () =>
                    markRpc({ messageId: item.messageId, status: "done" }),
                  )
                }
              />
              <ActionButton
                theme={theme}
                label="忽略"
                icon="X"
                disabled={busy !== ""}
                onPress={() =>
                  void run(`ignore-${item.messageId}`, () =>
                    markRpc({ messageId: item.messageId, status: "ignored" }),
                  )
                }
              />
            </View>
          )}
        </View>
      </View>
    );
  };

  const renderFollowup = (item: PublicFollowup, archived: boolean) => (
    <View
      key={item.id}
      style={{
        backgroundColor: theme.colors.surface1,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        padding: 12,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
          {item.label}
        </Text>
        <Badge
          theme={theme}
          text={followupStatusLabel(item.status)}
          tone={item.status === "active" ? "accent" : item.status === "timed_out" ? "warning" : "muted"}
        />
        {item.replyCount > 0 ? (
          <Badge theme={theme} text={`${item.replyCount} 条回复`} tone="success" />
        ) : null}
      </View>

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
        {item.chatName || item.chatId}
        {item.threadId ? ` · 话题 ${item.threadId}` : ""}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        目标唤醒会话：{item.targetAgentId}（{sourceLabel(item.targetSource)}）
        {"\n"}
        建立于 {formatClock(item.createdAt)}
        {item.lastReplyAt ? ` · 上次回复 ${formatRelativeTime(item.lastReplyAt)}` : ""}
      </Text>

      <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
        {navigation ? (
          <ActionButton
            theme={theme}
            label="跳转会话"
            icon="ArrowUpRight"
            onPress={() => navigation.openAgent({ agentId: item.targetAgentId })}
          />
        ) : null}
        {!archived ? (
          <ActionButton
            theme={theme}
            label="结束跟进"
            icon="Flag"
            disabled={busy !== ""}
            onPress={() => void run(`close-${item.id}`, () => closeRpc({ id: item.id }))}
          />
        ) : (
          <ActionButton
            theme={theme}
            label="删除记录"
            icon="Trash2"
            tone="danger"
            disabled={busy !== ""}
            onPress={() => void run(`delete-${item.id}`, () => deleteRpc({ id: item.id }))}
          />
        )}
      </View>
    </View>
  );

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: layout.compact ? 12 : 18,
          paddingTop: 12,
          paddingBottom: 8,
        }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "700" }}>
            飞书跟进
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{host.label}</Text>
        </View>
        <Badge
          theme={theme}
          text={state.followupEnabled ? "自动唤醒已开启" : "自动唤醒已暂停"}
          tone={state.followupEnabled ? "success" : "warning"}
        />
        <ActionButton
          theme={theme}
          label={busy === "refresh" ? "刷新中" : "刷新"}
          icon="RefreshCw"
          disabled={busy !== ""}
          onPress={() => void run("refresh", () => refreshRpc({ scope: "all" }))}
        />
      </View>

      {state.quietHours.enabled && state.quietHours.active ? (
        <View
          style={{
            marginHorizontal: layout.compact ? 12 : 18,
            marginBottom: 8,
            padding: 10,
            borderRadius: 10,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
            免打扰时段 {state.quietHours.start} 至 {state.quietHours.end}，收件箱暂停拉取
          </Text>
        </View>
      ) : null}

      <View
        style={{
          flexDirection: "row",
          gap: 6,
          paddingHorizontal: layout.compact ? 12 : 18,
          paddingBottom: 8,
        }}
      >
        <Chip
          theme={theme}
          label={`收件箱 ${state.counts.newInbox}`}
          active={tab === "inbox"}
          onPress={() => {
            setTab("inbox");
            setSelected([]);
          }}
        />
        <Chip
          theme={theme}
          label={`跟进中 ${state.counts.activeFollowups}`}
          active={tab === "followups"}
          onPress={() => {
            setTab("followups");
            setSelected([]);
          }}
        />
        <View style={{ marginLeft: "auto" }}>
          <ActionButton
            theme={theme}
            label="AI 梳理待办"
            icon="Sparkles"
            disabled={busy !== "" || state.counts.newInbox === 0}
            onPress={() => void startTriage()}
          />
        </View>
      </View>

      {tab === "inbox" ? (
        <View
          style={{
            flexDirection: "row",
            gap: 6,
            paddingHorizontal: layout.compact ? 12 : 18,
            paddingBottom: 8,
          }}
        >
          <Chip theme={theme} label="全部" active={filter === "all"} onPress={() => setFilter("all")} />
          <Chip theme={theme} label="私聊优先" active={filter === "high"} onPress={() => setFilter("high")} />
          <Chip theme={theme} label="群里 @我" active={filter === "mention"} onPress={() => setFilter("mention")} />
          <Chip
            theme={theme}
            label={`已处理 ${inbox.filter(isHandled).length}`}
            active={filter === "handled"}
            onPress={() => setFilter("handled")}
          />
        </View>
      ) : null}

      {selected.length > 0 ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            marginHorizontal: layout.compact ? 12 : 18,
            marginBottom: 8,
            padding: 10,
            borderRadius: 10,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, flex: 1 }}>
            已选 {selected.length} 条
          </Text>
          <ActionButton
            theme={theme}
            label="派给已有会话"
            icon="Send"
            tone="primary"
            disabled={busy !== ""}
            onPress={() => {
              setPickTargets(selected);
              setPicker("agent");
            }}
          />
          <ActionButton
            theme={theme}
            label="新建会话"
            icon="Plus"
            disabled={busy !== ""}
            onPress={() => {
              setPickTargets(selected);
              setPicker("workspace");
            }}
          />
          <ActionButton theme={theme} label="清空" icon="X" onPress={() => setSelected([])} />
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: layout.compact ? 12 : 18,
          paddingBottom: 24,
          gap: SURFACE_GAP,
        }}
      >
        {tab === "inbox" ? (
          filteredInbox.length === 0 ? (
            <View style={{ padding: 24, gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>收件箱是空的</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                插件会按设置的间隔读取私聊和群里 @我 的消息，只保存在本机。
              </Text>
            </View>
          ) : (
            filteredInbox.map(renderInboxItem)
          )
        ) : (
          <View style={{ gap: SURFACE_GAP }}>
            {activeFollowups.length === 0 ? (
              <View style={{ padding: 24, gap: 6 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>没有进行中的跟进</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  在 Paseo 对话里让 Agent 建立飞书跟进后，这里会显示进度和回复数量。
                </Text>
              </View>
            ) : (
              activeFollowups.map((item) => renderFollowup(item, false))
            )}

            {historyFollowups.length > 0 ? (
              <View style={{ gap: 8, marginTop: 6 }}>
                <Pressable onPress={() => setShowHistory((value) => !value)}>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    {showHistory ? "收起历史" : `历史记录 ${historyFollowups.length}`}
                  </Text>
                </Pressable>
                {showHistory ? historyFollowups.map((item) => renderFollowup(item, true)) : null}
              </View>
            ) : null}

            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 8 }}>
              上次检查：跟进 {state.followupScanAt ? formatClock(state.followupScanAt) : "尚未"}，收件箱{" "}
              {state.inboxScanAt ? formatClock(state.inboxScanAt) : "尚未"}
            </Text>
          </View>
        )}
      </ScrollView>

      <Modal
        title="派给已有会话"
        open={picker === "agent"}
        onOpenChange={(open) => setPicker(open ? "agent" : null)}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {agents.length === 0
                ? "当前没有活跃会话。"
                : `选择接收这 ${pickTargets.length} 条消息的会话`}
            </Text>
            {agents.slice(0, 40).map((agentRef) => (
              <AgentOption
                key={agentRef.key}
                theme={theme}
                agentRef={agentRef}
                onPress={() => {
                  const ids = pickTargets;
                  void run(
                    "dispatch",
                    () => dispatchAgentRpc({ messageIds: ids, agentId: agentRef.id }),
                    () => {
                      setSelected([]);
                      setPickTargets([]);
                      setPicker(null);
                    },
                  );
                }}
              />
            ))}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="新建会话处理"
        open={picker === "workspace"}
        onOpenChange={(open) => setPicker(open ? "workspace" : null)}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {workspaces.length === 0
                ? "还没有工作区，请先在 Paseo 里创建一个。"
                : "选择工作区，用默认提供方新建会话并把这批消息交给它"}
            </Text>
            {workspaces.slice(0, 40).map((workspaceRef) => (
              <WorkspaceOption
                key={workspaceRef.key}
                theme={theme}
                workspaceRef={workspaceRef}
                onPress={() => {
                  const ids = pickTargets;
                  void run(
                    "dispatch-new",
                    () =>
                      dispatchNewRpc({ messageIds: ids, workspaceId: workspaceRef.id, provider: "" }),
                    () => {
                      setSelected([]);
                      setPickTargets([]);
                      setPicker(null);
                    },
                  );
                }}
              />
            ))}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="选择梳理会话"
        open={triagePicker === "agent"}
        onOpenChange={(open) => setTriagePicker(open ? "agent" : null)}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {agents.length === 0
                ? "当前没有活跃会话，可以在工作区里新建一个。"
                : "选一个会话，让它立刻梳理收件箱里的待处理消息"}
            </Text>
            {agents.slice(0, 40).map((agentRef) => (
              <AgentOption
                key={agentRef.key}
                theme={theme}
                agentRef={agentRef}
                onPress={() => {
                  void run(
                    "triage-agent",
                    () => triageRpc({ agentId: agentRef.id }),
                    () => setTriagePicker(null),
                  );
                }}
              />
            ))}
            <ActionButton
              theme={theme}
              label="改为在工作区新建会话"
              icon="Plus"
              onPress={() => setTriagePicker("workspace")}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="选择梳理工作区"
        open={triagePicker === "workspace"}
        onOpenChange={(open) => setTriagePicker(open ? "workspace" : null)}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 8 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {workspaces.length === 0
                ? "还没有工作区，请先在 Paseo 里创建一个。"
                : "选一个工作区，新建会话后由它梳理这批消息"}
            </Text>
            {workspaces.slice(0, 40).map((workspaceRef) => (
              <WorkspaceOption
                key={workspaceRef.key}
                theme={theme}
                workspaceRef={workspaceRef}
                onPress={() => {
                  void run(
                    "triage-workspace",
                    () => triageRpc({ workspaceId: workspaceRef.id }),
                    () => setTriagePicker(null),
                  );
                }}
              />
            ))}
            <ActionButton
              theme={theme}
              label="改为派给已有会话"
              icon="Send"
              onPress={() => setTriagePicker("agent")}
            />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAgent,
  useRpc,
  useSettings,
  useSubscription,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import type { AgentRef, PluginScreenProps, WorkspaceRef } from "@getpaseo/plugin/client";
import {
  ExternalLink,
  Icon,
  Loading,
  Modal,
  ScrollView,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { AgentTargetPicker, useAgentTargets } from "./agent-targets.tsx";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  closeFollowup,
  deleteFollowup,
  dispatchInboxToAgent,
  dispatchInboxToNewAgent,
  getState,
  listTriageOptions,
  markInboxItem,
  muteChat,
  refreshNow,
  removeGroupBinding,
  reopenFollowup,
  runAiTriage,
  stateStream,
  unmuteChat,
  upsertGroupBinding,
} from "../shared/contracts.ts";
import type {
  PublicFollowup,
  PublicGroupBinding,
  PublicInboxItem,
  PublicState,
  TriageOptions,
} from "../shared/contracts.ts";
import { feishuSettings } from "../shared/settings.ts";
import type { ActionOutcome } from "../shared/types.ts";
import {
  chatKindLabel,
  followupStatusLabel,
  formatClock,
  formatRelativeTime,
  inboxStatusLabel,
  previewText,
  shortId,
  sourceLabel,
} from "./format.ts";

type Tab = "inbox" | "followups";
type Filter = "all" | "high" | "mention" | "group" | "handled";
type TriageMode = "profile" | "model" | "agent" | "none";

const SURFACE_GAP = 12;

function Badge({
  theme,
  text,
  tone = "muted",
}: {
  theme: PluginTheme;
  text: string;
  tone?: "muted" | "accent" | "warning" | "success" | "danger";
}) {
  const color =
    tone === "accent"
      ? theme.colors.accent
      : tone === "warning"
        ? theme.colors.statusWarning
        : tone === "success"
          ? theme.colors.statusSuccess
          : tone === "danger"
            ? theme.colors.statusDanger
            : theme.colors.foregroundMuted;
  const borderColor = tone === "muted" ? theme.colors.border : color;
  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 6,
        borderWidth: 1,
        borderColor,
        backgroundColor: theme.colors.surface2,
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
  tone = "muted",
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  onPress(): void;
  disabled?: boolean;
  tone?: "primary" | "muted" | "subtle" | "danger";
}) {
  const color =
    tone === "primary"
      ? theme.colors.accentForeground
      : tone === "danger"
        ? theme.colors.statusDanger
        : tone === "subtle"
          ? theme.colors.foregroundMuted
          : theme.colors.foreground;
  const background =
    tone === "primary"
      ? theme.colors.accent
      : tone === "subtle"
        ? theme.colors.surface0
        : theme.colors.surface2;
  const borderColor =
    tone === "primary"
      ? theme.colors.accent
      : tone === "danger"
        ? theme.colors.statusDanger
        : theme.colors.border;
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
        paddingHorizontal: tone === "subtle" ? 9 : 11,
        paddingVertical: tone === "subtle" ? 5 : 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor,
        backgroundColor: background,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      {icon ? <Icon name={icon} size={13} color={color} /> : null}
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{label}</Text>
    </Pressable>
  );
}

function ResolvedAgentTitle({
  agentId,
  fallbackLabel = "已归档会话",
}: {
  agentId: string;
  fallbackLabel?: string;
}) {
  const agent = useAgent(agentId);
  const title = agent?.title?.trim();
  if (title) return <Text>{title}</Text>;
  const short = shortId(agentId);
  return <Text>{short ? `${fallbackLabel} (${short})` : fallbackLabel}</Text>;
}

function AgentTitle({
  agentId,
  fallbackLabel = "已归档会话",
}: {
  agentId: string;
  fallbackLabel?: string;
}) {
  if (!agentId.trim()) return <Text>{fallbackLabel}</Text>;
  return <ResolvedAgentTitle agentId={agentId} fallbackLabel={fallbackLabel} />;
}

function FollowupCheckbox({
  theme,
  value,
  onChange,
}: {
  theme: PluginTheme;
  value: boolean;
  onChange(next: boolean): void;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: value }}
      accessibilityLabel="同时持续跟进该对话后续回复"
      onPress={() => onChange(!value)}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}
    >
      <Icon
        name={value ? "CheckSquare" : "Square"}
        size={16}
        color={value ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <View style={{ flex: 1 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>
          同时持续跟进该对话后续回复
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          默认开启。对方之后回复时，会自动唤醒这个会话。
        </Text>
      </View>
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
        paddingHorizontal: 11,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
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
  const title = workspace?.title?.trim() || workspace?.name || `工作区 ${shortId(workspaceRef.id)}`;
  const detail = workspace
    ? [workspace.projectDisplayName, workspace.directory].filter(Boolean).join(" · ")
    : "";
  return (
    <Pressable
      onPress={onPress}
      style={{
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 3,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }} numberOfLines={1}>
        {title}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }} numberOfLines={1}>
        {detail || `ID: ${shortId(workspaceRef.id)}`}
      </Text>
    </Pressable>
  );
}

function WorkspaceChip({
  theme,
  workspaceRef,
  active,
  onPress,
}: {
  theme: PluginTheme;
  workspaceRef: WorkspaceRef;
  active: boolean;
  onPress(): void;
}) {
  const workspace = useWorkspace(workspaceRef);
  const label = workspace?.title?.trim() || workspace?.name || shortId(workspaceRef.id);
  return <ChoiceChip theme={theme} label={label} active={active} onPress={onPress} />;
}

function ToggleLine({
  theme,
  label,
  hint,
  value,
  onChange,
}: {
  theme: PluginTheme;
  label: string;
  hint?: string;
  value: boolean;
  onChange(next: boolean): void;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: value }}
      accessibilityLabel={label}
      onPress={() => onChange(!value)}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}
    >
      <Icon
        name={value ? "CheckSquare" : "Square"}
        size={16}
        color={value ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <View style={{ flex: 1 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>{label}</Text>
        {hint ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function ChoiceChip({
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
      onPress={onPress}
      style={{
        paddingVertical: 6,
        paddingHorizontal: 12,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
      }}
    >
      <Text
        style={{
          color: active ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: 12,
          fontWeight: active ? "600" : "500",
        }}
        numberOfLines={1}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function EmptyCard({
  theme,
  icon,
  title,
  description,
  actions,
}: {
  theme: PluginTheme;
  icon: string;
  title: string;
  description: string;
  actions?: React.ReactNode;
}) {
  return (
    <View
      style={{
        padding: 24,
        borderRadius: 14,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        alignItems: "center",
        gap: 10,
      }}
    >
      <View
        style={{
          width: 40,
          height: 40,
          borderRadius: 20,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.border,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name={icon} size={18} color={theme.colors.foregroundMuted} />
      </View>
      <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "600", textAlign: "center" }}>
        {title}
      </Text>
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 12,
          lineHeight: 18,
          textAlign: "center",
        }}
      >
        {description}
      </Text>
      {actions ? (
        <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", justifyContent: "center", marginTop: 4 }}>
          {actions}
        </View>
      ) : null}
    </View>
  );
}

export function FeishuFollowupScreen({ theme, layout, host, navigation }: PluginScreenProps) {
  const [state, setState] = useState<PublicState | null>(null);
  const [tab, setTab] = useState<Tab>("inbox");
  const [filter, setFilter] = useState<Filter>("all");
  const [pickTargets, setPickTargets] = useState<string[]>([]);
  const [triagePicker, setTriagePicker] = useState(false);
  const [triageOptions, setTriageOptions] = useState<TriageOptions | null>(null);
  const [triageMode, setTriageMode] = useState<TriageMode>("none");
  const [triageProfileId, setTriageProfileId] = useState("");
  const [triageWorkspace, setTriageWorkspace] = useState("");
  const [triageProvider, setTriageProvider] = useState("");
  const [triageModel, setTriageModel] = useState("");
  const [triageAgentId, setTriageAgentId] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [picker, setPicker] = useState(null as "agent" | "workspace" | null);
  const [alsoFollowup, setAlsoFollowup] = useState(true);
  const [muteTarget, setMuteTarget] = useState<PublicInboxItem | null>(null);
  const [bindingTarget, setBindingTarget] = useState<PublicInboxItem | null>(null);
  const [bindingAgentId, setBindingAgentId] = useState("");
  const [bindingMention, setBindingMention] = useState(true);
  const [bindingAll, setBindingAll] = useState(false);
  const [bindingMode, setBindingMode] = useState<"draft_only" | "agent_can_reply">("draft_only");
  const [bindingEnabled, setBindingEnabled] = useState(true);
  const [mutedChats, setMutedChats] = useState<PublicState["mutedChats"]>([]);
  const [busy, setBusy] = useState("");
  const [showHistory, setShowHistory] = useState(false);
  const toast = useToast();
  const settingsState = useSettings(feishuSettings);

  useSubscription(stateStream, {}, (next) => {
    setState(next);
    setMutedChats(next.mutedChats);
  });

  const getStateRpc = useRpc(getState);
  const refreshRpc = useRpc(refreshNow);
  const markRpc = useRpc(markInboxItem);
  const triageRpc = useRpc(runAiTriage);
  const triageOptionsRpc = useRpc(listTriageOptions);
  const dispatchAgentRpc = useRpc(dispatchInboxToAgent);
  const dispatchNewRpc = useRpc(dispatchInboxToNewAgent);
  const closeRpc = useRpc(closeFollowup);
  const deleteRpc = useRpc(deleteFollowup);
  const reopenRpc = useRpc(reopenFollowup);
  const muteRpc = useRpc(muteChat);
  const unmuteRpc = useRpc(unmuteChat);
  const upsertBindingRpc = useRpc(upsertGroupBinding);
  const removeBindingRpc = useRpc(removeGroupBinding);

  // Every session the daemon knows about, newest first — including finished
  // ones, since sending to a finished session resumes it.
  const agentTargets = useAgentTargets();
  const workspaces = useWorkspaces();

  useEffect(() => {
    let alive = true;
    void getStateRpc({})
      .then((next) => {
        if (alive) {
          setState(next);
          setMutedChats(next.mutedChats);
        }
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

  const openTriagePicker = async () => {
    // Seed temporary choice from saved settings so the user sees what will run and can swap today's model in 1 tap.
    const saved = settingsState.status === "ready" ? settingsState.values : null;
    if (saved) {
      setTriageWorkspace(saved.inboxAutoTriageWorkspaceId.trim());
      if (saved.inboxAutoTriageTargetAgentId.trim()) {
        setTriageMode("agent");
        setTriageAgentId(saved.inboxAutoTriageTargetAgentId.trim());
        setTriageProfileId("");
        setTriageProvider("");
        setTriageModel("");
      } else if (saved.triageProfileId.trim()) {
        setTriageMode("profile");
        setTriageProfileId(saved.triageProfileId.trim());
        setTriageAgentId("");
        setTriageProvider("");
        setTriageModel("");
      } else if (saved.triageProvider.trim() || saved.triageModel.trim()) {
        setTriageMode("model");
        setTriageProvider(saved.triageProvider.trim());
        setTriageModel(saved.triageModel.trim());
        setTriageProfileId("");
        setTriageAgentId("");
      } else {
        setTriageMode("none");
        setTriageProfileId("");
        setTriageProvider("");
        setTriageModel("");
        setTriageAgentId("");
      }
    }

    setTriagePicker(true);
    if (triageOptions) return;
    try {
      setTriageOptions(await triageOptionsRpc({}));
    } catch (error) {
      setTriageOptions({
        profiles: [],
        providers: [],
        warnings: [error instanceof Error ? error.message : String(error)],
      });
    }
  };

  const confirmAndRunTriage = () => {
    if (triageMode === "agent" && triageAgentId) {
      void run(
        "triage-agent",
        () => triageRpc({ agentId: triageAgentId }),
        () => setTriagePicker(false),
      );
      return;
    }
    if (triageMode === "profile" && triageProfileId) {
      void run(
        "triage-profile",
        () =>
          triageRpc({
            profileId: triageProfileId,
            workspaceId: triageWorkspace || undefined,
          }),
        () => setTriagePicker(false),
      );
      return;
    }
    if (triageMode === "model" && (triageProvider || triageModel)) {
      void run(
        "triage-model",
        () =>
          triageRpc({
            provider: triageProvider,
            model: triageModel,
            workspaceId: triageWorkspace || undefined,
          }),
        () => setTriagePicker(false),
      );
      return;
    }
    if (triageWorkspace) {
      void run(
        "triage-ws",
        () => triageRpc({ workspaceId: triageWorkspace }),
        () => setTriagePicker(false),
      );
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

  const bindingFor = (chatId: string): PublicGroupBinding | undefined =>
    state.groupBindings.find((binding) => binding.chatId === chatId);

  const openBinding = (item: PublicInboxItem) => {
    const existing = bindingFor(item.chatId);
    setBindingTarget(item);
    setBindingAgentId(existing?.targetAgentId ?? "");
    setBindingMention(existing?.triggerOnMention ?? true);
    setBindingAll(existing?.triggerOnAllMessages ?? false);
    setBindingMode(existing?.replyMode ?? "draft_only");
    setBindingEnabled(existing?.enabled ?? true);
  };

  const isHandled = (item: PublicInboxItem): boolean =>
    item.status !== "new" || item.dispatchedAt !== null;

  const filteredInbox = inbox.filter((item) => {
    if (filter === "handled") return isHandled(item);
    if (isHandled(item)) return false;
    if (filter === "high") return item.priority === "high";
    if (filter === "mention") return item.isMention;
    if (filter === "group") return item.priority === "low" && item.status === "new";
    return true;
  });

  const toggleSelected = (messageId: string) => {
    setSelected((current) =>
      current.includes(messageId)
        ? current.filter((id) => id !== messageId)
        : [...current, messageId],
    );
  };

  const selectedProfile = triageOptions?.profiles.find((p) => p.id === triageProfileId);
  const activeProviderId = triageProvider || triageOptions?.providers[0]?.provider || "";
  const activeProviderObj = triageOptions?.providers.find((p) => p.provider === activeProviderId);
  const canConfirmTriage =
    (triageMode === "agent" && triageAgentId !== "") ||
    (triageMode === "profile" && triageProfileId !== "") ||
    (triageMode === "model" && (triageProvider !== "" || triageModel !== "")) ||
    triageWorkspace !== "";

  const renderInboxItem = (item: PublicInboxItem) => {
    const checked = selected.includes(item.messageId);
    const muted = mutedChats.some((entry) => entry.chatId === item.chatId);
    const binding = bindingFor(item.chatId);
    const handled = isHandled(item);

    return (
      <View
        key={item.messageId}
        style={{
          backgroundColor: theme.colors.surface1,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: checked ? theme.colors.accent : theme.colors.border,
          padding: 14,
          gap: 10,
        }}
      >
        <Pressable onPress={() => toggleSelected(item.messageId)} style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {!handled ? (
              <Icon
                name={checked ? "CheckSquare" : "Square"}
                size={15}
                color={checked ? theme.colors.accent : theme.colors.foregroundMuted}
              />
            ) : null}
            <Badge
              theme={theme}
              text={
                item.priority === "low"
                  ? "群动态 · 低优"
                  : chatKindLabel(item.chatType, item.isMention)
              }
              tone={item.priority === "high" ? "accent" : "muted"}
            />
            <Text
              style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flexShrink: 1 }}
              numberOfLines={1}
            >
              {item.chatName || shortId(item.chatId)}
            </Text>
            {muted ? <Badge theme={theme} text="已静默" tone="warning" /> : null}
            {binding ? (
              <Badge
                theme={theme}
                text={binding.enabled ? "已绑定会话" : "绑定已停用"}
                tone={binding.enabled ? "accent" : "muted"}
              />
            ) : null}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginLeft: "auto" }}>
              {formatRelativeTime(item.seenAt)}
            </Text>
          </View>

          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {item.senderName || shortId(item.senderId) || "未知成员"}
            {item.dispatchedAgentId ? (
              <Text style={{ color: theme.colors.accent }}>
                {" · 已派给 "}
                <AgentTitle agentId={item.dispatchedAgentId} />
              </Text>
            ) : null}
          </Text>

          <Text style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 20 }}>
            {previewText(item.content, 240)}
          </Text>
        </Pressable>

        {handled ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingTop: 8,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
              flexWrap: "wrap",
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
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
              {item.appLink ? (
                <ExternalLink href={item.appLink} accessibilityLabel="在飞书中打开">
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
                    在飞书中打开
                  </Text>
                </ExternalLink>
              ) : null}
            </View>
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
          <View style={{ gap: 8 }}>
            {/* Primary action tier */}
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <ActionButton
                theme={theme}
                label="派给会话"
                icon="Send"
                tone="primary"
                disabled={busy !== ""}
                onPress={() => {
                  setPickTargets([item.messageId]);
                  setAlsoFollowup(true);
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
                  setAlsoFollowup(true);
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
            </View>

            {/* Secondary management utility strip */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingTop: 8,
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
                flexWrap: "wrap",
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                {item.appLink ? (
                  <ExternalLink href={item.appLink} accessibilityLabel="在飞书中打开">
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                      <Icon name="ExternalLink" size={12} color={theme.colors.accent} />
                      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "500" }}>
                        在飞书中打开
                      </Text>
                    </View>
                  </ExternalLink>
                ) : null}
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                {item.chatType === "group" ? (
                  <ActionButton
                    theme={theme}
                    label={binding ? "调整绑定" : "群绑定"}
                    icon="Link"
                    tone="subtle"
                    disabled={busy !== ""}
                    onPress={() => openBinding(item)}
                  />
                ) : null}
                <ActionButton
                  theme={theme}
                  label={muted ? "取消静默" : "静默"}
                  icon={muted ? "BellRing" : "BellOff"}
                  tone="subtle"
                  disabled={busy !== ""}
                  onPress={() => {
                    if (!muted) {
                      setMuteTarget(item);
                      return;
                    }
                    void run(`unmute-${item.chatId}`, () => unmuteRpc({ chatId: item.chatId }));
                  }}
                />
                <ActionButton
                  theme={theme}
                  label="忽略"
                  icon="X"
                  tone="subtle"
                  disabled={busy !== ""}
                  onPress={() =>
                    void run(`ignore-${item.messageId}`, () =>
                      markRpc({ messageId: item.messageId, status: "ignored" }),
                    )
                  }
                />
              </View>
            </View>
          </View>
        )}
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
        padding: 14,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flexShrink: 1 }}>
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
        {!archived && item.status === "active" ? (
          <Badge
            theme={theme}
            text={
              item.botBacked
                ? state.botEvents.status === "ready"
                  ? "⚡ 实时事件推送"
                  : "🔄 事件流离线·轮询兜底"
                : "🔄 轮询中"
            }
            tone={item.botBacked && state.botEvents.status === "ready" ? "success" : "muted"}
          />
        ) : null}
      </View>

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }} numberOfLines={2}>
        {item.chatName || shortId(item.chatId)}
        {item.threadId ? ` · 话题 ${shortId(item.threadId)}` : ""}
      </Text>
      <View style={{ gap: 2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {"目标唤醒会话："}
          <Text style={{ color: theme.colors.foreground, fontWeight: "500" }}>
            <AgentTitle agentId={item.targetAgentId} />
          </Text>
          {`（${sourceLabel(item.targetSource)}）`}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          建立于 {formatClock(item.createdAt)}
          {item.lastReplyAt ? ` · 上次回复 ${formatRelativeTime(item.lastReplyAt)}` : ""}
        </Text>
      </View>

      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", paddingTop: 2 }}>
        {navigation ? (
          <ActionButton
            theme={theme}
            label="跳转会话"
            icon="ArrowUpRight"
            tone="primary"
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
          <>
            <ActionButton
              theme={theme}
              label="恢复跟进"
              icon="RotateCcw"
              disabled={busy !== ""}
              onPress={() => void run(`reopen-${item.id}`, () => reopenRpc({ id: item.id }))}
            />
            <ActionButton
              theme={theme}
              label="删除记录"
              icon="Trash2"
              tone="danger"
              disabled={busy !== ""}
              onPress={() => void run(`delete-${item.id}`, () => deleteRpc({ id: item.id }))}
            />
          </>
        )}
      </View>
    </View>
  );

  const horizontalPad = layout.compact ? 12 : 18;

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingHorizontal: horizontalPad,
          paddingTop: 14,
          paddingBottom: 10,
        }}
      >
        <View style={{ flex: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "700" }}>
            飞书跟进
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {state.connection.status === "ready" && state.connection.userName
              ? `${host.label} · ${state.connection.userName}`
              : host.label}
          </Text>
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

      {state.connection.status === "error" ? (
        <View
          style={{
            marginHorizontal: horizontalPad,
            marginBottom: 10,
            padding: 12,
            borderRadius: 12,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="AlertTriangle" size={16} color={theme.colors.statusDanger} />
            <Text style={{ color: theme.colors.statusDanger, fontSize: 13, fontWeight: "700", flex: 1 }}>
              飞书连接异常，暂无法拉取消息
            </Text>
          </View>
          <Text style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 18 }}>
            {state.connection.message || "请确认本机已安装 lark-cli 并以用户态（--as user）完成登录。"}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }}>
              引导：打开 Paseo「设置 → 飞书跟进与收件箱」检查配置并测试连接
            </Text>
            <ActionButton
              theme={theme}
              label="重新检测并刷新"
              icon="RefreshCw"
              disabled={busy !== ""}
              onPress={() => void run("refresh-conn", () => refreshRpc({ scope: "all" }))}
            />
          </View>
        </View>
      ) : null}

      {state.apiMetrics.lastQuotaErrorAt !== null &&
      Date.now() - state.apiMetrics.lastQuotaErrorAt < 30 * 60 * 1000 ? (
        <View
          style={{
            marginHorizontal: horizontalPad,
            marginBottom: 10,
            padding: 10,
            borderRadius: 10,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Icon name="AlertTriangle" size={14} color={theme.colors.statusDanger} />
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12, flex: 1 }}>
            飞书企业本月 API 额度已耗尽（99991403），轮询已自动熔断退避 30 分钟
          </Text>
        </View>
      ) : null}

      {state.quietHours.enabled && state.quietHours.active ? (
        <View
          style={{
            marginHorizontal: horizontalPad,
            marginBottom: 10,
            padding: 10,
            borderRadius: 10,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Icon name="Moon" size={14} color={theme.colors.statusWarning} />
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12, flex: 1 }}>
            免打扰时段 {state.quietHours.start} 至 {state.quietHours.end}，收件箱暂停拉取
          </Text>
        </View>
      ) : null}

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 6,
          paddingHorizontal: horizontalPad,
          paddingBottom: 8,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          今日 API：{state.apiMetrics.todayTotal} 次（收件箱 {state.apiMetrics.bySource.inbox} · 跟进 {state.apiMetrics.bySource.followup}）
        </Text>
        {state.botEvents.status !== "idle" ? (
          <Text
            style={{
              color:
                state.botEvents.status === "ready"
                  ? theme.colors.statusSuccess
                  : state.botEvents.status === "error"
                    ? theme.colors.statusDanger
                    : theme.colors.foregroundMuted,
              fontSize: 11,
            }}
          >
            事件流：{state.botEvents.status === "ready" ? "在线（0 额度）" : state.botEvents.message}
          </Text>
        ) : null}
      </View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: horizontalPad,
          paddingBottom: 10,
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
            tone="primary"
            disabled={busy !== "" || state.counts.newInbox === 0}
            onPress={() => void openTriagePicker()}
          />
        </View>
      </View>

      {tab === "inbox" ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            gap: 6,
            paddingHorizontal: horizontalPad,
            paddingBottom: 10,
          }}
        >
          <Chip theme={theme} label="全部" active={filter === "all"} onPress={() => setFilter("all")} />
          <Chip theme={theme} label="私聊优先" active={filter === "high"} onPress={() => setFilter("high")} />
          <Chip theme={theme} label="群里 @我" active={filter === "mention"} onPress={() => setFilter("mention")} />
          <Chip theme={theme} label="群动态" active={filter === "group"} onPress={() => setFilter("group")} />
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
            flexWrap: "wrap",
            marginHorizontal: horizontalPad,
            marginBottom: 10,
            padding: 10,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600", flex: 1 }}>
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
          <ActionButton theme={theme} label="清空" icon="X" tone="subtle" onPress={() => setSelected([])} />
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          paddingHorizontal: horizontalPad,
          paddingBottom: 28,
          gap: SURFACE_GAP,
        }}
      >
        {tab === "inbox" ? (
          filteredInbox.length === 0 ? (
            filter !== "all" ? (
              <EmptyCard
                theme={theme}
                icon="Filter"
                title="当前筛选下没有消息"
                description="可以切换回「全部」查看待处理消息，或点击「刷新」同步最新飞书消息。"
                actions={
                  <>
                    <ActionButton
                      theme={theme}
                      label="查看全部待处理"
                      icon="List"
                      tone="primary"
                      onPress={() => setFilter("all")}
                    />
                    <ActionButton
                      theme={theme}
                      label="立即刷新"
                      icon="RefreshCw"
                      disabled={busy !== ""}
                      onPress={() => void run("refresh-empty-filter", () => refreshRpc({ scope: "all" }))}
                    />
                  </>
                }
              />
            ) : (
              <EmptyCard
                theme={theme}
                icon="Inbox"
                title={
                  state.connection.status === "unknown"
                    ? "收件箱准备就绪，等待首次拉取"
                    : "收件箱暂时为空"
                }
                description={
                  state.connection.status === "error"
                    ? "飞书连接尚未连通。请先在 Paseo「设置 → 飞书跟进与收件箱」完成 lark-cli 连接测试，再点下方立即刷新。"
                    : "插件会按设置的间隔自动读取私聊与群里 @我 的消息，全部仅保存在本机。如需调整拉取范围或测试连接，可前往 Paseo「设置 → 飞书跟进与收件箱」。"
                }
                actions={
                  <>
                    <ActionButton
                      theme={theme}
                      label={busy === "refresh-empty" ? "拉取中" : "立即刷新拉取"}
                      icon="RefreshCw"
                      tone="primary"
                      disabled={busy !== ""}
                      onPress={() => void run("refresh-empty", () => refreshRpc({ scope: "all" }))}
                    />
                    {state.counts.activeFollowups > 0 ? (
                      <ActionButton
                        theme={theme}
                        label={`查看跟进中 (${state.counts.activeFollowups})`}
                        icon="MessageSquareDot"
                        onPress={() => setTab("followups")}
                      />
                    ) : null}
                  </>
                }
              />
            )
          ) : (
            filteredInbox.map(renderInboxItem)
          )
        ) : (
          <View style={{ gap: SURFACE_GAP }}>
            {activeFollowups.length === 0 ? (
              <EmptyCard
                theme={theme}
                icon="MessageSquareDot"
                title="没有进行中的跟进"
                description="在 Paseo 对话里让 Agent 外发飞书消息并登记跟进目标后，这里会实时追踪回复与唤醒次数。"
                actions={
                  <ActionButton
                    theme={theme}
                    label="立即刷新"
                    icon="RefreshCw"
                    disabled={busy !== ""}
                    onPress={() => void run("refresh-followups", () => refreshRpc({ scope: "followup" }))}
                  />
                }
              />
            ) : (
              activeFollowups.map((item) => renderFollowup(item, false))
            )}

            {historyFollowups.length > 0 ? (
              <View style={{ gap: 8, marginTop: 6 }}>
                <Pressable
                  onPress={() => setShowHistory((value) => !value)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 4 }}
                >
                  <Icon
                    name={showHistory ? "ChevronDown" : "ChevronRight"}
                    size={14}
                    color={theme.colors.foregroundMuted}
                  />
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>
                    {showHistory ? "收起历史记录" : `已结束的历史跟进 (${historyFollowups.length})`}
                  </Text>
                </Pressable>
                {showHistory ? historyFollowups.map((item) => renderFollowup(item, true)) : null}
              </View>
            ) : null}

            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, marginTop: 6 }}>
              上次检查：跟进 {state.followupScanAt ? formatClock(state.followupScanAt) : "尚未"} · 收件箱{" "}
              {state.inboxScanAt ? formatClock(state.inboxScanAt) : "尚未"}
            </Text>
          </View>
        )}
      </ScrollView>

      <Modal
        title="静默这个对话"
        open={muteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setMuteTarget(null);
        }}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 12 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              静默后收件箱不再收集「{muteTarget?.chatName || shortId(muteTarget?.chatId ?? "")}」的新消息，已经在收件箱里的条目不受影响，正在进行的跟进也不会结束。
            </Text>
            <ActionButton
              theme={theme}
              label="静默 24 小时"
              icon="Clock"
              disabled={busy !== "" || muteTarget === null}
              onPress={() => {
                const target = muteTarget;
                if (!target) return;
                void run(
                  `mute-24-${target.chatId}`,
                  () => muteRpc({ chatId: target.chatId, chatName: target.chatName, durationHours: 24 }),
                  () => setMuteTarget(null),
                );
              }}
            />
            <ActionButton
              theme={theme}
              label="永久静默"
              icon="BellOff"
              tone="danger"
              disabled={busy !== "" || muteTarget === null}
              onPress={() => {
                const target = muteTarget;
                if (!target) return;
                void run(
                  `mute-forever-${target.chatId}`,
                  () =>
                    muteRpc({
                      chatId: target.chatId,
                      chatName: target.chatName,
                      durationHours: null,
                    }),
                  () => setMuteTarget(null),
                );
              }}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="群绑定会话"
        open={bindingTarget !== null}
        onOpenChange={(open) => {
          if (!open) setBindingTarget(null);
        }}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 12 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              把「{bindingTarget?.chatName || shortId(bindingTarget?.chatId ?? "")}」和一个固定会话长期绑定。群绑定仅支持 0 API 额度的机器人事件推送：必须先将飞书应用机器人拉入该群，保存时会自动校验，机器人不在群内将不允许绑定。
            </Text>
            <ToggleLine
              theme={theme}
              label="启用这个绑定"
              hint="关闭后保留配置，但不再自动唤醒。"
              value={bindingEnabled}
              onChange={setBindingEnabled}
            />
            <ToggleLine
              theme={theme}
              label="群里 @我 时自动唤醒"
              value={bindingMention}
              onChange={setBindingMention}
            />
            <ToggleLine
              theme={theme}
              label="未 @我 也进收件箱并唤醒"
              hint="通过机器人事件实时推送，不消耗飞书 API 额度。"
              value={bindingAll}
              onChange={setBindingAll}
            />
            <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
              <ChoiceChip
                theme={theme}
                label="仅拟草稿"
                active={bindingMode === "draft_only"}
                onPress={() => setBindingMode("draft_only")}
              />
              <ChoiceChip
                theme={theme}
                label="允许直接回复"
                active={bindingMode === "agent_can_reply"}
                onPress={() => setBindingMode("agent_can_reply")}
              />
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
              仅拟草稿：会话只写草稿等你确认。允许直接回复：会话可以评估后通过 lark-cli 回复，并汇报已发内容。
            </Text>
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              选择目标会话
            </Text>
            <AgentTargetPicker
              theme={theme}
              targets={agentTargets.targets}
              total={agentTargets.total}
              hiddenSubagents={agentTargets.hiddenSubagents}
              includeSubagents={agentTargets.includeSubagents}
              onIncludeSubagentsChange={agentTargets.setIncludeSubagents}
              loading={agentTargets.loading}
              warnings={agentTargets.warnings}
              selectedId={bindingAgentId}
              onSelect={setBindingAgentId}
              emptyText="没有可绑定的会话。"
              maxRows={40}
            />
            <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
              <ActionButton
                theme={theme}
                label="保存绑定"
                icon="Link"
                tone="primary"
                disabled={busy !== "" || bindingAgentId === "" || bindingTarget === null}
                onPress={() => {
                  const target = bindingTarget;
                  if (!target || bindingAgentId === "") return;
                  void run(
                    `binding-${target.chatId}`,
                    () =>
                      upsertBindingRpc({
                        chatId: target.chatId,
                        chatName: target.chatName,
                        targetAgentId: bindingAgentId,
                        enabled: bindingEnabled,
                        triggerOnMention: bindingMention,
                        triggerOnAllMessages: bindingAll,
                        replyMode: bindingMode,
                      }),
                    () => setBindingTarget(null),
                  );
                }}
              />
              {bindingFor(bindingTarget?.chatId ?? "") ? (
                <ActionButton
                  theme={theme}
                  label="解绑"
                  icon="Unlink"
                  tone="danger"
                  disabled={busy !== "" || bindingTarget === null}
                  onPress={() => {
                    const target = bindingTarget;
                    if (!target) return;
                    void run(
                      `unbind-${target.chatId}`,
                      () => removeBindingRpc({ chatId: target.chatId }),
                      () => setBindingTarget(null),
                    );
                  }}
                />
              ) : null}
              <ActionButton
                theme={theme}
                label="取消"
                icon="X"
                tone="subtle"
                disabled={busy !== ""}
                onPress={() => setBindingTarget(null)}
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="派给已有会话"
        open={picker === "agent"}
        onOpenChange={(open) => setPicker(open ? "agent" : null)}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {agentTargets.targets.length === 0
                ? "当前没有可选会话。"
                : `选择接收这 ${pickTargets.length} 条消息的会话`}
            </Text>
            <FollowupCheckbox
              theme={theme}
              value={alsoFollowup}
              onChange={setAlsoFollowup}
            />
            <AgentTargetPicker
              theme={theme}
              targets={agentTargets.targets}
              total={agentTargets.total}
              hiddenSubagents={agentTargets.hiddenSubagents}
              includeSubagents={agentTargets.includeSubagents}
              onIncludeSubagentsChange={agentTargets.setIncludeSubagents}
              loading={agentTargets.loading}
              warnings={agentTargets.warnings}
              onSelect={(agentId) => {
                const ids = pickTargets;
                void run(
                  "dispatch",
                  () =>
                    dispatchAgentRpc({
                      messageIds: ids,
                      agentId,
                      alsoFollowup,
                    }),
                  () => {
                    setSelected([]);
                    setPickTargets([]);
                    setPicker(null);
                  },
                );
              }}
              maxRows={40}
            />
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title="新建会话处理"
        open={picker === "workspace"}
        onOpenChange={(open) => setPicker(open ? "workspace" : null)}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {workspaces.length === 0
                ? "还没有工作区，请先在 Paseo 里创建一个。"
                : "选择工作区，用默认提供方新建会话并把这批消息交给它"}
            </Text>
            <FollowupCheckbox
              theme={theme}
              value={alsoFollowup}
              onChange={setAlsoFollowup}
            />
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
                      dispatchNewRpc({
                        messageIds: ids,
                        workspaceId: workspaceRef.id,
                        provider: "",
                        alsoFollowup,
                      }),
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
        title="AI 梳理待办 · 确认与临时换模型"
        open={triagePicker}
        onOpenChange={setTriagePicker}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 14 }}>
            {/* Current selected plan summary + 1-click confirm */}
            <View
              style={{
                padding: 12,
                borderRadius: 12,
                borderWidth: 1,
                borderColor: canConfirmTriage ? theme.colors.accent : theme.colors.border,
                backgroundColor: theme.colors.surface2,
                gap: 8,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                本次将使用的梳理方案（仅本次生效，不覆盖全局设置）
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
                {triageMode === "agent" && triageAgentId ? (
                  <Text>
                    {"已有会话："}
                    <AgentTitle agentId={triageAgentId} />
                  </Text>
                ) : triageMode === "profile" && triageProfileId ? (
                  `智能体模板：${selectedProfile?.name || shortId(triageProfileId)}${
                    selectedProfile?.model ? `（${selectedProfile.provider} / ${selectedProfile.model}）` : ""
                  }`
                ) : triageMode === "model" && (triageProvider || triageModel) ? (
                  `指定模型：${[triageProvider, triageModel || "默认模型"].filter(Boolean).join(" / ")}`
                ) : triageWorkspace ? (
                  "使用工作区默认模型新建梳理会话"
                ) : (
                  "尚未选择方案，请在下方点选今日模型、模板或会话"
                )}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <ActionButton
                  theme={theme}
                  label={busy.startsWith("triage") ? "正在启动梳理" : "确认并开始梳理"}
                  icon="Sparkles"
                  tone="primary"
                  disabled={busy !== "" || !canConfirmTriage}
                  onPress={confirmAndRunTriage}
                />
                <ActionButton
                  theme={theme}
                  label="取消"
                  icon="X"
                  tone="subtle"
                  disabled={busy !== ""}
                  onPress={() => setTriagePicker(false)}
                />
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                1. 临时指定模型（推荐按今天额度切换）
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {triageOptions === null
                  ? "正在读取可用模型..."
                  : triageOptions.providers.length === 0
                    ? "没有读到可用的提供方，可在设置页手动填写"
                    : "先选提供方，再点选今天想用的模型"}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {triageOptions?.providers.map((provider) => (
                  <ChoiceChip
                    key={provider.provider}
                    theme={theme}
                    label={provider.label}
                    active={activeProviderId === provider.provider}
                    onPress={() => {
                      setTriageMode("model");
                      setTriageProfileId("");
                      setTriageAgentId("");
                      setTriageProvider(provider.provider);
                      setTriageModel("");
                    }}
                  />
                ))}
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {(activeProviderObj?.models ?? []).map((model) => (
                  <ChoiceChip
                    key={model.id}
                    theme={theme}
                    label={model.label}
                    active={
                      triageMode === "model" &&
                      activeProviderId === (triageProvider || activeProviderId) &&
                      triageModel === model.id
                    }
                    onPress={() => {
                      setTriageMode("model");
                      setTriageProfileId("");
                      setTriageAgentId("");
                      setTriageProvider(activeProviderId);
                      setTriageModel(model.id);
                    }}
                  />
                ))}
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                2. 或选 Paseo 智能体模板
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {triageOptions === null
                  ? "正在读取本机模板..."
                  : triageOptions.profiles.length === 0
                    ? "还没有配置智能体模板，可以在 Paseo 设置里添加"
                    : "沿用模板预设的提供方、模型与提示词"}
              </Text>
              {triageOptions?.profiles.map((profile) => {
                const isSelected = triageMode === "profile" && triageProfileId === profile.id;
                return (
                  <Pressable
                    key={profile.id}
                    onPress={() => {
                      setTriageMode("profile");
                      setTriageProfileId(profile.id);
                      setTriageProvider("");
                      setTriageModel("");
                      setTriageAgentId("");
                    }}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: isSelected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: isSelected ? theme.colors.surface2 : theme.colors.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                    }}
                  >
                    <View style={{ flex: 1, gap: 3 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }} numberOfLines={1}>
                        {profile.name}
                      </Text>
                      <Text
                        style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                        numberOfLines={1}
                      >
                        {[profile.provider, profile.model].filter(Boolean).join(" / ") || shortId(profile.id)}
                      </Text>
                    </View>
                    {isSelected ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
                  </Pressable>
                );
              })}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                3. 或直接派给已有活跃会话
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {agentTargets.targets.length === 0
                  ? "当前没有可选会话"
                  : "跳过新建会话，直接让该会话梳理这批消息"}
              </Text>
              <AgentTargetPicker
                theme={theme}
                targets={agentTargets.targets}
              total={agentTargets.total}
              hiddenSubagents={agentTargets.hiddenSubagents}
              includeSubagents={agentTargets.includeSubagents}
              onIncludeSubagentsChange={agentTargets.setIncludeSubagents}
                loading={agentTargets.loading}
                warnings={agentTargets.warnings}
                selectedId={triageMode === "agent" ? triageAgentId : ""}
                maxRows={30}
                onSelect={(agentId) => {
                  setTriageMode("agent");
                  setTriageAgentId(agentId);
                  setTriageProfileId("");
                  setTriageProvider("");
                  setTriageModel("");
                }}
              />
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                新建梳理会话所在工作区
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                仅在新建梳理会话时生效，不影响已有会话
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <ChoiceChip
                  theme={theme}
                  label="自动选择"
                  active={triageWorkspace === ""}
                  onPress={() => setTriageWorkspace("")}
                />
                {workspaces.slice(0, 20).map((workspaceRef) => (
                  <WorkspaceChip
                    key={workspaceRef.key}
                    theme={theme}
                    workspaceRef={workspaceRef}
                    active={triageWorkspace === workspaceRef.id}
                    onPress={() => setTriageWorkspace(workspaceRef.id)}
                  />
                ))}
              </View>
            </View>

            {triageOptions?.warnings.map((warning) => (
              <Text key={warning} style={{ color: theme.colors.statusWarning, fontSize: 11 }}>
                {warning}
              </Text>
            ))}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

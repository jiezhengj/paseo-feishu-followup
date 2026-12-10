import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAgent,
  useAgents,
  useRpc,
  useSettings,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import type { AgentRef, PluginSurfaceProps, WorkspaceRef } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  Icon,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import {
  getState,
  listTriageOptions,
  removeGroupBinding,
  testConnection,
  unmuteChat,
  upsertGroupBinding,
} from "../shared/contracts.ts";
import type {
  PublicGroupBinding,
  PublicState,
  TriageOptions,
} from "../shared/contracts.ts";
import { formatClock, shortId } from "./format.ts";
import {
  DEFAULT_SETTINGS,
  LIMITS,
  clampInteger,
  feishuSettings,
} from "../shared/settings.ts";
import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { SettingsSaveResult } from "../shared/types.ts";

const CLOCK = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

type SettingsTab = "connection" | "inbox" | "triage" | "bindings";
type TriageTargetPicker = "agent" | "workspace" | null;

interface FormDraft {
  larkCliPath: string;
  larkProfile: string;
  followupEnabled: boolean;
  followupPollIntervalSeconds: string;
  followupTimeoutEnabled: boolean;
  followupTimeoutHours: string;
  followupIdleCloseEnabled: boolean;
  followupIdleCloseHours: string;
  followupMaxRepliesEnabled: boolean;
  followupMaxReplies: string;
  inboxEnabled: boolean;
  inboxPollIntervalSeconds: string;
  inboxIncludeP2p: boolean;
  inboxIncludeMentions: boolean;
  inboxIncludeGroupMessages: boolean;
  inboxGroupAllowlist: string;
  inboxFilterBots: boolean;
  inboxRetentionDays: string;
  inboxAutoTriageEnabled: boolean;
  inboxAutoTriageTargetAgentId: string;
  inboxAutoTriageWorkspaceId: string;
  triageProfileId: string;
  triageProvider: string;
  triageModel: string;
  catchupOnStartupEnabled: boolean;
  catchupMaxHours: string;
  catchupIncludeP2p: boolean;
  catchupIncludeMentions: boolean;
  catchupIncludeGroupMessages: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  quietHoursPauseFollowup: boolean;
}

function toDraft(values: FeishuSettingsValues): FormDraft {
  return {
    larkCliPath: values.larkCliPath,
    larkProfile: values.larkProfile,
    followupEnabled: values.followupEnabled,
    followupPollIntervalSeconds: String(values.followupPollIntervalSeconds),
    followupTimeoutEnabled: values.followupTimeoutEnabled,
    followupTimeoutHours: String(values.followupTimeoutHours),
    followupIdleCloseEnabled: values.followupIdleCloseEnabled,
    followupIdleCloseHours: String(values.followupIdleCloseHours),
    followupMaxRepliesEnabled: values.followupMaxRepliesEnabled,
    followupMaxReplies: String(values.followupMaxReplies),
    inboxEnabled: values.inboxEnabled,
    inboxPollIntervalSeconds: String(values.inboxPollIntervalSeconds),
    inboxIncludeP2p: values.inboxIncludeP2p,
    inboxIncludeMentions: values.inboxIncludeMentions,
    inboxIncludeGroupMessages: values.inboxIncludeGroupMessages,
    inboxGroupAllowlist: values.inboxGroupAllowlist,
    inboxFilterBots: values.inboxFilterBots,
    inboxRetentionDays: String(values.inboxRetentionDays),
    inboxAutoTriageEnabled: values.inboxAutoTriageEnabled,
    inboxAutoTriageTargetAgentId: values.inboxAutoTriageTargetAgentId,
    inboxAutoTriageWorkspaceId: values.inboxAutoTriageWorkspaceId,
    triageProfileId: values.triageProfileId,
    triageProvider: values.triageProvider,
    triageModel: values.triageModel,
    catchupOnStartupEnabled: values.catchupOnStartupEnabled,
    catchupMaxHours: String(values.catchupMaxHours),
    catchupIncludeP2p: values.catchupIncludeP2p,
    catchupIncludeMentions: values.catchupIncludeMentions,
    catchupIncludeGroupMessages: values.catchupIncludeGroupMessages,
    quietHoursEnabled: values.quietHoursEnabled,
    quietHoursStart: values.quietHoursStart,
    quietHoursEnd: values.quietHoursEnd,
    quietHoursPauseFollowup: values.quietHoursPauseFollowup,
  };
}

type DraftKey = keyof FormDraft;

function draftsEqual(a: FormDraft, b: FormDraft): boolean {
  return (Object.keys(a) as DraftKey[]).every((key) => a[key] === b[key]);
}

function parseNumber(raw: string, fallback: number, min: number, max: number): number {
  const value = Number.parseInt(raw.trim(), 10);
  return clampInteger(value, min, max, fallback);
}

function formatSecondsShort(raw: string, fallback: number): string {
  const sec = Number.parseInt(raw.trim(), 10);
  const val = Number.isFinite(sec) && sec > 0 ? sec : fallback;
  if (val >= 60 && val % 60 === 0) return `${val / 60} 分钟`;
  return `${val} 秒`;
}

function TogglePill({
  theme,
  value,
  onChange,
  label,
}: {
  theme: PluginTheme;
  value: boolean;
  onChange(next: boolean): void;
  label: string;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityState={{ checked: value }}
      accessibilityLabel={label}
      onPress={() => onChange(!value)}
      hitSlop={6}
      style={{
        width: 46,
        height: 26,
        borderRadius: 999,
        padding: 3,
        justifyContent: "center",
        alignItems: value ? "flex-end" : "flex-start",
        backgroundColor: value ? theme.colors.accent : theme.colors.surface2,
        borderWidth: 1,
        borderColor: value ? theme.colors.accent : theme.colors.border,
      }}
    >
      <View
        style={{
          width: 18,
          height: 18,
          borderRadius: 9,
          backgroundColor: value ? theme.colors.accentForeground : theme.colors.foregroundMuted,
        }}
      />
    </Pressable>
  );
}

function CompactInput({
  theme,
  value,
  onChangeText,
  placeholder,
  unit,
  width = 88,
  numeric = false,
}: {
  theme: PluginTheme;
  value: string;
  onChangeText(next: string): void;
  placeholder?: string;
  unit?: string;
  width?: number | "full";
  numeric?: boolean;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        flex: width === "full" ? 1 : undefined,
      }}
    >
      <TextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        keyboardType={numeric ? "number-pad" : "default"}
        style={{
          width: width === "full" ? undefined : width,
          flex: width === "full" ? 1 : undefined,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          color: theme.colors.foreground,
          fontSize: 13,
          fontWeight: "500",
        }}
      />
      {unit ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{unit}</Text>
      ) : null}
    </View>
  );
}

function PresetChip({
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
        backgroundColor: active ? theme.colors.accent : theme.colors.surface0,
      }}
    >
      <Text
        style={{
          color: active ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: 12,
          fontWeight: active ? "600" : "500",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function PresetNumberControl({
  theme,
  label,
  hint,
  value,
  onChange,
  presets,
  unit,
}: {
  theme: PluginTheme;
  label: string;
  hint: string;
  value: string;
  onChange(next: string): void;
  presets: ReadonlyArray<{ label: string; value: string }>;
  unit: string;
}) {
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flex: 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {label}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>
        </View>
        <View
          style={{
            paddingHorizontal: 8,
            paddingVertical: 2,
            borderRadius: 6,
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "600" }}>
            当前 {value.trim() || "-"} {unit}
          </Text>
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {presets.map((preset) => (
          <PresetChip
            key={preset.value}
            theme={theme}
            label={preset.label}
            active={value.trim() === preset.value}
            onPress={() => onChange(preset.value)}
          />
        ))}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginLeft: 2 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>自定义</Text>
          <CompactInput
            theme={theme}
            value={value}
            onChangeText={onChange}
            unit={unit}
            width={68}
            numeric
          />
        </View>
      </View>
    </View>
  );
}

function FeatureToggleCard({
  theme,
  icon,
  title,
  description,
  value,
  onValueChange,
  statusColor,
  children,
}: {
  theme: PluginTheme;
  icon: string;
  title: string;
  description: string;
  value: boolean;
  onValueChange(next: boolean): void;
  statusColor?: string;
  children?: React.ReactNode;
}) {
  const accent = statusColor ?? theme.colors.accent;
  return (
    <View
      style={{
        borderRadius: 14,
        borderWidth: 1,
        borderColor: value ? accent : theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: 14,
        gap: 12,
      }}
    >
      <Pressable
        onPress={() => onValueChange(!value)}
        style={{ flexDirection: "row", alignItems: "center", gap: 12 }}
      >
        <View
          style={{
            width: 36,
            height: 36,
            borderRadius: 10,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: value ? accent : theme.colors.border,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={icon} size={17} color={value ? accent : theme.colors.foregroundMuted} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
              {title}
            </Text>
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 5,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: value ? accent : theme.colors.border,
              }}
            >
              <Text
                style={{
                  color: value ? accent : theme.colors.foregroundMuted,
                  fontSize: 10,
                  fontWeight: "600",
                }}
              >
                {value ? "已开启" : "已关闭"}
              </Text>
            </View>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
            {description}
          </Text>
        </View>
        <TogglePill theme={theme} value={value} onChange={onValueChange} label={title} />
      </Pressable>

      {value && children ? (
        <View
          style={{
            borderLeftWidth: 3,
            borderLeftColor: accent,
            backgroundColor: theme.colors.surface2,
            borderRadius: 10,
            padding: 12,
            gap: 12,
          }}
        >
          {children}
        </View>
      ) : null}
    </View>
  );
}

function MessageTypeTiles({
  theme,
  compact,
  p2p,
  mentions,
  groupMessages,
  onToggleP2p,
  onToggleMentions,
  onToggleGroup,
}: {
  theme: PluginTheme;
  compact: boolean;
  p2p: boolean;
  mentions: boolean;
  groupMessages: boolean;
  onToggleP2p(next: boolean): void;
  onToggleMentions(next: boolean): void;
  onToggleGroup(next: boolean): void;
}) {
  const tiles = [
    {
      key: "p2p",
      title: "私聊消息",
      priority: "高优先",
      desc: "直达收件箱并计入红点",
      icon: "MessageCircle",
      toneColor: theme.colors.accent,
      active: p2p,
      onPress: () => onToggleP2p(!p2p),
    },
    {
      key: "mention",
      title: "群里 @我",
      priority: "中优先",
      desc: "提及你时立刻聚合并标红点",
      icon: "AtSign",
      toneColor: theme.colors.statusSuccess,
      active: mentions,
      onPress: () => onToggleMentions(!mentions),
    },
    {
      key: "group",
      title: "群动态 · 未 @我",
      priority: "低优先",
      desc: "仅静默留档，不计入红点",
      icon: "Users",
      toneColor: theme.colors.foregroundMuted,
      active: groupMessages,
      onPress: () => onToggleGroup(!groupMessages),
    },
  ];

  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
        消息范围与优先级分层
      </Text>
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          gap: 8,
        }}
      >
        {tiles.map((tile) => (
          <Pressable
            key={tile.key}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: tile.active }}
            accessibilityLabel={tile.title}
            onPress={tile.onPress}
            style={{
              flex: compact ? undefined : 1,
              padding: 11,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: tile.active ? tile.toneColor : theme.colors.border,
              backgroundColor: theme.colors.surface0,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon
                  name={tile.icon}
                  size={15}
                  color={tile.active ? tile.toneColor : theme.colors.foregroundMuted}
                />
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }}>
                  {tile.title}
                </Text>
              </View>
              <Icon
                name={tile.active ? "CheckSquare" : "Square"}
                size={15}
                color={tile.active ? tile.toneColor : theme.colors.foregroundMuted}
              />
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 1,
                  borderRadius: 5,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: tile.active ? tile.toneColor : theme.colors.border,
                }}
              >
                <Text
                  style={{
                    color: tile.active ? tile.toneColor : theme.colors.foregroundMuted,
                    fontSize: 10,
                    fontWeight: "600",
                  }}
                >
                  {tile.priority}
                </Text>
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, flex: 1 }} numberOfLines={2}>
                {tile.desc}
              </Text>
            </View>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

function OverviewCard({
  theme,
  icon,
  title,
  valueText,
  dotColor,
  active,
  compact,
  onPress,
}: {
  theme: PluginTheme;
  icon: string;
  title: string;
  valueText: string;
  dotColor: string;
  active: boolean;
  compact: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={{
        flexBasis: compact ? "46%" : 0,
        flexGrow: 1,
        minWidth: compact ? 128 : 0,
        padding: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name={icon} size={14} color={active ? theme.colors.accent : theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            {title}
          </Text>
        </View>
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: dotColor,
          }}
        />
      </View>
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "700" }} numberOfLines={1}>
        {valueText}
      </Text>
    </Pressable>
  );
}

function AgentChoice({
  agentRef,
  active,
  onPress,
}: {
  agentRef: AgentRef;
  active: boolean;
  onPress(): void;
}) {
  const agent = useAgent(agentRef);
  const title = agent?.title?.trim() || `会话 ${shortId(agentRef.id)}`;
  const detail = [agent?.provider, agent?.cwd].filter((part) => Boolean(part)).join(" · ");
  return (
    <SettingsAction
      label={title}
      hint={detail || `ID: ${shortId(agentRef.id)}`}
      actionLabel={active ? "已选" : "选择"}
      onPress={onPress}
    />
  );
}

function WorkspaceChoice({
  workspaceRef,
  active,
  onPress,
}: {
  workspaceRef: WorkspaceRef;
  active: boolean;
  onPress(): void;
}) {
  const workspace = useWorkspace(workspaceRef);
  const title = workspace?.title?.trim() || workspace?.name || `工作区 ${shortId(workspaceRef.id)}`;
  const detail = workspace
    ? [workspace.projectDisplayName, workspace.directory].filter(Boolean).join(" · ")
    : "";
  return (
    <SettingsAction
      label={title}
      hint={detail || `ID: ${shortId(workspaceRef.id)}`}
      actionLabel={active ? "已选" : "选择"}
      onPress={onPress}
    />
  );
}

function ResolvedAgentLabel({ agentId }: { agentId: string }) {
  const agent = useAgent(agentId);
  const title = agent?.title?.trim() || `已保存会话 (${shortId(agentId)})`;
  return <Text>{title}</Text>;
}

function ResolvedWorkspaceLabel({ workspaceId }: { workspaceId: string }) {
  const workspace = useWorkspace(workspaceId);
  const title = workspace?.title?.trim() || workspace?.name || `已保存工作区 (${shortId(workspaceId)})`;
  return <Text>{title}</Text>;
}

function BindingRowItem({
  binding,
  theme,
  onToggle,
  onEdit,
}: {
  binding: PublicGroupBinding;
  theme: PluginTheme;
  onToggle(): void;
  onEdit(): void;
}) {
  const agent = useAgent(binding.targetAgentId);
  const agentName = agent?.title?.trim() || `会话 ${shortId(binding.targetAgentId)}`;
  const hint = [
    `派往：${agentName}`,
    binding.triggerOnMention ? "@我 时唤醒" : "",
    binding.triggerOnAllMessages ? "全部消息唤醒" : "",
    binding.replyMode === "agent_can_reply" ? "允许直接回复" : "仅拟草稿",
    `已触发 ${binding.triggerCount} 次`,
  ]
    .filter((part) => part !== "")
    .join(" · ");

  return (
    <SettingsRow
      label={`${binding.chatName || shortId(binding.chatId)}${binding.enabled ? "" : "（已停用）"}`}
      hint={hint}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <Pressable onPress={onToggle} hitSlop={6}>
          <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
            {binding.enabled ? "停用" : "启用"}
          </Text>
        </Pressable>
        <Pressable onPress={onEdit} hitSlop={6}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>编辑</Text>
        </Pressable>
      </View>
    </SettingsRow>
  );
}

function Form({
  values,
  saving,
  saveError,
  onSave,
  theme,
  compact,
}: {
  values: FeishuSettingsValues;
  theme: PluginTheme;
  compact: boolean;
  saving: boolean;
  saveError: string | null;
  onSave(next: FeishuSettingsValues): SettingsSaveResult;
}) {
  const toast = useToast();
  const testRpc = useRpc(testConnection);
  const [activeTab, setActiveTab] = useState<SettingsTab>("connection");
  const [draft, setDraft] = useState<FormDraft>(() => toDraft(values));
  const [testing, setTesting] = useState(false);
  const [showAdvancedTriage, setShowAdvancedTriage] = useState(false);
  const [triageTargetPicker, setTriageTargetPicker] = useState<TriageTargetPicker>(null);
  const [liveState, setLiveState] = useState<PublicState | null>(null);
  const [connection, setConnection] = useState<{
    ok: boolean;
    message: string;
    userName: string;
    openId: string;
  } | null>(null);

  const [muted, setMuted] = useState<PublicState["mutedChats"]>([]);
  const [bindings, setBindings] = useState<PublicGroupBinding[]>([]);
  const [groups, setGroups] = useState<Array<{ chatId: string; chatName: string }>>([]);
  const stateRpc = useRpc(getState);
  const unmuteRpc = useRpc(unmuteChat);
  const upsertBindingRpc = useRpc(upsertGroupBinding);
  const removeBindingRpc = useRpc(removeGroupBinding);
  const binderAgents = useAgents({ where: (agent) => agent.status !== "closed" });
  const workspaces = useWorkspaces();

  const applyState = (next: PublicState) => {
    setLiveState(next);
    setMuted(next.mutedChats);
    setBindings(next.groupBindings);
    const seen = new Map<string, string>();
    for (const item of next.inboxItems) {
      if (item.chatType !== "group" || !item.chatId) continue;
      if (!seen.has(item.chatId)) seen.set(item.chatId, item.chatName || shortId(item.chatId));
    }
    setGroups([...seen.entries()].map(([chatId, chatName]) => ({ chatId, chatName })));
  };

  useEffect(() => {
    let alive = true;
    void stateRpc({})
      .then((next) => {
        if (alive) applyState(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const [bindingDraft, setBindingDraft] = useState({
    chatId: "",
    chatName: "",
    targetAgentId: "",
    enabled: true,
    mention: true,
    all: false,
    mode: "draft_only" as "draft_only" | "agent_can_reply",
  });
  const [bindingOpen, setBindingOpen] = useState(false);
  const [bindingEditing, setBindingEditing] = useState(false);

  const [triageOptions, setTriageOptions] = useState<TriageOptions | null>(null);
  const optionsRpc = useRpc(listTriageOptions);

  useEffect(() => {
    let alive = true;
    void optionsRpc({})
      .then((next) => {
        if (alive) setTriageOptions(next);
      })
      .catch(() => {
        if (alive) {
          setTriageOptions({
            profiles: [],
            providers: [],
            warnings: ["未能读取本机模板与模型，可展开「高级设置」手动填写"],
          });
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  const patchDraft = (patch: Partial<FormDraft>) => {
    setDraft((current) => ({ ...current, ...patch }));
  };

  const dirty = !draftsEqual(draft, toDraft(values));

  const toggleBinding = (binding: PublicGroupBinding, enabled: boolean) => {
    void upsertBindingRpc({
      chatId: binding.chatId,
      chatName: binding.chatName,
      targetAgentId: binding.targetAgentId,
      enabled,
      triggerOnMention: binding.triggerOnMention,
      triggerOnAllMessages: binding.triggerOnAllMessages,
      replyMode: binding.replyMode,
    })
      .then((result) => {
        if (!result.ok) {
          toast.error(result.message);
          return;
        }
        applyState(result.state);
        toast.show(enabled ? "已启用该群绑定" : "已停用该群绑定", { variant: "success" });
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
  };

  const openBinding = (binding: PublicGroupBinding | null) => {
    setBindingDraft({
      chatId: binding?.chatId ?? "",
      chatName: binding?.chatName ?? "",
      targetAgentId: binding?.targetAgentId ?? "",
      enabled: binding?.enabled ?? true,
      mention: binding?.triggerOnMention ?? true,
      all: binding?.triggerOnAllMessages ?? false,
      mode: binding?.replyMode ?? "draft_only",
    });
    setBindingEditing(binding !== null);
    setBindingOpen(true);
  };

  const saveBinding = () => {
    if (!bindingDraft.chatId.trim() || !bindingDraft.targetAgentId.trim()) {
      toast.error("请选择或填写飞书群和目标会话");
      return;
    }
    void upsertBindingRpc({
      chatId: bindingDraft.chatId.trim(),
      chatName: bindingDraft.chatName.trim(),
      targetAgentId: bindingDraft.targetAgentId,
      enabled: bindingDraft.enabled,
      triggerOnMention: bindingDraft.mention,
      triggerOnAllMessages: bindingDraft.all,
      replyMode: bindingDraft.mode,
    })
      .then((result) => {
        if (!result.ok) {
          toast.error(result.message);
          return;
        }
        applyState(result.state);
        setBindingOpen(false);
        toast.show(result.message, { variant: "success" });
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
  };

  const save = async () => {
    const start = draft.quietHoursStart.trim();
    const end = draft.quietHoursEnd.trim();
    if (!CLOCK.test(start) || !CLOCK.test(end)) {
      toast.error("免打扰时间需采用 24 小时制 HH:mm，例如 22:00 和 09:00");
      setActiveTab("inbox");
      return;
    }

    const next: FeishuSettingsValues = {
      larkCliPath: draft.larkCliPath.trim() || DEFAULT_SETTINGS.larkCliPath,
      larkProfile: draft.larkProfile.trim(),
      followupEnabled: draft.followupEnabled,
      followupPollIntervalSeconds: parseNumber(
        draft.followupPollIntervalSeconds,
        values.followupPollIntervalSeconds,
        LIMITS.followupPollIntervalSeconds.min,
        LIMITS.followupPollIntervalSeconds.max,
      ),
      followupTimeoutEnabled: draft.followupTimeoutEnabled,
      followupTimeoutHours: parseNumber(
        draft.followupTimeoutHours,
        values.followupTimeoutHours,
        LIMITS.followupTimeoutHours.min,
        LIMITS.followupTimeoutHours.max,
      ),
      followupIdleCloseEnabled: draft.followupIdleCloseEnabled,
      followupIdleCloseHours: parseNumber(
        draft.followupIdleCloseHours,
        values.followupIdleCloseHours,
        LIMITS.followupIdleCloseHours.min,
        LIMITS.followupIdleCloseHours.max,
      ),
      followupMaxRepliesEnabled: draft.followupMaxRepliesEnabled,
      followupMaxReplies: parseNumber(
        draft.followupMaxReplies,
        values.followupMaxReplies,
        LIMITS.followupMaxReplies.min,
        LIMITS.followupMaxReplies.max,
      ),
      inboxEnabled: draft.inboxEnabled,
      inboxPollIntervalSeconds: parseNumber(
        draft.inboxPollIntervalSeconds,
        values.inboxPollIntervalSeconds,
        LIMITS.inboxPollIntervalSeconds.min,
        LIMITS.inboxPollIntervalSeconds.max,
      ),
      inboxIncludeP2p: draft.inboxIncludeP2p,
      inboxIncludeMentions: draft.inboxIncludeMentions,
      inboxIncludeGroupMessages: draft.inboxIncludeGroupMessages,
      inboxGroupAllowlist: draft.inboxGroupAllowlist.trim(),
      inboxFilterBots: draft.inboxFilterBots,
      inboxRetentionDays: parseNumber(
        draft.inboxRetentionDays,
        values.inboxRetentionDays,
        LIMITS.inboxRetentionDays.min,
        LIMITS.inboxRetentionDays.max,
      ),
      inboxAutoTriageEnabled: draft.inboxAutoTriageEnabled,
      inboxAutoTriageTargetAgentId: draft.inboxAutoTriageTargetAgentId.trim(),
      inboxAutoTriageWorkspaceId: draft.inboxAutoTriageWorkspaceId.trim(),
      triageProfileId: draft.triageProfileId.trim(),
      triageProvider: draft.triageProvider.trim(),
      triageModel: draft.triageModel.trim(),
      catchupOnStartupEnabled: draft.catchupOnStartupEnabled,
      catchupMaxHours: parseNumber(
        draft.catchupMaxHours,
        values.catchupMaxHours,
        LIMITS.catchupMaxHours.min,
        LIMITS.catchupMaxHours.max,
      ),
      catchupIncludeP2p: draft.catchupIncludeP2p,
      catchupIncludeMentions: draft.catchupIncludeMentions,
      catchupIncludeGroupMessages: draft.catchupIncludeGroupMessages,
      quietHoursEnabled: draft.quietHoursEnabled,
      quietHoursStart: start,
      quietHoursEnd: end,
      quietHoursPauseFollowup: draft.quietHoursPauseFollowup,
    };

    const saved = await onSave(next);
    if (saved) {
      toast.show("设置已保存并立即生效", { variant: "success" });
    } else {
      toast.error(saveError ?? "保存失败");
    }
  };

  const runTest = async () => {
    setTesting(true);
    try {
      const result = await testRpc({
        larkCliPath: draft.larkCliPath.trim() || DEFAULT_SETTINGS.larkCliPath,
        larkProfile: draft.larkProfile.trim(),
      });
      setConnection({
        ok: result.ok,
        message: result.message,
        userName: result.userName,
        openId: result.openId,
      });
    } catch (error) {
      setConnection({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        userName: "",
        openId: "",
      });
    } finally {
      setTesting(false);
    }
  };

  const connStatus = connection
    ? connection.ok
      ? "ready"
      : "error"
    : liveState?.connection.status ?? "unknown";
  const connName = connection?.userName || liveState?.connection.userName || "";

  const tabs: Array<{ id: SettingsTab; label: string; icon: string }> = [
    { id: "connection", label: "连接与跟进", icon: "Zap" },
    { id: "inbox", label: "收件箱与回捞", icon: "Inbox" },
    { id: "triage", label: "AI 梳理与分诊", icon: "Sparkles" },
    { id: "bindings", label: `群绑定与静默${bindings.length + muted.length > 0 ? ` (${bindings.length + muted.length})` : ""}`, icon: "Link" },
  ];

  return (
    <View style={{ gap: 16 }}>
      {/* 1. 顶部全局状态总览栏 */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 10,
        }}
      >
        <OverviewCard
          theme={theme}
          icon="Plug"
          title="飞书连接"
          valueText={
            connStatus === "ready"
              ? connName || "已连通"
              : connStatus === "error"
                ? "连接异常"
                : "待测试"
          }
          dotColor={
            connStatus === "ready"
              ? theme.colors.statusSuccess
              : connStatus === "error"
                ? theme.colors.statusDanger
                : theme.colors.foregroundMuted
          }
          active={activeTab === "connection"}
          compact={compact}
          onPress={() => setActiveTab("connection")}
        />
        <OverviewCard
          theme={theme}
          icon="MessageSquareDot"
          title="定向跟进"
          valueText={
            draft.followupEnabled
              ? `每 ${formatSecondsShort(draft.followupPollIntervalSeconds, DEFAULT_SETTINGS.followupPollIntervalSeconds)}`
              : "已关闭"
          }
          dotColor={draft.followupEnabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
          active={activeTab === "connection"}
          compact={compact}
          onPress={() => setActiveTab("connection")}
        />
        <OverviewCard
          theme={theme}
          icon="Inbox"
          title="收件箱"
          valueText={
            draft.inboxEnabled
              ? `每 ${formatSecondsShort(draft.inboxPollIntervalSeconds, DEFAULT_SETTINGS.inboxPollIntervalSeconds)}`
              : "已关闭"
          }
          dotColor={draft.inboxEnabled ? theme.colors.statusSuccess : theme.colors.foregroundMuted}
          active={activeTab === "inbox"}
          compact={compact}
          onPress={() => setActiveTab("inbox")}
        />
        <OverviewCard
          theme={theme}
          icon="Moon"
          title="免打扰"
          valueText={
            draft.quietHoursEnabled
              ? `${draft.quietHoursStart}–${draft.quietHoursEnd}`
              : "未开启"
          }
          dotColor={draft.quietHoursEnabled ? theme.colors.statusWarning : theme.colors.foregroundMuted}
          active={activeTab === "inbox"}
          compact={compact}
          onPress={() => setActiveTab("inbox")}
        />
      </View>

      {/* 未保存提示条 */}
      {dirty ? (
        <View
          style={{
            borderRadius: 12,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface2,
            padding: 12,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
            <Icon name="Info" size={16} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
              有未保存修改（切换上方分类标签不会丢失）
            </Text>
          </View>
          <Pressable
            disabled={saving}
            onPress={() => void save()}
            style={{
              paddingHorizontal: 14,
              paddingVertical: 7,
              borderRadius: 8,
              backgroundColor: theme.colors.accent,
              opacity: saving ? 0.6 : 1,
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "700" }}>
              {saving ? "保存中..." : "立即保存"}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* 2. 4 个分类导航胶囊 Tab */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: isActive }}
              onPress={() => setActiveTab(tab.id)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: isActive ? theme.colors.accent : theme.colors.border,
                backgroundColor: isActive ? theme.colors.accent : theme.colors.surface2,
              }}
            >
              <Icon
                name={tab.icon}
                size={14}
                color={isActive ? theme.colors.accentForeground : theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  color: isActive ? theme.colors.accentForeground : theme.colors.foreground,
                  fontSize: 13,
                  fontWeight: "600",
                }}
              >
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {/* ==================== TAB 1: 连接与跟进 ==================== */}
      {activeTab === "connection" ? (
        <View style={{ gap: 14 }}>
          {/* 飞书 CLI 连接卡片 */}
          <View
            style={{
              borderRadius: 14,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              padding: 14,
              gap: 12,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
              <View
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: 10,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name="Terminal" size={16} color={theme.colors.accent} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
                  飞书 CLI 只读连接
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  仅使用官方 lark-cli 用户态只读命令，永不代发消息
                </Text>
              </View>
              <Pressable
                disabled={testing || saving}
                onPress={() => void runTest()}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  backgroundColor: theme.colors.accent,
                  opacity: testing || saving ? 0.6 : 1,
                }}
              >
                <Icon name="RefreshCw" size={13} color={theme.colors.accentForeground} />
                <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "700" }}>
                  {testing ? "测试中" : "测试连接"}
                </Text>
              </Pressable>
            </View>

            <View style={{ flexDirection: compact ? "column" : "row", gap: 10 }}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  lark-cli 命令路径
                </Text>
                <CompactInput
                  theme={theme}
                  value={draft.larkCliPath}
                  onChangeText={(value) => patchDraft({ larkCliPath: value })}
                  placeholder="lark-cli"
                  width="full"
                />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  一般保持默认 lark-cli 即可
                </Text>
              </View>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  配置名（可选）
                </Text>
                <CompactInput
                  theme={theme}
                  value={draft.larkProfile}
                  onChangeText={(value) => patchDraft({ larkProfile: value })}
                  placeholder="留空使用本机默认登录身份"
                  width="full"
                />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                  仅多飞书账号切换时需填写
                </Text>
              </View>
            </View>

            {connection ? (
              <View
                style={{
                  padding: 10,
                  borderRadius: 10,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: connection.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Icon
                  name={connection.ok ? "CheckCircle2" : "AlertTriangle"}
                  size={15}
                  color={connection.ok ? theme.colors.statusSuccess : theme.colors.statusDanger}
                />
                <Text
                  style={{
                    color: connection.ok ? theme.colors.statusSuccess : theme.colors.statusDanger,
                    fontSize: 12,
                    fontWeight: "600",
                    flex: 1,
                  }}
                >
                  {connection.ok
                    ? `连接正常：${connection.userName || "已登录"}`
                    : `连接异常：${connection.message}`}
                </Text>
              </View>
            ) : null}
          </View>

          {/* 定向跟进主卡片 */}
          <FeatureToggleCard
            theme={theme}
            icon="MessageSquareDot"
            title="定向跟进与自动唤醒"
            description="在会话外发飞书消息后持续轮询，对方回复立即唤醒原会话。无进行中跟进时零请求。"
            value={draft.followupEnabled}
            onValueChange={(value) => patchDraft({ followupEnabled: value })}
          >
            <PresetNumberControl
              theme={theme}
              label="轮询检查间隔"
              hint={`范围 ${LIMITS.followupPollIntervalSeconds.min}–${LIMITS.followupPollIntervalSeconds.max} 秒`}
              value={draft.followupPollIntervalSeconds}
              onChange={(value) => patchDraft({ followupPollIntervalSeconds: value })}
              unit="秒"
              presets={[
                { label: "30 秒", value: "30" },
                { label: "1 分钟", value: "60" },
                { label: "2 分钟", value: "120" },
                { label: "5 分钟", value: "300" },
              ]}
            />

            {/* 3 个独立子策略卡片 */}
            <View style={{ gap: 10 }}>
              <FeatureToggleCard
                theme={theme}
                icon="Clock"
                title="超时未回复提醒"
                description="超过设定时长一直无人回复时，提醒原会话一次"
                value={draft.followupTimeoutEnabled}
                onValueChange={(value) => patchDraft({ followupTimeoutEnabled: value })}
              >
                <PresetNumberControl
                  theme={theme}
                  label="超时阈值"
                  hint={`范围 ${LIMITS.followupTimeoutHours.min}–${LIMITS.followupTimeoutHours.max} 小时`}
                  value={draft.followupTimeoutHours}
                  onChange={(value) => patchDraft({ followupTimeoutHours: value })}
                  unit="小时"
                  presets={[
                    { label: "24 小时", value: "24" },
                    { label: "48 小时", value: "48" },
                    { label: "72 小时", value: "72" },
                    { label: "7 天", value: "168" },
                  ]}
                />
              </FeatureToggleCard>

              <FeatureToggleCard
                theme={theme}
                icon="CheckCircle2"
                title="活跃后空闲自动结单"
                description="收到回复后若长时间无后续消息，自动提醒并结束本次跟进"
                value={draft.followupIdleCloseEnabled}
                onValueChange={(value) => patchDraft({ followupIdleCloseEnabled: value })}
              >
                <PresetNumberControl
                  theme={theme}
                  label="空闲自动结单时长"
                  hint={`范围 ${LIMITS.followupIdleCloseHours.min}–${LIMITS.followupIdleCloseHours.max} 小时`}
                  value={draft.followupIdleCloseHours}
                  onChange={(value) => patchDraft({ followupIdleCloseHours: value })}
                  unit="小时"
                  presets={[
                    { label: "6 小时", value: "6" },
                    { label: "12 小时", value: "12" },
                    { label: "24 小时", value: "24" },
                    { label: "48 小时", value: "48" },
                  ]}
                />
              </FeatureToggleCard>

              <FeatureToggleCard
                theme={theme}
                icon="Repeat"
                title="最大回复轮次上限"
                description="防止群聊连续刷屏导致无限唤醒，达到轮次后自动结单"
                value={draft.followupMaxRepliesEnabled}
                onValueChange={(value) => patchDraft({ followupMaxRepliesEnabled: value })}
              >
                <PresetNumberControl
                  theme={theme}
                  label="最多唤醒轮次"
                  hint={`范围 ${LIMITS.followupMaxReplies.min}–${LIMITS.followupMaxReplies.max} 轮`}
                  value={draft.followupMaxReplies}
                  onChange={(value) => patchDraft({ followupMaxReplies: value })}
                  unit="轮"
                  presets={[
                    { label: "5 轮", value: "5" },
                    { label: "10 轮", value: "10" },
                    { label: "20 轮", value: "20" },
                    { label: "50 轮", value: "50" },
                  ]}
                />
              </FeatureToggleCard>
            </View>
          </FeatureToggleCard>
        </View>
      ) : null}

      {/* ==================== TAB 2: 收件箱与回捞 ==================== */}
      {activeTab === "inbox" ? (
        <View style={{ gap: 14 }}>
          {/* 常驻收件箱主卡片 */}
          <FeatureToggleCard
            theme={theme}
            icon="Inbox"
            title="常驻收件箱"
            description="把私聊和群内 @我 实时聚合到 Paseo 侧边栏，全部仅保存于本机"
            value={draft.inboxEnabled}
            onValueChange={(value) => patchDraft({ inboxEnabled: value })}
          >
            <PresetNumberControl
              theme={theme}
              label="检查间隔"
              hint={`范围 ${LIMITS.inboxPollIntervalSeconds.min}–${LIMITS.inboxPollIntervalSeconds.max} 秒`}
              value={draft.inboxPollIntervalSeconds}
              onChange={(value) => patchDraft({ inboxPollIntervalSeconds: value })}
              unit="秒"
              presets={[
                { label: "1 分钟", value: "60" },
                { label: "3 分钟", value: "180" },
                { label: "5 分钟", value: "300" },
                { label: "10 分钟", value: "600" },
              ]}
            />

            <PresetNumberControl
              theme={theme}
              label="本地消息保留天数"
              hint={`超过天数自动清理（${LIMITS.inboxRetentionDays.min}–${LIMITS.inboxRetentionDays.max} 天）`}
              value={draft.inboxRetentionDays}
              onChange={(value) => patchDraft({ inboxRetentionDays: value })}
              unit="天"
              presets={[
                { label: "3 天", value: "3" },
                { label: "7 天", value: "7" },
                { label: "14 天", value: "14" },
                { label: "30 天", value: "30" },
              ]}
            />

            <MessageTypeTiles
              theme={theme}
              compact={compact}
              p2p={draft.inboxIncludeP2p}
              mentions={draft.inboxIncludeMentions}
              groupMessages={draft.inboxIncludeGroupMessages}
              onToggleP2p={(value) => patchDraft({ inboxIncludeP2p: value })}
              onToggleMentions={(value) => patchDraft({ inboxIncludeMentions: value })}
              onToggleGroup={(value) => patchDraft({ inboxIncludeGroupMessages: value })}
            />

            <FeatureToggleCard
              theme={theme}
              icon="Bot"
              title="自动过滤机器人与系统通知"
              description="忽略机器人或应用账号发出的自动通知，减少无效噪音"
              value={draft.inboxFilterBots}
              onValueChange={(value) => patchDraft({ inboxFilterBots: value })}
            />

            <View style={{ gap: 4 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                群消息白名单（可选）
              </Text>
              <CompactInput
                theme={theme}
                value={draft.inboxGroupAllowlist}
                onChangeText={(value) => patchDraft({ inboxGroupAllowlist: value })}
                placeholder="用逗号或换行分隔群名关键词 / chat_id；留空收集全部群"
                width="full"
              />
            </View>
          </FeatureToggleCard>

          {/* 启动离线回捞卡片 */}
          <FeatureToggleCard
            theme={theme}
            icon="History"
            title="启动时离线回捞"
            description="关闭 Paseo 或电脑休眠后重新打开时，自动补拉离线期间错过的飞书消息"
            value={draft.catchupOnStartupEnabled}
            onValueChange={(value) => patchDraft({ catchupOnStartupEnabled: value })}
          >
            <PresetNumberControl
              theme={theme}
              label="最长回捞时长上限"
              hint={`范围 ${LIMITS.catchupMaxHours.min}–${LIMITS.catchupMaxHours.max} 小时`}
              value={draft.catchupMaxHours}
              onChange={(value) => patchDraft({ catchupMaxHours: value })}
              unit="小时"
              presets={[
                { label: "6 小时", value: "6" },
                { label: "12 小时", value: "12" },
                { label: "24 小时", value: "24" },
                { label: "72 小时", value: "72" },
              ]}
            />

            <MessageTypeTiles
              theme={theme}
              compact={compact}
              p2p={draft.catchupIncludeP2p}
              mentions={draft.catchupIncludeMentions}
              groupMessages={draft.catchupIncludeGroupMessages}
              onToggleP2p={(value) => patchDraft({ catchupIncludeP2p: value })}
              onToggleMentions={(value) => patchDraft({ catchupIncludeMentions: value })}
              onToggleGroup={(value) => patchDraft({ catchupIncludeGroupMessages: value })}
            />
          </FeatureToggleCard>

          {/* 免打扰卡片 */}
          <FeatureToggleCard
            theme={theme}
            icon="Moon"
            title="启用免打扰时段"
            description="在设定时间段内暂停收件箱拉取，支持跨午夜时段"
            statusColor={theme.colors.statusWarning}
            value={draft.quietHoursEnabled}
            onValueChange={(value) => patchDraft({ quietHoursEnabled: value })}
          >
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                常用免打扰预设
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {[
                  { label: "夜间 22:00–09:00", start: "22:00", end: "09:00" },
                  { label: "深夜 23:00–08:00", start: "23:00", end: "08:00" },
                  { label: "午休 12:30–14:00", start: "12:30", end: "14:00" },
                ].map((preset) => (
                  <PresetChip
                    key={preset.label}
                    theme={theme}
                    label={preset.label}
                    active={
                      draft.quietHoursStart.trim() === preset.start &&
                      draft.quietHoursEnd.trim() === preset.end
                    }
                    onPress={() =>
                      patchDraft({ quietHoursStart: preset.start, quietHoursEnd: preset.end })
                    }
                  />
                ))}
              </View>
            </View>

            <View style={{ flexDirection: compact ? "column" : "row", gap: 10 }}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  开始时间（24 小时制 HH:mm）
                </Text>
                <CompactInput
                  theme={theme}
                  value={draft.quietHoursStart}
                  onChangeText={(value) => patchDraft({ quietHoursStart: value })}
                  placeholder="22:00"
                  width="full"
                />
              </View>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  结束时间（支持跨午夜）
                </Text>
                <CompactInput
                  theme={theme}
                  value={draft.quietHoursEnd}
                  onChangeText={(value) => patchDraft({ quietHoursEnd: value })}
                  placeholder="09:00"
                  width="full"
                />
              </View>
            </View>

            <FeatureToggleCard
              theme={theme}
              icon="PauseCircle"
              title="免打扰期间同时暂停定向跟进"
              description="开启后跟进检查也一并暂停，免打扰结束自动恢复"
              statusColor={theme.colors.statusWarning}
              value={draft.quietHoursPauseFollowup}
              onValueChange={(value) => patchDraft({ quietHoursPauseFollowup: value })}
            />
          </FeatureToggleCard>
        </View>
      ) : null}

      {/* ==================== TAB 3: AI 梳理与分诊 ==================== */}
      {activeTab === "triage" ? (
        <View style={{ gap: 14 }}>
          <SettingsSection
            title="默认待办梳理模板与模型"
            info="用于把收件箱消息整理成待办摘要的默认方案；点「AI 梳理待办」时仍可临时换当天的模型。"
          >
            <SettingsCard>
              <SettingsSelect
                label="默认智能体模板"
                hint="选中后自动使用模板自带的提供方、模型与提示词"
                value={draft.triageProfileId}
                options={[
                  { label: "不指定模板（按下方提供方与模型）", value: "" },
                  ...(triageOptions?.profiles ?? []).map((profile) => ({
                    label: `${profile.name}（${profile.provider}${profile.model ? ` / ${profile.model}` : ""}）`,
                    value: profile.id,
                  })),
                ]}
                onValueChange={(value) => patchDraft({ triageProfileId: value })}
              />
              <SettingsSelect
                label="默认提供方"
                hint={triageOptions === null ? "正在读取本机提供方..." : "未选模板时使用此提供方"}
                value={draft.triageProvider}
                options={[
                  { label: "不指定提供方", value: "" },
                  ...(triageOptions?.providers ?? []).map((provider) => ({
                    label: provider.label || provider.provider,
                    value: provider.provider,
                  })),
                ]}
                onValueChange={(value) => patchDraft({ triageProvider: value, triageModel: "" })}
              />
              <SettingsSelect
                label="默认模型"
                hint={
                  draft.triageProvider
                    ? "推荐选择高性价比或额度充足的模型"
                    : "请先选择提供方，再挑选模型"
                }
                value={draft.triageModel}
                options={[
                  { label: draft.triageProvider ? "使用提供方默认模型" : "请先选择提供方", value: "" },
                  ...((triageOptions?.providers ?? []).find(
                    (provider) => provider.provider === draft.triageProvider,
                  )?.models ?? []).map((model) => ({
                    label: model.label || model.id,
                    value: model.id,
                  })),
                ]}
                onValueChange={(value) => patchDraft({ triageModel: value })}
              />

              <SettingsAction
                label="默认梳理工作区"
                hint={
                  draft.inboxAutoTriageWorkspaceId
                    ? `已指定工作区 (${shortId(draft.inboxAutoTriageWorkspaceId)})`
                    : "默认自动选用首个可用工作区，不影响正式派发"
                }
                actionLabel={draft.inboxAutoTriageWorkspaceId ? "更换工作区" : "选择工作区"}
                onPress={() => setTriageTargetPicker("workspace")}
              />
              {draft.inboxAutoTriageWorkspaceId ? (
                <SettingsRow label="已选工作区名称">
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                    <ResolvedWorkspaceLabel workspaceId={draft.inboxAutoTriageWorkspaceId} />
                  </Text>
                </SettingsRow>
              ) : null}

              {triageOptions?.warnings.length ? (
                <SettingsRow label="读取提示" hint={triageOptions.warnings.join("；")} />
              ) : null}

              <SettingsAction
                label="高级：手动填写模板或模型 ID"
                hint={showAdvancedTriage ? "如需指定未出现在列表中的 ID 可在此输入" : "一般通过上方下拉选择即可"}
                actionLabel={showAdvancedTriage ? "收起" : "展开"}
                onPress={() => setShowAdvancedTriage((prev) => !prev)}
              />

              {showAdvancedTriage ? (
                <View style={{ padding: 12, gap: 10, backgroundColor: theme.colors.surface2 }}>
                  <View style={{ gap: 4 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                      模板 ID（高级）
                    </Text>
                    <CompactInput
                      theme={theme}
                      value={draft.triageProfileId}
                      onChangeText={(value) => patchDraft({ triageProfileId: value })}
                      placeholder="留空使用上方选择"
                      width="full"
                    />
                  </View>
                  <View style={{ gap: 4 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                      提供方 ID（高级）
                    </Text>
                    <CompactInput
                      theme={theme}
                      value={draft.triageProvider}
                      onChangeText={(value) => patchDraft({ triageProvider: value })}
                      placeholder="留空使用上方选择"
                      width="full"
                    />
                  </View>
                  <View style={{ gap: 4 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                      模型 ID（高级）
                    </Text>
                    <CompactInput
                      theme={theme}
                      value={draft.triageModel}
                      onChangeText={(value) => patchDraft({ triageModel: value })}
                      placeholder="留空使用默认模型"
                      width="full"
                    />
                  </View>
                </View>
              ) : null}

              <SettingsAction
                label="清空默认梳理方案"
                hint="恢复为 Paseo 默认配置"
                actionLabel="清空"
                onPress={() => {
                  patchDraft({
                    triageProfileId: "",
                    triageProvider: "",
                    triageModel: "",
                    inboxAutoTriageTargetAgentId: "",
                    inboxAutoTriageWorkspaceId: "",
                  });
                  toast.show("已清空默认梳理方案（记得点击保存）", { variant: "info" });
                }}
              />
            </SettingsCard>
          </SettingsSection>

          {/* 开启自动分诊独立卡片 */}
          <FeatureToggleCard
            theme={theme}
            icon="Sparkles"
            title="开启自动分诊"
            description="收到新的高优私聊时，自动按上方梳理方案整理成待办摘要"
            value={draft.inboxAutoTriageEnabled}
            onValueChange={(value) => patchDraft({ inboxAutoTriageEnabled: value })}
          >
            <View style={{ gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                    固定唤醒的梳理会话（可选）
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                    {draft.inboxAutoTriageTargetAgentId
                      ? "已固定指定会话，自动分诊将直接唤醒它"
                      : "留空时每次自动新建临时梳理会话"}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <PresetChip
                    theme={theme}
                    label={draft.inboxAutoTriageTargetAgentId ? "更换会话" : "选择会话"}
                    active={false}
                    onPress={() => setTriageTargetPicker("agent")}
                  />
                  {draft.inboxAutoTriageTargetAgentId ? (
                    <PresetChip
                      theme={theme}
                      label="清除"
                      active={false}
                      onPress={() => patchDraft({ inboxAutoTriageTargetAgentId: "" })}
                    />
                  ) : null}
                </View>
              </View>
              {draft.inboxAutoTriageTargetAgentId ? (
                <View
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface0,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                    <ResolvedAgentLabel agentId={draft.inboxAutoTriageTargetAgentId} />
                  </Text>
                </View>
              ) : null}
            </View>
          </FeatureToggleCard>
        </View>
      ) : null}

      {/* ==================== TAB 4: 群绑定与静默 ==================== */}
      {activeTab === "bindings" ? (
        <View style={{ gap: 14 }}>
          <SettingsSection
            title="群长期绑定"
            info="将特定飞书群固定绑定到某个 Paseo 会话。群内符合条件的消息在进收件箱的同时，自动唤醒绑定会话。"
          >
            <SettingsCard>
              {bindings.length === 0 ? (
                <SettingsRow label="还没有群绑定" hint="可在收件箱卡片上直接点「群绑定」，或点击下方新增" />
              ) : (
                bindings.map((binding) => (
                  <BindingRowItem
                    key={binding.id}
                    binding={binding}
                    theme={theme}
                    onToggle={() => toggleBinding(binding, !binding.enabled)}
                    onEdit={() => openBinding(binding)}
                  />
                ))
              )}
              <SettingsAction
                label="新增群绑定"
                hint="从近期见过的群聊中挑选，或填写群 ID"
                actionLabel="新增"
                onPress={() => openBinding(null)}
              />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection
            title="已静默对话"
            info="静默仅让收件箱跳过该对话的新消息，不会中断已建立的定向跟进。"
          >
            <SettingsCard>
              {muted.length === 0 ? (
                <SettingsRow label="没有静默中的对话" hint="在收件箱卡片上可以对某个对话静默 24 小时或永久静默" />
              ) : (
                muted.map((item) => (
                  <SettingsAction
                    key={item.chatId}
                    label={item.chatName || shortId(item.chatId)}
                    hint={
                      item.expiresAt === null
                        ? "永久静默"
                        : `静默至 ${formatClock(item.expiresAt)}`
                    }
                    actionLabel="取消静默"
                    onPress={() => {
                      void unmuteRpc({ chatId: item.chatId })
                        .then((result) => {
                          if (!result.ok) {
                            toast.error(result.message);
                            return;
                          }
                          setMuted((current) => current.filter((entry) => entry.chatId !== item.chatId));
                          toast.show(result.message, { variant: "success" });
                        })
                        .catch((error: unknown) => {
                          toast.error(error instanceof Error ? error.message : String(error));
                        });
                    }}
                  />
                ))
              )}
            </SettingsCard>
          </SettingsSection>
        </View>
      ) : null}

      {/* 选择默认分诊会话 / 工作区弹窗 */}
      <Modal
        title={triageTargetPicker === "agent" ? "选择自动分诊唤醒会话" : "选择默认梳理工作区"}
        open={triageTargetPicker !== null}
        onOpenChange={(open) => {
          if (!open) setTriageTargetPicker(null);
        }}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 8 }}>
            {triageTargetPicker === "agent" ? (
              binderAgents.length === 0 ? (
                <SettingsRow label="当前没有活跃会话" hint="请先在 Paseo 打开或创建一个会话" />
              ) : (
                binderAgents.slice(0, 40).map((agentRef) => (
                  <AgentChoice
                    key={agentRef.key}
                    agentRef={agentRef}
                    active={draft.inboxAutoTriageTargetAgentId === agentRef.id}
                    onPress={() => {
                      patchDraft({ inboxAutoTriageTargetAgentId: agentRef.id });
                      setTriageTargetPicker(null);
                    }}
                  />
                ))
              )
            ) : workspaces.length === 0 ? (
              <SettingsRow label="还没有工作区" hint="请先在 Paseo 里创建一个工作区" />
            ) : (
              workspaces.slice(0, 40).map((workspaceRef) => (
                <WorkspaceChoice
                  key={workspaceRef.key}
                  workspaceRef={workspaceRef}
                  active={draft.inboxAutoTriageWorkspaceId === workspaceRef.id}
                  onPress={() => {
                    patchDraft({ inboxAutoTriageWorkspaceId: workspaceRef.id });
                    setTriageTargetPicker(null);
                  }}
                />
              ))
            )}
          </View>
        </Modal.Content>
      </Modal>

      {/* 新增 / 编辑群绑定弹窗 */}
      <Modal
        title={bindingEditing ? "编辑群绑定" : "新增群绑定"}
        open={bindingOpen}
        onOpenChange={setBindingOpen}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              绑定后，群消息照常留痕在收件箱，并按下面的开关自动唤醒目标会话。回复模式仅控制提示词指引，插件永不代发消息。
            </Text>
            {groups.length > 0 ? (
              <View style={{ gap: 6 }}>
                {groups
                  .filter((group) => !bindings.some((binding) => binding.chatId === group.chatId))
                  .slice(0, 12)
                  .map((group) => (
                    <SettingsAction
                      key={group.chatId}
                      label={group.chatName}
                      actionLabel={bindingDraft.chatId === group.chatId ? "已选" : "选择"}
                      onPress={() =>
                        setBindingDraft((current) => ({
                          ...current,
                          chatId: group.chatId,
                          chatName: group.chatName,
                        }))
                      }
                    />
                  ))}
              </View>
            ) : null}
            <SettingsInput
              label="飞书群 ID"
              hint="可从上面近期群聊点选，或手动填写 oc_ 开头的群 ID"
              initialValue={bindingDraft.chatId}
              onChangeText={(value) =>
                setBindingDraft((current) => ({ ...current, chatId: value }))
              }
              placeholder="oc_..."
            />
            <SettingsInput
              label="群名称（可选）"
              hint="仅用于界面显示，留空将自动读取"
              initialValue={bindingDraft.chatName}
              onChangeText={(value) =>
                setBindingDraft((current) => ({ ...current, chatName: value }))
              }
              placeholder="例如：项目发布群"
            />
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              目标会话
            </Text>
            {binderAgents.length === 0 ? (
              <SettingsRow label="当前没有活跃会话" hint="先在 Paseo 里打开或创建一个会话" />
            ) : (
              binderAgents.slice(0, 30).map((agentRef) => (
                <AgentChoice
                  key={agentRef.key}
                  agentRef={agentRef}
                  active={bindingDraft.targetAgentId === agentRef.id}
                  onPress={() =>
                    setBindingDraft((current) => ({
                      ...current,
                      targetAgentId: agentRef.id,
                    }))
                  }
                />
              ))
            )}
            <SettingsSwitch
              label="启用这个绑定"
              value={bindingDraft.enabled}
              onValueChange={(value) =>
                setBindingDraft((current) => ({ ...current, enabled: value }))
              }
            />
            <SettingsSwitch
              label="群里 @我 时自动唤醒"
              value={bindingDraft.mention}
              onValueChange={(value) =>
                setBindingDraft((current) => ({ ...current, mention: value }))
              }
            />
            <SettingsSwitch
              label="未 @我 也进收件箱并唤醒"
              hint="开启后会额外定向拉取这个群的最新消息"
              value={bindingDraft.all}
              onValueChange={(value) =>
                setBindingDraft((current) => ({ ...current, all: value }))
              }
            />
            <SettingsSelect
              label="回复模式"
              value={bindingDraft.mode}
              options={[
                { label: "仅拟草稿，等用户确认", value: "draft_only" },
                { label: "允许会话评估后直接回复", value: "agent_can_reply" },
              ]}
              onValueChange={(value) =>
                setBindingDraft((current) => ({
                  ...current,
                  mode: value === "agent_can_reply" ? "agent_can_reply" : "draft_only",
                }))
              }
            />
            <SettingsAction
              label="保存绑定"
              actionLabel="保存"
              onPress={saveBinding}
            />
            {bindingEditing ? (
              <SettingsAction
                label="解除绑定"
                hint="群消息仍按普通收件箱规则收集，不再自动唤醒会话"
                actionLabel="解绑"
                onPress={() => {
                  const chatId = bindingDraft.chatId.trim();
                  if (!chatId) return;
                  void removeBindingRpc({ chatId })
                    .then((result) => {
                      if (!result.ok) {
                        toast.error(result.message);
                        return;
                      }
                      applyState(result.state);
                      setBindingOpen(false);
                      toast.show(result.message, { variant: "success" });
                    })
                    .catch((error: unknown) => {
                      toast.error(error instanceof Error ? error.message : String(error));
                    });
                }}
              />
            ) : null}
          </View>
        </Modal.Content>
      </Modal>

      {/* 底部保存区 */}
      <View
        style={{
          borderRadius: 12,
          borderWidth: 1,
          borderColor: dirty ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface2,
          padding: 4,
        }}
      >
        <SettingsAction
          label={dirty ? "保存全部设置（有未保存修改）" : "保存全部设置"}
          hint={
            saveError ??
            (dirty ? "跨标签页改动均已保留，点击保存后立即生效" : "当前配置已全部保存")
          }
          actionLabel={saving ? "保存中" : "保存"}
          disabled={saving}
          onPress={() => void save()}
        />
      </View>
    </View>
  );
}

export function FeishuSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(feishuSettings);

  if (settings.status === "loading") {
    return (
      <SettingsSection title="飞书跟进与收件箱">
        <SettingsCard>
          <SettingsRow label="正在读取配置" />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="飞书跟进与收件箱">
        <SettingsCard>
          <SettingsRow label="配置不可用" hint={settings.error} />
          <SettingsAction
            label="重新读取"
            actionLabel="重试"
            onPress={() => {
              void settings.reload();
            }}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      title="飞书跟进与收件箱"
      info="通过官方 lark-cli 只读跟踪飞书/Lark 消息，所有状态均保存在本机。"
    >
      <Form
        key={settings.revision}
        values={settings.values}
        saving={settings.saving}
        saveError={settings.saveError}
        theme={theme}
        compact={layout.compact}
        onSave={(next) => settings.save(next, settings.revision)}
      />
    </SettingsSection>
  );
}

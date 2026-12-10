import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAgent,
  useAgents,
  useRpc,
  useSettings,
  useWorkspace,
  useWorkspaces,
} from "@getpaseo/plugin/client";
import type { AgentRef, WorkspaceRef } from "@getpaseo/plugin/client";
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
  useToast,
} from "@getpaseo/plugin/client/ui";
import type { SettingsInputHandle } from "@getpaseo/plugin/client/ui";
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
type TriageTargetPicker = "agent" | "workspace" | null;
interface TriageDraft {
  profileId: string;
  provider: string;
  model: string;
  targetAgentId: string;
  workspaceId: string;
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

function TriageAgentAction({
  agentId,
  theme,
  onPick,
  onClear,
}: {
  agentId: string;
  theme: PluginTheme;
  onPick(): void;
  onClear(): void;
}) {
  return (
    <View>
      <SettingsAction
        label="指定待办梳理会话（可选）"
        hint={
          agentId
            ? `已指定会话 (${shortId(agentId)})，自动分诊将直接唤醒该会话`
            : "留空时自动用下方选择的模板或模型新建梳理会话"
        }
        actionLabel={agentId ? "更换会话" : "选择会话"}
        onPress={onPick}
      />
      {agentId ? (
        <SettingsRow label="已选会话名称" hint="自动分诊默认唤醒此会话">
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            <ResolvedAgentLabel agentId={agentId} />
          </Text>
        </SettingsRow>
      ) : null}
      {agentId ? (
        <SettingsAction
          label="清除指定会话"
          hint="改回每次用下面的模板或模型新建临时梳理会话"
          actionLabel="清除"
          onPress={onClear}
        />
      ) : null}
    </View>
  );
}

function ResolvedWorkspaceLabel({ workspaceId }: { workspaceId: string }) {
  const workspace = useWorkspace(workspaceId);
  const title = workspace?.title?.trim() || workspace?.name || `已保存工作区 (${shortId(workspaceId)})`;
  return <Text>{title}</Text>;
}

function TriageWorkspaceAction({
  workspaceId,
  theme,
  onPick,
  onClear,
}: {
  workspaceId: string;
  theme: PluginTheme;
  onPick(): void;
  onClear(): void;
}) {
  return (
    <View>
      <SettingsAction
        label="新建梳理会话所在工作区"
        hint={
          workspaceId
            ? `已指定工作区 (${shortId(workspaceId)})`
            : "默认自动选用首个可用工作区，不影响正式派发"
        }
        actionLabel={workspaceId ? "更换工作区" : "选择工作区"}
        onPress={onPick}
      />
      {workspaceId ? (
        <SettingsRow label="已选工作区名称" hint="新建梳理会话将创建在此工作区">
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            <ResolvedWorkspaceLabel workspaceId={workspaceId} />
          </Text>
        </SettingsRow>
      ) : null}
      {workspaceId ? (
        <SettingsAction
          label="恢复自动选择工作区"
          actionLabel="恢复默认"
          onPress={onClear}
        />
      ) : null}
    </View>
  );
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

function parseNumber(raw: string, fallback: number, min: number, max: number): number {
  const value = Number.parseInt(raw.trim(), 10);
  return clampInteger(value, min, max, fallback);
}

function Form({
  values,
  saving,
  saveError,
  onSave,
  theme,
}: {
  values: FeishuSettingsValues;
  theme: PluginTheme;
  saving: boolean;
  saveError: string | null;
  onSave(next: FeishuSettingsValues): SettingsSaveResult;
}) {
  const toast = useToast();
  const testRpc = useRpc(testConnection);
  const [flags, setFlags] = useState(values);
  const [dirty, setDirty] = useState(false);
  const [testing, setTesting] = useState(false);
  const [showAdvancedTriage, setShowAdvancedTriage] = useState(false);
  const [triageTargetPicker, setTriageTargetPicker] = useState<TriageTargetPicker>(null);
  const [connection, setConnection] = useState<{
    ok: boolean;
    message: string;
    userName: string;
    openId: string;
  } | null>(null);

  const refs = {
    larkCliPath: useRef<SettingsInputHandle | null>(null),
    larkProfile: useRef<SettingsInputHandle | null>(null),
    followupPollIntervalSeconds: useRef<SettingsInputHandle | null>(null),
    followupTimeoutHours: useRef<SettingsInputHandle | null>(null),
    followupIdleCloseHours: useRef<SettingsInputHandle | null>(null),
    followupMaxReplies: useRef<SettingsInputHandle | null>(null),
    inboxPollIntervalSeconds: useRef<SettingsInputHandle | null>(null),
    inboxRetentionDays: useRef<SettingsInputHandle | null>(null),
    inboxGroupAllowlist: useRef<SettingsInputHandle | null>(null),
    catchupMaxHours: useRef<SettingsInputHandle | null>(null),
    quietHoursStart: useRef<SettingsInputHandle | null>(null),
    quietHoursEnd: useRef<SettingsInputHandle | null>(null),
    triageProfileId: useRef<SettingsInputHandle | null>(null),
    triageProvider: useRef<SettingsInputHandle | null>(null),
    triageModel: useRef<SettingsInputHandle | null>(null),
  };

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
    const draft = bindingDraft;
    if (!draft.chatId.trim() || !draft.targetAgentId.trim()) {
      toast.error("请选择或填写飞书群和目标会话");
      return;
    }
    void upsertBindingRpc({
      chatId: draft.chatId.trim(),
      chatName: draft.chatName.trim(),
      targetAgentId: draft.targetAgentId,
      enabled: draft.enabled,
      triggerOnMention: draft.mention,
      triggerOnAllMessages: draft.all,
      replyMode: draft.mode,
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

  const [triage, setTriage] = useState<TriageDraft>({
    profileId: values.triageProfileId,
    provider: values.triageProvider,
    model: values.triageModel,
    targetAgentId: values.inboxAutoTriageTargetAgentId,
    workspaceId: values.inboxAutoTriageWorkspaceId,
  });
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

  const markDirty = () => {
    setDirty(true);
  };

  const updateFlag = <K extends keyof FeishuSettingsValues>(key: K, value: FeishuSettingsValues[K]) => {
    setFlags((current) => ({ ...current, [key]: value }));
    markDirty();
  };

  const pickTriage = (patch: Partial<TriageDraft>) => {
    setTriage((current) => ({ ...current, ...patch }));
    if (patch.profileId !== undefined) refs.triageProfileId.current?.replaceText(patch.profileId);
    if (patch.provider !== undefined) refs.triageProvider.current?.replaceText(patch.provider);
    if (patch.model !== undefined) refs.triageModel.current?.replaceText(patch.model);
    markDirty();
  };

  const textOf = (handle: SettingsInputHandle | null, fallback: string): string => {
    const raw = handle?.getText();
    if (raw === undefined || raw === null) return fallback;
    return raw.trim();
  };

  const save = async () => {
    const start = textOf(refs.quietHoursStart.current, values.quietHoursStart);
    const end = textOf(refs.quietHoursEnd.current, values.quietHoursEnd);
    if (!CLOCK.test(start) || !CLOCK.test(end)) {
      toast.error("免打扰时间需采用 24 小时制 HH:mm，例如 22:00 和 09:00");
      return;
    }

    const next: FeishuSettingsValues = {
      larkCliPath:
        textOf(refs.larkCliPath.current, values.larkCliPath) || DEFAULT_SETTINGS.larkCliPath,
      larkProfile: textOf(refs.larkProfile.current, values.larkProfile),
      followupEnabled: flags.followupEnabled,
      followupPollIntervalSeconds: parseNumber(
        textOf(
          refs.followupPollIntervalSeconds.current,
          String(values.followupPollIntervalSeconds),
        ),
        values.followupPollIntervalSeconds,
        LIMITS.followupPollIntervalSeconds.min,
        LIMITS.followupPollIntervalSeconds.max,
      ),
      followupIdleCloseEnabled: flags.followupIdleCloseEnabled,
      followupIdleCloseHours: parseNumber(
        textOf(refs.followupIdleCloseHours.current, String(values.followupIdleCloseHours)),
        values.followupIdleCloseHours,
        LIMITS.followupIdleCloseHours.min,
        LIMITS.followupIdleCloseHours.max,
      ),
      followupMaxRepliesEnabled: flags.followupMaxRepliesEnabled,
      followupMaxReplies: parseNumber(
        textOf(refs.followupMaxReplies.current, String(values.followupMaxReplies)),
        values.followupMaxReplies,
        LIMITS.followupMaxReplies.min,
        LIMITS.followupMaxReplies.max,
      ),
      followupTimeoutEnabled: flags.followupTimeoutEnabled,
      followupTimeoutHours: parseNumber(
        textOf(refs.followupTimeoutHours.current, String(values.followupTimeoutHours)),
        values.followupTimeoutHours,
        LIMITS.followupTimeoutHours.min,
        LIMITS.followupTimeoutHours.max,
      ),
      inboxEnabled: flags.inboxEnabled,
      inboxPollIntervalSeconds: parseNumber(
        textOf(refs.inboxPollIntervalSeconds.current, String(values.inboxPollIntervalSeconds)),
        values.inboxPollIntervalSeconds,
        LIMITS.inboxPollIntervalSeconds.min,
        LIMITS.inboxPollIntervalSeconds.max,
      ),
      inboxIncludeP2p: flags.inboxIncludeP2p,
      inboxIncludeMentions: flags.inboxIncludeMentions,
      inboxIncludeGroupMessages: flags.inboxIncludeGroupMessages,
      inboxGroupAllowlist: textOf(refs.inboxGroupAllowlist.current, values.inboxGroupAllowlist),
      inboxFilterBots: flags.inboxFilterBots,
      inboxRetentionDays: parseNumber(
        textOf(refs.inboxRetentionDays.current, String(values.inboxRetentionDays)),
        values.inboxRetentionDays,
        LIMITS.inboxRetentionDays.min,
        LIMITS.inboxRetentionDays.max,
      ),
      inboxAutoTriageEnabled: flags.inboxAutoTriageEnabled,
      inboxAutoTriageTargetAgentId: triage.targetAgentId.trim(),
      inboxAutoTriageWorkspaceId: triage.workspaceId.trim(),
      catchupOnStartupEnabled: flags.catchupOnStartupEnabled,
      catchupMaxHours: parseNumber(
        textOf(refs.catchupMaxHours.current, String(values.catchupMaxHours)),
        values.catchupMaxHours,
        LIMITS.catchupMaxHours.min,
        LIMITS.catchupMaxHours.max,
      ),
      catchupIncludeP2p: flags.catchupIncludeP2p,
      catchupIncludeMentions: flags.catchupIncludeMentions,
      catchupIncludeGroupMessages: flags.catchupIncludeGroupMessages,
      quietHoursEnabled: flags.quietHoursEnabled,
      quietHoursStart: start,
      quietHoursEnd: end,
      quietHoursPauseFollowup: flags.quietHoursPauseFollowup,
      triageProfileId: textOf(refs.triageProfileId.current, triage.profileId),
      triageProvider: textOf(refs.triageProvider.current, triage.provider),
      triageModel: textOf(refs.triageModel.current, triage.model),
    };

    const saved = await onSave(next);
    if (saved) {
      setDirty(false);
      toast.show("设置已保存并立即生效", { variant: "success" });
    } else {
      toast.error(saveError ?? "保存失败");
    }
  };

  const runTest = async () => {
    setTesting(true);
    try {
      const result = await testRpc({
        larkCliPath: textOf(refs.larkCliPath.current, values.larkCliPath),
        larkProfile: textOf(refs.larkProfile.current, values.larkProfile),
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

  return (
    <View style={{ gap: 16 }}>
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
              当前有未保存的修改，点击保存后才会生效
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

      <SettingsSection
        title="飞书连接"
        info="插件只通过官方 lark-cli 的只读命令读取消息，永不代发消息。首次使用请先完成用户态登录，并测试连接。"
      >
        <SettingsCard>
          <SettingsInput
            ref={refs.larkCliPath}
            label="lark-cli 命令路径"
            hint="默认 lark-cli，一般保持默认即可"
            initialValue={values.larkCliPath}
            onChangeText={markDirty}
            placeholder="lark-cli"
          />
          <SettingsInput
            ref={refs.larkProfile}
            label="飞书登录配置名（可选）"
            hint="留空则使用本机默认飞书身份；仅多账号环境才需填写"
            initialValue={values.larkProfile}
            onChangeText={markDirty}
            placeholder="留空使用默认身份"
          />
          <SettingsAction
            label="连接状态测试"
            hint={
              connection
                ? connection.ok
                  ? `已连接：${connection.userName || "飞书用户"}`
                  : connection.message
                : "点击测试验证当前本机登录状态是否正常"
            }
            actionLabel={testing ? "测试中" : "测试连接"}
            disabled={testing || saving}
            onPress={() => void runTest()}
          />
          {connection ? (
            <SettingsRow
              label={connection.ok ? "连接正常" : "连接异常"}
              hint={connection.message}
              error={connection.ok ? null : "请先在终端运行 lark-cli 以用户身份完成登录"}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="定向跟进"
        info="在会话外发飞书消息后持续追踪对方回复，一有回复立即唤醒原会话。没有进行中的跟进时零请求。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用定向跟进"
            hint="关闭后暂停所有跟进检查，不再唤醒会话"
            value={flags.followupEnabled}
            onValueChange={(value) => updateFlag("followupEnabled", value)}
          />
          <SettingsInput
            ref={refs.followupPollIntervalSeconds}
            label="检查间隔（秒）"
            hint={`${LIMITS.followupPollIntervalSeconds.min} ~ ${LIMITS.followupPollIntervalSeconds.max} 秒，默认 ${DEFAULT_SETTINGS.followupPollIntervalSeconds}`}
            initialValue={String(values.followupPollIntervalSeconds)}
            onChangeText={markDirty}
          />
          <SettingsSwitch
            label="超时未回复提醒"
            hint="超过设定小时数仍无人回复时，提醒原会话一次"
            value={flags.followupTimeoutEnabled}
            onValueChange={(value) => updateFlag("followupTimeoutEnabled", value)}
          />
          <SettingsInput
            ref={refs.followupTimeoutHours}
            label="超时提醒阈值（小时）"
            hint={`${LIMITS.followupTimeoutHours.min} ~ ${LIMITS.followupTimeoutHours.max} 小时，默认 ${DEFAULT_SETTINGS.followupTimeoutHours}`}
            initialValue={String(values.followupTimeoutHours)}
            onChangeText={markDirty}
          />
          <SettingsSwitch
            label="回复后静默自动结单"
            hint="收到回复后若长时间无后续消息，自动提醒并结束本次跟进"
            value={flags.followupIdleCloseEnabled}
            onValueChange={(value) => updateFlag("followupIdleCloseEnabled", value)}
          />
          <SettingsInput
            ref={refs.followupIdleCloseHours}
            label="静默多久自动结单（小时）"
            hint={`${LIMITS.followupIdleCloseHours.min} ~ ${LIMITS.followupIdleCloseHours.max} 小时，默认 ${DEFAULT_SETTINGS.followupIdleCloseHours}`}
            initialValue={String(values.followupIdleCloseHours)}
            onChangeText={markDirty}
          />
          <SettingsSwitch
            label="单条跟进最大唤醒次数限制"
            hint="防止群聊反复刷屏导致无限唤醒，达到上限后自动结单"
            value={flags.followupMaxRepliesEnabled}
            onValueChange={(value) => updateFlag("followupMaxRepliesEnabled", value)}
          />
          <SettingsInput
            ref={refs.followupMaxReplies}
            label="最多唤醒次数"
            hint={`${LIMITS.followupMaxReplies.min} ~ ${LIMITS.followupMaxReplies.max} 次，默认 ${DEFAULT_SETTINGS.followupMaxReplies}`}
            initialValue={String(values.followupMaxReplies)}
            onChangeText={markDirty}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="常驻收件箱"
        info="聚合私聊和群里 @我 的消息到 Paseo 侧边栏，全部数据仅保存在本机并按保留天数自动清理。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用常驻收件箱"
            value={flags.inboxEnabled}
            onValueChange={(value) => updateFlag("inboxEnabled", value)}
          />
          <SettingsInput
            ref={refs.inboxPollIntervalSeconds}
            label="拉取间隔（秒）"
            hint={`${LIMITS.inboxPollIntervalSeconds.min} ~ ${LIMITS.inboxPollIntervalSeconds.max} 秒，默认 ${DEFAULT_SETTINGS.inboxPollIntervalSeconds}`}
            initialValue={String(values.inboxPollIntervalSeconds)}
            onChangeText={markDirty}
          />
          <SettingsSwitch
            label="收集私聊消息"
            value={flags.inboxIncludeP2p}
            onValueChange={(value) => updateFlag("inboxIncludeP2p", value)}
          />
          <SettingsSwitch
            label="收集群里 @我 的消息"
            value={flags.inboxIncludeMentions}
            onValueChange={(value) => updateFlag("inboxIncludeMentions", value)}
          />
          <SettingsSwitch
            label="收集群里未 @我 的普通消息"
            hint="仅作为低优先级记录展示，不计入侧边栏红点，也不会触发自动分诊"
            value={flags.inboxIncludeGroupMessages}
            onValueChange={(value) => updateFlag("inboxIncludeGroupMessages", value)}
          />
          <SettingsInput
            ref={refs.inboxGroupAllowlist}
            label="群消息白名单（可选）"
            hint="用逗号或换行分隔群名关键词；留空表示收集全部群"
            initialValue={values.inboxGroupAllowlist}
            onChangeText={markDirty}
            placeholder="留空收集全部群"
          />
          <SettingsSwitch
            label="自动过滤机器人与系统通知"
            hint="忽略机器人或应用账号发送的消息，减少噪音"
            value={flags.inboxFilterBots}
            onValueChange={(value) => updateFlag("inboxFilterBots", value)}
          />
          <SettingsInput
            ref={refs.inboxRetentionDays}
            label="消息保留天数"
            hint={`${LIMITS.inboxRetentionDays.min} ~ ${LIMITS.inboxRetentionDays.max} 天，默认 ${DEFAULT_SETTINGS.inboxRetentionDays}`}
            initialValue={String(values.inboxRetentionDays)}
            onChangeText={markDirty}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="离线回捞"
        info="关闭 Paseo 或电脑休眠后重新打开时，按此规则补拉离线期间错过的飞书消息。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启动时自动补拉离线消息"
            hint="关闭后启动时直接从当前时刻开始，不补拉历史消息"
            value={flags.catchupOnStartupEnabled}
            onValueChange={(value) => updateFlag("catchupOnStartupEnabled", value)}
          />
          <SettingsInput
            ref={refs.catchupMaxHours}
            label="最长补拉回溯时长（小时）"
            hint={`${LIMITS.catchupMaxHours.min} ~ ${LIMITS.catchupMaxHours.max} 小时，默认 ${DEFAULT_SETTINGS.catchupMaxHours}`}
            initialValue={String(values.catchupMaxHours)}
            onChangeText={markDirty}
          />
          <SettingsSwitch
            label="补拉私聊消息"
            value={flags.catchupIncludeP2p}
            onValueChange={(value) => updateFlag("catchupIncludeP2p", value)}
          />
          <SettingsSwitch
            label="补拉群里 @我 的消息"
            value={flags.catchupIncludeMentions}
            onValueChange={(value) => updateFlag("catchupIncludeMentions", value)}
          />
          <SettingsSwitch
            label="补拉群里未 @我 的普通消息"
            hint="低优先级展示，不计入侧边栏红点"
            value={flags.catchupIncludeGroupMessages}
            onValueChange={(value) => updateFlag("catchupIncludeGroupMessages", value)}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="AI 待办梳理与自动分诊"
        info="将收件箱消息整理成待办摘要的默认方案。在收件箱点「AI 梳理待办」时，仍可随时临时切换当天想用的模型，完全不影响把消息派给哪个项目会话。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="开启自动分诊"
            hint="收到新的高优私聊时自动交由下方设置的梳理方案整理成待办"
            value={flags.inboxAutoTriageEnabled}
            onValueChange={(value) => updateFlag("inboxAutoTriageEnabled", value)}
          />
          <SettingsSelect
            label="默认智能体模板"
            hint="选中后自动使用该模板预设的提供方、模型与提示词"
            value={triage.profileId}
            options={[
              { label: "不指定模板（按下方提供方与模型）", value: "" },
              ...(triageOptions?.profiles ?? []).map((profile) => ({
                label: `${profile.name}（${profile.provider}${profile.model ? ` / ${profile.model}` : ""}）`,
                value: profile.id,
              })),
            ]}
            onValueChange={(value) => pickTriage({ profileId: value })}
          />
          <SettingsSelect
            label="默认提供方"
            hint={triageOptions === null ? "正在读取本机提供方..." : "未选模板时使用此提供方"}
            value={triage.provider}
            options={[
              { label: "不指定提供方", value: "" },
              ...(triageOptions?.providers ?? []).map((provider) => ({
                label: provider.label || provider.provider,
                value: provider.provider,
              })),
            ]}
            onValueChange={(value) => pickTriage({ provider: value, model: "" })}
          />
          <SettingsSelect
            label="默认模型"
            hint={
              triage.provider
                ? "推荐选择高性价比或额度充足的模型专职梳理"
                : "请先选择提供方，再挑选模型"
            }
            value={triage.model}
            options={[
              { label: triage.provider ? "使用提供方默认模型" : "请先选择提供方", value: "" },
              ...((triageOptions?.providers ?? []).find(
                (provider) => provider.provider === triage.provider,
              )?.models ?? []).map((model) => ({
                label: model.label || model.id,
                value: model.id,
              })),
            ]}
            onValueChange={(value) => pickTriage({ model: value })}
          />

          <TriageAgentAction
            agentId={triage.targetAgentId}
            theme={theme}
            onPick={() => setTriageTargetPicker("agent")}
            onClear={() => pickTriage({ targetAgentId: "" })}
          />
          <TriageWorkspaceAction
            workspaceId={triage.workspaceId}
            theme={theme}
            onPick={() => setTriageTargetPicker("workspace")}
            onClear={() => pickTriage({ workspaceId: "" })}
          />

          {triageOptions?.warnings.length ? (
            <SettingsRow label="读取提示" hint={triageOptions.warnings.join("；")} />
          ) : null}

          <SettingsAction
            label="高级：手动填写模板或模型 ID"
            hint={showAdvancedTriage ? "如需强行指定未出现在列表里的模型 ID 可在此填写" : "一般通过上方下拉选择即可"}
            actionLabel={showAdvancedTriage ? "收起" : "展开"}
            onPress={() => setShowAdvancedTriage((prev) => !prev)}
          />

          {showAdvancedTriage ? (
            <>
              <SettingsInput
                ref={refs.triageProfileId}
                label="模板 ID（高级）"
                hint="手动填写会覆盖上方模板下拉选择"
                initialValue={triage.profileId}
                onChangeText={(value) => {
                  setTriage((current) => ({ ...current, profileId: value }));
                  markDirty();
                }}
                placeholder="留空使用上方选择"
              />
              <SettingsInput
                ref={refs.triageProvider}
                label="提供方 ID（高级）"
                hint="手动填写会覆盖上方提供方选择"
                initialValue={triage.provider}
                onChangeText={(value) => {
                  setTriage((current) => ({ ...current, provider: value }));
                  markDirty();
                }}
                placeholder="留空使用上方选择"
              />
              <SettingsInput
                ref={refs.triageModel}
                label="模型 ID（高级）"
                hint="手动填写会覆盖上方模型选择"
                initialValue={triage.model}
                onChangeText={(value) => {
                  setTriage((current) => ({ ...current, model: value }));
                  markDirty();
                }}
                placeholder="留空使用默认模型"
              />
            </>
          ) : null}

          <SettingsAction
            label="清空默认梳理方案"
            hint="恢复为使用 Paseo 默认配置，不影响已派发的消息"
            actionLabel="清空"
            onPress={() => {
              pickTriage({
                profileId: "",
                provider: "",
                model: "",
                targetAgentId: "",
                workspaceId: "",
              });
              toast.show("已清空默认梳理配置（请记得点击保存）", { variant: "info" });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="群长期绑定"
        info="将特定飞书群长期绑定到某个 Paseo 会话。群内符合条件的消息在进收件箱的同时，会自动唤醒绑定会话。"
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

      <SettingsSection title="免打扰时段" info="在设定时间段内暂停收件箱拉取，也可以同时暂停跟进检查。">
        <SettingsCard>
          <SettingsSwitch
            label="启用免打扰"
            value={flags.quietHoursEnabled}
            onValueChange={(value) => updateFlag("quietHoursEnabled", value)}
          />
          <SettingsInput
            ref={refs.quietHoursStart}
            label="开始时间"
            hint="24 小时制 HH:mm，例如 22:00"
            initialValue={values.quietHoursStart}
            onChangeText={markDirty}
          />
          <SettingsInput
            ref={refs.quietHoursEnd}
            label="结束时间"
            hint="支持跨午夜，例如 22:00 到 09:00"
            initialValue={values.quietHoursEnd}
            onChangeText={markDirty}
          />
          <SettingsSwitch
            label="免打扰期间同时暂停定向跟进"
            hint="开启后跟进检查也一并暂停，恢复时段后自动继续"
            value={flags.quietHoursPauseFollowup}
            onValueChange={(value) => updateFlag("quietHoursPauseFollowup", value)}
          />
        </SettingsCard>
      </SettingsSection>

      <Modal
        title={triageTargetPicker === "agent" ? "选择默认梳理会话" : "选择新建梳理会话的工作区"}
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
                    active={triage.targetAgentId === agentRef.id}
                    onPress={() => {
                      pickTriage({ targetAgentId: agentRef.id });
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
                  active={triage.workspaceId === workspaceRef.id}
                  onPress={() => {
                    pickTriage({ workspaceId: workspaceRef.id });
                    setTriageTargetPicker(null);
                  }}
                />
              ))
            )}
          </View>
        </Modal.Content>
      </Modal>

      <Modal
        title={bindingEditing ? "编辑群绑定" : "新增群绑定"}
        open={bindingOpen}
        onOpenChange={setBindingOpen}
      >
        <Modal.Content scrollable>
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              绑定后，群消息照常留痕在收件箱，并按下面的开关自动唤醒目标会话。回复模式仅控制会话提示词指引，插件永不代发消息。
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
            (dirty ? "检测到改动，点击右侧保存后立即生效" : "当前配置已全部保存")
          }
          actionLabel={saving ? "保存中" : "保存"}
          disabled={saving}
          onPress={() => void save()}
        />
      </View>
    </View>
  );
}

export function FeishuSettingsScreen({ theme }: { theme: PluginTheme }) {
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
        onSave={(next) => settings.save(next, settings.revision)}
      />
    </SettingsSection>
  );
}

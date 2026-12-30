import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useSettings, useWorkspaces } from "@getpaseo/plugin/client";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import {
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
import {
  getState,
  listTriageOptions,
  removeGroupBinding,
  testConnection,
  unmuteChat,
  upsertGroupBinding,
} from "../shared/contracts.ts";
import type {
  PublicApiMetrics,
  PublicBotEvents,
  PublicGroupBinding,
  PublicState,
  TriageOptions,
} from "../shared/contracts.ts";
import { formatClock, shortId } from "./format.ts";
import {
  SubagentToggle,
  TargetSearchField,
  useAgentTargets,
  useTargetSearch,
} from "./agent-targets.tsx";
import { DEFAULT_SETTINGS, LIMITS, clampInteger, feishuSettings } from "../shared/settings.ts";
import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { SettingsSaveResult } from "../shared/types.ts";
import {
  AgentTargetChoice,
  BindingRowItem,
  Hairline,
  LabeledInput,
  MessageTypeTiles,
  PresetChip,
  PresetNumberRow,
  ResolvedAgentLabel,
  ResolvedWorkspaceLabel,
  SurfaceCard,
  WorkspaceChoice,
} from "./settings-parts.tsx";

const CLOCK = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
type SettingsTab = "connection" | "inbox" | "triage" | "bindings";
type TriageTargetPicker = "agent" | "workspace" | null;
type SaveState = "idle" | "saving" | "saved" | "error";

/** A spawn failure is a path problem; only `auth` needs the login command. */
function connectionErrorHint(kind: PublicState["connection"]["kind"], profile: string): string | null {
  if (kind === "auth") {
    return `请以用户身份登录：lark-cli ${profile.trim() ? `--profile ${profile.trim()} ` : ""}auth login`;
  }
  if (kind === "spawn") {
    return "请填写 lark-cli 的安装位置（Windows 通常是 %APPDATA%\\npm\\lark-cli.cmd，macOS/Linux 可用 which lark-cli 查到绝对路径）";
  }
  return null;
}

interface FormDraft {
  larkCliPath: string;
  larkProfile: string;
  followupEnabled: boolean;
  autoFollowAfterSend: boolean;
  autoFollowGroupChat: boolean;
  followupFilterBots: boolean;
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
  ignoredSenderIds: string;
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

const toDraft = (v: FeishuSettingsValues): FormDraft => ({
  larkCliPath: v.larkCliPath,
  larkProfile: v.larkProfile,
  followupEnabled: v.followupEnabled,
  autoFollowAfterSend: v.autoFollowAfterSend,
  autoFollowGroupChat: v.autoFollowGroupChat,
  followupFilterBots: v.followupFilterBots,
  followupPollIntervalSeconds: String(v.followupPollIntervalSeconds),
  followupTimeoutEnabled: v.followupTimeoutEnabled,
  followupTimeoutHours: String(v.followupTimeoutHours),
  followupIdleCloseEnabled: v.followupIdleCloseEnabled,
  followupIdleCloseHours: String(v.followupIdleCloseHours),
  followupMaxRepliesEnabled: v.followupMaxRepliesEnabled,
  followupMaxReplies: String(v.followupMaxReplies),
  inboxEnabled: v.inboxEnabled,
  inboxPollIntervalSeconds: String(v.inboxPollIntervalSeconds),
  inboxIncludeP2p: v.inboxIncludeP2p,
  inboxIncludeMentions: v.inboxIncludeMentions,
  inboxIncludeGroupMessages: v.inboxIncludeGroupMessages,
  inboxGroupAllowlist: v.inboxGroupAllowlist,
  inboxFilterBots: v.inboxFilterBots,
  ignoredSenderIds: v.ignoredSenderIds,
  inboxRetentionDays: String(v.inboxRetentionDays),
  inboxAutoTriageEnabled: v.inboxAutoTriageEnabled,
  inboxAutoTriageTargetAgentId: v.inboxAutoTriageTargetAgentId,
  inboxAutoTriageWorkspaceId: v.inboxAutoTriageWorkspaceId,
  triageProfileId: v.triageProfileId,
  triageProvider: v.triageProvider,
  triageModel: v.triageModel,
  catchupOnStartupEnabled: v.catchupOnStartupEnabled,
  catchupMaxHours: String(v.catchupMaxHours),
  catchupIncludeP2p: v.catchupIncludeP2p,
  catchupIncludeMentions: v.catchupIncludeMentions,
  catchupIncludeGroupMessages: v.catchupIncludeGroupMessages,
  quietHoursEnabled: v.quietHoursEnabled,
  quietHoursStart: v.quietHoursStart,
  quietHoursEnd: v.quietHoursEnd,
  quietHoursPauseFollowup: v.quietHoursPauseFollowup,
});

const parseIntBound = (raw: string, fallback: number, b: { min: number; max: number }): number =>
  clampInteger(Number.parseInt(raw.trim(), 10), b.min, b.max, fallback);

function buildValues(d: FormDraft, fb: FeishuSettingsValues): FeishuSettingsValues {
  const s = d.quietHoursStart.trim();
  const e = d.quietHoursEnd.trim();
  return {
    larkCliPath: d.larkCliPath.trim() || DEFAULT_SETTINGS.larkCliPath,
    larkProfile: d.larkProfile.trim(),
    followupEnabled: d.followupEnabled,
    autoFollowAfterSend: d.autoFollowAfterSend,
    autoFollowGroupChat: d.autoFollowGroupChat,
    followupFilterBots: d.followupFilterBots,
    followupPollIntervalSeconds: parseIntBound(d.followupPollIntervalSeconds, fb.followupPollIntervalSeconds, LIMITS.followupPollIntervalSeconds),
    followupTimeoutEnabled: d.followupTimeoutEnabled,
    followupTimeoutHours: parseIntBound(d.followupTimeoutHours, fb.followupTimeoutHours, LIMITS.followupTimeoutHours),
    followupIdleCloseEnabled: d.followupIdleCloseEnabled,
    followupIdleCloseHours: parseIntBound(d.followupIdleCloseHours, fb.followupIdleCloseHours, LIMITS.followupIdleCloseHours),
    followupMaxRepliesEnabled: d.followupMaxRepliesEnabled,
    followupMaxReplies: parseIntBound(d.followupMaxReplies, fb.followupMaxReplies, LIMITS.followupMaxReplies),
    inboxEnabled: d.inboxEnabled,
    inboxPollIntervalSeconds: parseIntBound(d.inboxPollIntervalSeconds, fb.inboxPollIntervalSeconds, LIMITS.inboxPollIntervalSeconds),
    inboxIncludeP2p: d.inboxIncludeP2p,
    inboxIncludeMentions: d.inboxIncludeMentions,
    inboxIncludeGroupMessages: d.inboxIncludeGroupMessages,
    inboxGroupAllowlist: d.inboxGroupAllowlist.trim(),
    inboxFilterBots: d.inboxFilterBots,
    ignoredSenderIds: d.ignoredSenderIds.trim(),
    inboxRetentionDays: parseIntBound(d.inboxRetentionDays, fb.inboxRetentionDays, LIMITS.inboxRetentionDays),
    inboxAutoTriageEnabled: d.inboxAutoTriageEnabled,
    inboxAutoTriageTargetAgentId: d.inboxAutoTriageTargetAgentId.trim(),
    inboxAutoTriageWorkspaceId: d.inboxAutoTriageWorkspaceId.trim(),
    triageProfileId: d.triageProfileId.trim(),
    triageProvider: d.triageProvider.trim(),
    triageModel: d.triageModel.trim(),
    catchupOnStartupEnabled: d.catchupOnStartupEnabled,
    catchupMaxHours: parseIntBound(d.catchupMaxHours, fb.catchupMaxHours, LIMITS.catchupMaxHours),
    catchupIncludeP2p: d.catchupIncludeP2p,
    catchupIncludeMentions: d.catchupIncludeMentions,
    catchupIncludeGroupMessages: d.catchupIncludeGroupMessages,
    quietHoursEnabled: d.quietHoursEnabled,
    quietHoursStart: CLOCK.test(s) ? s : fb.quietHoursStart,
    quietHoursEnd: CLOCK.test(e) ? e : fb.quietHoursEnd,
    quietHoursPauseFollowup: d.quietHoursPauseFollowup,
  };
}

const FOLLOWUP_POLICIES = [
  {
    switchKey: "followupTimeoutEnabled" as const,
    valueKey: "followupTimeoutHours" as const,
    label: "超时未回复提醒",
    hint: "超过设定时长仍无回复时，提醒原会话一次",
    paramLabel: "超时提醒时长",
    unit: "小时",
    presets: [{ label: "24 小时", value: "24" }, { label: "48 小时", value: "48" }, { label: "72 小时", value: "72" }, { label: "7 天", value: "168" }],
  },
  {
    switchKey: "followupIdleCloseEnabled" as const,
    valueKey: "followupIdleCloseHours" as const,
    label: "回复后空闲自动结单",
    hint: "收到回复后若长时间无新消息，自动提醒并结束跟进",
    paramLabel: "空闲自动结单时长",
    unit: "小时",
    presets: [{ label: "6 小时", value: "6" }, { label: "12 小时", value: "12" }, { label: "24 小时", value: "24" }, { label: "48 小时", value: "48" }],
  },
  {
    switchKey: "followupMaxRepliesEnabled" as const,
    valueKey: "followupMaxReplies" as const,
    label: "最大回复轮次上限",
    hint: "达到累计唤醒次数后自动结单，防止群聊连续刷屏",
    paramLabel: "最多唤醒次数",
    unit: "轮",
    presets: [{ label: "5 轮", value: "5" }, { label: "10 轮", value: "10" }, { label: "20 轮", value: "20" }, { label: "50 轮", value: "50" }],
  },
];

function Form({
  values,
  revision,
  saving,
  saveError,
  onSave,
  theme,
  compact,
  onSaveStatus,
}: {
  values: FeishuSettingsValues;
  revision: string;
  theme: PluginTheme;
  compact: boolean;
  saving: boolean;
  saveError: string | null;
  onSave(next: FeishuSettingsValues, rev: string): SettingsSaveResult;
  onSaveStatus(status: SaveState, message?: string): void;
}) {
  const toast = useToast();
  const testRpc = useRpc(testConnection);
  const [activeTab, setActiveTab] = useState<SettingsTab>("connection");
  const [draft, setDraft] = useState<FormDraft>(() => toDraft(values));
  const [testing, setTesting] = useState(false);
  const [showAdvancedTriage, setShowAdvancedTriage] = useState(false);
  const [triageTargetPicker, setTriageTargetPicker] = useState<TriageTargetPicker>(null);
  const [connection, setConnection] = useState<{
    ok: boolean;
    kind: PublicState["connection"]["kind"];
    message: string;
    details: string[];
    userName: string;
  } | null>(null);
  const [muted, setMuted] = useState<PublicState["mutedChats"]>([]);
  const [bindings, setBindings] = useState<PublicGroupBinding[]>([]);
  const [groups, setGroups] = useState<Array<{ chatId: string; chatName: string }>>([]);
  const [apiMetrics, setApiMetrics] = useState<PublicApiMetrics | null>(null);
  const [botEvents, setBotEvents] = useState<PublicBotEvents | null>(null);
  const [triageOptions, setTriageOptions] = useState<TriageOptions | null>(null);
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

  const stateRpc = useRpc(getState);
  const optionsRpc = useRpc(listTriageOptions);
  const unmuteRpc = useRpc(unmuteChat);
  const upsertBindingRpc = useRpc(upsertGroupBinding);
  const removeBindingRpc = useRpc(removeGroupBinding);
  const agentTargets = useAgentTargets();
  const targetSearch = useTargetSearch(agentTargets.targets);
  const binderAgents = targetSearch.filtered;
  const workspaces = useWorkspaces();

  const latestRevision = useRef(revision);
  latestRevision.current = revision;
  const latestValues = useRef(values);
  latestValues.current = values;
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  const debounceId = useRef(0);
  const saveChain = useRef(Promise.resolve());
  const pendingDraft = useRef<FormDraft | null>(null);

  useEffect(() => () => { if (debounceId.current) clearTimeout(debounceId.current); }, []);

  const flushSave = (targetDraft: FormDraft = latestDraft.current) => {
    if (debounceId.current) {
      clearTimeout(debounceId.current);
      debounceId.current = 0;
    }
    pendingDraft.current = targetDraft;
    saveChain.current = saveChain.current.then(async () => {
      const candidate = pendingDraft.current;
      if (!candidate) return;
      pendingDraft.current = null;
      onSaveStatus("saving");
      const ok = await onSave(buildValues(candidate, latestValues.current), latestRevision.current);
      onSaveStatus(ok ? "saved" : "error", ok ? "" : saveError ?? "自动保存失败");
    });
  };

  const updateImmediate = (patch: Partial<FormDraft>) => {
    const next = { ...latestDraft.current, ...patch };
    latestDraft.current = next;
    setDraft(next);
    flushSave(next);
  };

  const updateDebounced = (patch: Partial<FormDraft>) => {
    const next = { ...latestDraft.current, ...patch };
    latestDraft.current = next;
    setDraft(next);
    if (debounceId.current) clearTimeout(debounceId.current);
    debounceId.current = Number(setTimeout(() => flushSave(next), 600));
  };

  const applyState = (next: PublicState) => {
    setMuted(next.mutedChats);
    setBindings(next.groupBindings);
    setApiMetrics(next.apiMetrics);
    setBotEvents(next.botEvents);
    const seen = new Map<string, string>();
    for (const item of next.inboxItems) {
      if (item.chatType === "group" && item.chatId && !seen.has(item.chatId)) {
        seen.set(item.chatId, item.chatName || shortId(item.chatId));
      }
    }
    setGroups([...seen.entries()].map(([chatId, chatName]) => ({ chatId, chatName })));
  };

  useEffect(() => {
    let alive = true;
    void stateRpc({}).then((next) => { if (alive) applyState(next); }).catch(() => undefined);
    void optionsRpc({})
      .then((next) => { if (alive) setTriageOptions(next); })
      .catch(() => {
        if (alive) setTriageOptions({ profiles: [], providers: [], warnings: ["未能读取本机模板与模型，可展开「高级设置」手动填写"] });
      });
    return () => { alive = false; };
  }, []);

  const toggleBinding = (b: PublicGroupBinding, enabled: boolean) => {
    void upsertBindingRpc({
      chatId: b.chatId,
      chatName: b.chatName,
      targetAgentId: b.targetAgentId,
      enabled,
      triggerOnMention: b.triggerOnMention,
      triggerOnAllMessages: b.triggerOnAllMessages,
      replyMode: b.replyMode,
    }).then((res) => {
      if (!res.ok) return toast.error(res.message);
      applyState(res.state);
      toast.show(enabled ? "已启用该群绑定" : "已停用该群绑定", { variant: "success" });
    }).catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
  };

  const openBinding = (b: PublicGroupBinding | null) => {
    setBindingDraft({
      chatId: b?.chatId ?? "",
      chatName: b?.chatName ?? "",
      targetAgentId: b?.targetAgentId ?? "",
      enabled: b?.enabled ?? true,
      mention: b?.triggerOnMention ?? true,
      all: b?.triggerOnAllMessages ?? false,
      mode: b?.replyMode ?? "draft_only",
    });
    setBindingEditing(b !== null);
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
    }).then((res) => {
      if (!res.ok) return toast.error(res.message);
      applyState(res.state);
      setBindingOpen(false);
      toast.show(res.message, { variant: "success" });
    }).catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
  };

  const runTest = async () => {
    setTesting(true);
    try {
      const res = await testRpc({ larkCliPath: draft.larkCliPath.trim() || DEFAULT_SETTINGS.larkCliPath, larkProfile: draft.larkProfile.trim() });
      setConnection({ ok: res.ok, kind: res.kind, message: res.message, details: res.details, userName: res.userName });
    } catch (err) {
      setConnection({ ok: false, kind: "other", message: err instanceof Error ? err.message : String(err), details: [], userName: "" });
    } finally {
      setTesting(false);
    }
  };

  const quietInvalid = !CLOCK.test(draft.quietHoursStart.trim()) || !CLOCK.test(draft.quietHoursEnd.trim());
  const switchTab = (nextTab: SettingsTab) => {
    if (debounceId.current) flushSave(latestDraft.current);
    setActiveTab(nextTab);
  };

  const tabs: Array<{ id: SettingsTab; label: string }> = [
    { id: "connection", label: "连接与跟进" },
    { id: "inbox", label: "收件箱与回捞" },
    { id: "triage", label: "AI 梳理" },
    { id: "bindings", label: "群绑定与静默" },
  ];

  return (
    <View style={{ gap: 16 }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: compact ? "wrap" : "nowrap",
          backgroundColor: theme.colors.surface1,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          padding: 3,
          gap: 3,
        }}
      >
        {tabs.map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityState={{ selected: isActive }}
              onPress={() => switchTab(tab.id)}
              style={{
                flex: compact ? undefined : 1,
                flexBasis: compact ? "48%" : undefined,
                flexGrow: compact ? 1 : undefined,
                paddingVertical: 7,
                paddingHorizontal: 10,
                borderRadius: 7,
                alignItems: "center",
                backgroundColor: isActive ? theme.colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: isActive ? theme.colors.border : "transparent",
              }}
            >
              <Text style={{ color: isActive ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 13, fontWeight: isActive ? "600" : "500" }} numberOfLines={1}>
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {activeTab === "connection" ? (
        <View style={{ gap: 14 }}>
          <SurfaceCard theme={theme}>
            <View style={{ padding: 14, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>飞书 CLI 连接</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>仅使用官方 lark-cli 用户态只读命令，永不代发消息</Text>
              </View>
              <Pressable
                disabled={testing || saving}
                onPress={() => void runTest()}
                style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: theme.colors.accent, opacity: testing || saving ? 0.6 : 1 }}
              >
                <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>{testing ? "测试中" : "测试连接"}</Text>
              </Pressable>
            </View>
            <Hairline theme={theme} />
            <View style={{ padding: 14, flexDirection: compact ? "column" : "row", gap: 12 }}>
              <LabeledInput theme={theme} label="lark-cli 路径" value={draft.larkCliPath} onChangeText={(v) => updateDebounced({ larkCliPath: v })} onBlur={() => flushSave()} placeholder="lark-cli" />
              <LabeledInput theme={theme} label="配置名（可选）" value={draft.larkProfile} onChangeText={(v) => updateDebounced({ larkProfile: v })} onBlur={() => flushSave()} placeholder="留空使用默认身份" />
            </View>
            {connection ? (
              <>
                <Hairline theme={theme} />
                <SettingsRow
                  label={connection.ok ? `已连接：${connection.userName || "飞书用户"}` : "连接异常"}
                  hint={connection.message}
                  error={connection.ok ? null : connectionErrorHint(connection.kind, draft.larkProfile)}
                />
                {connection.ok || connection.details.length === 0 ? null : (
                  <View style={{ paddingHorizontal: 14, paddingBottom: 12, gap: 4 }}>
                    {connection.details.map((line, index) => (
                      <Text key={`${index}-${line}`} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                        {line}
                      </Text>
                    ))}
                  </View>
                )}
              </>
            ) : null}
          </SurfaceCard>

          {apiMetrics ? (
            <SurfaceCard theme={theme}>
              <SettingsRow
                label="今日飞书 API 调用"
                hint={`收件箱 ${apiMetrics.bySource.inbox} · 跟进 ${apiMetrics.bySource.followup} · 手动 ${apiMetrics.bySource.manual}（搜索 ${apiMetrics.byMethod.search} / mget ${apiMetrics.byMethod.mget} / 列表 ${apiMetrics.byMethod.listChat + apiMetrics.byMethod.listThread}）`}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                  {apiMetrics.todayTotal} 次
                </Text>
              </SettingsRow>
              {apiMetrics.lastQuotaErrorAt !== null &&
              Date.now() - apiMetrics.lastQuotaErrorAt < 30 * 60 * 1000 ? (
                <>
                  <Hairline theme={theme} />
                  <SettingsRow
                    label="额度状态"
                    error="检测到飞书企业本月 API 额度耗尽（99991403），轮询已自动退避 30 分钟"
                  />
                </>
              ) : null}
              {botEvents ? (
                <>
                  <Hairline theme={theme} />
                  <SettingsRow
                    label="机器人事件流（0 额度）"
                    hint={botEvents.message}
                  >
                    <Text
                      style={{
                        color:
                          botEvents.status === "ready"
                            ? theme.colors.statusSuccess
                            : botEvents.status === "error"
                              ? theme.colors.statusDanger
                              : theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: "600",
                      }}
                    >
                      {botEvents.status === "ready"
                        ? `在线（已收 ${botEvents.eventsReceived} 条）`
                        : botEvents.status === "connecting"
                          ? "连接中"
                          : botEvents.status === "error"
                            ? "异常"
                            : "待机"}
                    </Text>
                  </SettingsRow>
                </>
              ) : null}
            </SurfaceCard>
          ) : null}

          <SurfaceCard theme={theme}>
            <SettingsSwitch
              label="启用定向跟进"
              hint="追踪外发飞书消息的回复并自动唤醒原会话；无跟进任务时零请求"
              value={draft.followupEnabled}
              onValueChange={(value) => updateImmediate({ followupEnabled: value })}
            />
            {draft.followupEnabled ? (
              <>
                <Hairline theme={theme} />
                <PresetNumberRow
                  theme={theme}
                  label="轮询检查间隔"
                  hint={`${LIMITS.followupPollIntervalSeconds.min}–${LIMITS.followupPollIntervalSeconds.max} 秒`}
                  value={draft.followupPollIntervalSeconds}
                  onSelectPreset={(v) => updateImmediate({ followupPollIntervalSeconds: v })}
                  onTypeValue={(v) => updateDebounced({ followupPollIntervalSeconds: v })}
                  onBlur={() => flushSave()}
                  unit="秒"
                  presets={[{ label: "30 秒", value: "30" }, { label: "1 分钟", value: "60" }, { label: "2 分钟", value: "120" }, { label: "5 分钟", value: "300" }]}
                />
                <Hairline theme={theme} />
                <SettingsSwitch
                  label="过滤机器人消息"
                  hint="开启后，跟进回复将忽略机器人或应用账号发出的消息；默认关闭"
                  value={draft.followupFilterBots}
                  onValueChange={(value) => updateImmediate({ followupFilterBots: value })}
                />
                <Hairline theme={theme} />
                <SettingsSwitch
                  label="外发消息后自动跟进"
                  hint="会话里用官方 lark-cli 发出飞书消息后，自动为该会话建立跟进（私聊与话题群）"
                  value={draft.autoFollowAfterSend}
                  onValueChange={(value) => updateImmediate({ autoFollowAfterSend: value })}
                />
                {draft.autoFollowAfterSend ? (
                  <>
                    <Hairline theme={theme} />
                    <SettingsSwitch
                      label="普通群外发后也自动跟进"
                      hint={
                        draft.autoFollowGroupChat
                          ? "当前开启：私聊、话题群、普通群发完消息后，都会自动跟进后续回复并唤醒会话"
                          : "当前关闭：仅私聊和话题群自动跟进；普通群发完不会自动建跟进，需要时由会话主动调用 watch_feishu_followup"
                      }
                      value={draft.autoFollowGroupChat}
                      onValueChange={(value) => updateImmediate({ autoFollowGroupChat: value })}
                    />
                  </>
                ) : null}
              </>
            ) : null}
          </SurfaceCard>

          {draft.followupEnabled ? (
            <View style={{ gap: 10 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600", paddingHorizontal: 4 }}>跟进收尾策略</Text>
              {FOLLOWUP_POLICIES.map((p) => (
                <SurfaceCard key={p.switchKey} theme={theme}>
                  <SettingsSwitch
                    label={p.label}
                    hint={p.hint}
                    value={draft[p.switchKey]}
                    onValueChange={(value) => updateImmediate({ [p.switchKey]: value } as Partial<FormDraft>)}
                  />
                  {draft[p.switchKey] ? (
                    <>
                      <Hairline theme={theme} />
                      <PresetNumberRow
                        theme={theme}
                        label={p.paramLabel}
                        value={draft[p.valueKey]}
                        onSelectPreset={(v) => updateImmediate({ [p.valueKey]: v } as Partial<FormDraft>)}
                        onTypeValue={(v) => updateDebounced({ [p.valueKey]: v } as Partial<FormDraft>)}
                        onBlur={() => flushSave()}
                        unit={p.unit}
                        presets={p.presets}
                      />
                    </>
                  ) : null}
                </SurfaceCard>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {activeTab === "inbox" ? (
        <View style={{ gap: 14 }}>
          <SurfaceCard theme={theme}>
            <SettingsSwitch
              label="启用常驻收件箱"
              hint="将私聊与群 @我 聚合到 Paseo 侧边栏，仅保存在本机。把飞书应用机器人拉进群即可自动以 0 API 额度接收群内 @我（开启「群消息」后也含未 @ 的群消息）到收件箱，无需逐个群绑定。"
              value={draft.inboxEnabled}
              onValueChange={(value) => updateImmediate({ inboxEnabled: value })}
            />
            {draft.inboxEnabled ? (
              <>
                <Hairline theme={theme} />
                <PresetNumberRow
                  theme={theme}
                  label="拉取间隔"
                  value={draft.inboxPollIntervalSeconds}
                  onSelectPreset={(v) => updateImmediate({ inboxPollIntervalSeconds: v })}
                  onTypeValue={(v) => updateDebounced({ inboxPollIntervalSeconds: v })}
                  onBlur={() => flushSave()}
                  unit="秒"
                  presets={[{ label: "1 分钟", value: "60" }, { label: "3 分钟", value: "180" }, { label: "5 分钟", value: "300" }, { label: "10 分钟", value: "600" }]}
                />
                <Hairline theme={theme} />
                <PresetNumberRow
                  theme={theme}
                  label="消息保留天数"
                  value={draft.inboxRetentionDays}
                  onSelectPreset={(v) => updateImmediate({ inboxRetentionDays: v })}
                  onTypeValue={(v) => updateDebounced({ inboxRetentionDays: v })}
                  onBlur={() => flushSave()}
                  unit="天"
                  presets={[{ label: "3 天", value: "3" }, { label: "7 天", value: "7" }, { label: "14 天", value: "14" }, { label: "30 天", value: "30" }]}
                />
                <Hairline theme={theme} />
                <MessageTypeTiles
                  theme={theme}
                  compact={compact}
                  p2p={draft.inboxIncludeP2p}
                  mentions={draft.inboxIncludeMentions}
                  groupMessages={draft.inboxIncludeGroupMessages}
                  onToggleP2p={() => updateImmediate({ inboxIncludeP2p: !draft.inboxIncludeP2p })}
                  onToggleMentions={() => updateImmediate({ inboxIncludeMentions: !draft.inboxIncludeMentions })}
                  onToggleGroup={() => updateImmediate({ inboxIncludeGroupMessages: !draft.inboxIncludeGroupMessages })}
                />
                <Hairline theme={theme} />
                <SettingsSwitch label="过滤机器人消息" hint="忽略机器人或应用账号发出的通知" value={draft.inboxFilterBots} onValueChange={(v) => updateImmediate({ inboxFilterBots: v })} />
                <Hairline theme={theme} />
                <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
                  <LabeledInput theme={theme} label="忽略的发送者（open_id）" value={draft.ignoredSenderIds} onChangeText={(v) => updateDebounced({ ignoredSenderIds: v })} onBlur={() => flushSave()} placeholder="逗号、分号或换行分隔 open_id；留空不启用" />
                </View>
                <Hairline theme={theme} />
                <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
                  <LabeledInput theme={theme} label="群消息白名单（可选）" value={draft.inboxGroupAllowlist} onChangeText={(v) => updateDebounced({ inboxGroupAllowlist: v })} onBlur={() => flushSave()} placeholder="逗号或换行分隔群名关键词 / chat_id；留空收集全部群" />
                </View>
              </>
            ) : null}
          </SurfaceCard>

          <SurfaceCard theme={theme}>
            <SettingsSwitch
              label="启动时离线回捞"
              hint="关闭 Paseo 或休眠重开后，补拉离线期间错过的飞书消息"
              value={draft.catchupOnStartupEnabled}
              onValueChange={(value) => updateImmediate({ catchupOnStartupEnabled: value })}
            />
            {draft.catchupOnStartupEnabled ? (
              <>
                <Hairline theme={theme} />
                <PresetNumberRow
                  theme={theme}
                  label="最长回捞时长"
                  value={draft.catchupMaxHours}
                  onSelectPreset={(v) => updateImmediate({ catchupMaxHours: v })}
                  onTypeValue={(v) => updateDebounced({ catchupMaxHours: v })}
                  onBlur={() => flushSave()}
                  unit="小时"
                  presets={[{ label: "6 小时", value: "6" }, { label: "12 小时", value: "12" }, { label: "24 小时", value: "24" }, { label: "72 小时", value: "72" }]}
                />
                <Hairline theme={theme} />
                <MessageTypeTiles
                  theme={theme}
                  compact={compact}
                  p2p={draft.catchupIncludeP2p}
                  mentions={draft.catchupIncludeMentions}
                  groupMessages={draft.catchupIncludeGroupMessages}
                  onToggleP2p={() => updateImmediate({ catchupIncludeP2p: !draft.catchupIncludeP2p })}
                  onToggleMentions={() => updateImmediate({ catchupIncludeMentions: !draft.catchupIncludeMentions })}
                  onToggleGroup={() => updateImmediate({ catchupIncludeGroupMessages: !draft.catchupIncludeGroupMessages })}
                />
              </>
            ) : null}
          </SurfaceCard>

          <SurfaceCard theme={theme}>
            <SettingsSwitch
              label="启用免打扰时段"
              hint="设定时段内暂停收件箱拉取，支持跨午夜"
              value={draft.quietHoursEnabled}
              onValueChange={(value) => updateImmediate({ quietHoursEnabled: value })}
            />
            {draft.quietHoursEnabled ? (
              <>
                <Hairline theme={theme} />
                <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 10 }}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                    {[
                      { label: "夜间 22:00–09:00", start: "22:00", end: "09:00" },
                      { label: "深夜 23:00–08:00", start: "23:00", end: "08:00" },
                      { label: "午休 12:30–14:00", start: "12:30", end: "14:00" },
                    ].map((p) => (
                      <PresetChip
                        key={p.label}
                        theme={theme}
                        label={p.label}
                        active={draft.quietHoursStart.trim() === p.start && draft.quietHoursEnd.trim() === p.end}
                        onPress={() => updateImmediate({ quietHoursStart: p.start, quietHoursEnd: p.end })}
                      />
                    ))}
                  </View>
                  <View style={{ flexDirection: compact ? "column" : "row", gap: 10 }}>
                    <LabeledInput theme={theme} label="开始时间 (HH:mm)" value={draft.quietHoursStart} onChangeText={(v) => updateDebounced({ quietHoursStart: v })} onBlur={() => flushSave()} placeholder="22:00" />
                    <LabeledInput theme={theme} label="结束时间 (HH:mm)" value={draft.quietHoursEnd} onChangeText={(v) => updateDebounced({ quietHoursEnd: v })} onBlur={() => flushSave()} placeholder="09:00" />
                  </View>
                  {quietInvalid ? (
                    <Text style={{ color: theme.colors.statusDanger, fontSize: 11 }}>
                      请输入有效的 24 小时制 HH:mm（如 22:00 与 09:00），格式非法时不会覆盖合法旧值
                    </Text>
                  ) : null}
                </View>
                <Hairline theme={theme} />
                <SettingsSwitch
                  label="免打扰期间同时暂停定向跟进"
                  hint="开启后跟进检查一并暂停，免打扰结束后恢复"
                  value={draft.quietHoursPauseFollowup}
                  onValueChange={(value) => updateImmediate({ quietHoursPauseFollowup: value })}
                />
              </>
            ) : null}
          </SurfaceCard>
        </View>
      ) : null}

      {activeTab === "triage" ? (
        <View style={{ gap: 14 }}>
          <SettingsSection title="默认待办梳理模型与模板" info="将收件箱消息整理为待办摘要的默认方案；点「AI 梳理待办」时仍可临时切换模型。">
            <SettingsCard>
              <SettingsSelect
                label="默认智能体模板"
                hint="选中后自动使用预设的提供方、模型与提示词"
                value={draft.triageProfileId}
                options={[
                  { label: "不指定模板（按下方提供方与模型）", value: "" },
                  ...(triageOptions?.profiles ?? []).map((p) => ({ label: `${p.name}（${p.provider}${p.model ? ` / ${p.model}` : ""}）`, value: p.id })),
                ]}
                onValueChange={(v) => updateImmediate({ triageProfileId: v })}
              />
              <SettingsSelect
                label="默认提供方"
                hint={triageOptions === null ? "正在读取本机提供方..." : "未选模板时使用"}
                value={draft.triageProvider}
                options={[
                  { label: "不指定提供方", value: "" },
                  ...(triageOptions?.providers ?? []).map((p) => ({ label: p.label || p.provider, value: p.provider })),
                ]}
                onValueChange={(v) => updateImmediate({ triageProvider: v, triageModel: "" })}
              />
              <SettingsSelect
                label="默认模型"
                hint={draft.triageProvider ? "可选高性价比或额度充足的模型" : "请先选择提供方"}
                value={draft.triageModel}
                options={[
                  { label: draft.triageProvider ? "使用提供方默认模型" : "请先选择提供方", value: "" },
                  ...((triageOptions?.providers ?? []).find((p) => p.provider === draft.triageProvider)?.models ?? []).map((m) => ({ label: m.label || m.id, value: m.id })),
                ]}
                onValueChange={(v) => updateImmediate({ triageModel: v })}
              />
              <SettingsAction
                label="默认梳理工作区"
                hint={draft.inboxAutoTriageWorkspaceId ? `已指定工作区 (${shortId(draft.inboxAutoTriageWorkspaceId)})` : "默认自动选用首个可用工作区"}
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
              {triageOptions?.warnings.length ? <SettingsRow label="读取提示" hint={triageOptions.warnings.join("；")} /> : null}
              <SettingsAction label="高级：手动填写模板或模型 ID" actionLabel={showAdvancedTriage ? "收起" : "展开"} onPress={() => setShowAdvancedTriage((v) => !v)} />
              {showAdvancedTriage ? (
                <View style={{ padding: 14, gap: 10 }}>
                  <LabeledInput theme={theme} label="模板 ID" value={draft.triageProfileId} onChangeText={(v) => updateDebounced({ triageProfileId: v })} onBlur={() => flushSave()} placeholder="留空使用上方选择" />
                  <LabeledInput theme={theme} label="提供方 ID" value={draft.triageProvider} onChangeText={(v) => updateDebounced({ triageProvider: v })} onBlur={() => flushSave()} placeholder="留空使用上方选择" />
                  <LabeledInput theme={theme} label="模型 ID" value={draft.triageModel} onChangeText={(v) => updateDebounced({ triageModel: v })} onBlur={() => flushSave()} placeholder="留空使用默认模型" />
                </View>
              ) : null}
              <SettingsAction
                label="清空默认梳理方案"
                hint="恢复为 Paseo 默认配置"
                actionLabel="清空"
                onPress={() => updateImmediate({ triageProfileId: "", triageProvider: "", triageModel: "", inboxAutoTriageTargetAgentId: "", inboxAutoTriageWorkspaceId: "" })}
              />
            </SettingsCard>
          </SettingsSection>

          <SurfaceCard theme={theme}>
            <SettingsSwitch
              label="开启自动分诊"
              hint="收到新的高优私聊时，自动交由上方梳理方案整理成待办摘要"
              value={draft.inboxAutoTriageEnabled}
              onValueChange={(value) => updateImmediate({ inboxAutoTriageEnabled: value })}
            />
            {draft.inboxAutoTriageEnabled ? (
              <>
                <Hairline theme={theme} />
                <SettingsAction
                  label="固定唤醒的梳理会话（可选）"
                  hint={draft.inboxAutoTriageTargetAgentId ? `已指定会话 (${shortId(draft.inboxAutoTriageTargetAgentId)})` : "留空时每次自动新建临时梳理会话"}
                  actionLabel={draft.inboxAutoTriageTargetAgentId ? "更换会话" : "选择会话"}
                  onPress={() => setTriageTargetPicker("agent")}
                />
                {draft.inboxAutoTriageTargetAgentId ? (
                  <SettingsRow label="已选会话名称">
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
                        <ResolvedAgentLabel agentId={draft.inboxAutoTriageTargetAgentId} />
                      </Text>
                      <PresetChip theme={theme} label="清除" active={false} onPress={() => updateImmediate({ inboxAutoTriageTargetAgentId: "" })} />
                    </View>
                  </SettingsRow>
                ) : null}
              </>
            ) : null}
          </SurfaceCard>
        </View>
      ) : null}

      {activeTab === "bindings" ? (
        <View style={{ gap: 14 }}>
          <SettingsSection title="群长期绑定" info="群绑定仅用于把某个群固定自动唤醒某个特定的 Paseo 会话。仅收进收件箱不必绑定：把机器人拉进群就会自动以 0 额度收群内 @我 与群消息。绑定群的消息会同时进收件箱并唤醒该会话。">
            <SettingsCard>
              {bindings.length === 0 ? (
                <SettingsRow label="还没有群绑定" hint="可在收件箱卡片上点「群绑定」，或点击下方新增" />
              ) : (
                bindings.map((b) => <BindingRowItem key={b.id} binding={b} theme={theme} onToggle={() => toggleBinding(b, !b.enabled)} onEdit={() => openBinding(b)} />)
              )}
              <SettingsAction label="新增群绑定" hint="从近期见过的群聊中挑选，或填写群 ID" actionLabel="新增" onPress={() => openBinding(null)} />
            </SettingsCard>
          </SettingsSection>

          <SettingsSection title="已静默对话" info="静默仅让收件箱跳过该对话的新消息，不会中断已建立的定向跟进。">
            <SettingsCard>
              {muted.length === 0 ? (
                <SettingsRow label="没有静默中的对话" hint="可在收件箱卡片上静默 24 小时或永久静默" />
              ) : (
                muted.map((item) => (
                  <SettingsAction
                    key={item.chatId}
                    label={item.chatName || shortId(item.chatId)}
                    hint={item.expiresAt === null ? "永久静默" : `静默至 ${formatClock(item.expiresAt)}`}
                    actionLabel="取消静默"
                    onPress={() => {
                      void unmuteRpc({ chatId: item.chatId })
                        .then((res) => {
                          if (!res.ok) return toast.error(res.message);
                          setMuted((cur) => cur.filter((e) => e.chatId !== item.chatId));
                          toast.show(res.message, { variant: "success" });
                        })
                        .catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
                    }}
                  />
                ))
              )}
            </SettingsCard>
          </SettingsSection>
        </View>
      ) : null}

      <Modal title={triageTargetPicker === "agent" ? "选择自动分诊唤醒会话" : "选择默认梳理工作区"} open={triageTargetPicker !== null} onOpenChange={(open) => { if (!open) setTriageTargetPicker(null); }}>
        <Modal.Content scrollable>
          <View style={{ gap: 8 }}>
            {triageTargetPicker === "agent" ? (
              <>
                <TargetSearchField
                  theme={theme}
                  query={targetSearch.query}
                  onChange={targetSearch.setQuery}
                  total={agentTargets.total}
                />
                <SubagentToggle
                  theme={theme}
                  include={agentTargets.includeSubagents}
                  hidden={agentTargets.hiddenSubagents}
                  onChange={agentTargets.setIncludeSubagents}
                />
                {binderAgents.length === 0 ? (
                  <SettingsRow label="没有匹配的会话" hint="换个关键词，或先在 Paseo 里创建一个会话" />
                ) : (
                  binderAgents.slice(0, 40).map((target) => (
                    <AgentTargetChoice key={target.id} target={target} active={draft.inboxAutoTriageTargetAgentId === target.id} onPress={() => { updateImmediate({ inboxAutoTriageTargetAgentId: target.id }); setTriageTargetPicker(null); }} />
                  ))
                )}
              </>
            ) : workspaces.length === 0 ? (
              <SettingsRow label="还没有工作区" hint="请先在 Paseo 里创建一个工作区" />
            ) : (
              workspaces.slice(0, 40).map((ref) => (
                <WorkspaceChoice key={ref.key} workspaceRef={ref} active={draft.inboxAutoTriageWorkspaceId === ref.id} onPress={() => { updateImmediate({ inboxAutoTriageWorkspaceId: ref.id }); setTriageTargetPicker(null); }} />
              ))
            )}
          </View>
        </Modal.Content>
      </Modal>

      <Modal title={bindingEditing ? "编辑群绑定" : "新增群绑定"} open={bindingOpen} onOpenChange={setBindingOpen}>
        <Modal.Content scrollable>
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              群绑定仅支持 0 API 额度的机器人事件推送：必须先将飞书应用机器人拉入该群，保存时会自动校验，未拉入机器人的群不允许绑定。回复模式仅控制提示词指引，插件永不代发消息。
            </Text>
            {groups.filter((g) => !bindings.some((b) => b.chatId === g.chatId)).slice(0, 12).map((g) => (
              <SettingsAction key={g.chatId} label={g.chatName} actionLabel={bindingDraft.chatId === g.chatId ? "已选" : "选择"} onPress={() => setBindingDraft((c) => ({ ...c, chatId: g.chatId, chatName: g.chatName }))} />
            ))}
            <SettingsInput label="飞书群 ID" hint="可从上方点选或填写 oc_ 开头的群 ID" initialValue={bindingDraft.chatId} onChangeText={(v) => setBindingDraft((c) => ({ ...c, chatId: v }))} placeholder="oc_..." />
            <SettingsInput label="群名称（可选）" initialValue={bindingDraft.chatName} onChangeText={(v) => setBindingDraft((c) => ({ ...c, chatName: v }))} placeholder="例如：项目发布群" />
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>目标会话</Text>
            <TargetSearchField
              theme={theme}
              query={targetSearch.query}
              onChange={targetSearch.setQuery}
              total={agentTargets.total}
            />
            <SubagentToggle
              theme={theme}
              include={agentTargets.includeSubagents}
              hidden={agentTargets.hiddenSubagents}
              onChange={agentTargets.setIncludeSubagents}
            />
            {binderAgents.length === 0 ? (
              <SettingsRow label="没有匹配的会话" hint="换个关键词，或先在 Paseo 里创建一个会话" />
            ) : (
              binderAgents.slice(0, 30).map((target) => (
                <AgentTargetChoice key={target.id} target={target} active={bindingDraft.targetAgentId === target.id} onPress={() => setBindingDraft((c) => ({ ...c, targetAgentId: target.id }))} />
              ))
            )}
            <SettingsSwitch label="启用这个绑定" value={bindingDraft.enabled} onValueChange={(v) => setBindingDraft((c) => ({ ...c, enabled: v }))} />
            <SettingsSwitch label="群里 @我 时自动唤醒" value={bindingDraft.mention} onValueChange={(v) => setBindingDraft((c) => ({ ...c, mention: v }))} />
            <SettingsSwitch label="未 @我 也进收件箱并唤醒" value={bindingDraft.all} onValueChange={(v) => setBindingDraft((c) => ({ ...c, all: v }))} />
            <SettingsSelect
              label="回复模式"
              value={bindingDraft.mode}
              options={[{ label: "仅拟草稿，等用户确认", value: "draft_only" }, { label: "允许会话评估后直接回复", value: "agent_can_reply" }]}
              onValueChange={(v) => setBindingDraft((c) => ({ ...c, mode: v === "agent_can_reply" ? "agent_can_reply" : "draft_only" }))}
            />
            <SettingsAction label="保存绑定" actionLabel="保存" onPress={saveBinding} />
            {bindingEditing ? (
              <SettingsAction
                label="解除绑定"
                hint="群消息仍按普通收件箱规则收集，不再自动唤醒会话"
                actionLabel="解绑"
                onPress={() => {
                  const chatId = bindingDraft.chatId.trim();
                  if (!chatId) return;
                  void removeBindingRpc({ chatId }).then((res) => {
                    if (!res.ok) return toast.error(res.message);
                    applyState(res.state);
                    setBindingOpen(false);
                    toast.show(res.message, { variant: "success" });
                  }).catch((err: unknown) => toast.error(err instanceof Error ? err.message : String(err)));
                }}
              />
            ) : null}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

export function FeishuSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(feishuSettings);
  const [saveStatus, setSaveStatus] = useState<SaveState>("idle");
  const [saveMsg, setSaveMsg] = useState("");

  if (settings.status === "loading") {
    return (
      <SettingsSection title="飞书跟进与收件箱">
        <SettingsCard><SettingsRow label="正在读取配置" /></SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status !== "ready") {
    return (
      <SettingsSection title="飞书跟进与收件箱">
        <SettingsCard>
          <SettingsRow label="配置不可用" hint={settings.error} />
          <SettingsAction label="重新读取" actionLabel="重试" onPress={() => void settings.reload()} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  const trailingLabel = saveStatus === "saving" ? "保存中…" : saveStatus === "error" ? saveMsg || "保存失败" : saveStatus === "saved" ? "已自动保存" : "自动保存";
  const trailingColor = saveStatus === "error" ? theme.colors.statusDanger : theme.colors.foregroundMuted;

  return (
    <SettingsSection
      title="飞书跟进与收件箱"
      info="通过官方 lark-cli 只读跟踪飞书/Lark 消息，所有配置修改自动保存。"
      trailing={<Text style={{ color: trailingColor, fontSize: 12 }}>{trailingLabel}</Text>}
    >
      <Form
        values={settings.values}
        revision={settings.revision}
        saving={settings.saving}
        saveError={settings.saveError}
        theme={theme}
        compact={layout.compact}
        onSave={(next, rev) => settings.save(next, rev)}
        onSaveStatus={(status, msg) => {
          setSaveStatus(status);
          setSaveMsg(msg ?? "");
        }}
      />
    </SettingsSection>
  );
}

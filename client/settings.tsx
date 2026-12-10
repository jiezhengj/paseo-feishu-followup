import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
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
  testConnection,
  unmuteChat,
} from "../shared/contracts.ts";
import type { PublicState, TriageOptions } from "../shared/contracts.ts";
import { formatClock } from "./format.ts";
import {
  DEFAULT_SETTINGS,
  LIMITS,
  clampInteger,
  feishuSettings,
} from "../shared/settings.ts";
import type { FeishuSettingsValues } from "../shared/settings.ts";
import type { SettingsSaveResult } from "../shared/types.ts";

const CLOCK = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

function parseNumber(raw: string, fallback: number, min: number, max: number): number {
  const value = Number.parseInt(raw.trim(), 10);
  return clampInteger(value, min, max, fallback);
}

function Form({
  values,
  saving,
  saveError,
  onSave,
}: {
  values: FeishuSettingsValues;
  saving: boolean;
  saveError: string | null;
  onSave(next: FeishuSettingsValues): SettingsSaveResult;
}) {
  const toast = useToast();
  const testRpc = useRpc(testConnection);
  const [flags, setFlags] = useState(values);
  const [testing, setTesting] = useState(false);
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
    inboxAutoTriageTargetAgentId: useRef<SettingsInputHandle | null>(null),
    inboxAutoTriageWorkspaceId: useRef<SettingsInputHandle | null>(null),
    quietHoursStart: useRef<SettingsInputHandle | null>(null),
    quietHoursEnd: useRef<SettingsInputHandle | null>(null),
    triageProfileId: useRef<SettingsInputHandle | null>(null),
    triageProvider: useRef<SettingsInputHandle | null>(null),
    triageModel: useRef<SettingsInputHandle | null>(null),
  };

  const [muted, setMuted] = useState<PublicState["mutedChats"]>([]);
  const stateRpc = useRpc(getState);
  const unmuteRpc = useRpc(unmuteChat);

  useEffect(() => {
    let alive = true;
    void stateRpc({})
      .then((next) => {
        if (alive) setMuted(next.mutedChats);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const [triage, setTriage] = useState({
    profileId: values.triageProfileId,
    provider: values.triageProvider,
    model: values.triageModel,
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
            warnings: ["读取本机智能体模板与模型失败，可以手动填写 id"],
          });
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  const pickTriage = (patch: { profileId?: string; provider?: string; model?: string }) => {
    setTriage((current) => ({ ...current, ...patch }));
    if (patch.profileId !== undefined) refs.triageProfileId.current?.replaceText(patch.profileId);
    if (patch.provider !== undefined) refs.triageProvider.current?.replaceText(patch.provider);
    if (patch.model !== undefined) refs.triageModel.current?.replaceText(patch.model);
  };

  const textOf = (handle: SettingsInputHandle | null, fallback: string): string => {
    const raw = handle?.getText();
    if (raw === undefined || raw === null) return fallback;
    return raw.trim();
  };

  const noop = () => undefined;

  const save = async () => {
    const start = textOf(refs.quietHoursStart.current, values.quietHoursStart);
    const end = textOf(refs.quietHoursEnd.current, values.quietHoursEnd);
    if (!CLOCK.test(start) || !CLOCK.test(end)) {
      toast.error("免打扰时间要用 24 小时制的 HH:mm，例如 22:00 和 09:00");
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
      inboxAutoTriageTargetAgentId: textOf(
        refs.inboxAutoTriageTargetAgentId.current,
        values.inboxAutoTriageTargetAgentId,
      ),
      inboxAutoTriageWorkspaceId: textOf(
        refs.inboxAutoTriageWorkspaceId.current,
        values.inboxAutoTriageWorkspaceId,
      ),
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
    if (saved) toast.show("设置已保存", { variant: "success" });
    else toast.error(saveError ?? "保存失败");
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
      <SettingsSection
        title="飞书连接"
        info="插件只通过官方 lark-cli 的只读命令读取消息，不会代发消息。未安装时请先运行 npm install -g @larksuite/lark-cli 并完成用户态登录。"
      >
        <SettingsCard>
          <SettingsInput
            ref={refs.larkCliPath}
            label="lark-cli 路径"
            hint="默认 lark-cli，会使用系统的 PATH 查找"
            initialValue={values.larkCliPath}
            onChangeText={noop}
            placeholder="lark-cli"
          />
          <SettingsInput
            ref={refs.larkProfile}
            label="lark-cli 配置名称"
            hint="留空表示不传 --profile，使用本机默认配置；填了才会加 --profile"
            initialValue={values.larkProfile}
            onChangeText={noop}
            placeholder="留空使用默认配置"
          />
          <SettingsAction
            label="连接状态"
            hint={
              connection
                ? connection.ok
                  ? `${connection.userName || "已连接"}（${connection.openId || "open_id 未知"}）`
                  : connection.message
                : "点击测试后显示当前登录身份"
            }
            actionLabel={testing ? "测试中" : "测试连接"}
            disabled={testing || saving}
            onPress={() => void runTest()}
          />
          {connection ? (
            <SettingsRow
              label={connection.ok ? "连接正常" : "连接异常"}
              hint={connection.message}
              error={connection.ok ? null : "请检查 lark-cli 是否已用 --as user 完成登录"}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="定向跟进"
        info="让 Agent 跟踪某个群聊、私聊或话题里的回复。没有进行中的跟进时不会产生任何请求。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用定向跟进"
            hint="关闭后所有跟进暂停检查，也不会唤醒会话"
            value={flags.followupEnabled}
            onValueChange={(value) => setFlags((current) => ({ ...current, followupEnabled: value }))}
          />
          <SettingsInput
            ref={refs.followupPollIntervalSeconds}
            label="检查间隔（秒）"
            hint={`${LIMITS.followupPollIntervalSeconds.min} 到 ${LIMITS.followupPollIntervalSeconds.max} 秒，默认 ${DEFAULT_SETTINGS.followupPollIntervalSeconds}`}
            initialValue={String(values.followupPollIntervalSeconds)}
            onChangeText={noop}
          />
          <SettingsSwitch
            label="超时提醒"
            hint="超过设定时长没有新回复时，向目标会话提醒一次"
            value={flags.followupTimeoutEnabled}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, followupTimeoutEnabled: value }))
            }
          />
          <SettingsInput
            ref={refs.followupTimeoutHours}
            label="超时时长（小时）"
            hint={`${LIMITS.followupTimeoutHours.min} 到 ${LIMITS.followupTimeoutHours.max} 小时，默认 ${DEFAULT_SETTINGS.followupTimeoutHours}`}
            initialValue={String(values.followupTimeoutHours)}
            onChangeText={noop}
          />
          <SettingsSwitch
            label="回复后静默自动结单"
            hint="收到过回复后，超过设定时长没有新消息就提醒一次并结束跟进"
            value={flags.followupIdleCloseEnabled}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, followupIdleCloseEnabled: value }))
            }
          />
          <SettingsInput
            ref={refs.followupIdleCloseHours}
            label="静默多久自动结单（小时）"
            hint={`${LIMITS.followupIdleCloseHours.min} 到 ${LIMITS.followupIdleCloseHours.max} 小时，默认 ${DEFAULT_SETTINGS.followupIdleCloseHours}`}
            initialValue={String(values.followupIdleCloseHours)}
            onChangeText={noop}
          />
          <SettingsSwitch
            label="唤醒轮次上限"
            hint="累计唤醒达到上限后提醒一次并结束跟进，之后可在历史记录里恢复"
            value={flags.followupMaxRepliesEnabled}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, followupMaxRepliesEnabled: value }))
            }
          />
          <SettingsInput
            ref={refs.followupMaxReplies}
            label="最多唤醒次数"
            hint={`${LIMITS.followupMaxReplies.min} 到 ${LIMITS.followupMaxReplies.max} 次，默认 ${DEFAULT_SETTINGS.followupMaxReplies}`}
            initialValue={String(values.followupMaxReplies)}
            onChangeText={noop}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="收件箱"
        info="被动收集私聊和群里 @我 的消息，只保存在本机的插件数据目录，并按保留天数自动清理。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启用收件箱"
            value={flags.inboxEnabled}
            onValueChange={(value) => setFlags((current) => ({ ...current, inboxEnabled: value }))}
          />
          <SettingsInput
            ref={refs.inboxPollIntervalSeconds}
            label="检查间隔（秒）"
            hint={`${LIMITS.inboxPollIntervalSeconds.min} 到 ${LIMITS.inboxPollIntervalSeconds.max} 秒，默认 ${DEFAULT_SETTINGS.inboxPollIntervalSeconds}`}
            initialValue={String(values.inboxPollIntervalSeconds)}
            onChangeText={noop}
          />
          <SettingsSwitch
            label="包含私聊"
            value={flags.inboxIncludeP2p}
            onValueChange={(value) => setFlags((current) => ({ ...current, inboxIncludeP2p: value }))}
          />
          <SettingsSwitch
            label="包含群里 @我"
            value={flags.inboxIncludeMentions}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, inboxIncludeMentions: value }))
            }
          />
          <SettingsSwitch
            label="包含群里未 @我 的消息"
            hint="低优先级：只进入收件箱，不计入侧边栏红点，也不会触发自动分诊"
            value={flags.inboxIncludeGroupMessages}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, inboxIncludeGroupMessages: value }))
            }
          />
          <SettingsInput
            ref={refs.inboxGroupAllowlist}
            label="群消息白名单"
            hint="逗号或换行分隔的群名关键词或 chat_id；留空表示不限制"
            initialValue={values.inboxGroupAllowlist}
            onChangeText={noop}
            placeholder="留空收集全部群"
          />
          <SettingsSwitch
            label="过滤机器人消息"
            hint="忽略由机器人或应用发送的消息"
            value={flags.inboxFilterBots}
            onValueChange={(value) => setFlags((current) => ({ ...current, inboxFilterBots: value }))}
          />
          <SettingsInput
            ref={refs.inboxRetentionDays}
            label="保留天数"
            hint={`${LIMITS.inboxRetentionDays.min} 到 ${LIMITS.inboxRetentionDays.max} 天，默认 ${DEFAULT_SETTINGS.inboxRetentionDays}`}
            initialValue={String(values.inboxRetentionDays)}
            onChangeText={noop}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="离线回捞"
        info="关闭 Paseo 或电脑休眠后重新打开时，按这里的设置补拉这段时间的飞书消息。只在上次轮询停下的时间明显早于现在时才触发。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="启动时离线回捞"
            hint="关闭后重新打开时跳过补拉，直接从现在开始，不补历史消息"
            value={flags.catchupOnStartupEnabled}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, catchupOnStartupEnabled: value }))
            }
          />
          <SettingsInput
            ref={refs.catchupMaxHours}
            label="最长回捞时长（小时）"
            hint={`${LIMITS.catchupMaxHours.min} 到 ${LIMITS.catchupMaxHours.max} 小时，默认 ${DEFAULT_SETTINGS.catchupMaxHours}`}
            initialValue={String(values.catchupMaxHours)}
            onChangeText={noop}
          />
          <SettingsSwitch
            label="回捞私聊"
            value={flags.catchupIncludeP2p}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, catchupIncludeP2p: value }))
            }
          />
          <SettingsSwitch
            label="回捞群里 @我"
            value={flags.catchupIncludeMentions}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, catchupIncludeMentions: value }))
            }
          />
          <SettingsSwitch
            label="回捞群里未 @我 的消息"
            hint="低优先级，只在收件箱展示，不计入侧边栏红点"
            value={flags.catchupIncludeGroupMessages}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, catchupIncludeGroupMessages: value }))
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="自动分诊 / 待办梳理"
        info="这里的模型与智能体模板只用于把被动收件箱消息整理成待办记录（可选便宜或额度足的模型/智能体），与后续派给哪个项目会话继续处理无关。"
      >
        <SettingsCard>
          <SettingsSwitch
            label="自动分诊"
            value={flags.inboxAutoTriageEnabled}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, inboxAutoTriageEnabled: value }))
            }
          />
          <SettingsInput
            ref={refs.inboxAutoTriageTargetAgentId}
            label="分诊会话 id"
            hint="优先发给这个已存在的 Paseo 会话"
            initialValue={values.inboxAutoTriageTargetAgentId}
            onChangeText={noop}
            placeholder="留空则不使用已有会话"
          />
          <SettingsInput
            ref={refs.inboxAutoTriageWorkspaceId}
            label="分诊工作区 id"
            hint="没有指定会话时，在这个工作区新建会话处理"
            initialValue={values.inboxAutoTriageWorkspaceId}
            onChangeText={noop}
            placeholder="留空则不新建会话"
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="待办梳理使用的模型"
        info="从本机 Paseo 的智能体模板与模型里直接选，不需要手抄 id。不选时沿用 Paseo 的默认模型。"
      >
        <SettingsCard>
          <SettingsSelect
            label="智能体模板"
            hint="选择后自动带出它的提供方、模型与模式"
            value={triage.profileId}
            options={[
              { label: "不指定模板", value: "" },
              ...(triageOptions?.profiles ?? []).map((profile) => ({
                label: `${profile.name}（${profile.provider}${profile.model ? ` / ${profile.model}` : ""}）`,
                value: profile.id,
              })),
            ]}
            onValueChange={(value) => pickTriage({ profileId: value })}
          />
          <SettingsSelect
            label="提供方"
            hint={triageOptions === null ? "正在读取本机提供方" : "不指定模板时使用这个提供方"}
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
            label="模型"
            hint={
              triage.provider
                ? "选一个更便宜或额度更足的模型"
                : "先选择提供方，再挑模型"
            }
            value={triage.model}
            options={[
              { label: triage.provider ? "默认模型" : "尚未选择提供方", value: "" },
              ...((triageOptions?.providers ?? []).find(
                (provider) => provider.provider === triage.provider,
              )?.models ?? []).map((model) => ({
                label: model.label || model.id,
                value: model.id,
              })),
            ]}
            onValueChange={(value) => pickTriage({ model: value })}
          />
          {triageOptions?.warnings.length ? (
            <SettingsRow label="读取提示" hint={triageOptions.warnings.join("；")} />
          ) : null}
          <SettingsInput
            ref={refs.triageProfileId}
            label="智能体模板 id"
            hint="手动填写时可覆盖上面的选择"
            initialValue={values.triageProfileId}
            onChangeText={(value) => setTriage((current) => ({ ...current, profileId: value }))}
            placeholder="留空使用默认"
          />
          <SettingsInput
            ref={refs.triageProvider}
            label="提供方 id"
            hint="手动填写时可覆盖上面的选择"
            initialValue={values.triageProvider}
            onChangeText={(value) => setTriage((current) => ({ ...current, provider: value }))}
            placeholder="例如某个提供方 id，留空使用默认"
          />
          <SettingsInput
            ref={refs.triageModel}
            label="模型 id"
            hint="手动填写时可覆盖上面的选择"
            initialValue={values.triageModel}
            onChangeText={(value) => setTriage((current) => ({ ...current, model: value }))}
            placeholder="留空使用该提供方的默认模型"
          />
          <SettingsAction
            label="清空待办梳理选择"
            hint="恢复为 Paseo 的默认模型，不影响已派发的消息"
            actionLabel="清空"
            onPress={() => {
              pickTriage({ profileId: "", provider: "", model: "" });
              toast.show("已清空待办梳理的模型选择", { variant: "success" });
            }}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="已静默对话"
        info="静默只会让收件箱跳过这个会话，不会结束正在进行的跟进。到期后自动恢复收集，永久静默需要手动取消。"
      >
        <SettingsCard>
          {muted.length === 0 ? (
            <SettingsRow label="没有静默中的对话" hint="在收件箱卡片上可以静默 24 小时或永久静默" />
          ) : (
            muted.map((item) => (
              <SettingsAction
                key={item.chatId}
                label={item.chatName || item.chatId}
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

      <SettingsSection title="免打扰" info="在设定时段内暂停收件箱拉取，也可以同时暂停跟进检查。">
        <SettingsCard>
          <SettingsSwitch
            label="启用免打扰"
            value={flags.quietHoursEnabled}
            onValueChange={(value) => setFlags((current) => ({ ...current, quietHoursEnabled: value }))}
          />
          <SettingsInput
            ref={refs.quietHoursStart}
            label="开始时间"
            hint="24 小时制 HH:mm，例如 22:00"
            initialValue={values.quietHoursStart}
            onChangeText={noop}
          />
          <SettingsInput
            ref={refs.quietHoursEnd}
            label="结束时间"
            hint="支持跨午夜，例如 22:00 到 09:00"
            initialValue={values.quietHoursEnd}
            onChangeText={noop}
          />
          <SettingsSwitch
            label="免打扰期间暂停跟进"
            hint="开启后跟进检查也一起暂停，恢复时段后自动继续"
            value={flags.quietHoursPauseFollowup}
            onValueChange={(value) =>
              setFlags((current) => ({ ...current, quietHoursPauseFollowup: value }))
            }
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsAction
        label="保存全部设置"
        hint={saveError ?? "修改后点击保存，下一步检查会立即使用新配置"}
        actionLabel={saving ? "保存中" : "保存"}
        disabled={saving}
        onPress={() => void save()}
      />
    </View>
  );
}

export function FeishuSettingsScreen() {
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
      info="通过官方 lark-cli 只读跟踪飞书/Lark 消息，所有状态都保存在本机。"
    >
      <Form
        key={settings.revision}
        values={settings.values}
        saving={settings.saving}
        saveError={settings.saveError}
        onSave={(next) => settings.save(next, settings.revision)}
      />
    </SettingsSection>
  );
}

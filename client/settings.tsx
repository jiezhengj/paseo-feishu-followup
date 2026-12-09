import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import type { SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { testConnection } from "../shared/contracts.ts";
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
    inboxPollIntervalSeconds: useRef<SettingsInputHandle | null>(null),
    inboxRetentionDays: useRef<SettingsInputHandle | null>(null),
    inboxAutoTriageTargetAgentId: useRef<SettingsInputHandle | null>(null),
    inboxAutoTriageWorkspaceId: useRef<SettingsInputHandle | null>(null),
    quietHoursStart: useRef<SettingsInputHandle | null>(null),
    quietHoursEnd: useRef<SettingsInputHandle | null>(null),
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
      quietHoursEnabled: flags.quietHoursEnabled,
      quietHoursStart: start,
      quietHoursEnd: end,
      quietHoursPauseFollowup: flags.quietHoursPauseFollowup,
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
        title="自动分诊"
        info="开启后，新到的高优消息会自动交给指定会话或工作区梳理一次；关闭时完全不消耗模型额度。"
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

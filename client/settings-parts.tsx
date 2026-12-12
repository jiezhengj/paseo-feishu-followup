import { Pressable, Text, View } from "react-native";
import { useAgent, useWorkspace } from "@getpaseo/plugin/client";
import type { AgentRef, WorkspaceRef } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, SettingsAction, SettingsRow, TextInput } from "@getpaseo/plugin/client/ui";
import type { PublicAgentTarget, PublicGroupBinding } from "../shared/contracts.ts";
import { shortId } from "./format.ts";

export const Hairline = ({ theme }: { theme: PluginTheme }) => (
  <View style={{ height: 1, backgroundColor: theme.colors.border }} />
);

export const SurfaceCard = ({ theme, children }: { theme: PluginTheme; children: React.ReactNode }) => (
  <View
    style={{
      borderRadius: 12,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
      overflow: "hidden",
    }}
  >
    {children}
  </View>
);

export function CompactInput({
  theme,
  value,
  onChangeText,
  onBlur,
  placeholder,
  unit,
  width = 64,
  numeric = false,
}: {
  theme: PluginTheme;
  value: string;
  onChangeText(next: string): void;
  onBlur?(): void;
  placeholder?: string;
  unit?: string;
  width?: number | "full";
  numeric?: boolean;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: width === "full" ? 1 : undefined }}>
      <TextInput
        value={value}
        onChangeText={onChangeText}
        onBlur={onBlur}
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
        }}
      />
      {unit ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{unit}</Text> : null}
    </View>
  );
}

export function LabeledInput({
  theme,
  label,
  value,
  onChangeText,
  onBlur,
  placeholder,
}: {
  theme: PluginTheme;
  label: string;
  value: string;
  onChangeText(next: string): void;
  onBlur(): void;
  placeholder?: string;
}) {
  return (
    <View style={{ flex: 1, gap: 4 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "500" }}>{label}</Text>
      <CompactInput
        theme={theme}
        value={value}
        onChangeText={onChangeText}
        onBlur={onBlur}
        placeholder={placeholder}
        width="full"
      />
    </View>
  );
}

export function PresetChip({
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
        borderRadius: 8,
        borderWidth: 1,
        borderColor: active ? theme.colors.foregroundMuted : theme.colors.border,
        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
      }}
    >
      <Text
        style={{
          color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
          fontSize: 12,
          fontWeight: active ? "600" : "400",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function PresetNumberRow({
  theme,
  label,
  hint,
  value,
  onSelectPreset,
  onTypeValue,
  onBlur,
  presets,
  unit,
}: {
  theme: PluginTheme;
  label: string;
  hint?: string;
  value: string;
  onSelectPreset(next: string): void;
  onTypeValue(next: string): void;
  onBlur(): void;
  presets: ReadonlyArray<{ label: string; value: string }>;
  unit: string;
}) {
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 8 }}>
      <View style={{ gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>{label}</Text>
        {hint ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text> : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {presets.map((p) => (
          <PresetChip
            key={p.value}
            theme={theme}
            label={p.label}
            active={value.trim() === p.value}
            onPress={() => onSelectPreset(p.value)}
          />
        ))}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginLeft: 4 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>自定义</Text>
          <CompactInput theme={theme} value={value} onChangeText={onTypeValue} onBlur={onBlur} unit={unit} numeric />
        </View>
      </View>
    </View>
  );
}

export function MessageTypeTiles({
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
  onToggleP2p(): void;
  onToggleMentions(): void;
  onToggleGroup(): void;
}) {
  const tiles = [
    { key: "p2p", title: "私聊消息", sub: "高优先 · 计入红点", icon: "MessageCircle", active: p2p, onPress: onToggleP2p },
    { key: "mention", title: "群里 @我", sub: "中优先 · 计入红点", icon: "AtSign", active: mentions, onPress: onToggleMentions },
    { key: "group", title: "群动态（未 @我）", sub: "低优先 · 静默留档", icon: "Users", active: groupMessages, onPress: onToggleGroup },
  ];
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 8 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>消息范围与优先级</Text>
      <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
        {tiles.map((tile) => (
          <Pressable
            key={tile.key}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: tile.active }}
            accessibilityLabel={tile.title}
            onPress={tile.onPress}
            style={{
              flex: compact ? undefined : 1,
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: tile.active ? theme.colors.foregroundMuted : theme.colors.border,
              backgroundColor: tile.active ? theme.colors.surface2 : theme.colors.surface0,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon
                  name={tile.icon}
                  size={14}
                  color={tile.active ? theme.colors.foreground : theme.colors.foregroundMuted}
                />
                <Text
                  style={{
                    color: tile.active ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: 13,
                    fontWeight: tile.active ? "600" : "500",
                  }}
                >
                  {tile.title}
                </Text>
              </View>
              {tile.active ? <Icon name="Check" size={14} color={theme.colors.accent} /> : null}
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{tile.sub}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const TARGET_STATUS_LABELS: Record<string, string> = {
  running: "正在处理",
  idle: "空闲",
  initializing: "启动中",
  error: "出错",
  closed: "已结束",
};

/** One session row in a settings picker, driven by the daemon's target list. */
export function AgentTargetChoice({
  target,
  active,
  onPress,
}: {
  target: PublicAgentTarget;
  active: boolean;
  onPress(): void;
}) {
  const title = target.title.trim() || `会话 ${shortId(target.id)}`;
  const detail = [
    TARGET_STATUS_LABELS[target.status] ?? target.status,
    target.projectName || target.workspaceName,
    target.provider,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <SettingsAction
      label={title}
      hint={detail || `ID: ${shortId(target.id)}`}
      actionLabel={active ? "已选" : "选择"}
      onPress={onPress}
    />
  );
}

export function WorkspaceChoice({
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
  const detail = workspace ? [workspace.projectDisplayName, workspace.directory].filter(Boolean).join(" · ") : "";
  return (
    <SettingsAction
      label={title}
      hint={detail || `ID: ${shortId(workspaceRef.id)}`}
      actionLabel={active ? "已选" : "选择"}
      onPress={onPress}
    />
  );
}

export const ResolvedAgentLabel = ({ agentId }: { agentId: string }) => {
  const agent = useAgent(agentId);
  return <Text>{agent?.title?.trim() || `已保存会话 (${shortId(agentId)})`}</Text>;
};

export const ResolvedWorkspaceLabel = ({ workspaceId }: { workspaceId: string }) => {
  const workspace = useWorkspace(workspaceId);
  return <Text>{workspace?.title?.trim() || workspace?.name || `已保存工作区 (${shortId(workspaceId)})`}</Text>;
};

export function BindingRowItem({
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
  const hint = [
    `派往：${agent?.title?.trim() || `会话 ${shortId(binding.targetAgentId)}`}`,
    binding.triggerOnMention ? "@我 时唤醒" : "",
    binding.triggerOnAllMessages ? "全部消息唤醒" : "",
    binding.replyMode === "agent_can_reply" ? "允许直接回复" : "仅拟草稿",
    `已触发 ${binding.triggerCount} 次`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <SettingsRow label={`${binding.chatName || shortId(binding.chatId)}${binding.enabled ? "" : "（已停用）"}`} hint={hint}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <Pressable onPress={onToggle} hitSlop={6}>
          <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: "600" }}>
            {binding.enabled ? "停用" : "启用"}
          </Text>
        </Pressable>
        <Pressable onPress={onEdit} hitSlop={6}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13 }}>编辑</Text>
        </Pressable>
      </View>
    </SettingsRow>
  );
}

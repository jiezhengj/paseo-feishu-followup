import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginTheme } from "@getpaseo/plugin";
import { listAgentTargets } from "../shared/contracts.ts";
import type { PublicAgentTarget } from "../shared/contracts.ts";
import { shortId } from "./format.ts";

export interface AgentTargetsState {
  targets: PublicAgentTarget[];
  warnings: string[];
  /** Sessions matching the current filter, before the page slice. */
  total: number;
  /** Sub-agent sessions filtered out because they are not offered by default. */
  hiddenSubagents: number;
  includeSubagents: boolean;
  setIncludeSubagents(next: boolean): void;
  loading: boolean;
}

const STATUS_LABELS: Record<string, string> = {
  running: "正在处理",
  idle: "空闲",
  initializing: "启动中",
  error: "出错",
  closed: "已结束",
};

/**
 * Reads the sessions the daemon can hand work to. The plugin's own agent
 * snapshot is deliberately not used: it only carries sessions the host already
 * has loaded, which is why a long-lived Paseo with a lot of finished sessions
 * showed almost nothing to pick.
 */
export function useAgentTargets(limit = 200): AgentTargetsState {
  const rpc = useRpc(listAgentTargets);
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [state, setState] = useState<Omit<AgentTargetsState, "includeSubagents" | "setIncludeSubagents">>({
    targets: [],
    warnings: [],
    total: 0,
    hiddenSubagents: 0,
    loading: true,
  });

  useEffect(() => {
    let alive = true;
    setState((current) => ({ ...current, loading: true }));
    void rpc({ includeSubagents, limit })
      .then((result) => {
        if (!alive) return;
        setState({
          targets: result.targets,
          warnings: result.warnings,
          total: result.total,
          hiddenSubagents: result.hiddenSubagents,
          loading: false,
        });
      })
      .catch(() => {
        if (!alive) return;
        setState({
          targets: [],
          warnings: ["读取会话列表失败"],
          total: 0,
          hiddenSubagents: 0,
          loading: false,
        });
      });
    return () => {
      alive = false;
    };
    // The rpc handle is stable for the lifetime of the surface.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limit, includeSubagents]);

  return { ...state, includeSubagents, setIncludeSubagents };
}

/** Sub-agent sessions are noise for dispatching, so they are opt-in. */
export function SubagentToggle({
  theme,
  include,
  hidden,
  onChange,
}: {
  theme: PluginTheme;
  include: boolean;
  hidden: number;
  onChange(next: boolean): void;
}) {
  if (hidden === 0 && !include) return null;
  return (
    <Pressable
      onPress={() => onChange(!include)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingVertical: 4,
      }}
    >
      <Icon
        name={include ? "CheckSquare" : "Square"}
        size={14}
        color={include ? theme.colors.accent : theme.colors.foregroundMuted}
      />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {include
          ? "包含 Agent 调起的子会话"
          : `已隐藏 ${hidden} 个 Agent 调起的子会话（点此显示）`}
      </Text>
    </Pressable>
  );
}

function matches(target: PublicAgentTarget, query: string): boolean {
  if (!query) return true;
  const haystack = [target.title, target.projectName, target.workspaceName, target.cwd, target.id]
    .join(" ")
    .toLowerCase();
  return haystack.includes(query);
}

export interface TargetSearch {
  query: string;
  setQuery(next: string): void;
  filtered: PublicAgentTarget[];
}

/** One search box shared by every surface that lets the user pick a session. */
export function useTargetSearch(targets: readonly PublicAgentTarget[]): TargetSearch {
  const [query, setQuery] = useState("");
  const normalized = query.trim().toLowerCase();
  const filtered = useMemo(
    () => targets.filter((target) => matches(target, normalized)),
    [targets, normalized],
  );
  return { query, setQuery, filtered };
}

export function TargetSearchField({
  theme,
  query,
  onChange,
  total,
}: {
  theme: PluginTheme;
  query: string;
  onChange(next: string): void;
  total: number;
}) {
  return (
    <TextInput
      value={query}
      onChangeText={onChange}
      placeholder={`搜索会话标题、项目或目录（共 ${total} 个）`}
      placeholderTextColor={theme.colors.foregroundMuted}
      style={{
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
  );
}

/**
 * A searchable list of sessions to pick from. Closed sessions stay in the list
 * — sending to one resumes it — and are labelled so the choice is not a
 * surprise.
 */
export function AgentTargetPicker({
  theme,
  targets,
  loading = false,
  warnings = [],
  selectedId = "",
  onSelect,
  emptyText = "没有可派发的会话",
  maxRows = 60,
  total,
  hiddenSubagents = 0,
  includeSubagents = false,
  onIncludeSubagentsChange,
}: {
  theme: PluginTheme;
  targets: readonly PublicAgentTarget[];
  total?: number;
  hiddenSubagents?: number;
  includeSubagents?: boolean;
  onIncludeSubagentsChange?: (next: boolean) => void;
  loading?: boolean;
  warnings?: readonly string[];
  selectedId?: string;
  onSelect(id: string): void;
  emptyText?: string;
  maxRows?: number;
}) {
  const { query, setQuery, filtered } = useTargetSearch(targets);
  const shown = filtered.slice(0, maxRows);

  return (
    <View style={{ gap: 8 }}>
      <TargetSearchField
        theme={theme}
        query={query}
        onChange={setQuery}
        total={total ?? targets.length}
      />
      {onIncludeSubagentsChange ? (
        <SubagentToggle
          theme={theme}
          include={includeSubagents}
          hidden={hiddenSubagents}
          onChange={onIncludeSubagentsChange}
        />
      ) : null}
      {warnings.map((warning) => (
        <Text key={warning} style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          {warning}
        </Text>
      ))}
      {loading && targets.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>正在读取会话…</Text>
      ) : null}
      {!loading && targets.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{emptyText}</Text>
      ) : null}
      {targets.length > 0 && filtered.length === 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>没有匹配的会话</Text>
      ) : null}
      {shown.map((target) => {
        const selected = target.id === selectedId;
        const statusLabel = STATUS_LABELS[target.status] ?? target.status;
        const detail = [
          target.parentAgentId !== "" ? "子会话" : "",
          target.projectName || target.workspaceName,
          target.provider,
        ]
          .filter((part) => Boolean(part))
          .join(" · ");
        return (
          <Pressable
            key={target.id}
            onPress={() => onSelect(target.id)}
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: selected ? theme.colors.accent : theme.colors.border,
              backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
            }}
          >
            <View style={{ flex: 1, gap: 3 }}>
              <Text
                style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}
                numberOfLines={1}
              >
                {target.title.trim() || `会话 ${shortId(target.id)}`}
              </Text>
              <Text
                style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}
                numberOfLines={1}
              >
                {[statusLabel, detail || `ID: ${shortId(target.id)}`].filter(Boolean).join(" · ")}
              </Text>
            </View>
            {selected ? <Icon name="Check" size={16} color={theme.colors.accent} /> : null}
          </Pressable>
        );
      })}
      {filtered.length > shown.length ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          还有 {filtered.length - shown.length} 个会话，输入关键词继续缩小范围
        </Text>
      ) : null}
    </View>
  );
}

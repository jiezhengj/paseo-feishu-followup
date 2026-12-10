import { useState } from "react";
import { Text, View } from "react-native";
import { useSubscription } from "@getpaseo/plugin/client";
import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { stateStream } from "../shared/contracts.ts";
import type { PublicState } from "../shared/contracts.ts";

const SCREEN_ID = "feishu-followup";

export function FeishuSidebarItem({ theme, layout, currentScreen, openScreen }: PluginSidebarItemProps) {
  const [state, setState] = useState<PublicState | null>(null);
  useSubscription(stateStream, {}, setState);

  // Low priority group traffic never raises the sidebar badge.
  const newInbox = state?.counts.newBadgeInbox ?? 0;
  const active = state?.counts.activeFollowups ?? 0;
  const badge = newInbox > 0 ? newInbox : 0;

  return (
    <SidebarRow
      icon="MessageSquareDot"
      label="飞书跟进"
      active={currentScreen?.screenId === SCREEN_ID}
      onPress={() => openScreen({ screenId: SCREEN_ID })}
      trailing={
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {badge > 0 ? (
            <View
              style={{
                minWidth: 18,
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 9,
                backgroundColor: theme.colors.accent,
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {badge > 99 ? "99+" : badge}
              </Text>
            </View>
          ) : null}
          {active > 0 && layout.compact === false ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>跟进 {active}</Text>
          ) : null}
        </View>
      }
    />
  );
}

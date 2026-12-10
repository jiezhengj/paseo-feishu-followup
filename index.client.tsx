import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FeishuComposerPill, FeishuWorkspaceBadge } from "./client/badges.tsx";
import { FeishuFollowupScreen } from "./client/screen.tsx";
import { FeishuSettingsScreen } from "./client/settings.tsx";
import { FeishuSidebarItem } from "./client/sidebar.tsx";

export default function contribute(client: PluginClientContext) {
  const cleanupScreen = client.addScreen({
    id: "feishu-followup",
    title: "飞书跟进",
    Component: FeishuFollowupScreen,
  });

  const cleanupSidebar = client.addSidebarHeaderItem({
    id: "feishu-followup-sidebar",
    title: "飞书跟进",
    Component: FeishuSidebarItem,
  });

  const cleanupSettings = client.addSettingsScreen({
    id: "feishu-followup-settings",
    title: "飞书跟进与收件箱",
    icon: "Settings",
    Component: FeishuSettingsScreen,
  });

  const cleanupWorkspaceBadge = client.addWorkspaceRowBadgeItem({
    id: "feishu-followup-workspace-badge",
    title: "飞书",
    icon: "MessageSquareDot",
    Component: FeishuWorkspaceBadge,
  });

  const cleanupComposerPill = client.addComposerPillItem({
    id: "feishu-followup-composer-pill",
    title: "飞书跟进",
    Component: FeishuComposerPill,
  });

  return () => {
    cleanupComposerPill();
    cleanupWorkspaceBadge();
    cleanupSettings();
    cleanupSidebar();
    cleanupScreen();
  };
}

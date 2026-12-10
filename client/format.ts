export function formatRelativeTime(epochMs: number, now: number = Date.now()): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return "未知";
  const diff = Math.max(0, now - epochMs);
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return new Date(epochMs).toLocaleDateString();
}

export function formatClock(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return "";
  const date = new Date(epochMs);
  const pad = (value: number) => (value < 10 ? `0${value}` : String(value));
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function previewText(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max)}…`;
}

export function followupStatusLabel(status: string): string {
  if (status === "active") return "跟进中";
  if (status === "timed_out") return "已超时";
  if (status === "closed") return "已结束";
  return status;
}

export function inboxStatusLabel(status: string): string {
  if (status === "new") return "待处理";
  if (status === "done") return "已办";
  if (status === "ignored") return "已忽略";
  return status;
}

export function sourceLabel(source: string): string {
  if (source === "explicit") return "指定会话";
  if (source === "parent-label") return "父级会话";
  if (source === "parent-context") return "父级会话";
  return "当前会话";
}

export function chatKindLabel(chatType: string, isMention: boolean): string {
  if (chatType === "p2p") return "私聊";
  if (isMention) return "群 @我";
  return "群动态";
}

export function shortId(id: string, length = 8): string {
  const clean = id.trim();
  if (!clean) return "";
  return clean.length <= length ? clean : clean.slice(0, length);
}

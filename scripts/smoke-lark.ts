#!/usr/bin/env node
/**
 * Read-only smoke test for the official lark-cli integration.
 *
 * It never writes to Feishu: it only checks the logged-in identity and reads a
 * small window of messages. Run it after `lark-cli auth login --as user`.
 *
 *   node scripts/smoke-lark.ts
 *   node scripts/smoke-lark.ts --profile work
 *   node scripts/smoke-lark.ts --chat-id oc_xxx
 */

import { createLarkClient } from "../server/lark-client.ts";

interface Options {
  profile: string;
  cliPath: string;
  chatId: string;
  minutes: number;
}

function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    profile: "",
    cliPath: "lark-cli",
    chatId: "",
    minutes: 120,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    switch (flag) {
      case "--profile":
        if (!value) throw new Error("--profile needs a value");
        options.profile = value;
        index += 1;
        break;
      case "--cli":
        if (!value) throw new Error("--cli needs a value");
        options.cliPath = value;
        index += 1;
        break;
      case "--chat-id":
        if (!value) throw new Error("--chat-id needs a value");
        options.chatId = value;
        index += 1;
        break;
      case "--minutes": {
        if (!value) throw new Error("--minutes needs a value");
        const minutes = Number.parseInt(value, 10);
        if (!Number.isFinite(minutes) || minutes <= 0) {
          throw new Error("--minutes must be a positive integer");
        }
        options.minutes = minutes;
        index += 1;
        break;
      }
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${flag}`);
    }
  }

  return options;
}

function printHelp(): void {
  console.log(`Read-only lark-cli smoke test.

Options:
  --profile <name>   lark-cli profile to use. Omit to use the default profile.
  --cli <path>       lark-cli executable, default "lark-cli".
  --chat-id <id>     Read one chat instead of searching recent messages.
  --minutes <n>      Search window in minutes, default 120.
  -h, --help         Show this help.
`);
}

function mask(value: string): string {
  const text = value.trim();
  if (text.length <= 4) return text;
  return `${text.slice(0, 2)}***${text.slice(-2)}`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const client = createLarkClient({ cliPath: options.cliPath, profile: options.profile });

  console.log(`使用 lark-cli：${options.cliPath}`);
  console.log(`profile：${options.profile || "默认（不传 --profile）"}`);

  const identity = await client.whoami();
  console.log(`登录身份：${identity.userName || "未知"}（${mask(identity.openId)}）`);
  console.log(`token 状态：${identity.tokenStatus || "未知"}`);
  if (
    identity.tokenStatus &&
    identity.tokenStatus !== "ready" &&
    identity.tokenStatus !== "valid" &&
    identity.tokenStatus !== "needs_refresh"
  ) {
    console.log("提示：token 尚未就绪，请先运行 lark-cli auth login --as user");
  }

  const now = Date.now();
  const startTime = now - options.minutes * 60 * 1000;

  if (options.chatId) {
    const messages = await client.listChatMessages({
      chatId: options.chatId,
      startTime,
      endTime: now,
      pageSize: 20,
    });
    console.log(`会话 ${options.chatId} 最近 ${options.minutes} 分钟读到 ${messages.length} 条消息。`);
    for (const message of messages.slice(0, 5)) {
      const preview = message.content.replace(/\s+/g, " ").slice(0, 40);
      console.log(
        `  ${message.createTime} ${message.senderName || mask(message.senderId)}：${preview}`,
      );
    }
  } else {
    const direct = await client.searchMessages({
      chatType: "p2p",
      startTime,
      endTime: now,
      pageSize: 20,
    });
    const mentions = await client.searchMessages({
      chatType: "group",
      isAtMe: true,
      startTime,
      endTime: now,
      pageSize: 20,
    });
    console.log(`最近 ${options.minutes} 分钟：私聊 ${direct.length} 条，群 @我 ${mentions.length} 条。`);
    const statuses = await client.getMessagesReadStatus(
      [...direct, ...mentions].slice(0, 10).map((message) => message.messageId),
    );
    if (statuses === null) {
      console.log("已读状态接口不可用，插件运行时也会跳过它。");
    } else {
      console.log(`已读状态接口可用，返回 ${statuses.size} 条状态。`);
    }
  }

  console.log("只读冒烟完成：没有发送、修改或删除任何飞书数据。");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

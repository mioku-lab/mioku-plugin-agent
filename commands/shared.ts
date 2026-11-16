import type { MessageEvent } from "mioku";
import { identityOf } from "../core/identity";

export async function reply(event: MessageEvent, text: string): Promise<void> {
  await event.reply(text, true);
}

/** 返回会话作用域键；非私聊/无用户 id 时已回复并返回空串 */
export async function requireUser(event: MessageEvent): Promise<string> {
  const identity = identityOf(event);
  if (!identity.userId) {
    await reply(event, "agent 命令需要在私聊中使用");
  }
  return identity.scope;
}

export function formatTime(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function sessionLabel(session: {
  title: string;
  sessionId: string;
  updatedAt: number;
  messageCount?: number;
}): string {
  const title = session.title || "(未命名)";
  const count =
    session.messageCount !== undefined ? `，${session.messageCount} 条` : "";
  return `${title}（${formatTime(session.updatedAt)}${count}）`;
}

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Bot, MessageSegment, MessageTarget, MiokuContext } from "mioku";

/** 路径发送失败后走 base64 的体积上限，避免把整台机器读进内存 */
const BASE64_FALLBACK_MAX_BYTES = 64 * 1024 * 1024;

export function isLocalFilePath(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

export function normalizeImageSource(file: string): string {
  const value = String(file ?? "").trim();
  if (!value) return value;
  if (/^(?:file|base64|data|https?):/i.test(value)) return value;
  if (isLocalFilePath(value)) return `file://${value}`;
  return value;
}

export async function sendImageSource(
  ctx: MiokuContext,
  bot: Bot,
  target: MessageTarget,
  source: string,
  prefix: MessageSegment[] = [],
): Promise<boolean> {
  const value = String(source ?? "").trim();
  if (!value) return false;
  try {
    if (isLocalFilePath(value)) {
      const buffer = await fsp.readFile(value);
      await bot.sendMessage(target, [...prefix, ctx.segment.image(buffer)]);
      return true;
    }
    await bot.sendMessage(target, [
      ...prefix,
      ctx.segment.image(normalizeImageSource(value)),
    ]);
    return true;
  } catch (err) {
    ctx.logger.warn(`[agent] failed to send image ${value}: ${err}`);
    return false;
  }
}

/** 先按路径发送；bot 与文件不在同一台机器时退化为 base64 */
export async function sendLocalFile(
  ctx: MiokuContext,
  bot: Bot,
  target: MessageTarget,
  filePath: string,
  name: string,
): Promise<boolean> {
  const displayName = name || path.basename(filePath);
  try {
    await bot.sendMessage(target, [
      ctx.segment.file(filePath, { name: displayName }),
    ]);
    return true;
  } catch (err) {
    if (!isLocalFilePath(filePath)) throw err;
    ctx.logger.debug(
      `[agent] file path send failed, retrying as base64: ${err}`,
    );
  }

  const stat = await fsp.stat(filePath);
  if (stat.size > BASE64_FALLBACK_MAX_BYTES) {
    throw new Error(
      `文件 ${displayName} 有 ${(stat.size / 1024 / 1024).toFixed(1)}MB，超过 base64 兜底上限 ${BASE64_FALLBACK_MAX_BYTES / 1024 / 1024}MB`,
    );
  }
  const buffer = await fsp.readFile(filePath);
  try {
    await bot.sendMessage(target, [
      ctx.segment.file(buffer, { name: displayName }),
    ]);
    return true;
  } catch (err) {
    throw new Error(`文件发送失败：路径发送失败，base64 发送也失败（${err}）`);
  }
}

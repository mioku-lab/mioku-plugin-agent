import { UnsupportedCapabilityError } from "mioku";
import type {
  Bot,
  ForwardSendNode,
  ForwardSendOptions,
  MessageSegment,
  MessageTarget,
} from "mioku";

export interface ForwardDelivery {
  ctx: { logger: { warn(message: string): void } };
  bot: Bot;
  target: MessageTarget;
  nodes: ForwardSendNode[];
  display: ForwardSendOptions;
  fallback: MessageSegment[];
  label: string;
}

/** 合并转发优先，适配器不支持时退化为普通消息 */
export async function sendForwardWithFallback(
  delivery: ForwardDelivery,
): Promise<"forward" | "fallback" | "failed"> {
  try {
    await delivery.bot.sendForward(
      delivery.target,
      delivery.nodes,
      delivery.display,
    );
    return "forward";
  } catch (err) {
    if (!(err instanceof UnsupportedCapabilityError)) {
      delivery.ctx.logger.warn(
        `[agent] ${delivery.label} 合并转发失败，改用文本: ${err}`,
      );
    }
  }
  try {
    await delivery.bot.sendMessage(delivery.target, delivery.fallback);
    return "fallback";
  } catch (err) {
    delivery.ctx.logger.warn(
      `[agent] ${delivery.label} 文本兜底发送失败: ${err}`,
    );
    return "failed";
  }
}

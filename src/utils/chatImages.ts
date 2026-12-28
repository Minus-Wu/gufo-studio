import { ChatMessage } from '../types';

export interface ConversationImageEntry {
  id: string;
  messageId: string;
  imageIndex: number;
  role: ChatMessage['role'];
  timestamp: number;
  url: string;
  name: string;
  sourcePath?: string;
}

export function makeChatImageId(messageId: string, imageIndex: number): string {
  return `${messageId}::${imageIndex}`;
}

export function extractImageBasename(name: string | undefined, fallback: string): string {
  if (!name) return fallback;
  const trimmed = name.trim();
  if (!trimmed) return fallback;
  const parts = trimmed.split(/[\\/]/);
  const last = parts[parts.length - 1]?.trim();
  return last || fallback;
}

/** 依時間順序收集對話中所有使用者與助理訊息內嵌的圖片。 */
export function collectConversationImages(messages: ChatMessage[]): ConversationImageEntry[] {
  const entries: ConversationImageEntry[] = [];
  for (const msg of messages) {
    if (msg.id === 'welcome' || !msg.images || msg.images.length === 0) continue;
    for (let idx = 0; idx < msg.images.length; idx++) {
      const img = msg.images[idx];
      if (!img?.url) continue;
      entries.push({
        id: makeChatImageId(msg.id, idx),
        messageId: msg.id,
        imageIndex: idx,
        role: msg.role,
        timestamp: msg.timestamp,
        url: img.url,
        name: extractImageBasename(img.name || img.sourcePath, `image-${entries.length + 1}.png`),
        sourcePath: img.sourcePath,
      });
    }
  }
  return entries;
}

/** 依位移切換圖片索引並限制在合法範圍 `[0, total - 1]`。 */
export function stepConversationImageIndex(
  current: number,
  total: number,
  delta: number,
): number {
  if (total <= 0) return -1;
  return Math.max(0, Math.min(total - 1, current + delta));
}

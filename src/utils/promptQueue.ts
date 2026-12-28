import { MessageImage } from '../types';

export interface QueuedCodePrompt {
  id: string;
  text: string;
  attachedPaths: string[];
  images: MessageImage[];
  createdAt: number;
}

/** 將新指令加入佇列尾端（不改變原陣列）。 */
export function enqueuePrompt(
  queue: readonly QueuedCodePrompt[],
  item: QueuedCodePrompt,
): QueuedCodePrompt[] {
  return [...queue, item];
}

/** 取出佇列最前面的指令（FIFO），回傳取出的項目與剩餘佇列。 */
export function dequeuePrompt(queue: readonly QueuedCodePrompt[]): {
  item: QueuedCodePrompt | null;
  rest: QueuedCodePrompt[];
} {
  if (queue.length === 0) {
    return { item: null, rest: [] };
  }
  return { item: queue[0], rest: queue.slice(1) };
}

/** 依 ID 移除指定排程指令。 */
export function removeQueuedPrompt(
  queue: readonly QueuedCodePrompt[],
  id: string,
): QueuedCodePrompt[] {
  return queue.filter((item) => item.id !== id);
}

/** 將指定排程指令往前移動一格（若已是第一筆則維持不變）。 */
export function moveQueuedPromptUp(
  queue: readonly QueuedCodePrompt[],
  id: string,
): QueuedCodePrompt[] {
  const idx = queue.findIndex((item) => item.id === id);
  if (idx <= 0) return [...queue];
  const next = [...queue];
  [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
  return next;
}

/** 產生佇列項目的精簡單行預覽文字。 */
export function formatQueuedSummary(item: QueuedCodePrompt, maxChars = 90): string {
  const flat = item.text.replace(/\s+/g, ' ').trim();
  if (flat) {
    return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
  }
  if (item.images.length > 0) {
    return `[${item.images.length} 張圖片]`;
  }
  if (item.attachedPaths.length > 0) {
    return item.attachedPaths.map((p) => `@${p}`).join(' ');
  }
  return '';
}

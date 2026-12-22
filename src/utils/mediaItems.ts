import { invoke } from '@tauri-apps/api/core';
import { AudioFormat, MediaDraft, MediaItem } from '../types';

const MIME_TYPES: Record<AudioFormat, string> = { wav: 'audio/wav', mp3: 'audio/mpeg' };

/**
 * 儲存作品的請求內容：4 位元組的 JSON 長度（little-endian）、JSON、音訊。
 * 音樂檔可達數十 MB，因此不轉成 Base64；格式要與後端的 `parse_media_upload` 一致。
 */
export async function encodeMediaUpload(
  draft: MediaDraft,
  audio: Blob | null,
): Promise<Uint8Array> {
  const meta = new TextEncoder().encode(JSON.stringify(draft));
  const audioBytes = audio ? new Uint8Array(await audio.arrayBuffer()) : new Uint8Array();
  const body = new Uint8Array(4 + meta.length + audioBytes.length);
  new DataView(body.buffer).setUint32(0, meta.length, true);
  body.set(meta, 4);
  body.set(audioBytes, 4 + meta.length);
  return body;
}

/** 未儲存的作品直接使用記憶體中的音訊，其他從磁碟讀取。 */
export async function loadMediaAudio(item: MediaItem): Promise<Blob> {
  if (item.audio) return item.audio;
  const bytes = await invoke<ArrayBuffer>('media_read_audio', { id: item.id });
  return new Blob([bytes], { type: MIME_TYPES[item.format ?? 'wav'] });
}

export function downloadBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

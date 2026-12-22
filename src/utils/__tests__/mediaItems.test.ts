import { describe, expect, it, vi } from 'vitest';
import { MediaItem } from '../../types';
import { encodeMediaUpload, loadMediaAudio } from '../mediaItems';

const invokeMock = vi.fn();
vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const draft = {
  kind: 'speech' as const,
  projectId: 'p1',
  prompt: '你好',
  format: 'wav' as const,
  details: { voice: 'serena' },
  elapsedMs: 10,
};

describe('mediaItems', () => {
  it('依序寫入 JSON 長度、JSON 與音訊', async () => {
    const body = await encodeMediaUpload(draft, new Blob(['RIFF']));
    const length = new DataView(body.buffer).getUint32(0, true);
    expect(JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)))).toEqual(draft);
    expect(new TextDecoder().decode(body.subarray(4 + length))).toBe('RIFF');
  });

  it('未儲存的作品不讀取磁碟', async () => {
    const item: MediaItem = { ...draft, id: 'a', createdAt: 1 };
    const audio = new Blob(['x']);
    expect(await loadMediaAudio({ ...item, unsaved: true, audio })).toBe(audio);
    expect(invokeMock).not.toHaveBeenCalled();

    invokeMock.mockResolvedValue(new ArrayBuffer(3));
    const loaded = await loadMediaAudio({ ...item, format: 'mp3' });
    expect([loaded.size, loaded.type]).toEqual([3, 'audio/mpeg']);
    expect(invokeMock).toHaveBeenCalledWith('media_read_audio', { id: 'a' });
  });
});

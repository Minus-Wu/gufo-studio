import { describe, expect, it, vi } from 'vitest';
import { raceAbort } from '../abort';

describe('raceAbort', () => {
  it('passes through the result and removes its listener', async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    await expect(raceAbort(Promise.resolve(1), controller.signal)).resolves.toBe(1);
    await Promise.resolve();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('passes through the original error', async () => {
    const error = new Error('boom');
    await expect(raceAbort(Promise.reject(error), new AbortController().signal)).rejects.toBe(error);
  });

  it('stops waiting as soon as the signal aborts', async () => {
    const controller = new AbortController();
    const pending = raceAbort(new Promise(() => {}), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects immediately when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      raceAbort(Promise.reject(new Error('late failure')), controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});

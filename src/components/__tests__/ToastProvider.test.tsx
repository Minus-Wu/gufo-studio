import React, { useEffect, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { ToastProvider, useChoice, useConfirm, useToast } from '../ToastProvider';

const TestHarness: React.FC = () => {
  const toast = useToast();
  const confirm = useConfirm();
  const [confirmResult, setConfirmResult] = useState<string>('none');

  return (
    <div>
      <button type="button" onClick={() => toast.success('操作成功通知')}>
        Show Toast
      </button>
      <button
        type="button"
        onClick={async () => {
          const ok = await confirm({
            title: '刪除確認',
            message: '確定要刪除嗎？',
          });
          setConfirmResult(String(ok));
        }}
      >
        Open Confirm
      </button>
      <span data-testid="confirm-result">{confirmResult}</span>
    </div>
  );
};

describe('ToastProvider', () => {
  beforeEach(() => {
    useStudioStore.setState({ locale: 'zh-TW' });
  });

  it('shows and dismisses toast notifications', () => {
    render(
      <ToastProvider>
        <TestHarness />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByText('Show Toast'));
    expect(screen.getByText('操作成功通知')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '關閉通知' }));
    expect(screen.queryByText('操作成功通知')).not.toBeInTheDocument();
  });

  it('resolves confirm dialog with true, false, and Escape', async () => {
    render(
      <ToastProvider>
        <TestHarness />
      </ToastProvider>,
    );

    fireEvent.click(screen.getByText('Open Confirm'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '確定' }));
    await waitFor(() => expect(screen.getByTestId('confirm-result')).toHaveTextContent('true'));

    fireEvent.click(screen.getByText('Open Confirm'));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.getByTestId('confirm-result')).toHaveTextContent('false'));

    fireEvent.click(screen.getByText('Open Confirm'));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.getByTestId('confirm-result')).toHaveTextContent('false'));
  });
});

describe('useChoice', () => {
  const api: { choose?: ReturnType<typeof useChoice> } = {};
  const Probe = () => {
    const choose = useChoice();
    useEffect(() => {
      api.choose = choose;
    }, [choose]);
    return null;
  };
  const ask = (signal?: AbortSignal) => {
    let result!: Promise<string | null>;
    act(() => {
      result = api.choose!({
        message: '要怎麼做？',
        choices: [
          { value: 'a', label: '選項一' },
          { value: 'b', label: '選項二' },
          { value: 'c', label: '選項三' },
        ],
        signal,
      });
    });
    return result;
  };

  beforeEach(() => {
    useStudioStore.setState({ locale: 'zh-TW' });
    render(
      <ToastProvider>
        <Probe />
      </ToastProvider>,
    );
  });

  it('回傳選取的項目，並聚焦在最後一個', async () => {
    const result = ask();
    expect(screen.getByRole('button', { name: '選項三' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: '選項二' }));
    expect(await result).toBe('b');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('按 Esc、開啟另一個視窗或中止時視為沒有選擇', async () => {
    const escaped = ask();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(await escaped).toBeNull();

    const replaced = ask();
    const controller = new AbortController();
    const aborted = ask(controller.signal);
    expect(await replaced).toBeNull();
    act(() => controller.abort());
    expect(await aborted).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    expect(await ask(controller.signal)).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

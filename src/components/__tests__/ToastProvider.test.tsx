import React, { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { ToastProvider, useConfirm, useToast } from '../ToastProvider';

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

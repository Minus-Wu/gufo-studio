import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStudioStore } from '../../store/useStudioStore';
import { ErrorBoundary } from '../ErrorBoundary';

const Boom: React.FC = () => {
  throw new Error('Test render crash');
};

describe('ErrorBoundary', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    useStudioStore.setState({ locale: 'zh-TW' });
    consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
  });

  it('catches render errors and displays fallback UI with details', () => {
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('介面發生未預期錯誤')).toBeInTheDocument();
    expect(screen.getByText(/Test render crash/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新載入介面' })).toBeInTheDocument();
  });

  it('renders fallback in English when locale is en', () => {
    useStudioStore.setState({ locale: 'en' });
    render(
      <ErrorBoundary>
        <Boom />
      </ErrorBoundary>,
    );

    expect(screen.getByText('Unexpected Interface Error')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload UI' })).toBeInTheDocument();
  });
});

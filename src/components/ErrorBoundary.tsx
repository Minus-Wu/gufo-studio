import React from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';
import { CopyButton } from './CopyButton';
import { useStudioStore } from '../store/useStudioStore';
import { translate } from '../utils/i18n';

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('Gufo Studio UI 發生未預期錯誤:', error, info);
  }

  handleReload = () => {
    this.setState({ hasError: false, error: null });
    window.location.reload();
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const detail = [this.state.error?.message, this.state.error?.stack]
      .filter(Boolean)
      .join('\n\n');
    const locale = useStudioStore.getState().locale;

    return (
      <div className="error-boundary-screen" role="alert">
        <div className="error-boundary-card">
          <div className="error-boundary-header">
            <AlertTriangle size={24} color="var(--text-amber)" />
            <h2>{translate(locale, 'errorBoundary.title')}</h2>
          </div>
          <p className="error-boundary-desc">{translate(locale, 'errorBoundary.desc')}</p>
          {detail && <pre className="error-boundary-stack selectable">{detail}</pre>}
          <div className="error-boundary-actions">
            <button type="button" className="btn btn-emerald" onClick={this.handleReload}>
              <RotateCw size={14} />
              <span>{translate(locale, 'errorBoundary.reload')}</span>
            </button>
            {detail && (
              <CopyButton text={detail} label={translate(locale, 'errorBoundary.copyError')} />
            )}
          </div>
        </div>
      </div>
    );
  }
}

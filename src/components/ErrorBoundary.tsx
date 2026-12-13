import React from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';
import { CopyButton } from './CopyButton';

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

    return (
      <div className="error-boundary-screen" role="alert">
        <div className="error-boundary-card">
          <div className="error-boundary-header">
            <AlertTriangle size={24} color="#f59e0b" />
            <h2>介面發生未預期錯誤</h2>
          </div>
          <p className="error-boundary-desc">
            Gufo 背景推論伺服器不受影響。你可以重新載入介面，或複製下方錯誤訊息進行排查。
          </p>
          {detail && <pre className="error-boundary-stack selectable">{detail}</pre>}
          <div className="error-boundary-actions">
            <button type="button" className="btn btn-emerald" onClick={this.handleReload}>
              <RotateCw size={14} />
              <span>重新載入介面</span>
            </button>
            {detail && <CopyButton text={detail} label="複製錯誤訊息" />}
          </div>
        </div>
      </div>
    );
  }
}

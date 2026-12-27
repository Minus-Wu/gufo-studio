import React from 'react';
import { Redo2, Undo2 } from 'lucide-react';

interface PromptHistoryButtonsProps {
  canUndo: boolean;
  canRedo: boolean;
  disabled?: boolean;
  onUndo: () => void;
  onRedo: () => void;
  undoLabel: string;
  redoLabel: string;
}

export const PromptHistoryButtons: React.FC<PromptHistoryButtonsProps> = ({
  canUndo,
  canRedo,
  disabled = false,
  onUndo,
  onRedo,
  undoLabel,
  redoLabel,
}) => (
  <div className="prompt-history-actions">
    <button
      type="button"
      className="btn-secondary-sm prompt-history-btn"
      aria-label={undoLabel}
      title={`${undoLabel} (Ctrl+Z)`}
      disabled={disabled || !canUndo}
      onClick={onUndo}
    >
      <Undo2 size={12} aria-hidden="true" />
    </button>
    <button
      type="button"
      className="btn-secondary-sm prompt-history-btn"
      aria-label={redoLabel}
      title={`${redoLabel} (Ctrl+Y / Ctrl+Shift+Z)`}
      disabled={disabled || !canRedo}
      onClick={onRedo}
    >
      <Redo2 size={12} aria-hidden="true" />
    </button>
  </div>
);

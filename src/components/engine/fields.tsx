import { ReactNode, useId } from 'react';
import { AlertCircle, CheckCircle2, FolderOpen } from 'lucide-react';
import { clampNumber } from '../../utils/modelHelpers';
import type { FieldStatus } from '../../utils/modelHub';

interface FieldProps {
  label: ReactNode;
  status?: FieldStatus | null;
  hint?: ReactNode;
  error?: string | null;
  /** 佔滿整列。 */
  full?: boolean;
  children: (id: string) => ReactNode;
}

/** 設定頁的單一欄位：標題與狀態在上，說明或錯誤在下。 */
export const Field: React.FC<FieldProps> = ({ label, status, hint, error, full, children }) => {
  const id = useId();
  return (
    <div className={`form-group ${full ? 'full-width' : ''}`}>
      <div className="form-label">
        <label htmlFor={id}>{label}</label>
        {status && (
          <span className={`form-status ${status.tone}`}>
            {(status.tone === 'ok' || status.tone === 'info') && <CheckCircle2 size={13} />}
            {(status.tone === 'warn' || status.tone === 'error') && <AlertCircle size={13} />}
            {status.text}
          </span>
        )}
      </div>
      {children(id)}
      {error ? (
        <div className="form-hint error" role="alert">
          {error}
        </div>
      ) : (
        hint && <div className="form-hint">{hint}</div>
      )}
    </div>
  );
};

type SharedProps = Omit<FieldProps, 'children' | 'status'> & { disabled?: boolean };

interface TextFieldProps extends SharedProps {
  value: string;
  placeholder?: string;
  /** 指定時改用多行輸入。 */
  rows?: number;
  onChange: (value: string) => void;
}

export const TextField: React.FC<TextFieldProps> = ({
  value,
  placeholder,
  rows,
  disabled,
  onChange,
  ...field
}) => (
  <Field {...field}>
    {(id) => {
      const props = {
        id,
        className: 'form-input',
        value,
        placeholder,
        disabled,
        onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
          onChange(e.target.value),
      };
      return rows ? (
        <textarea {...props} rows={rows} style={{ resize: 'vertical' }} />
      ) : (
        <input {...props} type="text" />
      );
    }}
  </Field>
);

interface NumberFieldProps extends SharedProps {
  value: number;
  min: number;
  max: number;
  step?: number;
  /** 清空輸入框時採用的值。 */
  fallback: number;
  onChange: (value: number) => void;
}

export const NumberField: React.FC<NumberFieldProps> = ({
  value,
  min,
  max,
  step,
  fallback,
  disabled,
  onChange,
  ...field
}) => (
  <Field {...field}>
    {(id) => (
      <input
        id={id}
        type="number"
        className="form-input"
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(e) => onChange(Math.trunc(clampNumber(e.target.value, min, max, fallback)))}
      />
    )}
  </Field>
);

interface CheckFieldProps {
  label: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

export const CheckField: React.FC<CheckFieldProps> = ({ label, checked, disabled, onChange }) => (
  <label className="form-check">
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
    />
    <span>{label}</span>
  </label>
);

interface PathFieldProps extends SharedProps {
  value: string;
  placeholder?: string;
  status?: FieldStatus | null;
  browseLabel: string;
  browseTitle?: string;
  onChange: (value: string) => void;
  onBrowse: () => void;
  /** 排在瀏覽按鈕前面的其他按鈕。 */
  actions?: ReactNode;
}

export const PathField: React.FC<PathFieldProps> = ({
  value,
  placeholder,
  disabled,
  browseLabel,
  browseTitle,
  onChange,
  onBrowse,
  actions,
  ...field
}) => (
  <Field {...field}>
    {(id) => (
      <div className="path-input-group wrap">
        <input
          id={id}
          type="text"
          className="form-input"
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        />
        {actions}
        <button
          type="button"
          className="btn btn-secondary"
          disabled={disabled}
          onClick={onBrowse}
          title={browseTitle}
        >
          <FolderOpen size={14} />
          <span>{browseLabel}</span>
        </button>
      </div>
    )}
  </Field>
);

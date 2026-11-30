import { useState, useRef, useEffect } from 'react';
import { Copy, Check } from 'lucide-react';

/** 複製文字到剪貼簿；優先使用 Clipboard API，失敗時退回 execCommand。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to legacy path
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

interface CopyButtonProps {
  text: string;
  label?: string;
  title?: string;
  size?: number;
  className?: string;
}

export function CopyButton({ text, label, title, size = 13, className }: CopyButtonProps) {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  const handleClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyText(text);
    setState(ok ? 'ok' : 'fail');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 1500);
  };

  return (
    <button
      type="button"
      className={`copy-btn${state === 'ok' ? ' copied' : ''}${className ? ' ' + className : ''}`}
      onClick={handleClick}
      title={title || '複製'}
      aria-label={title || '複製'}
    >
      {state === 'ok' ? <Check size={size} /> : <Copy size={size} />}
      {label !== undefined || state !== 'idle' ? (
        <span>{state === 'ok' ? '已複製' : state === 'fail' ? '複製失敗' : label}</span>
      ) : null}
    </button>
  );
}

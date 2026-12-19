import { useCallback } from 'react';
import { useStudioStore } from '../store/useStudioStore';
import { TranslationKey, translate } from './i18n';

export function useT() {
  const locale = useStudioStore((s) => s.locale);
  const t = useCallback(
    (key: TranslationKey, params?: Record<string, string | number>) =>
      translate(locale, key, params),
    [locale],
  );
  return { t, locale };
}

import { useStudioStore } from '../store/useStudioStore';

/** 偏好設定中的自動壓縮與思考迴圈防護，供對話、程式開發與文本創作帶入生成設定。 */
export function useGenerationSafeguards() {
  const autoCompactEnabled = useStudioStore((s) => s.config.context_auto_compact ?? true);
  const thresholdPercent = useStudioStore((s) => s.config.context_compact_percent ?? 75);
  const configuredContext = useStudioStore((s) => s.config.context);
  const loopGuard = useStudioStore((s) => s.config.thinking_loop_guard ?? true);
  const maxThinkingTokens = useStudioStore((s) => s.config.thinking_max_tokens ?? 16384);
  const reasoningBudget = useStudioStore((s) => s.config.reasoning_budget);

  return {
    autoCompact: autoCompactEnabled
      ? { thresholdPercent, contextWindow: configuredContext }
      : null,
    loopGuard,
    maxThinkingTokens,
    reasoningBudget,
  };
}

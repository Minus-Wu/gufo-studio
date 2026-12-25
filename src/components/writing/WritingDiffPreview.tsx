import React, { useMemo } from 'react';
import { useT } from '../../utils/useI18n';
import { computeInlineDiff, summarizeDiffStats } from '../../utils/writingDiff';

interface WritingDiffPreviewProps {
  before: string;
  after: string;
  label?: string;
}

/** 顯示中英文混合文字的內嵌差異，色彩全數使用 styles.css 變數。 */
export const WritingDiffPreview: React.FC<WritingDiffPreviewProps> = ({
  before,
  after,
  label,
}) => {
  const { t } = useT();
  const segments = useMemo(() => computeInlineDiff(before, after), [before, after]);
  const stats = useMemo(() => summarizeDiffStats(segments), [segments]);

  return (
    <div className="writing-diff-box">
      <div className="writing-diff-header">
        <span>{label ?? t('writing.aiPreviewRewrite')}</span>
        <span className="writing-diff-stats">
          <span className="writing-diff-stat-add">+{stats.added}</span>
          <span className="writing-diff-stat-del">-{stats.removed}</span>
        </span>
      </div>
      <div className="writing-diff-body">
        {segments.map((seg, idx) =>
          seg.kind === 'del' ? (
            <del key={idx} className="writing-diff-del">
              {seg.text}
            </del>
          ) : seg.kind === 'add' ? (
            <ins key={idx} className="writing-diff-add">
              {seg.text}
            </ins>
          ) : (
            <span key={idx}>{seg.text}</span>
          ),
        )}
      </div>
    </div>
  );
};

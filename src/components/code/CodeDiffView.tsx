import React, { useMemo } from 'react';

interface CodeDiffViewProps {
  diff: string;
  addedLines?: number;
  removedLines?: number;
  path?: string;
  emptyText?: string;
  maxHeight?: number | string;
}

type DiffLineKind = 'meta' | 'hunk' | 'add' | 'remove' | 'context';

function classifyLine(line: string): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) {
    return 'meta';
  }
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'remove';
  return 'context';
}

/** 顯示 Unified Diff 的共用深底元件；深色變數由 styles.css 的 .diff-viewer 控制。 */
export const CodeDiffView: React.FC<CodeDiffViewProps> = ({
  diff,
  addedLines,
  removedLines,
  path,
  emptyText = '沒有差異內容。',
  maxHeight = 360,
}) => {
  const lines = useMemo(() => (diff ? diff.replace(/\r\n/g, '\n').split('\n') : []), [diff]);

  const stats = useMemo(() => {
    if (addedLines !== undefined && removedLines !== undefined) {
      return { added: addedLines, removed: removedLines };
    }
    let added = 0;
    let removed = 0;
    for (const line of lines) {
      const kind = classifyLine(line);
      if (kind === 'add') added += 1;
      else if (kind === 'remove') removed += 1;
    }
    return { added, removed };
  }, [addedLines, lines, removedLines]);

  return (
    <div className="diff-viewer">
      {(path || stats.added > 0 || stats.removed > 0) && (
        <div className="diff-viewer-header">
          <span className="diff-viewer-path">{path || 'diff'}</span>
          <span className="diff-viewer-stats">
            <span className="diff-stat-add">+{stats.added}</span>
            <span className="diff-stat-remove">-{stats.removed}</span>
          </span>
        </div>
      )}
      <div className="diff-viewer-body selectable" style={{ maxHeight }}>
        {lines.length === 0 ? (
          <div className="diff-viewer-empty">{emptyText}</div>
        ) : (
          lines.map((line, idx) => {
            const kind = classifyLine(line);
            return (
              <div key={idx} className={`diff-line diff-line-${kind}`}>
                {line || ' '}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};

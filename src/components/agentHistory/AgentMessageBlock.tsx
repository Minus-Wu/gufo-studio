import React, { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { AgentMessage, AgentToolCall } from '../../types';
import {
  parseUserMessageContent,
  shouldCollapseText,
  summarizeToolGroup,
} from '../../utils/agentMessageFormat';
import { formatRelativeTime } from '../../utils/formatTime';
import { useT } from '../../utils/useI18n';
import { CopyButton } from '../CopyButton';
import { MarkdownRenderer } from '../chat/MarkdownRenderer';
import { AgentMediaThumbnails } from './AgentMediaThumbnails';

interface AgentToolItemRowProps {
  toolCall: AgentToolCall;
  onOpenImage: (id: string) => void;
}

const AgentToolItemRow: React.FC<AgentToolItemRowProps> = ({ toolCall, onOpenImage }) => {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const hasDetails = Boolean(
    toolCall.input?.trim() || toolCall.output?.trim() || (toolCall.images?.length ?? 0) > 0,
  );

  return (
    <div className={`agent-history-tool-item${toolCall.isError ? ' is-error' : ''}`}>
      <div
        className={`agent-history-tool-head${hasDetails ? ' is-clickable' : ''}`}
        role={hasDetails ? 'button' : undefined}
        tabIndex={hasDetails ? 0 : undefined}
        aria-expanded={hasDetails ? expanded : undefined}
        onClick={hasDetails ? () => setExpanded((v) => !v) : undefined}
        onKeyDown={
          hasDetails
            ? (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setExpanded((v) => !v);
                }
              }
            : undefined
        }
      >
        {hasDetails && (
          <span className="agent-history-tool-caret">
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </span>
        )}
        <code className="agent-history-tool-name">{toolCall.name}</code>
        {toolCall.summary && (
          <span className="agent-history-tool-summary" title={toolCall.summary}>
            {toolCall.summary}
          </span>
        )}
        {toolCall.isError && (
          <span className="agent-history-badge badge-error">{t('agentHistory.errorBadge')}</span>
        )}
        {(toolCall.images?.length ?? 0) > 0 && !expanded && (
          <AgentMediaThumbnails
            images={toolCall.images ?? []}
            size="sm"
            maxVisible={3}
            onOpenImage={onOpenImage}
          />
        )}
      </div>

      {expanded && (
        <div className="agent-history-tool-detail">
          {toolCall.input && toolCall.input.trim() && (
            <div className="agent-history-copyable-pre">
              <div className="agent-history-copyable-bar">
                <span>{t('agentHistory.toolInputLabel')}</span>
                <CopyButton
                  text={toolCall.input}
                  title={t('agentHistory.copyInput')}
                  size={12}
                />
              </div>
              <pre className="agent-history-tool-output is-input">{toolCall.input}</pre>
            </div>
          )}

          {toolCall.output && toolCall.output.trim() && (
            <div className="agent-history-copyable-pre">
              <div className="agent-history-copyable-bar">
                <span>{t('agentHistory.toolOutputLabel')}</span>
                <CopyButton
                  text={toolCall.output}
                  title={t('agentHistory.copyOutput')}
                  size={12}
                />
              </div>
              <pre className="agent-history-tool-output">{toolCall.output}</pre>
            </div>
          )}

          {(toolCall.images?.length ?? 0) > 0 && (
            <AgentMediaThumbnails
              images={toolCall.images ?? []}
              size="md"
              onOpenImage={onOpenImage}
            />
          )}
        </div>
      )}
    </div>
  );
};

export interface AgentMessageBlockProps {
  message: AgentMessage;
  isFirstUser?: boolean;
  conversationTitle?: string;
  isContinuationAssistant?: boolean;
  onOpenImage: (id: string) => void;
}

export const AgentMessageBlock: React.FC<AgentMessageBlockProps> = ({
  message,
  isFirstUser = false,
  conversationTitle,
  isContinuationAssistant = false,
  onOpenImage,
}) => {
  const { t } = useT();
  const [showReasoning, setShowReasoning] = useState(false);
  const [showTools, setShowTools] = useState(false);
  const [showCheckpoint, setShowCheckpoint] = useState(false);
  const [showContext, setShowContext] = useState(false);
  const [showReminders, setShowReminders] = useState(false);
  const [expandedUserBody, setExpandedUserBody] = useState(false);

  const parsedUser = useMemo(
    () => (message.role === 'user' ? parseUserMessageContent(message.content) : null),
    [message.content, message.role],
  );

  const toolSummary = useMemo(
    () => (message.toolCalls.length > 0 ? summarizeToolGroup(message.toolCalls, t) : null),
    [message.toolCalls, t],
  );

  if (message.role === 'checkpoint') {
    return (
      <div className="agent-history-checkpoint">
        <button
          type="button"
          className="agent-history-collapse-btn"
          onClick={() => setShowCheckpoint((v) => !v)}
          aria-expanded={showCheckpoint}
        >
          {showCheckpoint ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>{t('agentHistory.checkpointTitle')}</span>
        </button>
        {showCheckpoint && (
          <div className="agent-history-checkpoint-body">
            <div className="agent-history-inline-copy">
              <CopyButton
                text={message.content}
                title={t('agentHistory.copyMessage')}
                size={12}
              />
            </div>
            <MarkdownRenderer content={message.content} />
          </div>
        )}
      </div>
    );
  }

  if (message.role === 'user' && parsedUser) {
    const isTask = parsedUser.kind === 'task';
    const collapsible = shouldCollapseText(parsedUser.body);
    const hasImages = (message.images?.length ?? 0) > 0;
    const onlyReminders =
      !parsedUser.body && !hasImages && message.attachments.length === 0 && parsedUser.systemReminders.length > 0;

    if (onlyReminders) {
      return (
        <div className="agent-history-msg role-user">
          <div className="agent-history-collapsible is-subtle">
            <button
              type="button"
              className="agent-history-collapse-btn"
              onClick={() => setShowReminders((v) => !v)}
              aria-expanded={showReminders}
            >
              {showReminders ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>
                {t('agentHistory.systemReminderTitle', {
                  count: parsedUser.systemReminders.length,
                })}
              </span>
            </button>
            {showReminders && (
              <div className="agent-history-reminder-body">
                {parsedUser.systemReminders.map((rem, idx) => (
                  <pre key={`${message.id}-rem-${idx}`} className="agent-history-reasoning-pre">
                    {rem}
                  </pre>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    }

    return (
      <div className="agent-history-msg role-user">
        <div className={`agent-cc-card${isTask ? ' is-task' : ''}`}>
          <div className="agent-cc-card-header">
            <div className="agent-cc-card-title-row">
              {isTask ? (
                <>
                  <span className="agent-cc-task-badge">{t('agentHistory.taskBadge')}</span>
                  {isFirstUser && conversationTitle && (
                    <span className="agent-cc-task-title">{conversationTitle}</span>
                  )}
                </>
              ) : (
                <span className="agent-history-msg-role">{t('agentHistory.roleUser')}</span>
              )}
              {message.timestamp > 0 && (
                <span className="agent-history-msg-time">
                  {formatRelativeTime(message.timestamp)}
                </span>
              )}
            </div>
            {parsedUser.copyText && (
              <CopyButton
                text={parsedUser.copyText}
                title={t('agentHistory.copyMessage')}
                size={13}
              />
            )}
          </div>

          {parsedUser.body && (
            <div
              className={`agent-cc-card-body${
                collapsible && !expandedUserBody ? ' is-clamped' : ''
              }`}
            >
              <MarkdownRenderer content={parsedUser.body} />
            </div>
          )}

          {collapsible && (
            <button
              type="button"
              className="agent-cc-more-btn"
              onClick={() => setExpandedUserBody((v) => !v)}
            >
              {expandedUserBody ? t('agentHistory.showLess') : t('agentHistory.showMore')}
            </button>
          )}

          {hasImages && (
            <div className="agent-cc-card-media">
              <AgentMediaThumbnails
                images={message.images ?? []}
                size="md"
                onOpenImage={onOpenImage}
              />
            </div>
          )}

          {message.attachments.length > 0 && (
            <div className="agent-history-attachments">
              <span>{t('agentHistory.attachmentLabel')}:</span>
              {message.attachments.map((name, i) => (
                <span key={`${message.id}-att-${i}`} className="agent-history-badge">
                  {name}
                </span>
              ))}
            </div>
          )}

          {parsedUser.context && (
            <div className="agent-cc-context-section">
              <button
                type="button"
                className="agent-cc-context-toggle"
                onClick={() => setShowContext((v) => !v)}
                aria-expanded={showContext}
              >
                <span>{t('agentHistory.contextTitle')}</span>
                {showContext ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </button>
              {showContext && (
                <div className="agent-cc-context-body">
                  <div className="agent-history-inline-copy">
                    <CopyButton
                      text={parsedUser.context}
                      title={t('agentHistory.copyContext')}
                      size={12}
                    />
                  </div>
                  <MarkdownRenderer content={parsedUser.context} />
                </div>
              )}
            </div>
          )}

          {parsedUser.systemReminders.length > 0 && (
            <div className="agent-cc-context-section">
              <button
                type="button"
                className="agent-cc-context-toggle is-muted"
                onClick={() => setShowReminders((v) => !v)}
                aria-expanded={showReminders}
              >
                <span>
                  {t('agentHistory.systemReminderTitle', {
                    count: parsedUser.systemReminders.length,
                  })}
                </span>
                {showReminders ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
              {showReminders && (
                <div className="agent-cc-context-body">
                  {parsedUser.systemReminders.map((rem, idx) => (
                    <pre key={`${message.id}-rem-${idx}`} className="agent-history-reasoning-pre">
                      {rem}
                    </pre>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={`agent-history-msg role-assistant${
        isContinuationAssistant ? ' is-continuation' : ''
      }${message.isError ? ' is-error' : ''}`}
    >
      {!isContinuationAssistant && (
        <div className="agent-history-msg-meta">
          <span className="agent-history-msg-role">{t('agentHistory.roleAssistant')}</span>
          {message.model && <span className="agent-history-msg-model">{message.model}</span>}
          {message.isError && (
            <span className="agent-history-badge badge-error">{t('agentHistory.errorBadge')}</span>
          )}
          {message.timestamp > 0 && (
            <span className="agent-history-msg-time">{formatRelativeTime(message.timestamp)}</span>
          )}
        </div>
      )}

      {message.reasoning && message.reasoning.trim() && (
        <div className="agent-cc-inline-group">
          <button
            type="button"
            className="agent-cc-inline-toggle"
            onClick={() => setShowReasoning((v) => !v)}
            aria-expanded={showReasoning}
          >
            <span>{t('agentHistory.reasoningTitle')}</span>
            {showReasoning ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
          {showReasoning && (
            <div className="agent-history-copyable-pre agent-cc-expanded-panel">
              <div className="agent-history-copyable-bar">
                <span>{t('agentHistory.reasoningTitle')}</span>
                <CopyButton
                  text={message.reasoning}
                  title={t('agentHistory.copyReasoning')}
                  size={12}
                />
              </div>
              <pre className="agent-history-reasoning-pre">{message.reasoning}</pre>
            </div>
          )}
        </div>
      )}

      {toolSummary && message.toolCalls.length > 0 && (
        <div className="agent-cc-inline-group">
          <div className="agent-cc-tool-summary-row">
            <button
              type="button"
              className="agent-cc-inline-toggle"
              onClick={() => setShowTools((v) => !v)}
              aria-expanded={showTools}
            >
              <span>{toolSummary.label}</span>
              {showTools ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
            {toolSummary.images.length > 0 && (
              <AgentMediaThumbnails
                images={toolSummary.images}
                size="sm"
                maxVisible={4}
                onOpenImage={onOpenImage}
              />
            )}
          </div>
          {showTools && (
            <div className="agent-history-tools-list">
              {message.toolCalls.map((tc, idx) => (
                <AgentToolItemRow
                  key={`${message.id}-tc-${idx}`}
                  toolCall={tc}
                  onOpenImage={onOpenImage}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {message.content.trim() && (
        <div className="agent-history-assistant-content">
          <div className="agent-cc-assistant-copy">
            <CopyButton
              text={message.content}
              title={t('agentHistory.copyMessage')}
              size={12}
            />
          </div>
          <MarkdownRenderer content={message.content} />
        </div>
      )}

      {(message.images?.length ?? 0) > 0 && (
        <AgentMediaThumbnails
          images={message.images ?? []}
          size="md"
          onOpenImage={onOpenImage}
        />
      )}

      {message.attachments.length > 0 && (
        <div className="agent-history-attachments">
          <span>{t('agentHistory.attachmentLabel')}:</span>
          {message.attachments.map((name, i) => (
            <span key={`${message.id}-att-${i}`} className="agent-history-badge">
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

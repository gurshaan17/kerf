import { HighlightsPanel } from './HighlightsPanel';
import { AudioFinishingPanel } from './AudioFinishingPanel';
import { VisualReviewCard } from './VisualReviewCard';
import { EditingReviews, useEditingReviews } from './EditingReviews';
import { SuggestedZoom } from './SuggestedZoom';
import { chatDraftKey, EMPTY_CHAT_DRAFT } from './drafts';
import { composerScope, scopeError, scopeLabel } from './scope';
import { ScopeControls } from './ScopeControls';
import { chatStarters } from './starters';
import { useChatScroll } from './use-chat-scroll';
import type { ChatScope } from '../../shared/chat-scope';
import { isChatAdviceRequest } from '../../shared/chat-advice';
import { formatTimecode } from '@kerf/model';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChatMarkdown } from './ChatMarkdown';
import { mentionQuery, updateMentions } from './mentions';
import {
  AtSign,
  Bookmark,
  Check,
  Clock,
  Film,
  Layers,
  Quote,
  Scissors,
  History,
  Plus,
  ChevronDown,
  Loader2,
  MessageSquare,
  Send,
  Settings,
  ShieldCheck,
  Sparkles,
  Square,
  X,
} from 'lucide-react';
import type { ChatMention, ChatToolActivity } from '../../shared/contracts';
import {
  MENTION_GROUPS,
  mentionFor,
  mentionKey,
  mentionOptions,
  mentionState,
  staleMentionError,
} from './mention-options';
import type { MentionOption } from './mention-options';
import { Button, IconButton } from '@kerf/ui';
import { useStudio, useStudioStoreApi } from '../state/StudioProvider';

export interface ChatPanelProps {
  readonly settingsOpen: boolean;
  readonly onOpenSettings: () => void;
}

function pretty(value: unknown): string {
  if (value === undefined) {
    return '—';
  }
  try {
    const text = JSON.stringify(value, null, 2);
    return text.length > 6_000 ? `${text.slice(0, 6_000)}\n…` : text;
  } catch {
    return String(value);
  }
}

function statusIcon(tool: ChatToolActivity) {
  if (tool.status === 'running') {
    return <Loader2 size={11} className="animate-spin text-accent" />;
  }
  if (tool.status === 'failed' || tool.status === 'cancelled') {
    return <X size={11} className="text-danger" />;
  }
  return <Check size={11} className="text-ok" />;
}

const MENTION_ICONS = {
  asset: Film,
  clip: Scissors,
  track: Layers,
  marker: Bookmark,
  scene: Film,
  transcript: Quote,
  time: Clock,
} as const;
function MentionIcon({
  kind,
  className,
}: {
  readonly kind: ChatMention['kind'];
  readonly className?: string;
}) {
  const Icon = MENTION_ICONS[kind] ?? AtSign;
  return <Icon size={11} className={className} aria-hidden="true" />;
}

function ToolCard({ tool }: { readonly tool: ChatToolActivity }) {
  const seek = useStudio((state) => state.setPlayhead);
  if (tool.visualReview) return <VisualReviewCard review={tool.visualReview} />;
  if (tool.receipt) {
    const receipt = tool.receipt;
    return (
      <div className="grid gap-2 rounded-sm border border-line bg-surface-0 p-2 text-[11px] text-ink-muted">
        <p className="font-semibold text-ink">Applied: {receipt.label}</p>
        <p>
          {receipt.beforeDurationFrames} → {receipt.afterDurationFrames} frames
          · {receipt.undoable ? 'One undo step' : 'No undo available'}
        </p>
        {receipt.changes.map((change) => (
          <button
            type="button"
            key={change.clipId}
            className="text-left text-accent"
            onClick={() => seek(change.startFrame)}
          >
            {change.kind}: {change.label} · frames {change.startFrame}–
            {change.endFrame}
          </button>
        ))}
        <p>
          {tool.verification?.status ?? 'unverified'}:{' '}
          {tool.verification?.note ?? 'Not verified.'}
        </p>
        {tool.verification?.findings.map((finding, index) => (
          <button
            type="button"
            key={index}
            className="text-left"
            onClick={() => seek(finding.startFrame)}
          >
            {finding.severity}: {finding.message} · frame {finding.startFrame}
          </button>
        ))}
        <div className="flex flex-wrap gap-2">
          {tool.verification?.previews.map((preview) => (
            <button
              type="button"
              key={preview.frame}
              onClick={() => seek(preview.frame)}
              className="w-28 text-left"
            >
              <img
                src={preview.dataUrl}
                alt={`Edit preview at frame ${preview.frame}`}
                className="w-full rounded-sm"
              />
              {formatTimecode(preview.frame, receipt.frameRate)} · frame{' '}
              {preview.frame}
            </button>
          ))}
        </div>
        <details>
          <summary>Command details</summary>
          <p>{receipt.commandId}</p>
        </details>
      </div>
    );
  }
  return (
    <details
      className="group rounded-sm border border-line bg-surface-0"
      open={tool.status === 'failed'}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2 py-1.5">
        {statusIcon(tool)}
        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-ink">
          {tool.name}
        </span>
        {typeof tool.durationMs === 'number' ? (
          <span className="font-mono text-[9px] text-ink-faint">
            {(tool.durationMs / 1_000).toFixed(1)}s
          </span>
        ) : null}
        <ChevronDown
          size={11}
          className="text-ink-faint transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="grid gap-2 border-t border-line px-2 py-2">
        <div>
          <p className="mb-1 font-mono text-[9px] tracking-[0.08em] text-ink-faint uppercase">
            Input
          </p>
          <pre className="max-h-36 overflow-auto rounded-sm bg-surface-1 p-1.5 font-mono text-[9px] leading-relaxed whitespace-pre-wrap text-ink-muted">
            {pretty(tool.input)}
          </pre>
        </div>
        {tool.error ? (
          <p className="text-[10px] leading-relaxed text-danger">
            {tool.error}
          </p>
        ) : null}
        {tool.output !== undefined ? (
          <div>
            <p className="mb-1 font-mono text-[9px] tracking-[0.08em] text-ink-faint uppercase">
              Result
            </p>
            <pre className="max-h-48 overflow-auto rounded-sm bg-surface-1 p-1.5 font-mono text-[9px] leading-relaxed whitespace-pre-wrap text-ink-muted">
              {pretty(tool.output)}
            </pre>
          </div>
        ) : null}
      </div>
    </details>
  );
}

function TurnTools({
  tools,
  advice,
}: {
  readonly tools: readonly ChatToolActivity[];
  readonly advice: boolean;
}) {
  if (tools.length === 0) return null;
  const cards = (
    <div className="grid gap-1">
      {tools.map((tool) => (
        <ToolCard key={tool.id} tool={tool} />
      ))}
    </div>
  );
  if (!advice || tools.some((tool) => tool.receipt)) return cards;

  return (
    <details className="grid gap-1 text-[10px] text-ink-muted">
      <summary className="cursor-pointer py-1">Technical details</summary>
      {cards}
    </details>
  );
}

export function ChatPanel({ settingsOpen, onOpenSettings }: ChatPanelProps) {
  const conversations = useStudio((state) => state.chatConversations);
  const loadHistory = useStudio((state) => state.loadChatHistory);
  const openChat = useStudio((state) => state.openChat);
  const newChat = useStudio((state) => state.newChat);
  const [historyOpen, setHistoryOpen] = useState(false);
  const turns = useStudio((state) => state.chatTurns);
  const activeTurnId = useStudio((state) => state.chatActiveTurnId);
  const sending = useStudio((state) => state.chatSending);
  const chatError = useStudio((state) => state.chatError);
  const chatProvider = useStudio((state) => state.chatProvider);
  const sendChat = useStudio((state) => state.sendChat);
  const stopChat = useStudio((state) => state.stopChat);
  const refreshChatProvider = useStudio((state) => state.refreshChatProvider);
  const dismissChatError = useStudio((state) => state.dismissChatError);
  const snapshot = useStudio((state) => state.snapshot);
  const conversationId = useStudio((state) => state.chatConversationId);
  const selectedIds = useStudio((state) => state.selection.clipIds);
  const importFootage = useStudio((state) => state.importFootage);
  const store = useStudioStoreApi();
  const draftKey = chatDraftKey(snapshot?.project.id, conversationId);
  const draft = useStudio(
    (state) => state.chatDrafts[draftKey] ?? EMPTY_CHAT_DRAFT,
  );
  const setDraft = useStudio((state) => state.setChatDraft);
  const input = draft.text;
  const mentions = draft.mentions;
  const setInput = (text: string) => setDraft(draftKey, { text });
  const setMentions = (tags: readonly ChatMention[]) =>
    setDraft(draftKey, { mentions: tags });
  const scope = composerScope(snapshot, selectedIds, draft.scope, mentions);
  const scopeIssue =
    staleMentionError(snapshot, mentions) ?? scopeError(scope, snapshot);
  const { reviews, error: reviewError } = useEditingReviews();
  const [reviewJobId, setReviewJobId] = useState<string | null>(null);
  const starters = chatStarters(
    snapshot,
    selectedIds,
    chatProvider?.provider,
    reviews,
  );
  const { scrollRef, contentRef, onScroll, showJump, jump } = useChatScroll(
    draftKey,
    turns,
  );
  const [caret, setCaret] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [selectedOption, setSelectedOption] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const editStart = useRef<number | null>(null);
  const pendingCaret = useRef<number | null>(null);
  // Restore the caret in the same commit as the inserted tag, so keys typed
  // straight after picking land after it.
  useLayoutEffect(() => {
    const position = pendingCaret.current;
    if (position === null || !inputRef.current) return;
    pendingCaret.current = null;
    inputRef.current.focus();
    inputRef.current.setSelectionRange(position, position);
  }, [input]);
  const query = mentionDismissed ? null : mentionQuery(input, caret);
  const matches = query ? mentionOptions(snapshot, query.query) : [];
  const activeOption = Math.min(
    selectedOption,
    Math.max(0, matches.length - 1),
  );
  const pickerOpen =
    query !== null &&
    !mentions.some(
      (mention) => query.start >= mention.start && query.start < mention.end,
    );

  useEffect(() => {
    setCaret(0);
    setMentionDismissed(true);
    setReviewJobId(null);
  }, [draftKey]);

  useEffect(() => {
    document
      .getElementById(`chat-mention-option-${activeOption}`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeOption]);

  const pickOption = (option: MentionOption) => {
    if (!query || !snapshot) return;
    const token = `@${option.label}`;
    const next =
      input.slice(0, query.start) + token + ' ' + input.slice(query.end);
    const shifted = updateMentions(input, next, mentions, {
      start: query.start,
      end: query.end,
    });
    setMentions(
      [
        ...shifted,
        mentionFor(snapshot, option, query.start, query.start + token.length),
      ].sort((a, b) => a.start - b.start),
    );
    setInput(next);
    const position = query.start + token.length + 1;
    setCaret(position);
    setMentionDismissed(true);
    pendingCaret.current = position;
  };
  const busy = activeTurnId !== null || sending;

  useEffect(() => {
    if (!settingsOpen) {
      void refreshChatProvider();
    }
  }, [settingsOpen, refreshChatProvider]);

  const send = async (
    value: string,
    tags: readonly ChatMention[] = [],
    submittedScope: ChatScope = scope,
  ) => {
    if (
      !value.trim() ||
      busy ||
      staleMentionError(snapshot, tags) ||
      scopeError(submittedScope, snapshot)
    )
      return;
    jump();
    const ok = await sendChat(value, tags, undefined, submittedScope);
    if (!ok) {
      const state = store.getState();
      const current = state.chatDrafts[draftKey];
      if (
        state.snapshot?.project.id === snapshot?.project.id &&
        state.chatConversationId === conversationId &&
        !current?.text
      )
        setDraft(draftKey, { text: value, mentions: [...tags] });
    }
  };
  const submit = () => {
    if (!input.trim() || busy || scopeIssue) return;
    const value = input;
    const tags = [...mentions];
    const submittedScope = scope;
    setDraft(draftKey, { text: '', mentions: [] });
    setMentionDismissed(true);
    void send(value, tags, submittedScope);
  };

  const providerLabel = chatProvider?.provider?.label ?? null;

  return (
    <aside
      className="flex h-full min-h-0 flex-col bg-surface-1"
      aria-label="Assistant"
    >
      <header className="flex items-center gap-2 border-b border-line px-3 py-2.5">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-[9px] tracking-[0.12em] text-ink-faint uppercase">
            Assistant
          </p>
          <h2 className="mt-0.5 text-[12px] font-semibold text-ink">
            Kerf chat
          </h2>
        </div>
        <IconButton
          label="New chat"
          tooltip="New chat"
          size="sm"
          icon={<Plus size={14} />}
          disabled={busy}
          onClick={() => {
            void newChat();
            setHistoryOpen(false);
          }}
        />
        <IconButton
          label="Chat history"
          tooltip="Chat history"
          size="sm"
          icon={<History size={14} />}
          disabled={busy}
          onClick={() => {
            setHistoryOpen(!historyOpen);
            void loadHistory();
          }}
        />
        <IconButton
          label="AI settings"
          tooltip="AI settings"
          tooltipSide="bottom"
          size="sm"
          icon={<Settings size={14} />}
          onClick={onOpenSettings}
        />
      </header>

      {historyOpen ? (
        <div
          className="max-h-64 overflow-auto border-b border-line p-3"
          aria-label="Chat history"
        >
          <p className="mb-2 text-[11px] font-semibold text-ink">
            Saved chats in this project
          </p>
          {conversations.length === 0 ? (
            <p className="text-[10px] text-ink-muted">No saved chats yet.</p>
          ) : (
            conversations.map((conversation) => (
              <button
                type="button"
                key={conversation.id}
                className="mb-1 block w-full rounded-sm border border-line px-2 py-2 text-left text-[11px] text-ink-muted hover:text-ink"
                onClick={() => {
                  void openChat(conversation.id);
                  setHistoryOpen(false);
                }}
              >
                <span className="block truncate">{conversation.title}</span>
                <span className="text-[9px] text-ink-faint">
                  {new Date(conversation.updatedAt).toLocaleString()}
                </span>
              </button>
            ))
          )}
        </div>
      ) : null}
      <div className="border-b border-line px-3 py-2">
        <p className="flex items-center gap-1.5 text-[10px] text-ink-muted">
          <span
            className={
              providerLabel
                ? 'size-1.5 rounded-full bg-ok'
                : 'size-1.5 rounded-full bg-ink-faint'
            }
            aria-hidden="true"
          />
          {providerLabel ?? 'No chat model connected'}
        </p>
        <p className="mt-1 text-[9px] leading-relaxed text-ink-faint">
          Edits run against the open project and can be undone with ⌘Z. The
          assistant reads the timeline and can inspect rendered preview frames.
        </p>
      </div>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 overflow-auto px-3 py-3 [overflow-anchor:none]"
        aria-label="Chat messages"
        aria-live="polite"
      >
        <div ref={contentRef} className="grid gap-3">
          <HighlightsPanel />
          <AudioFinishingPanel />
          <EditingReviews
            reviews={reviews.filter(
              (review) => review.origin?.toolName !== 'suggestZoom',
            )}
            error={reviewError}
            reviewJobId={reviewJobId}
          />
          {turns.length === 0 ? (
            <div className="grid gap-3">
              <div className="rounded-sm border border-line bg-surface-0 p-3">
                <div className="flex items-center gap-2 text-ink">
                  <Sparkles
                    size={14}
                    className="text-accent"
                    aria-hidden="true"
                  />
                  <p className="text-[11px] font-semibold">
                    Edit by describing the cut
                  </p>
                </div>
                <p className="mt-1.5 text-[10px] leading-relaxed text-ink-muted">
                  Kerf plans with the tools it has, reads the timeline, then
                  applies edits as ordinary undoable commands.
                </p>
              </div>
            </div>
          ) : (
            <div className="grid gap-4">
              {turns.map((turn) => (
                <section key={turn.id} className="grid gap-2">
                  <div className="ml-5 rounded-sm border border-accent/20 bg-accent/10 px-2.5 py-2">
                    <p className="text-[11px] leading-relaxed whitespace-pre-wrap text-ink">
                      {turn.message}
                    </p>
                    {turn.scope && (
                      <p
                        className="mt-1 text-[10px] text-ink-muted"
                        aria-label="Submitted scope"
                        title={JSON.stringify(turn.scope)}
                      >
                        Scope: {scopeLabel(turn.scope)}
                      </p>
                    )}
                    {turn.mentions?.length ? (
                      <ul
                        className="mt-1 flex flex-wrap gap-1"
                        aria-label="Submitted tags"
                      >
                        {turn.mentions.map((mention) => {
                          const state = mentionState(snapshot, mention);
                          const text = turn.message.slice(
                            mention.start + 1,
                            mention.end,
                          );
                          return (
                            <li
                              key={mentionKey(mention)}
                              data-stale={state === 'ok' ? undefined : state}
                              title={
                                state === 'ok'
                                  ? MENTION_GROUPS[mention.kind]
                                  : state === 'missing'
                                    ? 'Stale: this item was deleted'
                                    : 'Stale: this item changed since this message'
                              }
                              className={`flex min-w-0 max-w-full items-center gap-1 rounded-sm px-1 text-[10px] ${state === 'ok' ? 'text-ink-muted' : 'text-danger'}`}
                            >
                              <MentionIcon
                                kind={mention.kind}
                                className="shrink-0"
                              />
                              <span className="truncate">{text}</span>
                              {state === 'ok' ? null : <span>· stale</span>}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </div>

                  {!isChatAdviceRequest(turn.message) && (
                    <TurnTools tools={turn.tools} advice={false} />
                  )}

                  {turn.text ? (
                    <div className="flex items-start gap-2">
                      <MessageSquare
                        size={13}
                        className="mt-0.5 shrink-0 text-ink-faint"
                        aria-hidden="true"
                      />
                      <div className="chat-markdown min-w-0 flex-1 text-[11px] leading-relaxed text-ink-muted">
                        <ChatMarkdown text={turn.text} />
                      </div>
                    </div>
                  ) : turn.status === 'streaming' ? (
                    <p className="flex items-center gap-1.5 pl-5 text-[10px] text-ink-faint">
                      <Loader2 size={11} className="animate-spin" />
                      {isChatAdviceRequest(turn.message)
                        ? 'Reviewing your video…'
                        : 'Working through the timeline…'}
                    </p>
                  ) : null}

                  {turn.status === 'done' &&
                    reviews
                      .filter(
                        (review) =>
                          review.origin?.toolName === 'suggestZoom' &&
                          review.origin.turnId === turn.id,
                      )
                      .map((review) => (
                        <SuggestedZoom key={review.job.id} review={review} />
                      ))}

                  {isChatAdviceRequest(turn.message) && (
                    <TurnTools tools={turn.tools} advice />
                  )}

                  {turn.status === 'aborted' ? (
                    <p className="pl-5 text-[10px] text-ink-faint">Stopped.</p>
                  ) : null}

                  {turn.error ? (
                    <div className="ml-5 rounded-sm border border-danger/30 bg-danger/10 px-2.5 py-2">
                      <p className="text-[10px] leading-relaxed text-danger">
                        {turn.error}
                      </p>
                      {turn.hint ? (
                        <p className="mt-1 text-[9px] leading-relaxed text-ink-muted">
                          {turn.hint}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </section>
              ))}
            </div>
          )}
          {starters.length > 0 && (
            <div className="grid gap-1.5" aria-label="Suggested actions">
              {starters.map((starter) => (
                <Button
                  key={starter.kind}
                  size="sm"
                  variant="secondary"
                  disabled={starter.kind !== 'review' && busy}
                  onClick={() => {
                    if (starter.kind === 'import') void importFootage();
                    else if (starter.kind === 'review' && starter.jobId) {
                      setReviewJobId(starter.jobId);
                      requestAnimationFrame(() =>
                        document
                          .getElementById(`editing-job-${starter.jobId}`)
                          ?.scrollIntoView({ block: 'nearest' }),
                      );
                    } else if (starter.message)
                      void send(
                        starter.message,
                        [],
                        composerScope(snapshot, selectedIds, undefined, []),
                      );
                  }}
                >
                  {starter.label}
                </Button>
              ))}
            </div>
          )}
        </div>
      </div>
      {showJump && (
        <Button
          size="sm"
          variant="secondary"
          className="mx-3 mb-2"
          onClick={jump}
        >
          Jump to latest
        </Button>
      )}

      {chatError ? (
        <div className="mx-3 mb-2 rounded-sm border border-danger/30 bg-danger/10 px-2.5 py-2">
          <div className="flex items-start gap-2">
            <p className="min-w-0 flex-1 text-[10px] leading-relaxed text-danger">
              {chatError.message}
            </p>
            <button
              type="button"
              className="text-ink-faint hover:text-ink"
              aria-label="Dismiss chat error"
              onClick={dismissChatError}
            >
              <X size={12} />
            </button>
          </div>
          {chatError.hint ? (
            <p className="mt-1 flex items-center gap-1 text-[9px] leading-relaxed text-ink-muted">
              <ShieldCheck size={10} aria-hidden="true" />
              {chatError.hint}
            </p>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            className="mt-1 px-0 text-[10px]"
            onClick={onOpenSettings}
          >
            Open AI settings
          </Button>
        </div>
      ) : null}

      <form
        className="grid gap-2 border-t border-line p-3"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <ScopeControls
          scope={scope}
          snapshot={snapshot}
          selectedIds={selectedIds}
          onChange={(next) =>
            setDraft(draftKey, {
              scope: next.kind === 'targets' ? { ...next, assetIds: [] } : next,
            })
          }
          error={scopeIssue}
        />
        {pickerOpen ? (
          <div
            className="max-h-56 overflow-auto rounded-sm border border-line bg-surface-0"
            id="chat-mention-options"
            role="listbox"
            aria-label="Mention suggestions"
          >
            <p className="px-2.5 py-2 text-[10px] text-ink-muted">
              Tag a clip, track, marker, scene, line, time or source
            </p>
            {matches.length === 0 ? (
              <p className="px-2.5 pb-2 text-[11px] text-ink-muted">
                {snapshot
                  ? 'Nothing matches. Type a time like 01:23 to tag a moment.'
                  : 'Open a project to tag items.'}
              </p>
            ) : (
              matches.map((option, index) => (
                <div key={option.key} role="presentation">
                  {option.target.kind !== matches[index - 1]?.target.kind ? (
                    <p
                      role="presentation"
                      className="px-2.5 pt-1.5 pb-0.5 font-mono text-[9px] tracking-[0.12em] text-ink-faint uppercase"
                    >
                      {MENTION_GROUPS[option.target.kind]}
                    </p>
                  ) : null}
                  <button
                    id={`chat-mention-option-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === activeOption}
                    aria-label={`${MENTION_GROUPS[option.target.kind]}: ${option.label}`}
                    tabIndex={-1}
                    className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[11px] text-ink hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent ${index === activeOption ? 'bg-surface-2' : ''}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => pickOption(option)}
                  >
                    <MentionIcon
                      kind={option.target.kind}
                      className="shrink-0 text-ink-muted"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{option.label}</span>
                      <span className="block truncate text-[9px] text-ink-muted">
                        {option.detail}
                      </span>
                    </span>
                  </button>
                </div>
              ))
            )}
          </div>
        ) : null}
        <textarea
          ref={inputRef}
          aria-autocomplete="list"
          aria-controls={pickerOpen ? 'chat-mention-options' : undefined}
          aria-activedescendant={
            pickerOpen && matches.length
              ? `chat-mention-option-${activeOption}`
              : undefined
          }
          value={input}
          onPaste={(event) => {
            editStart.current = event.currentTarget.selectionStart;
          }}
          onCut={(event) => {
            editStart.current = event.currentTarget.selectionStart;
          }}
          onBeforeInput={(event) => {
            editStart.current = event.currentTarget.selectionStart;
          }}
          onChange={(event) => {
            const value = event.target.value;
            const end =
              event.target.selectionStart - (value.length - input.length);
            setMentions(
              updateMentions(
                input,
                value,
                mentions,
                editStart.current === null
                  ? undefined
                  : {
                      start: Math.min(
                        editStart.current,
                        event.target.selectionStart,
                      ),
                      end,
                    },
              ),
            );
            editStart.current = null;
            setInput(value);
            setCaret(event.target.selectionStart);
            setMentionDismissed(false);
            setSelectedOption(0);
          }}
          onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
          onBlur={() => setMentionDismissed(true)}
          onKeyDown={(event) => {
            editStart.current = event.currentTarget.selectionStart;
            if (event.nativeEvent.isComposing) return;
            if (pickerOpen) {
              if (event.key === 'Escape') {
                event.preventDefault();
                setMentionDismissed(true);
                return;
              }
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                setSelectedOption(
                  (activeOption +
                    (event.key === 'ArrowDown' ? 1 : -1) +
                    Math.max(1, matches.length)) %
                    Math.max(1, matches.length),
                );
                return;
              }
              if (
                (event.key === 'Enter' && !event.shiftKey) ||
                (event.key === 'Tab' && matches.length)
              ) {
                event.preventDefault();
                if (matches[activeOption]) pickOption(matches[activeOption]);
                return;
              }
            }
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          rows={3}
          className="min-h-[64px] w-full resize-none rounded-sm border border-line bg-surface-0 px-2.5 py-2 text-[11px] leading-relaxed text-ink transition-[border-color,box-shadow] placeholder:text-ink-faint hover:border-line-strong focus:border-accent-dim focus:ring-[3px] focus:ring-accent/15 focus:outline-none"
          placeholder="Describe an edit, or @ tag a clip, time or scene…"
          aria-label="Message the assistant"
          aria-describedby={scopeIssue ? 'chat-scope-error' : undefined}
        />
        {mentions.length ? (
          <div className="flex flex-wrap gap-1" aria-label="Tagged items">
            {mentions.map((mention) => {
              const state = mentionState(snapshot, mention);
              const text = input.slice(mention.start + 1, mention.end);
              return (
                <button
                  key={mentionKey(mention)}
                  type="button"
                  data-stale={state === 'ok' ? undefined : state}
                  className={`flex min-w-0 max-w-full items-center gap-1 rounded-sm border px-1.5 py-1 text-[10px] text-ink focus-visible:outline-2 focus-visible:outline-accent ${state === 'ok' ? 'border-accent/20 bg-accent/10 hover:border-accent' : 'border-danger/40 bg-danger/10 line-through hover:border-danger'}`}
                  title={
                    state === 'ok'
                      ? `${MENTION_GROUPS[mention.kind]}: ${text}`
                      : state === 'missing'
                        ? 'Stale: this item was deleted'
                        : 'Stale: this item changed after you tagged it'
                  }
                  aria-label={`Remove ${state === 'ok' ? '' : 'stale '}tag ${text}`}
                  onClick={() => {
                    const next =
                      input.slice(0, mention.start) + input.slice(mention.end);
                    setMentions(
                      updateMentions(input, next, mentions, {
                        start: mention.start,
                        end: mention.end,
                      }),
                    );
                    setInput(next);
                    setMentionDismissed(true);
                    inputRef.current?.focus();
                  }}
                >
                  <MentionIcon kind={mention.kind} className="shrink-0" />
                  <span className="truncate">{text}</span>
                  {state === 'ok' ? null : (
                    <span className="shrink-0 text-danger no-underline">
                      stale
                    </span>
                  )}
                  <X size={10} className="shrink-0" aria-hidden="true" />
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 text-[9px] leading-snug text-ink-faint">
            @ tags clips, times, scenes and more · Enter sends · Shift+Enter
            adds a line
          </span>
          {busy && (
            <Button
              variant="secondary"
              size="sm"
              leadingIcon={<Square size={11} />}
              onClick={() => void stopChat()}
            >
              Stop
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            size="sm"
            leadingIcon={<Send size={11} />}
            disabled={busy || !input.trim() || Boolean(scopeIssue)}
          >
            Send
          </Button>
        </div>
      </form>
    </aside>
  );
}

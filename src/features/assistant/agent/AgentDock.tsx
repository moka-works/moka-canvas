import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type {
  AgentRoom,
  AgentToolCallRecord,
  ContextCounts,
} from "../../../api";
import {
  effectiveDefaultId,
  modelOptionsFor,
  useModelStore,
} from "../../settings/modelStore";
import { useAgentStore, loadCatalog } from "./agentStore";
import type { DockMessage } from "./types";

const RISK_KEYS = {
  spend: "agent:approval.risk.spend",
  destroy: "agent:approval.risk.destroy",
  export: "agent:approval.risk.export",
} as const;

function statusKey(status: AgentToolCallRecord["status"]): string {
  return `agent:tool.${status}`;
}

/** What the reader is standing in, in words rather than in a row of numbers. */
function contextLine(context: ContextCounts, t: TFunction): string {
  const count = (key: string, value: number): string =>
    t(`agent:context.counts.${key}`, { count: value });
  switch (context.room) {
    case "clip":
      return t("agent:context.clip", {
        clips: count("clips", context.clips),
        timelines: count("timelines", context.timelines),
        assets: count("assets", context.assets),
      });
    case "assets":
      return t("agent:context.assets", {
        files: count("files", context.matching),
        assets: count("assets", context.assets),
      });
    case "story":
      return t("agent:context.story", {
        chapters: count("chapters", context.chapters),
        stories: count("stories", context.stories),
        assets: count("assets", context.assets),
      });
    default:
      return t("agent:context.canvas", {
        nodes: count("nodes", context.nodes),
        assets: count("assets", context.assets),
      });
  }
}

function truncatedSize(value: unknown): number | null {
  if (
    value !== null &&
    typeof value === "object" &&
    (value as { truncated?: unknown }).truncated === true
  ) {
    const bytes = (value as { bytes?: unknown }).bytes;
    return typeof bytes === "number" ? bytes : 0;
  }
  return null;
}

function sizeLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function ToolCard({ call }: { call: AgentToolCallRecord }) {
  const { t } = useTranslation();
  const result = call.result;
  const cut = truncatedSize(result?.data) ?? truncatedSize(call.input);
  return (
    <li className={`agent-tool is-${call.status}`}>
      <div className="agent-tool-head">
        <span className="agent-tool-name">{call.name}</span>
        <span className="agent-tool-status">{t(statusKey(call.status))}</span>
      </div>
      {result && <p className="agent-tool-summary">{result.summary}</p>}
      {result?.error && (
        <p className="agent-tool-error">
          {result.error.code}: {result.error.message}
        </p>
      )}
      <div className="agent-tool-notes">
        {result?.changeSetId && (
          <span className="agent-tool-note">{t("agent:tool.undoable")}</span>
        )}
        {result?.auditId && (
          <span className="agent-tool-note is-strong">
            {t("agent:tool.audit")}
          </span>
        )}
        {result?.task && (
          <span className="agent-tool-note">
            {t("agent:tool.task")} · {result.task.kind}
          </span>
        )}
        {cut !== null && (
          <span className="agent-tool-note is-strong">
            {t("agent:tool.trimmed", { size: sizeLabel(cut) })}
          </span>
        )}
      </div>
      {(call.input || result?.data) && (
        <details className="agent-tool-details">
          <summary>{t("agent:tool.details")}</summary>
          <pre>{JSON.stringify(result?.data ?? call.input, null, 2)}</pre>
        </details>
      )}
    </li>
  );
}

function Line({ message }: { message: DockMessage }) {
  const { t } = useTranslation();
  return (
    <li className={`agent-line is-${message.role}`} data-testid="agent-line">
      <p className="agent-line-who">
        {t(
          message.role === "user"
            ? "agent:roles.user"
            : message.role === "error"
              ? "agent:roles.error"
              : "agent:roles.assistant",
        )}
      </p>
      {message.text && <p className="agent-line-words">{message.text}</p>}
      {message.toolCalls && message.toolCalls.length > 0 && (
        <ul className="agent-tools">
          {message.toolCalls.map((call) => (
            <ToolCard call={call} key={call.id} />
          ))}
        </ul>
      )}
      {message.live && message.text === "" && (
        <p className="agent-line-thinking">{t("agent:status.thinking")}</p>
      )}
    </li>
  );
}

function SessionsPanel({ room }: { room: AgentRoom }) {
  const { t } = useTranslation();
  const sessions = useAgentStore((state) => state.sessions);
  const query = useAgentStore((state) => state.sessionQuery);
  const loading = useAgentStore((state) => state.sessionsLoading);
  const session = useAgentStore((state) => state.views[room].session);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null);

  return (
    <div className="agent-sessions" data-testid="agent-sessions">
      <input
        aria-label={t("agent:sessions.search")}
        className="agent-search"
        onChange={(event) =>
          useAgentStore.getState().setSessionQuery(room, event.target.value)
        }
        placeholder={t("agent:sessions.search")}
        value={query}
      />
      {loading && <p className="agent-muted">{t("agent:status.thinking")}</p>}
      {sessions.length === 0 && !loading ? (
        <p className="agent-muted">
          {query ? t("agent:sessions.noMatch") : t("agent:sessions.empty")}
        </p>
      ) : (
        <ul className="agent-session-list">
          {sessions.map((each) => (
            <li
              className={session?.id === each.id ? "is-current" : ""}
              key={each.id}
            >
              {renaming === each.id ? (
                <form
                  className="agent-session-rename"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void useAgentStore
                      .getState()
                      .renameSession(room, each.id, draft)
                      .then(() => setRenaming(null));
                  }}
                >
                  <input
                    autoFocus
                    onChange={(event) => setDraft(event.target.value)}
                    value={draft}
                  />
                  <button type="submit">{t("agent:question.answer")}</button>
                  <button onClick={() => setRenaming(null)} type="button">
                    {t("agent:sessions.cancel")}
                  </button>
                </form>
              ) : (
                <>
                  <button
                    className="agent-session-open"
                    onClick={() => {
                      void useAgentStore.getState().loadSession(room, each.id);
                    }}
                    type="button"
                  >
                    <span className="agent-session-title">
                      {each.title || t("agent:sessions.untitled")}
                    </span>
                    <span className="agent-session-meta">
                      {query && each.snippet
                        ? each.snippet
                        : t("agent:sessions.messages", {
                            count: each.messageCount,
                          })}
                    </span>
                  </button>
                  <div className="agent-session-actions">
                    <button
                      onClick={() => {
                        setRenaming(each.id);
                        setDraft(each.title);
                      }}
                      type="button"
                    >
                      {t("agent:sessions.rename")}
                    </button>
                    {deleting === each.id ? (
                      <>
                        <button
                          className="is-danger"
                          onClick={() => {
                            setDeleting(null);
                            void useAgentStore
                              .getState()
                              .deleteSession(room, each.id);
                          }}
                          type="button"
                        >
                          {t("agent:sessions.confirmDelete")}
                        </button>
                        <button onClick={() => setDeleting(null)} type="button">
                          {t("agent:sessions.cancel")}
                        </button>
                      </>
                    ) : (
                      <button
                        onClick={() => setDeleting(each.id)}
                        type="button"
                      >
                        {t("agent:sessions.delete")}
                      </button>
                    )}
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * The assistant, wherever it is mounted.
 *
 * One dock for four rooms: the room prop decides the scope sent with a turn,
 * the tools on offer, and which conversation is shown. Each room keeps its own
 * transcript, so trouble in one is not carried into another; the list of
 * conversations is the project's, and any of them can be opened from any room.
 */
export function AgentDock({
  room,
  compact = false,
}: {
  room: AgentRoom;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const view = useAgentStore((state) => state.views[room]);
  const {
    messages,
    busy,
    draft,
    error,
    context: standing,
    warnings,
    notice,
    plan,
    approval,
    question,
    historyOpen,
    model,
  } = view;
  const modelsView = useModelStore((state) => state.view);
  const models = modelOptionsFor(modelsView, "text");
  const defaultModel = models.find(
    (option) => option.reference === effectiveDefaultId(modelsView, "text"),
  );
  const [other, setOther] = useState("");
  const transcript = useRef<HTMLOListElement | null>(null);
  const work = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    useAgentStore.getState().setRoom(room);
  }, [room]);

  useEffect(() => {
    void useAgentStore.getState().refreshSessions(room);
    void loadCatalog().catch(() => {
      useAgentStore.getState().setError(room, t("agent:errors.loadCatalog"));
    });
  }, [room, t]);

  useEffect(() => {
    if (useModelStore.getState().view === null) {
      void useModelStore.getState().load();
    }
  }, [room]);

  useEffect(() => {
    const list = transcript.current;
    if (list !== null) list.scrollTop = list.scrollHeight;
  }, [messages, busy, approval, question]);

  useEffect(() => {
    if ((approval || question) && work.current !== null) {
      work.current.scrollTop = work.current.scrollHeight;
    }
  }, [approval, question]);

  const send = () => {
    if (draft.trim() === "" || busy) return;
    void useAgentStore.getState().send(room);
  };

  return (
    <section
      aria-label={t("agent:title")}
      className={`agent-dock${compact ? " is-compact" : ""}`}
      data-testid="agent-dock"
      data-room={room}
    >
      <header className="agent-head">
        <div className="agent-head-row">
          <h3>{t("agent:title")}</h3>
          <div className="agent-head-actions">
            <button
              onClick={() => {
                void useAgentStore.getState().newSession(room);
              }}
              title={t("agent:newSession")}
              type="button"
            >
              {t("agent:newSession")}
            </button>
            <button
              aria-expanded={historyOpen}
              onClick={() =>
                useAgentStore.getState().setHistoryOpen(room, !historyOpen)
              }
              type="button"
            >
              {t("agent:history")}
            </button>
          </div>
        </div>
        <p className="agent-context">
          {standing ? contextLine(standing, t) : t("agent:emptyHint")}
        </p>
      </header>

      <div className="agent-model">
        <label htmlFor={`agent-model-${room}`}>{t("agent:model.label")}</label>
        <select
          disabled={busy}
          id={`agent-model-${room}`}
          onChange={(event) =>
            useAgentStore.getState().setModel(room, event.target.value || null)
          }
          value={model ?? ""}
        >
          <option value="">
            {defaultModel
              ? t("agent:model.defaultNamed", { name: defaultModel.label })
              : t("agent:model.default")}
          </option>
          {models.map((option) => (
            <option key={option.reference} value={option.reference}>
              {option.label}
            </option>
          ))}
        </select>
      </div>

      <div className="agent-work" ref={work}>
        {historyOpen ? (
          <SessionsPanel room={room} />
        ) : (
          <>
            {warnings.length > 0 && (
              <p className="agent-warning" title={warnings.join("\n")}>
                {t("agent:context.warnings")}
              </p>
            )}
            {notice && <p className="agent-warning">{notice}</p>}

            <ol
              className="agent-messages"
              data-testid="agent-messages"
              ref={transcript}
            >
              {messages.length === 0 && (
                <li className="agent-empty">
                  <p>{t("agent:empty")}</p>
                  <p className="agent-muted">{t("agent:emptyHint")}</p>
                </li>
              )}
              {messages.map((message) => (
                <Line key={message.id} message={message} />
              ))}
            </ol>

            {plan && plan.length > 0 && (
              <div className="agent-plan" data-testid="agent-plan">
                <p className="agent-plan-title">{t("agent:plan.title")}</p>
                <ol>
                  {plan.map((item) => (
                    <li className={`is-${item.status}`} key={item.id}>
                      <span className="agent-plan-box" />
                      {item.title}
                    </li>
                  ))}
                </ol>
              </div>
            )}

            {question && (
              <div className="agent-question" data-testid="agent-question">
                <p className="agent-question-title">
                  {t("agent:question.title")}
                </p>
                <p>{question.question}</p>
                <div className="agent-question-actions">
                  {question.options.map((option) => (
                    <button
                      key={option}
                      onClick={() =>
                        useAgentStore.getState().answerQuestion(room, option)
                      }
                      type="button"
                    >
                      {option}
                    </button>
                  ))}
                </div>
                <form
                  className="agent-question-other"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (other.trim() === "") return;
                    useAgentStore.getState().answerQuestion(room, other.trim());
                    setOther("");
                  }}
                >
                  <input
                    onChange={(event) => setOther(event.target.value)}
                    placeholder={t("agent:question.other")}
                    value={other}
                  />
                  <button type="submit">{t("agent:question.answer")}</button>
                  <button
                    onClick={() =>
                      useAgentStore.getState().dismissQuestion(room)
                    }
                    type="button"
                  >
                    {t("agent:question.dismiss")}
                  </button>
                </form>
              </div>
            )}

            {approval && (
              <div className="agent-approval" data-testid="agent-approval">
                <p className="agent-approval-title">
                  {t("agent:approval.title")}
                </p>
                <p className="agent-approval-tool">{approval.title}</p>
                <p className="agent-approval-risk">
                  {t(
                    RISK_KEYS[approval.risk as keyof typeof RISK_KEYS] ??
                      "agent:approval.title",
                  )}
                </p>
                {approval.risk === "destroy" && (
                  <p className="agent-approval-irreversible">
                    {t("agent:approval.irreversible")}
                  </p>
                )}
                <pre className="agent-approval-input">
                  {JSON.stringify(approval.input, null, 2)}
                </pre>
                <div className="agent-approval-actions">
                  <button
                    className="is-primary"
                    onClick={() => useAgentStore.getState().approve(room)}
                    type="button"
                  >
                    {t("agent:approval.approve")}
                  </button>
                  <button
                    onClick={() => useAgentStore.getState().deny(room)}
                    type="button"
                  >
                    {t("agent:approval.deny")}
                  </button>
                </div>
              </div>
            )}

            {error && (
              <p className="agent-error" role="alert">
                {error}
              </p>
            )}
          </>
        )}
      </div>

      <form
        className="agent-composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <textarea
          aria-label={t("agent:composer.placeholder")}
          disabled={busy}
          onChange={(event) =>
            useAgentStore.getState().setDraft(room, event.target.value)
          }
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
          placeholder={t("agent:composer.placeholder")}
          rows={compact ? 2 : 3}
          value={draft}
        />
        <div className="agent-composer-actions">
          {busy ? (
            <button
              onClick={() => useAgentStore.getState().stop(room)}
              type="button"
            >
              {t("agent:composer.stop")}
            </button>
          ) : (
            <button
              className="is-primary"
              disabled={draft.trim() === ""}
              type="submit"
            >
              {t("agent:composer.send")}
            </button>
          )}
        </div>
      </form>
    </section>
  );
}

import { useState } from "react";
import { llmName, relativeAge, replyName, type GroupId, type SessionGroup, type SessionRow } from "./session-groups";

// Left column of the Mac app: running and finished LLM sessions grouped by
// the service they reply on. Empty groups start collapsed; その他 is shown
// only when it has sessions.
export function SessionSidebar({ groups, pending, selected, now, onSelect }: {
  groups: SessionGroup[];
  pending: ReadonlySet<string>;
  selected: string;
  now: number;
  onSelect(sessionId: string): void;
}) {
  const [toggled, setToggled] = useState<Partial<Record<GroupId, boolean>>>({});
  return (
    <nav className="sidebar" aria-label="セッション">
      <div className="sidebar-title">セッション</div>
      <div className="sidebar-groups">
        {groups.filter(group => group.id !== "other" || group.count > 0).map(group => {
          const collapsed = toggled[group.id] ?? group.collapsed;
          return (
            <section key={group.id} className="session-group">
              <button
                className="session-group-header"
                data-group={group.id}
                aria-expanded={!collapsed}
                onClick={() => setToggled(old => ({ ...old, [group.id]: !collapsed }))}
              >
                <span className={"provider-mark provider-" + group.id} aria-hidden="true" />
                <span className="group-label">{group.label}</span>
                <span className="group-count">{group.count}</span>
                <span className="chevron" aria-hidden="true" />
              </button>
              {!collapsed && group.rows.map(row => (
                <Row key={row.session.id} row={row} waiting={pending.has(row.session.id)} current={row.session.id === selected} now={now} onSelect={onSelect} />
              ))}
            </section>
          );
        })}
      </div>
    </nav>
  );
}

function Row({ row: { session, meta }, waiting, current, now, onSelect }: { row: SessionRow; waiting: boolean; current: boolean; now: number; onSelect(sessionId: string): void }) {
  const state = waiting ? "waiting" : session.state;
  const detail = [meta ? llmName(meta.llm) : null, session.state === "exited" ? "終了" : meta ? relativeAge(meta.startedAt, now) : "実行中"].filter(Boolean).join(" · ");
  return (
    <button className="session-row" data-session-id={session.id} aria-current={current ? "true" : undefined} onClick={() => onSelect(session.id)}>
      <span className={"state-dot " + state} aria-hidden="true" />
      <span className="row-text">
        <span className="row-label">
          <span className="row-name">{meta ? replyName(meta) : session.title}</span>
          {waiting && <span className="waiting-badge">送信待ち</span>}
        </span>
        <span className="row-detail">{detail}</span>
      </span>
    </button>
  );
}

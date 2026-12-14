import type { Session, TerminalEvent } from '@slack-terminal/runtime/types';

export function applySessionEvent(sessions: Session[], event: TerminalEvent): Session[] {
  if (event.type === 'removed') return sessions.filter(session => session.id !== event.sessionId || session.generation !== event.generation);
  if (event.type !== 'session') return sessions;
  const next = event.session;
  return sessions.some(session => session.id === next.id)
    ? sessions.map(session => session.id === next.id ? next : session)
    : [...sessions, next];
}

export interface SessionReconciler {
  recordRemoval(appId: string, event: TerminalEvent): void;
  accepts(appId: string, session: Session): boolean;
  filter(appId: string, sessions: Session[]): Session[];
  applyEvent(appId: string, sessions: Session[], event: TerminalEvent): Session[];
}

export function createSessionReconciler(): SessionReconciler {
  const removed = new Set<string>();
  const key = (appId: string, sessionId: string, generation: Session['generation']): string => JSON.stringify([appId, sessionId, generation]);
  const accepts = (appId: string, session: Session): boolean => !removed.has(key(appId, session.id, session.generation));
  return {
    recordRemoval(appId, event) {
      if (event.type === 'removed') removed.add(key(appId, event.sessionId, event.generation));
    },
    accepts,
    filter(appId, sessions) { return sessions.filter(session => accepts(appId, session)); },
    applyEvent(appId, sessions, event) {
      if (event.type === 'session' && !accepts(appId, event.session)) return sessions;
      return applySessionEvent(sessions, event);
    },
  };
}

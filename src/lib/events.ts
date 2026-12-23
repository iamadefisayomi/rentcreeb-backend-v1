import { logger } from './logger';

/**
 * In-process app events for automatic message flows. Every in-app alert (services/notify) is an event named
 * `alert.<type>`; a few lifecycle moments are emitted where they happen (user.signed_up…). Listeners never block
 * or break the code that emitted the event.
 */
export type AppEvent = { name: string; userId: string; data: Record<string, unknown>; at: string };
type Listener = (e: AppEvent) => unknown;
const listeners: Listener[] = [];

export function onAppEvent(fn: Listener) { listeners.push(fn); }

export function emitAppEvent(name: string, userId: string | null | undefined, data: Record<string, unknown> = {}) {
  if (!userId || !listeners.length) return;
  const e: AppEvent = { name, userId, data, at: new Date().toISOString() };
  for (const fn of listeners) {
    Promise.resolve().then(() => fn(e)).catch((err) => logger.warn({ err, event: name }, 'event listener failed'));
  }
}

/** Lifecycle events besides alerts (alerts come from the alert catalogue). */
export const LIFECYCLE_EVENTS: { key: string; label: string; about: string }[] = [
  { key: 'user.signed_up', label: 'Signs up', about: 'A new account is created (app or website)' },
  { key: 'user.returned', label: 'Comes back after a while', about: 'Uses the app again after 14+ days away' },
];

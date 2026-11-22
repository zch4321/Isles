import type { IslesEvent } from '@isles/contracts';

type Listener = (event: IslesEvent) => void;

/** Store publishes committed events to the native scheduler, outbox and Web stream. */
export class EventsBus {
  private readonly listeners = new Set<Listener>();

  constructor(
    private readonly reportError: (error: unknown, event: IslesEvent) => void = (_, event) =>
      process.emitWarning(`Isles event listener failed for ${event.type} #${event.id}`),
  ) {}

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(event: IslesEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.reportError(error, event);
      }
    }
  }
}

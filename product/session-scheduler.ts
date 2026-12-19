// Product reservations span multiple application operations. The runtime
// independently checks whether the previous execution actually stopped.
export class SessionScheduler {
  readonly #owners = new Map<string, Set<() => void>>();
  readonly #preparing = new Set<string>();
  readonly #changed: (id: string) => void;

  constructor(changed: (id: string) => void) {
    this.#changed = changed;
  }

  has(id: string) {
    return this.#owners.has(id);
  }

  preparing(id: string) {
    return this.#preparing.has(id);
  }

  // An active reservation spans connection setup and execution. Only the
  // former is preparation. In particular an idle subscription is neither.
  async prepare(id: string, start: () => Promise<unknown>) {
    if (!this.has(id) || this.preparing(id)) throw new Error("session_busy");
    this.#preparing.add(id);
    try {
      this.#changed(id);
      await start();
    } finally {
      this.#preparing.delete(id);
      this.#changed(id);
    }
  }

  // One release event, never a lock transfer. Callers recheck occupancy and permissions.
  waitForRelease(id: string, ms: number, signal: AbortSignal) {
    const listeners = this.#owners.get(id);
    if (!listeners || signal.aborted) return Promise.resolve(!listeners && !signal.aborted);
    return new Promise<boolean>(resolve => {
      function finish(released: boolean) {
        clearTimeout(timer);
        listeners!.delete(release);
        signal.removeEventListener("abort", stop);
        resolve(released);
      }
      const release = () => finish(true), stop = () => finish(false);
      const timer = setTimeout(stop, ms);
      listeners.add(release);
      signal.addEventListener("abort", stop, {once:true});
    });
  }

  reserve(id: string): () => void {
    if (this.has(id)) throw new Error("session_busy");
    const listeners = new Set<() => void>();
    const release = () => {
      if (this.#owners.get(id) !== listeners) return;
      this.#owners.delete(id);
      for (const notify of listeners) notify();
      this.#changed(id);
    };
    this.#owners.set(id, listeners);
    try {
      this.#changed(id);
    } catch (error) {
      this.#owners.delete(id);
      throw error;
    }
    return release;
  }
}

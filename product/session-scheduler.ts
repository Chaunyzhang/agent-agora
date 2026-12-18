// Product reservations span multiple application operations. The runtime
// independently checks whether the previous execution actually stopped.
export class SessionScheduler {
  readonly #owners = new Map<string, () => void>();
  readonly #changed: (id: string) => void;

  constructor(changed: (id: string) => void) {
    this.#changed = changed;
  }

  has(id: string) {
    return this.#owners.has(id);
  }

  reserve(id: string): () => void {
    if (this.has(id)) throw new Error("session_busy");
    const release = () => {
      if (this.#owners.get(id) !== release) return;
      this.#owners.delete(id);
      this.#changed(id);
    };
    this.#owners.set(id, release);
    try {
      this.#changed(id);
    } catch (error) {
      this.#owners.delete(id);
      throw error;
    }
    return release;
  }
}

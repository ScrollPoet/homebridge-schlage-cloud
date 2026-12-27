/**
 * Which snapshots may be applied, in what order.
 *
 * The helper numbers its cloud reads with `fetchSeq`, starting again at 1 in
 * every new helper process. Node applies a lock's snapshot only if its
 * `fetchSeq` is higher than the last one applied for that lock. Reads are
 * numbered when they start, so a slow read that returns after a newer one is
 * dropped.
 *
 * Because the counter restarts, the last-applied values must be forgotten
 * whenever a new helper process starts. Otherwise every read from the new
 * process (fetchSeq 1, 2, ...) would be dropped as "older" than the last read
 * of the old one, and the locks would go stale. Each helper process gets a
 * generation number from the supervisor; snapshots from any generation but
 * the current one are refused, so a response that somehow arrives from a
 * process already replaced can never be applied.
 */
export class FetchOrder {
  private generation: number | null = null;
  private readonly lastApplied = new Map<string, number>();

  /** A new helper process is starting: forget every last-applied value. */
  reset(generation: number): void {
    if (this.generation !== null && generation <= this.generation) {
      throw new RangeError("helper generation must increase");
    }
    this.generation = generation;
    this.lastApplied.clear();
  }

  get currentGeneration(): number | null {
    return this.generation;
  }

  /** True if this snapshot is newer than the last one applied for the lock; records it if so. */
  accept(generation: number, deviceId: string, fetchSeq: number): boolean {
    if (generation !== this.generation) return false;
    const previous = this.lastApplied.get(deviceId);
    if (previous !== undefined && fetchSeq <= previous) return false;
    this.lastApplied.set(deviceId, fetchSeq);
    return true;
  }
}

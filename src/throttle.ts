/**
 * Client-side budget of Stubsmith API calls, per process. An agent that loops
 * on a tool would otherwise hit the API without bound; the backend has no
 * limit on these read routes. Sliding window over the last minute.
 */

export const CALLS_PER_MINUTE = 30;
const WINDOW_MS = 60_000;

export class Throttle {
  private readonly stamps: number[] = [];

  constructor(
    private readonly limit: number = CALLS_PER_MINUTE,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Reserve `n` calls. Returns null when granted, or the seconds until enough
   * of the window frees up. A refused request reserves nothing.
   */
  take(n = 1): number | null {
    const t = this.now();
    while (this.stamps.length > 0 && (this.stamps[0] as number) <= t - WINDOW_MS) this.stamps.shift();
    if (n > this.limit) return Math.ceil(WINDOW_MS / 1000);
    if (this.stamps.length + n > this.limit) {
      const freeAt = (this.stamps[this.stamps.length + n - this.limit - 1] as number) + WINDOW_MS;
      return Math.max(1, Math.ceil((freeAt - t) / 1000));
    }
    for (let i = 0; i < n; i++) this.stamps.push(t);
    return null;
  }
}

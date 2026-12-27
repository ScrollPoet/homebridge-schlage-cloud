/**
 * Notices a wrong clock on this computer. Each lock list carries the
 * difference between the helper's clock and the HTTP `Date` of the Schlage
 * cloud's reply. This only explains things in the log: the difference is never
 * used to correct a timestamp, and no decision depends on it.
 */
import type { Logger } from "./logger.js";
import { CONTACT_SKEW_MS } from "./stateMapping.js";

/** Beyond this, contact times are misjudged: the same allowance as for them. */
export const CLOCK_SKEW_WARN_S = CONTACT_SKEW_MS / 1000;
/** Corrected only well inside the limit, so a value near it does not log again and again. */
export const CLOCK_SKEW_OK_S = CLOCK_SKEW_WARN_S / 2;

export class ClockSkew {
  /** Seconds this computer is ahead (positive) or behind, while its clock is off. */
  private offS: number | null = null;

  constructor(private readonly log: Logger) {}

  /** `skewS` as reported with a lock list; null (unknown) changes nothing. */
  observe(skewS: number | null): void {
    if (skewS === null) return;
    const wasOff = this.offS !== null;
    if (Math.abs(skewS) > CLOCK_SKEW_WARN_S || (wasOff && Math.abs(skewS) > CLOCK_SKEW_OK_S)) {
      this.offS = skewS;
      if (wasOff) return;
      this.log.warn(
        `This computer's clock is about ${this.describe(skewS)} compared with the Schlage cloud. Until it is corrected, ` +
          "locks can show Unknown and lock or unlock requests can be refused. Check the date and time settings.",
      );
    } else if (wasOff) {
      this.offS = null;
      this.log.info("This computer's clock agrees with the Schlage cloud again.");
    }
  }

  /** To add to a line about stale contact: a sentence while the clock is off, else nothing. */
  hint(): string {
    return this.offS === null ? "" : ` The likely cause: this computer's clock is about ${this.describe(this.offS)}.`;
  }

  private describe(skewS: number): string {
    const s = Math.abs(skewS);
    const size = s < 5_400 ? `${Math.round(s / 60)} min` : s < 172_800 ? `${(s / 3_600).toFixed(1)} h` : `${Math.round(s / 86_400)} days`;
    return `${size} ${skewS > 0 ? "fast" : "slow"}`;
  }
}

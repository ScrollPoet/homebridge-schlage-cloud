import { describe, expect, it } from "vitest";
import { FetchOrder } from "../src/helper/fetchOrder.js";

describe("FetchOrder", () => {
  it("applies only increasing fetchSeq per lock", () => {
    const f = new FetchOrder();
    f.reset(1);
    expect(f.accept(1, "a", 5)).toBe(true);
    expect(f.accept(1, "a", 4)).toBe(false);
    expect(f.accept(1, "a", 5)).toBe(false);
    expect(f.accept(1, "b", 4)).toBe(true);
    expect(f.accept(1, "a", 6)).toBe(true);
  });

  it("forgets last-applied values when a new helper process starts", () => {
    const f = new FetchOrder();
    f.reset(1);
    expect(f.accept(1, "a", 900)).toBe(true);
    f.reset(2);
    // The new process counts from 1 again; without the reset this would be dropped.
    expect(f.accept(2, "a", 1)).toBe(true);
  });

  it("refuses snapshots from any generation but the current one", () => {
    const f = new FetchOrder();
    expect(f.accept(1, "a", 1)).toBe(false); // before any helper started
    f.reset(1);
    f.reset(2);
    expect(f.accept(1, "a", 10)).toBe(false);
    expect(f.accept(3, "a", 10)).toBe(false);
  });

  it("requires generations to increase", () => {
    const f = new FetchOrder();
    f.reset(3);
    expect(() => f.reset(3)).toThrow(RangeError);
    expect(() => f.reset(2)).toThrow(RangeError);
  });
});

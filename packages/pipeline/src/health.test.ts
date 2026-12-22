import { describe, expect, it } from "vitest";
import { MAX_LAG_HOURS, blocksIn, health } from "./health.js";

const lag = blocksIn(MAX_LAG_HOURS);

describe("run health", () => {
  it("is quiet when the data is current and publishing works", () => {
    expect(health({ behindBlocks: lag, previousBehind: 0 })).toEqual({ errors: [], warnings: [] });
  });

  it("fails when the data is old and the gap is not closing", () => {
    expect(health({ behindBlocks: lag + 1, previousBehind: lag + 1 }).errors).toHaveLength(1);
    expect(health({ behindBlocks: lag + 1, previousBehind: null }).errors).toHaveLength(1);
  });

  it("only warns while the gap is closing", () => {
    const h = health({ behindBlocks: lag * 3, previousBehind: lag * 4 });
    expect(h.errors).toEqual([]);
    expect(h.warnings[0]).toContain("catching up");
  });

  it("reports publishing that is off or failing, and the storage hard stop", () => {
    expect(health({ behindBlocks: 0, previousBehind: 0, publisherOff: "no key" }).warnings[0]).toContain("no key");
    expect(health({ behindBlocks: 0, previousBehind: 0, publishFailed: 2 }).errors[0]).toContain("2 snapshot(s)");
    expect(health({ behindBlocks: 0, previousBehind: 0, indexError: "rpc\ndown" }).warnings).toEqual(["indexing stopped early: rpc down"]);
    expect(health({ previousBehind: 0, hardStop: true }).errors[0]).toContain("hard stop");
  });
});

import { describe, expect, it } from "vitest";
import type { ProbesScanContract } from "../../../.cartex/contracts/probes/scan.ts";
import type { ProbesVerifyContract } from "../../../.cartex/contracts/probes/verify.ts";
import * as probes from "../src/index.ts";

describe("probes L2 contracts", () => {
  it("satisfies scan and verify L2 contracts", () => {
    const scanContract: ProbesScanContract = probes;
    const verifyContract: ProbesVerifyContract = probes;
    expect(typeof scanContract.scanFileGraph).toBe("function");
    expect(typeof verifyContract.verify).toBe("function");
  });
});

import { describe, expect, it } from "vitest";
import type { EvalRunContract } from "../../../.cartex/contracts/eval/run.ts";
import * as evalPkg from "../src/index.ts";

describe("eval L2 contracts", () => {
  it("satisfies run L2 contract", () => {
    const contract: EvalRunContract = evalPkg;
    expect(typeof contract.evaluateL1).toBe("function");
    expect(typeof contract.runEval).toBe("function");
  });
});

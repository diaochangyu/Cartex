import { describe, expect, it } from "vitest";
import type { InferContract } from "../../../.cartex/contracts/infer/infer.ts";
import * as inferPkg from "../src/index.ts";

describe("infer L2 contracts", () => {
  it("satisfies infer L2 contract", () => {
    const contract: InferContract = inferPkg;
    expect(typeof contract.prepareInferTask).toBe("function");
    expect(typeof contract.inferRepo).toBe("function");
  });
});

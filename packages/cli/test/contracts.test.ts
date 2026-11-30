import { describe, expect, it } from "vitest";
import type { CliCommandsContract } from "../../../.cartex/contracts/cli/commands.ts";
import * as cli from "../src/index.ts";

describe("cli L2 contract", () => {
  it("[AC:cli-1] satisfies cli#commands L2 contract", () => {
    const contract: CliCommandsContract = cli;
    expect(typeof contract.run).toBe("function");
    expect(typeof contract.renderMermaid).toBe("function");
    expect(contract.USAGE.length).toBeGreaterThan(0);
  });
});

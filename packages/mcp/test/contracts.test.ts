import { describe, expect, it } from "vitest";
import type { McpAppToolsContract } from "../../../.cartex/contracts/mcp/app-tools.ts";
import type { McpModelToolsContract } from "../../../.cartex/contracts/mcp/model-tools.ts";
import * as mcp from "../src/index.ts";

describe("mcp L2 contracts", () => {
  it("satisfies model-tools and app-tools L2 contracts", () => {
    const modelContract: McpModelToolsContract = mcp;
    const appContract: McpAppToolsContract = mcp;
    expect(typeof modelContract.createCartexMcpServer).toBe("function");
    expect(appContract.APP_ONLY_META.ui.visibility).toEqual(["app"]);
  });
});

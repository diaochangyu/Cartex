import { describe, expect, it } from "vitest";
import type { CoreGraphContract } from "../../../.cartex/contracts/core/graph.ts";
import type { CoreReconcileContract } from "../../../.cartex/contracts/core/reconcile.ts";
import type { CoreSchemaContract } from "../../../.cartex/contracts/core/schema.ts";
import type { CoreStoreContract } from "../../../.cartex/contracts/core/store.ts";
import * as core from "../src/index.ts";

describe("core L2 contracts", () => {
  it("satisfies schema, store, graph and reconcile L2 contracts", () => {
    const schema: CoreSchemaContract = core;
    const store: CoreStoreContract = core;
    const graph: CoreGraphContract = core;
    const reconcile: CoreReconcileContract = core;
    expect(schema.SCHEMA_VERSION).toBe("cartex/v0");
    expect(typeof store.IntentStore).toBe("function");
    expect(typeof graph.validateDir).toBe("function");
    expect(typeof reconcile.reconcile).toBe("function");
  });
});

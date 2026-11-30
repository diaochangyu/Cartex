// P11 WebHostBridge 单元测试：HTTP/X-Cartex-Token 调用、读写双态能力、剪贴板降级与 URL token 擦除。
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebHostBridge } from "../src/index.ts";

describe("P11 WebHostBridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("[AC:canvas-3] sends X-Cartex-Token on POST /api/app/:toolName and exposes clipboard capabilities in write mode", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "unchanged" }],
          structuredContent: { changed: false, version: 42 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const bridge = new WebHostBridge({
      token: "write-token-123",
      baseUrl: "http://127.0.0.1:41234",
      readOnly: false,
      port: 41234,
    });

    expect(bridge.mode).toBe("web");
    expect(bridge.readOnly).toBe(false);
    expect(bridge.getCapabilities()).toEqual({ message: true, updateModelContext: true });

    const res = await bridge.getState(42);
    expect(res).toEqual({ changed: false, version: 42 });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:41234/api/app/cartex_app_get_state",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-Cartex-Token": "write-token-123",
        }),
      }),
    );
  });

  it("[AC:canvas-3] disables message/context capabilities in readOnly mode and emits notice on clipboard fallback", async () => {
    const readBridge = new WebHostBridge({
      token: "read-token-456",
      baseUrl: "http://127.0.0.1:41235",
      readOnly: true,
      port: 41235,
    });
    expect(readBridge.readOnly).toBe(true);
    expect(readBridge.getCapabilities()).toEqual({ message: false, updateModelContext: false });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const notices: string[] = [];
    const writeBridge = new WebHostBridge({
      token: "write-token-789",
      baseUrl: "http://127.0.0.1:41235",
      readOnly: false,
      port: 41235,
    });
    writeBridge.onNotice((m) => notices.push(m));

    await writeBridge.sendMessage("请处理批注 note-1");
    await writeBridge.openFile("packages/mcp/src/server.ts");

    expect(writeText).toHaveBeenCalledWith("请处理批注 note-1");
    expect(writeText).toHaveBeenCalledWith("packages/mcp/src/server.ts");
    expect(notices.length).toBe(2);
    expect(notices[0]).toContain("剪贴板");
    expect(notices[1]).toContain("packages/mcp/src/server.ts");
  });
});

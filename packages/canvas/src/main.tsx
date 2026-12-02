import React from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import type { WebCanvasClientConfig } from "@cartex/core";
import { CartexCanvasApp } from "./App.tsx";
import { McpAppHostBridge, OrcaHostBridge, WebHostBridge, isOrcaPanelEnvironment } from "./bridge/index.ts";

declare global {
  interface Window {
    __CARTEX_WEB_CONFIG__?: WebCanvasClientConfig;
  }
}

const rootEl = document.getElementById("root");
if (rootEl) {
  const webConfig = window.__CARTEX_WEB_CONFIG__;
  const bridge = webConfig
    ? new WebHostBridge(webConfig)
    : isOrcaPanelEnvironment()
      ? new OrcaHostBridge()
      : new McpAppHostBridge();
  createRoot(rootEl).render(<CartexCanvasApp bridge={bridge} />);
}

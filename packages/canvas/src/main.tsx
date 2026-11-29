import React from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import { CartexCanvasApp } from "./App.tsx";
import { McpAppHostBridge } from "./bridge/mcp-app.ts";

const rootEl = document.getElementById("root");
if (rootEl) {
  const bridge = new McpAppHostBridge();
  createRoot(rootEl).render(<CartexCanvasApp bridge={bridge} />);
}

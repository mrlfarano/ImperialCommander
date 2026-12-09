#!/usr/bin/env node
import { startAgentServer } from "../mcp-server/index.js";

import { resolveAgentProjectRoot } from "../mcp-server/project-root.js";

process.chdir(
  resolveAgentProjectRoot({ sessionRoot: process.env.CLAUDE_PROJECT_DIR ?? process.cwd() }),
);
await startAgentServer();

#!/usr/bin/env node
// @ts-check
import { startMcpServer } from '../src/mcp-server.mjs';
import { runCli } from '../src/cli.mjs';

const args = process.argv.slice(2);
if (args.length === 0 || (args.length === 1 && args[0] === '--mcp')) {
  startMcpServer();
} else {
  const code = await runCli(args);
  process.exitCode = code;
}

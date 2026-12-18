// Test-only ACP peer. Leave evidence before any handshake or session request.
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync(process.argv[2], readFileSync("marker","utf8") + "\n");
process.argv[2] = "application";
await import("../../agent/fixtures/acp-peer.ts");

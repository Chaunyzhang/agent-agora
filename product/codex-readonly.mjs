#!/usr/bin/env node
// codex-acp sets its built-in read-only mode to on-request on every turn.
// A named profile must exist before the bridge lists modes, not at thread/start.
import { isAbsolute } from "node:path";

const { HUBDEK_CODEX_CLI: cli, ...env } = process.env;
const id = /^permission-profile:(hubdek-[0-9a-f-]{36})$/.exec(env.INITIAL_AGENT_MODE ?? "")?.[1];
if (!cli || !isAbsolute(cli) || !id) throw new Error("invalid_configuration");
const args = process.argv.slice(2);
if (args[0] === "app-server") args.push(
  "-c", 'permissions.' + id + '={extends=":read-only"}',
  "-c", 'default_permissions="' + id + '"',
  "-c", 'approvals_reviewer="user"',
  "-c", 'approval_policy={granular={sandbox_approval=false,rules=true,skill_approval=true,request_permissions=true,mcp_elicitations=true}}',
);
process.execve(cli, [cli, ...args], { ...env, CODEX_PATH: cli });

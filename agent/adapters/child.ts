import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

// Each owned POSIX child is the leader of its own group. Never signal the host's group.
export function launch(command: string, args: string[], cwd: string | undefined, env: NodeJS.ProcessEnv) {
  const grouped = process.platform !== "win32";
  const child = spawn(command, args, { cwd, env, detached: grouped, stdio: "pipe" });
  child.stderr.resume(); // Drain without exposing credentials in raw diagnostics.
  child.stdin.on("error", () => {}); // Exit/transport closure reports a broken pipe.
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  function signal(name: NodeJS.Signals | 0) {
    if (!child.pid) return false;
    try {
      return grouped ? process.kill(-child.pid, name) : child.kill(name);
    } catch (error) {
      // A dying process group may still be present but no longer signalable.
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }
  // Kill surviving descendants immediately, even after an unexpected parent exit.
  let remaining = false;
  if (grouped) child.once("exit", () => { remaining = signal("SIGKILL"); });
  let closing: Promise<void> | undefined;
  async function stop() {
    child.stdin.end();
    const running = () => child.exitCode === null && child.signalCode === null;
    // 收尾兜底：先给程序处理 stdin 结束和保存会话的时间。
    const term = setTimeout(() => { if (running()) signal("SIGTERM"); }, 300);
    // 收尾兜底：仅在直接进程仍未退出时强制停止自有进程组。
    const kill = setTimeout(() => { if (running()) signal("SIGKILL"); }, 1300);
    const limit = Promise.withResolvers<void>();
    // 收尾兜底：继承管道被其他进程占用时也要有明确的失败结果。
    const deadline = setTimeout(() => limit.reject(new Error("cleanup_unconfirmed")), 2500);
    try { await Promise.race([closed, limit.promise]); }
    finally { clearTimeout(term); clearTimeout(kill); clearTimeout(deadline); }
    // POSIX has no waitpid for grandchildren. Verify only the group we just signalled.
    if (remaining) {
      for (let ms = 1; ms <= 256 && signal(0); ms *= 2) await delay(ms);
      if (signal(0)) throw new Error("cleanup_unconfirmed");
    }
  }
  return { child, close: () => closing ??= stop() };
}

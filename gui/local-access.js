// 只在主进程构造授权说明。渲染器不能决定启动命令、环境、权限或目录。
const names = { claude: "Claude", codex: "Codex" };
const display = ids => ids.map(id => names[id]).join("、") || "无";
const unavailable = error => ({ state: "unavailable", profiles: [], version: "", error });

export function localAccess(launcher, confirm) {
  let pending = false;
  async function activate(version, selection, event, restart) {
    if (pending) return unavailable("launch_busy");
    pending = true;
    try {
      const snapshot = await launcher.inspect();
      const { state, profiles, error } = snapshot;
      const reject = code => ({ ...snapshot, error: code });
      if (error) return snapshot;
      if (state !== "configured" && (state !== "empty" || restart)) return reject("not_configured");
      if (typeof version !== "string" || !version || version !== snapshot.version) return reject("version_conflict");
      const available = profiles.filter(p => p.available).map(p => p.instance_id);
      const saved = profiles.filter(p => p.enabled).map(p => p.instance_id);
      const enabled = restart ? saved : Array.isArray(selection) ? [...selection] : [];
      if (!enabled.length || enabled.length > 2 || new Set(enabled).size !== enabled.length ||
          !enabled.every(id => (id === "codex" || id === "claude") && available.includes(id)) ||
          saved.some(id => !enabled.includes(id))) return reject("invalid_request");
      const action = restart ? "启动后台" : "保存并启动";
      if (!event?.valid()) return unavailable("restricted_launch");
      const ok = await confirm({
        type: "question", title: "Hubdek 本机接入", message: action + "？",
        detail: ["可用程序  " + display(available), "本次启用  " + display(enabled),
          "后台将在本机常驻，关闭窗口后继续运行。已设自动启动的会话可能重连。",
          "加入通信的会话可发现联系人、发送和回复消息。默认不开启自动接力。",
          "实际请求可能把内容提交给模型服务商并产生费用。"].join("\n\n"),
        buttons: ["取消", action], cancelId: 0, defaultId: 0, noLink: true,
      }, event);
      if (!event.valid()) return unavailable("restricted_launch");
      if (!ok) return reject("cancelled");
      const latest = await launcher.inspect();
      if (!event.valid()) return unavailable("restricted_launch");
      if (latest.error || latest.state !== state || latest.version !== version) {
        return { ...latest, error: latest.error || "version_conflict" };
      }
      // 重开也固定到确认过的版本与绑定。无参启动会重新选择当时的配置。
      return await launcher.apply({ version, enabled });
    } catch {
      return unavailable("launch_failed");
    } finally {
      pending = false;
    }
  }
  return {
    inspect: () => launcher.inspect(),
    apply: (version, enabled, event) => activate(version, enabled, event, false),
    start: (version, event) => activate(version, null, event, true),
  };
}

import { useLayoutEffect, useRef } from "react";
import type { FunctionComponent, ReactNode, Ref } from "react";
import type { createOperations, LocalHost, Policy } from "../../model/index.ts";
import { useElementEvent } from "../../ui/useElementEvent.ts";
import { pick, settle, useBoard, useLatest } from "./shared.ts";

type Operations = ReturnType<typeof createOperations>;

/** 全局接力上限控件的入口。实现在会话管理里，由 app 注入，这里只约定形状。 */
export interface TurnLimitHandle {
  /** 暂停提交。keep 为真时保留核对依据和未提交的输入。返回是否仍有依据。 */
  pause(keep?: boolean): boolean;
  /** 按最新读到的受管状态和上限快照显示。返回当前窗口能否修改。 */
  show(host: LocalHost | null | undefined, policy: Policy | null | undefined, note?: string): boolean;
}

export interface TurnLimitProps {
  prefix: string;
  ops: Pick<Operations, "changePeerTurns">;
  submit: (send: () => Promise<string>) => void;
  ref?: Ref<TurnLimitHandle>;
}

export interface LocalSetupProps {
  ops: Pick<Operations, "localInspect" | "localApply" | "localStart" | "peerPolicy" | "changePeerTurns">;
  /** 窗口与后台的连接是否在线。在线时不能改接入设置。 */
  online: boolean;
  /** 联系人数量。原先只用来决定各处入口按钮的显隐，入口现由 app 和各功能绘制，弹窗本身不读取。 */
  count: number;
  open: boolean;
  onClose: () => void;
  /** 确认接入、后台启动且窗口连上之后调用，在 onClose 之后。 */
  onConnected: () => void;
  TurnLimit: FunctionComponent<TurnLimitProps>;
}

const states = {
  empty: "尚未接入，请选择要启用的本机程序。",
  configured: "已有接入设置。可以重开后台，也可增加可用程序。已绑定的程序需保留。",
  running: "本机后台已运行。运行期间不能更改接入设置。",
  external: "此目录或服务由外部管理。请使用原来的启动方式，本窗口不会接管。",
  unavailable: "暂时无法核实本机环境，请重新检测。",
};
const problems = {
  restricted_launch: "当前启动环境受限，请通过原管理方式启动。",
  private_directory_required: "数据目录或上级目录的权限不符合要求。",
  socket_path_too_long: "本机连接路径过长。", invalid_configuration: "本机接入记录无法核实。",
  node_unavailable: "未找到可用的 Node.js 运行环境。",
  installation_changed: "已绑定的程序发生变化，请先核实安装。",
  installation_unavailable: "找不到已绑定的程序，请检查安装。",
  service_unconfirmed: "后台是否启动尚未确认，请重新检测。",
  version_conflict: "安装或配置已变化，请重新检测并确认。", launch_busy: "另一个窗口正在接入，请稍后重新检测。",
  launch_failed: "启动失败，请检查安装和权限后重新检测。",
  binding_required: "需保留已绑定的程序。", service_running: states.running,
  invalid_request: "程序选择无效，请重新检测。", not_configured: "配置已变化，请重新检测。",
};
const labels = { claude: "Claude", codex: "Codex" };
// 只有尚未接入和已有设置两种状态可以选择程序并启动。
const selectable = (state: string): boolean => state === "configured" || state === "empty";

interface Row {
  readonly key: string;
  readonly id: string;
  readonly name: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly text: string;
}

interface View {
  status: string;
  rows: readonly Row[];
  inert: boolean;
  limitHidden: boolean;
  submitDisabled: boolean;
  submitLabel: string;
  refreshDisabled: boolean;
  closeDisabled: boolean;
}

const blank: View = {
  status: "", rows: [], inert: false, limitHidden: true, submitDisabled: true, submitLabel: "保存并启动",
  refreshDisabled: false, closeDisabled: false,
};

interface Work {
  snapshot: LocalHost | null;
  /** 当前勾选的程序。每次重绘回到检测结果，其后只随用户勾选变化。 */
  choice: string[];
  online: boolean;
  waiting: boolean;
  pending: boolean;
  revision: number;
  drawn: number;
  announced: boolean;
}

// 检测只读。保存和启动都经主进程的系统确认，取消、版本过期和失败都留在本窗口说明。
// 接入结果不靠本窗口推断：后台启动后等窗口连接上线，才关闭并回到通讯录。
export function LocalSetup({ ops, online, open, onClose, onConnected, TurnLimit }: LocalSetupProps): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLElement>(null);
  const limit = useRef<TurnLimitHandle>(null);
  const live = useLatest({ ops, onClose, onConnected });
  const [view, board, paint] = useBoard<View>(blank);
  const work = useRef<Work>({ snapshot: null, choice: [], online: false, waiting: false, pending: false,
    revision: 0, drawn: 0, announced: true }).current;

  const isOpen = (): boolean => dialog.current?.open === true;

  // 已有设置且没有新增程序时只是重开后台，否则要保存新的选择。
  function restart(): boolean {
    const { snapshot } = work;
    return !!snapshot && snapshot.state === "configured" &&
      snapshot.profiles.filter(profile => profile.enabled).length === work.choice.length;
  }

  function update(): void {
    const { snapshot, pending } = work;
    paint({
      submitDisabled: pending || !work.choice.length || !snapshot || !selectable(snapshot.state) ||
        !!snapshot.error || work.online,
      submitLabel: restart() ? "启动后台" : "保存并启动",
      refreshDisabled: pending,
      closeDisabled: pending && !!snapshot,
    });
  }

  function draw(result: LocalHost): void {
    work.snapshot = result;
    const { state, profiles, error } = result;
    let note = pick(states, state);
    if (state === "empty" && !profiles.some(profile => profile.available)) {
      note = "未找到可用程序，请安装 Claude 或 Codex 及所需适配器后重新检测。";
    }
    if (error && state !== "external") note = pick(problems, error) || states.unavailable;
    if (work.waiting && !work.online) note = "后台已启动，正在等待窗口连接。";
    // 每次重绘都换新的行，勾选回到检测结果，不沿用上一次的勾选。
    const stamp = ++work.drawn;
    work.choice = profiles.filter(profile => profile.enabled).map(profile => profile.instance_id);
    paint({
      status: note ?? "",
      rows: profiles.map((profile, index): Row => ({
        key: stamp + ":" + index,
        id: profile.instance_id,
        name: pick(labels, profile.agent) ?? profile.agent,
        checked: profile.enabled === true,
        disabled: !profile.available || !!profile.enabled || !!error || !selectable(state),
        text: profile.enabled ? (profile.available ? "已绑定" : "绑定不可用") :
          profile.available ? "可用" : "未检测到可用安装",
      })),
    });
    update();
  }

  function announce(): void {
    if (work.announced) return;
    work.announced = true;
    live.current.onClose();
  }

  function close(): void {
    dialog.current?.close();
    announce();
  }

  function finish(): void {
    if (!work.waiting || !work.online || !isOpen()) return;
    work.waiting = false;
    close();
    queueMicrotask(() => live.current.onConnected());
  }

  // activate 为真时保存并启动或重开后台，否则只检测。send 是额度控件交来的一次提交，先执行它再重新检测。
  async function check(activate: boolean, send?: () => Promise<string>): Promise<void> {
    if (work.pending || !isOpen() || (activate && board.current.submitDisabled) || (send && !work.online)) return;
    const id = ++work.revision;
    const choice = [...work.choice];
    const saved = restart();
    work.pending = true;
    work.waiting = false;
    limit.current?.pause();
    paint({ limitHidden: !send, inert: true });
    update();
    paint({ status: activate || send ? "请在系统对话框中确认…" : "正在检测…" });
    const note = send ? await send() : undefined;
    let result: LocalHost;
    let policy: Policy | null | undefined;
    try {
      const api = live.current.ops;
      const { snapshot } = work;
      if (!activate) result = await api.localInspect();
      else if (!snapshot) throw new Error("unavailable");
      else if (saved) result = await api.localStart(snapshot.version ?? "");
      else result = await api.localApply(snapshot.version ?? "", choice);
      if (!activate && result.state === "running" && work.online) policy = await api.peerPolicy().catch(() => null);
    } catch {
      result = { state: "unavailable", profiles: [] };
    }
    // 关闭后重开或已有更新的检测时，旧结果不再写入。
    if (id !== work.revision || !isOpen()) return;
    work.pending = false;
    paint({ inert: false });
    if (result.error === "cancelled") {
      paint({ status: "已取消，未启动后台。" });
      update();
      return;
    }
    work.waiting = activate && result.state === "running" && !result.error;
    draw(result);
    const limitHidden = activate || result.state !== "running" || !work.online;
    paint({ limitHidden });
    if (!limitHidden) {
      const editable = limit.current?.show(result, policy, note) ?? false;
      paint({ status: [note, editable ? states.running : "全局上限只读，当前窗口没有管理权限或无法核实配置。"]
        .filter(Boolean).join(" ") });
    } else if (note) paint({ status: note + " " + board.current.status });
    finish();
  }

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!open) {
      if (node.open) close();
      return;
    }
    if (node.open) return;
    work.snapshot = null;
    work.pending = false;
    work.waiting = false;
    work.choice = [];
    work.announced = false;
    paint({ rows: [] });
    node.showModal();
    void check(false);
  }, [open]);

  useLayoutEffect(() => {
    if (work.online && !online) {
      limit.current?.pause();
      paint({ limitHidden: true });
    }
    work.online = online;
    if (isOpen()) {
      update();
      finish();
    }
  }, [online]);

  // 勾选从元素上读。监听挂在列表上，各行勾选框的 change 冒泡到这里。
  useElementEvent(list, "change", () => settle(() => {
    const node = list.current;
    work.choice = node ? Array.from(node.querySelectorAll<HTMLInputElement>("input:checked"), input => input.value) : [];
    update();
  }));

  // 带 id 的元素同时带同名类，样式按类书写，窗口测试按 id 定位。
  return (
    <dialog id="local-dialog" className="local-dialog" aria-labelledby="local-title" ref={dialog}
        onCancel={event => { if (work.pending && work.snapshot) event.preventDefault(); }}
        onClose={() => { if (!isOpen()) announce(); }}>
      <h2 id="local-title">本机接入与诊断</h2>
      <p id="local-status" role="status">{view.status}</p>
      <section id="local-profiles" className="local-profiles" ref={list} inert={view.inert}>
        {view.rows.map(row => (
          <label key={row.key}>
            <input type="checkbox" value={row.id} defaultChecked={row.checked} disabled={row.disabled} />
            {row.name}<span>{row.text}</span>
          </label>
        ))}
      </section>
      <small>检测只核对本机程序。登录状态和真实请求需分别验证。</small>
      <div id="local-limit" className="turn-limit local-limit" hidden={view.limitHidden}>
        <TurnLimit prefix="local" ops={ops} ref={limit} submit={send => { void check(false, send); }} />
      </div>
      <footer>
        <button type="button" id="local-refresh" className="local-refresh" disabled={view.refreshDisabled}
            onClick={() => settle(() => { void check(false); })}>重新检测</button>
        <button type="button" id="local-close" disabled={view.closeDisabled} onClick={close}>关闭</button>
        <button type="button" id="local-submit" className="primary" disabled={view.submitDisabled}
            onClick={() => settle(() => { void check(true); })}>{view.submitLabel}</button>
      </footer>
    </dialog>
  );
}

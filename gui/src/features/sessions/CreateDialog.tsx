import { useImperativeHandle, useRef } from "react";
import type { ReactNode, Ref } from "react";
import { failureCode, hint } from "../../model/index.ts";
import type { WorkspaceAddition } from "../../model/index.ts";
import { useElementEvent } from "../../ui/useElementEvent.ts";
import { pick, selectedValue, settle, useBoard, useLatest, useSelection } from "./shared.ts";
import type { Choice, Operations, PanelHandle, Sessions } from "./shared.ts";
import { workspaceProblem, workspaceStatus } from "../../model/index.ts";

interface Props {
  sessions: Pick<Sessions, "contacts" | "profiles" | "connection" | "create">;
  ops: Pick<Operations, "workspaces" | "addWorkspace" | "localInspect">;
  onClosed: () => void;
  onCreated: (id: string) => void;
  ref?: Ref<PanelHandle>;
}

interface View {
  agents: readonly Choice[];
  agent: string;
  agentDisabled: boolean;
  options: readonly Choice[];
  /** null 表示清单里没有选中项。空字符串专指后台默认选择。 */
  selected: string | null;
  listDisabled: boolean;
  refreshDisabled: boolean;
  addHidden: boolean;
  addDisabled: boolean;
  submitDisabled: boolean;
  note: string;
  placeholder: string;
  error: string;
  errorHidden: boolean;
  creating: boolean;
}

const blank: View = {
  agents: [], agent: "", agentDisabled: false, options: [], selected: null, listDisabled: true,
  refreshDisabled: false, addHidden: true, addDisabled: false, submitDisabled: false, note: "",
  placeholder: "", error: "", errorHidden: true, creating: false,
};

/** 一次创建意图。名称、启动配置和工作区都没变时，重试沿用原请求号。 */
interface Creation {
  readonly instance: string;
  readonly name: string;
  readonly workspace: string | undefined;
  readonly request: string;
}

interface Work {
  revision: number;
  pending: boolean;
  version: string | undefined;
  creation: Creation | null;
  announced: boolean;
}

const brands = { codex: "Codex", claude: "Claude", opencode: "OpenCode" };
const brand = (name: string): string => pick(brands, name) ?? name;

// 工作区选项只属于本次打开的启动配置。换 Agent、关闭或重新检查后，迟到的清单一律丢弃。
export function CreateDialog({ sessions, ops, onClosed, onCreated, ref }: Props): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const agent = useRef<HTMLSelectElement>(null);
  const list = useRef<HTMLSelectElement>(null);
  const title = useRef<HTMLInputElement>(null);
  const join = useRef<HTMLInputElement>(null);
  const live = useLatest({ sessions, ops, onClosed, onCreated });
  const [view, board, paint] = useBoard<View>(blank);
  const work = useRef<Work>({ revision: 0, pending: false, version: undefined, creation: null, announced: true }).current;

  const isOpen = (): boolean => dialog.current?.open === true;
  // 登记目录或创建在途时不能关闭，系统窗口和创建结果都要回到这份表单。
  const locked = (): boolean => board.current.agentDisabled || board.current.creating;

  function update(): void {
    const { options, selected, listDisabled } = board.current;
    const option = options.find(item => item.value === selected);
    paint({ submitDisabled: listDisabled || !option || option.disabled === true });
  }

  async function load(selected = "", message = ""): Promise<void> {
    const key = ++work.revision;
    const instance = board.current.agent;
    paint({ options: [], selected: null, addHidden: true, addDisabled: true, refreshDisabled: true,
      listDisabled: true, submitDisabled: true, note: "正在核验可选工作区…" });
    try {
      const api = live.current.ops;
      const [choices, host] = await Promise.all([api.workspaces(instance), api.localInspect().catch(() => null)]);
      if (key !== work.revision || !isOpen() || board.current.agent !== instance) return;
      const { default_workspace: base, workspaces } = choices;
      const options: Choice[] = [];
      const option = (value: string, label: string, status: string): void => {
        options.push({ value, label: label + (status === "ready" ? "" : " · " + workspaceStatus(status)),
          disabled: status !== "ready" });
      };
      option("", base.source === "private" ? "默认 · 专用目录" : "默认目录", base.status);
      if (base.source !== "private") option("private", "新建专用目录", "ready");
      for (const { workspace_id: id, name, status } of workspaces) {
        const short = id.length > 16 ? id.slice(0, 8) + "…" + id.slice(-6) : id;
        option(id, name + " · " + short, status);
      }
      const found = options.some(item => item.value === selected);
      if (!found) message = "原工作区不在当前清单，请重新选择。";
      const version = work.version = host?.version;
      const addHidden = !(host?.can_manage === true && !!version && host.state === "running" &&
        host.profiles.some(profile => profile.enabled && profile.instance_id === instance));
      paint({ options, selected: found ? selected : null, listDisabled: false, addHidden, addDisabled: addHidden,
        note: [message, addHidden && (workspaceProblem(host?.manage_error) || "当前只能选择已有工作区。"),
          "创建后不能换目录。共用目录可能互相改写文件，不额外授予工具权限。"].filter(Boolean).join(" ") });
      update();
    } catch (error) {
      if (key === work.revision) paint({ note: "工作区读取失败，请重新检查。" + hint(failureCode(error)) });
    } finally {
      if (key === work.revision) paint({ refreshDisabled: false });
    }
  }

  async function add(): Promise<void> {
    const shown = board.current;
    const { version } = work;
    if (work.pending || shown.addHidden || shown.addDisabled || !version) return;
    const key = ++work.revision;
    const original = shown.selected ?? "";
    work.pending = true;
    paint({ agentDisabled: true, addDisabled: true, refreshDisabled: true, listDisabled: true,
      submitDisabled: true, note: "请在系统窗口选择目录并确认…" });
    let result: WorkspaceAddition | undefined;
    try {
      result = await live.current.ops.addWorkspace(version, shown.agent);
    } catch { /* 只重新读取，不重复登记。 */ }
    work.pending = false;
    paint({ agentDisabled: false, addDisabled: false });
    if (key !== work.revision || !isOpen()) return;
    const message = result?.workspace_id ? "已登记，请核对所选工作区。" :
      workspaceProblem(result?.error) || "登记结果待核实，请检查清单。";
    await load(result?.workspace_id || original, message);
  }

  function suggestName(): void {
    const current = live.current.sessions;
    const names = new Set(Array.from(current.contacts.values(), item => item.name));
    const instance = board.current.agent;
    const prefix = brand(current.profiles.find(profile => profile.instance_id === instance)?.agent || instance);
    let n = 1;
    let placeholder: string;
    do {
      placeholder = prefix + " " + String(n++).padStart(2, "0");
    } while (names.has(placeholder));
    paint({ placeholder });
  }

  function changeAgent(): void {
    suggestName();
    paint({ errorHidden: true });
    void load();
  }

  function announce(): void {
    if (work.announced) return;
    work.announced = true;
    live.current.onClosed();
  }

  function close(): void {
    dialog.current?.close();
    announce();
  }

  function open(): boolean {
    const node = dialog.current;
    const current = live.current.sessions;
    if (!node) return false;
    if (node.open) return true;
    if (current.connection !== "online" || !current.profiles.length) return false;
    const agents = current.profiles.map((profile): Choice => ({ value: profile.instance_id,
      label: brand(profile.agent) + (profile.agent === profile.instance_id ? "" : " · " + profile.instance_id) }));
    paint({ agents, agent: agents[0]?.value ?? "" });
    if (join.current) join.current.checked = false;
    node.showModal();
    work.announced = false;
    changeAgent();
    return true;
  }

  async function create(): Promise<void> {
    const current = live.current.sessions;
    const shown = board.current;
    if (shown.submitDisabled || shown.creating || !isOpen() || current.connection !== "online") return;
    const workspace = shown.selected || undefined;
    const name = title.current?.value.trim() || shown.placeholder;
    const prior = work.creation;
    const creation: Creation = prior && prior.name === name && prior.instance === shown.agent &&
      prior.workspace === workspace ? prior : { instance: shown.agent, name, workspace, request: crypto.randomUUID() };
    work.creation = creation;
    // 提交期间整张表单停用，结束后恢复到提交前各自的可用状态。
    paint({ errorHidden: true, creating: true });
    try {
      const id = await current.create(creation.instance, creation.name, creation.request, workspace,
        join.current?.checked === true);
      work.creation = null;
      form.current?.reset();
      close();
      live.current.onCreated(id);
    } catch (error) {
      paint({ error: hint(failureCode(error)), errorHidden: false });
    } finally {
      paint({ creating: false });
    }
  }

  useImperativeHandle(ref, () => ({ open, close }));
  // 两个下拉框的值从元素上读。真实选择和脚本改值后派发的 change（无论是否冒泡）都走同一条路。
  useElementEvent(agent, "change", () => settle(() => {
    paint({ agent: agent.current?.value ?? "" });
    changeAgent();
  }));
  useElementEvent(list, "change", () => settle(() => {
    paint({ selected: selectedValue(list.current) });
    update();
  }));
  useSelection(agent, view.agent, view.agents);
  useSelection(list, view.selected, view.options);

  const busy = view.creating;
  return (
    <dialog id="create-dialog" aria-labelledby="create-title" ref={dialog}
        onCancel={event => { if (locked()) event.preventDefault(); }}
        onClose={() => { if (!isOpen()) announce(); }}>
      <form id="new-session" ref={form}
          onSubmit={event => { event.preventDefault(); settle(() => { void create(); }); }}>
        <h2 id="create-title">新建会话</h2>
        <label>Agent
          <select id="agent" ref={agent} disabled={view.agentDisabled || busy}>
            {view.agents.map((item, index) => <option key={index} value={item.value}>{item.label}</option>)}
          </select>
        </label>
        <section className="workspace-choice">
          <label>工作区
            <select id="workspace" className="workspace" ref={list} disabled={view.listDisabled || busy}>
              {view.options.map((item, index) =>
                <option key={index} value={item.value} disabled={item.disabled === true}>{item.label}</option>)}
            </select>
          </label>
          <div>
            <button type="button" id="workspace-refresh" disabled={view.refreshDisabled || busy}
                onClick={() => settle(() => { void load(board.current.selected ?? ""); })}>重新检查</button>
            <button type="button" id="workspace-add" hidden={view.addHidden} disabled={view.addDisabled || busy}
                onClick={() => settle(() => { void add(); })}>登记新目录</button>
          </div>
          <small id="workspace-note" role="status">{view.note}</small>
        </section>
        <label>会话名称
          <input id="session-name" ref={title} maxLength={64} autoComplete="off" placeholder={view.placeholder}
            disabled={busy} />
        </label>
        <label className="detail-option">
          <input id="create-join" ref={join} type="checkbox" disabled={busy} />创建后加入通信
        </label>
        <small id="create-error" className="create-error" role="alert" hidden={view.errorHidden}>{view.error}</small>
        <footer>
          <button id="cancel" type="button" disabled={busy} onClick={() => { if (!locked()) close(); }}>取消</button>
          <button className="primary" type="submit" disabled={view.submitDisabled || busy}>创建</button>
        </footer>
      </form>
    </dialog>
  );
}

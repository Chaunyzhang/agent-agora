import { useImperativeHandle, useLayoutEffect, useRef } from "react";
import type { ReactNode, Ref } from "react";
import { failureCode, hint, occupancy, presence, workspaceBlocks } from "../../model/index.ts";
import type { Contact, SessionInspection, SessionSettings, SessionSettingsPatch } from "../../model/index.ts";
import { useElementEvent } from "../../ui/useElementEvent.ts";
import { pick, settle, useBoard, useLatest } from "./shared.ts";
import type { Operations, PanelHandle, Sessions } from "./shared.ts";
import { workspaceSummary } from "../../model/index.ts";

const risks = {
  session_busy: "会话忙碌，空闲后请重新读取", session_uncertain: "会话状态待核实",
  resume_unavailable: "当前连接无法恢复，暂不能切换通信", forbidden: "受限会话，只读",
  ...workspaceBlocks,
};
const runs = { running: "进行中", completed: "已完成", failed: "失败", cancelled: "已取消", unknown: "结果待核实" };
const refused = {
  invalid_request: "设置无效，请检查名称和选项。", forbidden: "没有修改权限。",
  session_busy: risks.session_busy, session_uncertain: risks.session_uncertain,
  resume_unavailable: risks.resume_unavailable,
};
const connectionKeys = ["connected", "joined", "receiving"] as const;
const executionKeys = ["state", "preparing", "blocked", "execution_blocked", "can_start", "can_stop", "can_join"] as const;

function summary(info: SessionInspection | null | undefined, instance: string | null | undefined, id: string,
    contacts: ReadonlyMap<string, Contact>): string {
  if (!info) return "暂时无法读取工作区和最近执行";
  const { workspace: area, last_run: run } = info;
  return [instance && "启动配置 " + instance, workspaceSummary(area, id, contacts),
    "最近执行 " + (run ? (pick(runs, run.status) || "待核实") + " · " + occupancy(run) : "暂无记录")]
    .filter(Boolean).join("\n");
}

interface Props {
  sessions: Pick<Sessions, "contacts" | "checkContact" | "busy" | "manage">;
  ops: Pick<Operations, "inspect" | "sessionSettings" | "updateSession">;
  item: Contact | undefined;
  online: boolean;
  onClosed: () => void;
  /** 协作权限和待核实请求各有自己的弹窗，叠在详情之上，不关闭详情。 */
  onPermissions: () => void;
  onRecovery: () => void;
  ref?: Ref<PanelHandle>;
}

/** 实际状态。打开或重读时取自设置快照，之后只随联系人推送更新。 */
type Actual = Pick<Contact, "connected" | "joined" | "receiving">;

interface Active {
  readonly id: string;
  pending: boolean;
  record?: SessionSettings;
  actual?: Actual;
  contact?: Contact | undefined;
  changed?: boolean;
  info?: SessionInspection | null;
  note?: string;
}

interface View {
  live: string;
  inspect: string;
  checkDisabled: boolean;
  nameDisabled: boolean;
  joinDisabled: boolean;
  repairDisabled: boolean;
  confirmText: string;
  warning: string;
  result: string;
  reloadDisabled: boolean;
  saveDisabled: boolean;
}

const blank: View = {
  live: "", inspect: "", checkDisabled: false, nameDisabled: true, joinDisabled: true, repairDisabled: true,
  confirmText: "确认按上方选择修复通信状态", warning: "", result: "", reloadDisabled: false, saveDisabled: true,
};

interface Work {
  active: Active | null;
  announced: boolean;
}

// expected 始终取表单打开或明确重读时的完整快照，联系人推送只更新实际状态。
// 名称和三个勾选框不受状态控制：未保存的输入只存在于元素上，重新渲染不得改写。
export function DetailsDialog({ sessions, ops, item, online, onClosed, onPermissions, onRecovery, ref }: Props): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const name = useRef<HTMLInputElement>(null);
  const auto = useRef<HTMLInputElement>(null);
  const join = useRef<HTMLInputElement>(null);
  const repair = useRef<HTMLInputElement>(null);
  const live = useLatest({ sessions, ops, item, online, onClosed });
  const [view, board, paint] = useBoard<View>(blank);
  const work = useRef<Work>({ active: null, announced: true }).current;

  const isOpen = (): boolean => dialog.current?.open === true;

  function changes(): SessionSettingsPatch {
    const patch: SessionSettingsPatch = {};
    const active = work.active;
    const record = active?.record;
    if (!active || !record) return patch;
    const old = record.settings;
    const { joinDisabled, repairDisabled } = board.current;
    const value = name.current?.value ?? "";
    const title = value.trim() || null;
    if (value !== (old.title ?? "") && title !== old.title) patch.title = title;
    const automatic = auto.current?.checked === true;
    if (automatic !== old.auto_start) patch.auto_start = automatic;
    const joined = join.current?.checked === true;
    if (repair.current?.checked === true && !repairDisabled) {
      patch.join_communication = record.can_change_communication ? joined : active.actual?.joined;
    } else if (!joinDisabled && joined !== old.join_communication) patch.join_communication = joined;
    return patch;
  }

  function draw(): void {
    const active = work.active;
    if (!active) return;
    const { record, actual, pending } = active;
    const nameDisabled = pending || !record?.can_edit;
    const joinDisabled = nameDisabled || !record?.can_change_communication;
    const mismatch = !!record && !!actual && record.settings.join_communication !== actual.joined;
    const repairDisabled = nameDisabled || !mismatch;
    const joined = join.current?.checked === true;
    const warning: string[] = [];
    let state = board.current.live;
    if (record && actual) {
      state = [actual.connected ? "已连接" : "未连接", actual.joined ? "已加入通信" : "未加入通信",
        actual.receiving ? "收件中" : "未在收件"].join(" · ");
      if (active.changed) warning.push("会话状态已变化，请重新读取以核对可修改项。重新读取将替换未保存的修改。");
      if (!record.can_edit || !record.can_change_communication) {
        warning.push(pick(risks, record.blocked) || (!record.can_edit ? "当前只读" : "暂不能切换通信"));
      }
      if (mismatch) {
        warning.push(actual.joined ? "已保存为不加入，实际已加入。" : "已保存为加入，实际未加入。");
        if (joinDisabled && record.can_edit) warning.push("仅修正已保存的设置，不切换成员状态或重连。");
      }
      if (!joinDisabled && actual.joined && !joined) warning.push("退出通信后保留历史，当前聊天将无法收发消息。");
      if (!joinDisabled && actual.connected && joined !== actual.joined) warning.push("切换通信可能重连，期间会暂停收件。");
    }
    paint({ reloadDisabled: pending, nameDisabled, joinDisabled, repairDisabled, live: state,
      confirmText: joinDisabled ? "按实际状态修正设置" : "确认按上方选择修复通信状态", warning: warning.join(" ") });
    // 可保存与否按刚写入的可用状态判断，须在上一行之后。
    paint({ saveDisabled: nameDisabled || (mismatch && repair.current?.checked !== true) ||
      !Object.keys(changes()).length });
  }

  function showSummary(shown: Active): void {
    paint({ inspect: summary(shown.info, shown.record?.instance_id, shown.id, live.current.sessions.contacts) +
      (shown.note ?? "") });
  }

  async function inspect(shown: Active | null): Promise<void> {
    if (!shown) return;
    paint({ checkDisabled: true });
    const valid = (): boolean => work.active === shown && isOpen();
    const { ops: api, sessions: current, item: contact } = live.current;
    const [info, refreshed] = await Promise.all([
      api.inspect(shown.id).catch(() => null),
      contact ? current.checkContact(contact.contact_id, valid).catch(() => false) : false,
    ]);
    if (!valid()) return;
    shown.info = info;
    shown.note = refreshed ? "" : "\n操作状态未能刷新，请重新检查。";
    showSummary(shown);
    paint({ checkDisabled: false });
  }

  async function load(id: string, note = ""): Promise<void> {
    const shown: Active = work.active = { id, pending: true };
    form.current?.reset();
    paint({ live: "正在读取…", inspect: "", result: note });
    draw();
    try {
      const [record] = await Promise.all([live.current.ops.sessionSettings(id), inspect(shown)]);
      if (work.active !== shown || !isOpen()) return;
      if (record.session_id !== id) throw new Error("mismatch");
      shown.record = record;
      shown.actual = record;
      shown.contact = live.current.item;
      if (name.current) name.current.value = record.settings.title ?? "";
      if (auto.current) auto.current.checked = record.settings.auto_start;
      if (join.current) join.current.checked = record.settings.join_communication;
      showSummary(shown);
    } catch {
      if (work.active !== shown) return;
      paint({ live: "无法核实当前设置，请重新读取" });
    } finally {
      shown.pending = false;
      if (work.active === shown) draw();
    }
  }

  // 资源操作只读当前联系人的独立授权，不提交表单，也不改写名称、通信选择或预热偏好。
  async function resource(action: "start" | "stop"): Promise<void> {
    const shown = work.active;
    const target = live.current.item;
    if (!shown || shown.pending || !isOpen() || !target || target.session_id !== shown.id ||
        sessions.contacts.get(target.contact_id) !== target ||
        !(action === "start" ? target.can_start : target.can_stop)) return;
    shown.pending = true;
    draw();
    paint({ result: action === "start" ? "正在预热资源…" : "正在释放资源…" });
    const error = await sessions.manage(action, target);
    if (work.active !== shown || !isOpen()) return;
    shown.pending = false;
    paint({ result: error ? hint(error) : "" });
    draw();
  }

  async function save(): Promise<void> {
    const shown = work.active;
    const record = shown?.record;
    if (!isOpen() || !shown || !record || board.current.saveDisabled) return;
    const patch = changes();
    if (!Object.keys(patch).length) return;
    // 只修正设置时，提交前实际成员状态若已恢复，不能反向切换通信。
    const repairing = record.can_change_communication === false && repair.current?.checked === true &&
      !board.current.repairDisabled;
    shown.pending = true;
    draw();
    paint({ result: "正在保存…" });
    let note = "已保存";
    try {
      const api = live.current.ops;
      if (repairing) await api.updateSession(shown.id, record.settings, patch, shown.actual?.joined);
      else await api.updateSession(shown.id, record.settings, patch);
    } catch (error) {
      const code = failureCode(error);
      const refusal = pick(refused, code);
      if (refusal !== undefined) {
        if (shown === work.active && isOpen()) {
          shown.pending = false;
          paint({ result: "未保存。" + refusal });
          draw();
        }
        return;
      }
      note = code === "settings_conflict" ? "设置已在别处修改，请按最新内容重新确认。" :
        code === "communication_mismatch" ? "通信状态不一致，请重新确认通信设置。" :
        "未确认保存结果，可能已保存。已请求重新读取实际状态。";
    }
    if (shown === work.active && isOpen()) await load(shown.id, note);
  }

  function settled(): void {
    work.active = null;
    if (work.announced) return;
    work.announced = true;
    live.current.onClosed();
  }

  function close(): void {
    dialog.current?.close();
    settled();
  }

  function open(): boolean {
    const node = dialog.current;
    const { item: target, online: ready } = live.current;
    if (!node || !target || !ready) return false;
    if (!node.open) node.showModal();
    work.announced = false;
    void load(target.session_id);
    return true;
  }

  useImperativeHandle(ref, () => ({ open, close }));

  // 断线或换了会话即关闭。同一会话的推送只更新实际状态，不重读设置、不动未保存的输入。
  useLayoutEffect(() => {
    const active = work.active;
    const target = item;
    if (!isOpen() || !active) return;
    if (!online || !target || target.session_id !== active.id) {
      close();
      return;
    }
    const before = active.contact;
    const actual = active.actual;
    if (!active.record || !actual || before === target) return;
    const connection = connectionKeys.some(key => target[key] !== actual[key]);
    const execution = executionKeys.some(key => target[key] !== before?.[key]);
    active.contact = target;
    if (!connection && !execution) return;
    active.changed = true;
    active.actual = target;
    if (connection && repair.current) repair.current.checked = false;
    draw();
  }, [item, online]);

  // 监听挂在表单上，名称输入和三个勾选框的 input 都冒泡到这里。
  useElementEvent(form, "input", event => settle(() => {
    if (!work.active) return;
    if (event.target === join.current && repair.current) repair.current.checked = false;
    draw();
  }));

  const resourceDisabled = !online || !item || sessions.busy.has(item.contact_id) || view.reloadDisabled;
  // 带 id 的元素同时带同名类，样式按类书写，窗口测试按 id 定位。
  return (
    <dialog id="details-dialog" className="details-dialog" aria-labelledby="details-title" ref={dialog}
        onClose={() => { if (!isOpen()) settled(); }}>
      <form id="detail-form" className="detail-form" ref={form}
          onSubmit={event => { event.preventDefault(); settle(() => { void save(); }); }}>
        <h2 id="details-title">会话详情</h2>
        <section className="detail-summary">
          <b id="detail-live">{view.live}</b>
          <div className="detail-resources">
            <span>{item && presence(item, online).label}</span>
            <button type="button" id="detail-preheat" disabled={resourceDisabled || item?.can_start !== true}
              onClick={() => settle(() => { void resource("start"); })}>预热资源</button>
            <button type="button" id="detail-release" disabled={resourceDisabled || item?.can_stop !== true}
              onClick={() => settle(() => { void resource("stop"); })}>释放资源</button>
          </div>
          <span id="detail-inspect" className="detail-inspect">{view.inspect}</span>
          <button type="button" id="workspace-check" className="workspace-check" disabled={view.checkDisabled}
              onClick={() => settle(() => { void inspect(work.active); })}>重新检查工作区</button>
        </section>
        <label>会话名称
          <input id="detail-name" className="detail-name" ref={name} maxLength={256} autoComplete="off"
            placeholder="未命名" disabled={view.nameDisabled} />
        </label>
        <label className="detail-option">
          <input id="detail-auto" ref={auto} type="checkbox" disabled={view.nameDisabled} />后台启动时预热
        </label>
        <label className="detail-option">
          <input id="detail-join" ref={join} type="checkbox" disabled={view.joinDisabled} />加入通信
        </label>
        <button type="button" id="detail-permissions" className="detail-permissions" aria-haspopup="dialog"
            disabled={!item || !online} onClick={() => settle(onPermissions)}>协作权限</button>
        <small id="detail-warning" className="detail-warning" hidden={!view.warning}>{view.warning}</small>
        <label id="detail-confirm" className="detail-option" hidden={view.repairDisabled}>
          <input id="detail-repair" ref={repair} type="checkbox" disabled={view.repairDisabled} />{view.confirmText}
        </label>
        <small id="detail-result" className="detail-result" role="status">{view.result}</small>
        <button id="detail-recovery" className="detail-recovery" type="button" aria-haspopup="dialog"
            disabled={!online || !item} onClick={() => settle(onRecovery)}>待核实请求与执行占用</button>
        <footer>
          <button id="detail-reload" className="detail-reload" type="button" disabled={view.reloadDisabled}
              onClick={() => settle(() => { if (work.active) void load(work.active.id); })}>重新读取</button>
          <button id="detail-close" type="button" onClick={close}>关闭</button>
          <button id="detail-save" className="primary" type="submit" disabled={view.saveDisabled}>保存</button>
        </footer>
      </form>
    </dialog>
  );
}

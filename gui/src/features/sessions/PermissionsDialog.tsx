import { useImperativeHandle, useLayoutEffect, useRef } from "react";
import type { ReactNode, Ref } from "react";
import type { Contact, PeerPermissions } from "../../model/index.ts";
import { useElementEvent } from "../../ui/useElementEvent.ts";
import { commit, display, facts, flag, hasVersion, managedHost, readOnlyReason } from "./permission-rules.ts";
import type { Fact } from "./permission-rules.ts";
import { selectedValue, settle, useBoard, useLatest, useSelection } from "./shared.ts";
import type { Choice, Operations, PanelHandle, Sessions } from "./shared.ts";
import { TurnLimit } from "./TurnLimit.tsx";
import type { TurnLimitHandle } from "./TurnLimit.tsx";

interface Props {
  sessions: Pick<Sessions, "contacts">;
  ops: Pick<Operations,
    "permissions" | "localInspect" | "changeRestriction" | "changePeerExecution" | "changePeerTurns">;
  item: Contact | undefined;
  online: boolean;
  ref?: Ref<PanelHandle>;
}

/** 一次方向核对。换对象、换方向、重新检查或关闭后，旧核对的回应和提交结论一律丢弃。 */
interface Row {
  readonly from: Contact | undefined;
  readonly to: Contact | undefined;
  data?: PeerPermissions;
  hostVersion?: string | undefined;
  saving?: boolean;
}

interface View {
  peers: readonly Choice[];
  peer: string;
  peerDisabled: boolean;
  reverseDisabled: boolean;
  direction: string;
  settingsHidden: boolean;
  restriction: string;
  changeLabel: string;
  changeDisabled: boolean;
  execution: string;
  executionLabel: string;
  executionDisabled: boolean;
  status: string;
  facts: readonly Fact[];
  refreshDisabled: boolean;
}

const blank: View = {
  peers: [], peer: "", peerDisabled: false, reverseDisabled: false, direction: "", settingsHidden: true,
  restriction: "", changeLabel: "限制发送和回复", changeDisabled: true, execution: "",
  executionLabel: "允许触发执行", executionDisabled: true, status: "", facts: [], refreshDisabled: false,
};

interface Work {
  owner: Contact | undefined;
  others: readonly Contact[];
  view: Row | null;
  reversed: boolean;
}

// 选中一个可见对象才查这一对。联系人的更新可以使原授权快照过期。
export function PermissionsDialog({ sessions, ops, item, online, ref }: Props): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const peer = useRef<HTMLSelectElement>(null);
  const limit = useRef<TurnLimitHandle>(null);
  const live = useLatest({ sessions, ops, item, online });
  const [view, board, paint] = useBoard<View>(blank);
  const work = useRef<Work>({ owner: undefined, others: [], view: null, reversed: false }).current;

  const isOpen = (): boolean => dialog.current?.open === true;
  const current = (row: Row | null): row is Row => !!row && isOpen() && work.view === row;

  function options(): void {
    const { owner } = work;
    const next = owner ? Array.from(live.current.sessions.contacts.values())
      .filter(contact => contact.session_id !== owner.session_id) : [];
    const before = work.others;
    const same = next.length === before.length && next.every((contact, index) => contact === before[index]);
    const others = work.others = same ? before : next;
    const previous = board.current.peer;
    paint({
      // 清单没变时沿用原选项，不动元素上的选中项。
      peers: same && board.current.peers.length ? board.current.peers : [
        { value: "", label: others.length ? "选择会话" : "暂无可见的其他会话" },
        ...others.map((contact): Choice => ({ value: contact.session_id, label: display(contact) })),
      ],
      peer: others.some(contact => contact.session_id === previous) ? previous : "",
      peerDisabled: !!work.view?.saving || !others.length,
    });
  }

  async function load(note = "", pushed = false): Promise<void> {
    const { owner, others } = work;
    const selected = board.current.peer;
    const other = others.find(contact => contact.session_id === selected);
    const [from, to] = work.reversed ? [other, owner] : [owner, other];
    // 推送核对期间允许继续输入，但不能提交。只在同一受管版本和上限版本下保留草稿。
    const row: Row = work.view = { from, to };
    const kept = limit.current?.pause(pushed && !!other) ?? false;
    paint({
      facts: [], direction: other && from && to ? display(from) + " → " + display(to) : "",
      settingsHidden: !kept, changeDisabled: true, executionDisabled: true, refreshDisabled: true,
      reverseDisabled: !other, peerDisabled: !others.length,
      status: other ? "正在核对…" : "仅列出可见会话。选择对方后可核对两个方向。",
    });
    if (!other || !from || !to) return;
    try {
      const api = live.current.ops;
      const [data, host] = await Promise.all([api.permissions(from.session_id, to.session_id),
        api.localInspect().catch(() => null)]);
      if (!current(row)) return;
      if (data.session_id !== from.session_id || data.target_session_id !== to.session_id ||
          typeof data.restricted !== "boolean") throw new Error("mismatch");
      const rows = facts(data, display(from), display(to));
      const source = data.management_blocked === null && data.effective === "next_authorization" ? host : null;
      row.data = data;
      row.hostVersion = host?.version;
      const allowed = data.execution?.allowed;
      const changeDisabled = !(managedHost(source) && source.can_restrict === true && hasVersion(data));
      const executionDisabled = !(managedHost(source) && source.can_set_execution === true &&
        hasVersion(data.execution) && typeof allowed === "boolean");
      const editableLimit = limit.current?.show(source, data.relay, note) ?? false;
      const readOnly = changeDisabled && executionDisabled && !editableLimit;
      paint({
        facts: rows, changeDisabled, executionDisabled, settingsHidden: false,
        restriction: data.restricted ? "已限制此方向的发送和回复" : "发送和回复 · 未加额外限制",
        changeLabel: data.restricted ? "解除额外限制" : "限制发送和回复",
        execution: "此方向触发对方执行 · " + flag(allowed, "允许", "禁止"),
        executionLabel: allowed ? "禁止触发执行" : "允许触发执行",
        status: [note, readOnly && readOnlyReason(data, host)].filter(Boolean).join(" "),
      });
    } catch {
      if (!current(row)) return;
      limit.current?.pause();
      paint({ facts: [], settingsHidden: true,
        status: [note, "无法核实此方向的权限，请重新检查。"].filter(Boolean).join(" ") });
    } finally {
      if (current(row)) paint({ refreshDisabled: false });
    }
  }

  // 系统窗口确认期间整份面板停用。结论回来后只重新读取，不重提。
  async function save(send: () => Promise<string>, global = false): Promise<void> {
    const row = work.view;
    if (!current(row) || !row.data || row.saving) return;
    row.saving = true;
    limit.current?.pause();
    paint({ changeDisabled: true, executionDisabled: true, peerDisabled: true, reverseDisabled: true,
      refreshDisabled: true, status: global ? "请在系统窗口核对所有新请求的上限。" : "请在系统窗口核对方向与影响。" });
    const note = await send();
    if (current(row)) void load(note);
  }

  function restrict(): void {
    const row = work.view;
    const data = row?.data;
    if (board.current.changeDisabled || !row || !data || !row.from || !row.to) return;
    const { hostVersion } = row;
    const { version, restricted } = data;
    if (typeof hostVersion !== "string" || typeof version !== "string") return;
    const from = row.from.session_id;
    const to = row.to.session_id;
    const api = live.current.ops;
    void save(() => commit(() => api.changeRestriction(hostVersion, from, to, version, restricted),
      "restricted", !restricted, "变更已受理，下次授权检查时生效。"));
  }

  function permit(): void {
    const row = work.view;
    const snapshot = row?.data?.execution;
    if (board.current.executionDisabled || !row || !snapshot || !row.from || !row.to) return;
    const { hostVersion } = row;
    const { version, allowed } = snapshot;
    if (typeof hostVersion !== "string" || typeof version !== "string" || typeof allowed !== "boolean") return;
    const from = row.from.session_id;
    const to = row.to.session_id;
    const api = live.current.ops;
    void save(() => commit(() => api.changePeerExecution(hostVersion, from, to, version, allowed),
      "allowed", !allowed, "此方向的触发权限已更新。"));
  }

  function close(): void {
    dialog.current?.close();
    work.view = null;
  }

  function open(): boolean {
    const node = dialog.current;
    const { item: owner, online: ready } = live.current;
    if (!node || !owner || !ready) return false;
    if (node.open) return true;
    work.owner = owner;
    work.reversed = false;
    paint({ peer: "" });
    options();
    node.showModal();
    void load();
    return true;
  }

  useImperativeHandle(ref, () => ({ open, close }));

  // 每次渲染后核对。联系人表原地更新，只有逐项比较才能发现可见对象的增减和变化。
  useLayoutEffect(() => {
    const node = dialog.current;
    if (node?.open && (!item || !online || work.owner?.session_id !== item.session_id)) close();
    const changed = work.owner !== item;
    work.owner = item;
    if (!node?.open) return;
    const { contacts } = sessions;
    const { others } = work;
    const selected = board.current.peer;
    const other = others.find(contact => contact.session_id === selected);
    const updated = !!other && contacts.get(other.contact_id) !== other;
    if (others.length !== contacts.size - 1 || others.some(contact => contacts.get(contact.contact_id) !== contact)) {
      options();
    }
    if ((updated && !board.current.peer) || (!work.view?.saving && (changed || updated))) void load("", true);
  });

  // 对方会话从元素上读。真实选择和脚本改值后派发的 change（无论是否冒泡）都走同一条路。
  useElementEvent(peer, "change", () => settle(() => {
    paint({ peer: selectedValue(peer.current) ?? "" });
    void load();
  }));
  useSelection(peer, view.peer, view.peers);

  // 带 id 的元素同时带同名类，样式按类书写，窗口测试按 id 定位。
  return (
    <dialog id="permissions-dialog" className="permissions-dialog" aria-labelledby="permission-title" ref={dialog}
        onClose={() => { if (!isOpen()) work.view = null; }}>
      <h2 id="permission-title">协作权限</h2>
      <div className="permission-select">
        <label>对方会话
          <select id="permission-peer" ref={peer} disabled={view.peerDisabled}>
            {view.peers.map((choice, index) => <option key={index} value={choice.value}>{choice.label}</option>)}
          </select>
        </label>
        <button type="button" id="permission-reverse" className="permission-reverse" disabled={view.reverseDisabled}
            onClick={() => settle(() => { work.reversed = !work.reversed; void load(); })}>反向查看</button>
      </div>
      <strong id="permission-direction" className="permission-direction">{view.direction}</strong>
      <section id="permission-settings" className="permission-settings" hidden={view.settingsHidden}>
        <div>
          <span id="permission-restriction-state">{view.restriction}</span>
          <button type="button" id="permission-change" disabled={view.changeDisabled}
              onClick={() => settle(restrict)}>{view.changeLabel}</button>
        </div>
        <div>
          <span id="permission-execution-state">{view.execution}</span>
          <button type="button" id="permission-execution" disabled={view.executionDisabled}
              onClick={() => settle(permit)}>{view.executionLabel}</button>
        </div>
        <div id="permission-limit" className="turn-limit">
          <TurnLimit prefix="permission" ops={ops} ref={limit}
            submit={send => { void save(send, true); }} />
        </div>
      </section>
      <small id="permission-status" className="permission-status" role="status">{view.status}</small>
      <section id="permission-facts" className="permission-facts scroll">
        {view.facts.map((fact, index) => <div key={index}>{fact.title}<small>{fact.detail}</small></div>)}
      </section>
      <footer>
        <button type="button" id="permission-refresh" className="permission-refresh" disabled={view.refreshDisabled}
            onClick={() => settle(() => { void load(); })}>重新检查</button>
        <button type="button" id="permission-close" onClick={close}>关闭</button>
      </footer>
    </dialog>
  );
}

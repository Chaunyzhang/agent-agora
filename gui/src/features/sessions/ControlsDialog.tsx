import { useImperativeHandle, useLayoutEffect, useRef } from "react";
import type { ReactNode, Ref } from "react";
import { failureCode, hint, workspaceBlocks } from "../../model/index.ts";
import type { Contact, ControlName } from "../../model/index.ts";
import { useElementEvent } from "../../ui/useElementEvent.ts";
import { pick, selectedValue, settle, useBoard, useLatest, useSelection } from "./shared.ts";
import type { Choice, Operations, PanelHandle } from "./shared.ts";

const reasons = {
  ...workspaceBlocks,
  unsupported: "当前程序不支持此操作", offline: "使用此控制前，请在详情中预热资源", unavailable: "会话连接不可用",
  control_unconfirmed: "操作结果待核实", permission_denied: "没有操作权限",
  authentication_required: "程序需要登录", timeout: "操作超时", disconnected: "连接中断，结果待核实",
};
const reason = (code: string | null | undefined): string | null | undefined => pick(reasons, code) || hint(code);
const outcomes = {
  completed: "操作已完成", cancelled: "操作已取消", failed: "操作失败",
  unknown: "已收到最终回执，结果未知，请核实会话状态",
};
// 本次请求在执行前已被明确拒绝的原因。其余失败都不能说明操作没有执行。
const rejections = ["forbidden", "permission_denied", "invalid_request", "not_found", "session_busy",
  "session_uncertain", "unsupported", "offline"];

interface Props {
  ops: Pick<Operations, "inspect" | "control">;
  item: Contact | undefined;
  online: boolean;
  onClosed: () => void;
  ref?: Ref<PanelHandle>;
}

/** 一次打开。切走或关闭后，旧窗口的查询和回执不得更新新窗口。 */
interface Active {
  readonly id: string;
  read?: object | null;
  allowed?: boolean;
  current?: string | undefined;
  result?: string;
}

/** 一次控制操作。结果未核实前留在本窗口，同一操作手动重试沿用原请求号。 */
interface Attempt {
  readonly id: string;
  readonly request: string;
  readonly action: ControlName;
  readonly value: string | undefined;
  sending: boolean;
}

interface View {
  title: string;
  status: string;
  optionsHidden: boolean;
  models: readonly Choice[];
  model: string;
  modelDisabled: boolean;
  applyLabel: string;
  applyDisabled: boolean;
  compactHidden: boolean;
  compactLabel: string;
  compactDisabled: boolean;
  result: string;
  refreshDisabled: boolean;
}

const blank: View = {
  title: "会话控制", status: "", optionsHidden: true, models: [], model: "", modelDisabled: false,
  applyLabel: "切换模型", applyDisabled: false, compactHidden: true, compactLabel: "压缩当前上下文",
  compactDisabled: false, result: "", refreshDisabled: false,
};

interface Work {
  active: Active | null;
  /** 仅在本窗口保留未核实的操作。已切换到目标模型也不能证明这次请求已收尾。 */
  readonly attempts: Set<Attempt>;
  announced: boolean;
}

// 每次打开各自读取可用操作。断线和重开都不自动补发，重试只由用户点击发起。
export function ControlsDialog({ ops, item, online, onClosed, ref }: Props): ReactNode {
  const dialog = useRef<HTMLDialogElement>(null);
  const model = useRef<HTMLSelectElement>(null);
  const live = useLatest({ ops, item, online, onClosed });
  const [view, board, paint] = useBoard<View>(blank);
  const work = useRef<Work>({ active: null, attempts: new Set(), announced: true }).current;

  const isOpen = (): boolean => dialog.current?.open === true;
  const visible = (shown: Active): boolean => isOpen() && shown === work.active;
  const unresolved = (id: string): Attempt[] => Array.from(work.attempts).filter(op => op.id === id);

  function draw(): void {
    const active = work.active;
    if (!active) return;
    const { id, allowed, current, result } = active;
    const pendings = unresolved(id);
    const pending = !!active.read || pendings.some(op => op.sending);
    const value = board.current.model;
    const retryModel = pendings.some(op => !op.sending && op.action === "model" && op.value === value);
    const modelDisabled = pending || !allowed;
    paint({
      applyLabel: retryModel ? "重试切换模型" : "切换模型",
      compactLabel: pendings.some(op => !op.sending && op.action === "compact") ? "重试压缩当前上下文" : "压缩当前上下文",
      refreshDisabled: pending, modelDisabled, compactDisabled: modelDisabled,
      applyDisabled: modelDisabled || !value || (!retryModel && value === current),
      result: [result, ...pendings.map(op => (op.action === "compact" ? "压缩" : "切换到 " + op.value) +
        (op.sending ? "正在处理…" : "结果待核实，重试将沿用原请求"))].filter(Boolean).join(" · "),
    });
  }

  async function refresh(shown: Active): Promise<void> {
    const read = shown.read = {};
    paint({ status: "正在读取可用操作…" });
    draw();
    try {
      const info = await live.current.ops.inspect(shown.id);
      if (!visible(shown) || shown.read !== read) return;
      const actions = info.actions ?? [];
      const option = actions.find(action => action.name === "model");
      const values = (option?.values ?? []).filter((value): value is string => typeof value === "string" && !!value);
      shown.current = option?.current;
      const previous = unresolved(shown.id)
        .find(op => op.action === "model" && op.value !== undefined && values.includes(op.value));
      const wanted = previous?.value ?? shown.current ?? "";
      const compactHidden = !actions.some(action => action.name === "compact");
      shown.allowed = info.control_enabled === true && info.can_control === true && info.control_blocked === null;
      paint({
        models: values.map((value): Choice => ({ value, label: value })),
        // 当前模型不在可选项里时不选中任何一项，须由用户选择后才能切换。
        model: values.includes(wanted) ? wanted : "",
        optionsHidden: !values.length, compactHidden,
        status: (info.control_blocked ? reason(info.control_blocked) : !shown.allowed ? "后台未开放会话控制" :
          !values.length && compactHidden ? reasons.unsupported : shown.current ? "当前模型 " + shown.current : "") ?? "",
      });
    } catch (error) {
      if (!visible(shown) || shown.read !== read) return;
      shown.allowed = false;
      paint({ optionsHidden: true, compactHidden: true, status: "无法读取可用操作，" + reason(failureCode(error)) });
    } finally {
      if (visible(shown) && shown.read === read) {
        shown.read = null;
        draw();
      }
    }
  }

  async function submit(action: ControlName): Promise<void> {
    const shown = work.active;
    if (!shown || !visible(shown) || shown.read || !shown.allowed) return;
    const change = action === "model";
    const state = board.current;
    if (change ? state.optionsHidden || state.applyDisabled : state.compactHidden || state.compactDisabled) return;
    const value = change ? state.model : undefined;
    const pendings = unresolved(shown.id);
    if (pendings.some(op => op.sending)) return;
    const prior = pendings.find(op => op.action === action && op.value === value);
    const op: Attempt = prior ?? { id: shown.id, request: crypto.randomUUID(), action, value, sending: false };
    op.sending = true;
    work.attempts.add(op);
    shown.result = "";
    draw();
    try {
      const api = live.current.ops;
      // compact 不得带值。
      const result = op.value === undefined ? await api.control(op.id, op.request, op.action) :
        await api.control(op.id, op.request, op.action, op.value);
      const outcome = pick(outcomes, result?.status);
      if (result?.session_id === op.id && outcome !== undefined) {
        work.attempts.delete(op);
        shown.result = [outcome, reason(result.code || result.error_code)].filter(Boolean).join(" · ");
      }
    } catch (error) {
      // 本次明确拒绝可以结束新操作，但不能据此推断断线前的原操作未执行。
      const code = failureCode(error);
      const rejected = Object.hasOwn(workspaceBlocks, code) || rejections.includes(code);
      if (!prior && rejected) work.attempts.delete(op);
      shown.result = code === "disconnected" ? "连接中断" : reason(code) ?? "";
    }
    op.sending = false;
    const active = work.active;
    if (isOpen() && active && active.id === op.id) await refresh(active);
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
    const shown: Active = work.active = { id: target.session_id };
    paint({ title: target.name + " · 会话控制", optionsHidden: true, compactHidden: true });
    if (!node.open) node.showModal();
    work.announced = false;
    void refresh(shown);
    return true;
  }

  useImperativeHandle(ref, () => ({ open, close }));

  useLayoutEffect(() => {
    if (isOpen() && (!online || item?.session_id !== work.active?.id)) close();
  }, [item, online]);

  // 目标模型从元素上读。真实选择和脚本改值后派发的 change（无论是否冒泡）都走同一条路。
  useElementEvent(model, "change", () => settle(() => {
    paint({ model: selectedValue(model.current) ?? "" });
    draw();
  }));
  useSelection(model, view.model, view.models);

  // 带 id 的元素同时带同名类，样式按类书写，窗口测试按 id 定位。
  return (
    <dialog id="controls-dialog" className="controls-dialog" aria-labelledby="control-title" ref={dialog}
        onClose={() => { if (!isOpen()) settled(); }}>
      <h2 id="control-title">{view.title}</h2>
      <small id="control-status" role="status">{view.status}</small>
      <section id="control-options" className="control-options" hidden={view.optionsHidden}>
        <label>模型
          <select id="control-model" ref={model} disabled={view.modelDisabled}>
            {view.models.map((choice, index) => <option key={index} value={choice.value}>{choice.label}</option>)}
          </select>
        </label>
        <button type="button" className="primary" id="control-apply" disabled={view.applyDisabled}
            onClick={() => settle(() => { void submit("model"); })}>{view.applyLabel}</button>
      </section>
      <button type="button" id="control-compact" className="control-compact" hidden={view.compactHidden}
          disabled={view.compactDisabled}
          onClick={() => settle(() => { void submit("compact"); })}>{view.compactLabel}</button>
      <small id="control-result" role="status">{view.result}</small>
      <footer>
        <button type="button" id="control-refresh" disabled={view.refreshDisabled}
            onClick={() => settle(() => { if (work.active) void refresh(work.active); })}>刷新</button>
        <button type="button" id="control-close" onClick={close}>关闭</button>
      </footer>
    </dialog>
  );
}

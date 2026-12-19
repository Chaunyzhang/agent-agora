import { useImperativeHandle, useRef } from "react";
import type { ReactNode, Ref } from "react";
import type { LocalHost, Policy } from "../../model/index.ts";
import { useElementEvent } from "../../ui/useElementEvent.ts";
import { changeProblem, commit, hasVersion, managedHost } from "./permission-rules.ts";
import { settle, useBoard, useLatest } from "./shared.ts";
import type { Operations } from "./shared.ts";

/** 宿主弹窗按自己的核对节奏驱动这份编辑器。 */
export interface TurnLimitHandle {
  /** 暂停提交。keep 为真时保留核对依据和未提交的输入。返回是否仍有依据。 */
  pause(keep?: boolean): boolean;
  /** 按最新读到的受管状态和上限快照显示。返回当前窗口能否修改。 */
  show(host: LocalHost | null | undefined, policy: Policy | null | undefined, note?: string): boolean;
}

export interface TurnLimitProps {
  /** 元素标识的前缀。宿主另行提供标识为「前缀-limit」、类名为 turn-limit 的容器。 */
  prefix: string;
  ops: Pick<Operations, "changePeerTurns">;
  /** 宿主决定何时执行 send，并用它返回的结论重新核对。 */
  submit: (send: () => Promise<string>) => void;
  ref?: Ref<TurnLimitHandle>;
}

const lowest = 0;
const highest = 32;
const inRange = (n: number): boolean => Number.isInteger(n) && n >= lowest && n <= highest;

/** 提交时须交回的核对依据。启动版本、上限版本和原值任一变化都要重新确认。 */
interface Basis {
  readonly host: string;
  readonly revision: string;
  readonly before: number;
  /** 非空时暂不能设置正数，仍可归零。 */
  readonly blocked: string | undefined;
}

interface View {
  inputDisabled: boolean;
  saveDisabled: boolean;
  current: string;
}

const blank: View = { inputDisabled: true, saveDisabled: true, current: "" };

interface Work {
  basis: Basis | null;
  paused: boolean;
}

// 两处入口共用一份全局编辑器，不接受联系人或方向参数。
// 输入框不受状态控制：联系人推送引起的重新核对不得抹掉未提交的数值和焦点。
export function TurnLimit({ prefix, ops, submit, ref }: TurnLimitProps): ReactNode {
  const input = useRef<HTMLInputElement>(null);
  const live = useLatest({ ops, submit });
  const [view, , paint] = useBoard<View>(blank);
  const work = useRef<Work>({ basis: null, paused: true }).current;

  function changed(): boolean {
    const node = input.current;
    const { basis } = work;
    if (work.paused || !basis || !node || node.value === "" || !node.validity.valid) return false;
    const next = node.valueAsNumber;
    // 停用状态的输入框不参与浏览器校验，范围和整数另行核对。
    return inRange(next) && next !== basis.before && (!basis.blocked || next === 0);
  }

  function save(): void {
    const node = input.current;
    const { basis } = work;
    if (!node || !basis || !changed()) return;
    const { host, revision, before } = basis;
    const next = node.valueAsNumber;
    const { ops: api, submit: send } = live.current;
    send(() => commit(() => api.changePeerTurns(host, revision, before, next), "peer_turns", next,
      "全局上限已更新，对所有新请求生效。"));
  }

  const handle: TurnLimitHandle = {
    pause(keep = false) {
      work.paused = true;
      if (!keep) work.basis = null;
      paint(keep ? { saveDisabled: true } : { saveDisabled: true, inputDisabled: true });
      return !!work.basis;
    },
    show(host, policy, note) {
      const n = policy?.peer_turns;
      const valid = typeof n === "number" && inRange(n);
      const blocked = changeProblem(host?.positive_limit_blocked);
      let next: Basis | null = null;
      if (managedHost(host) && host.can_set_turns === true && hasVersion(policy) &&
          typeof n === "number" && inRange(n)) {
        next = { host: host.version, revision: policy.version, before: n, blocked };
      }
      const prior = work.basis;
      // 只在同一受管版本、同一上限版本和同一原值下保留未提交的输入。
      if (!next || !prior || prior.host !== next.host || prior.revision !== next.revision ||
          prior.before !== next.before) {
        if (input.current) input.current.value = valid ? String(n) : "";
      }
      work.basis = next;
      work.paused = false;
      const tip = blocked ? "暂不能设置正数。" + (note === blocked ? "" : blocked) : "可设 0–32，默认 0";
      paint({ inputDisabled: !next, current: "当前" + (valid ? " " + n + " 次" : "未知") + " · " + tip });
      paint({ saveDisabled: !changed() });
      return !!next;
    },
  };
  useImperativeHandle(ref, () => handle);

  // 数值从元素上读。真实键入和脚本改值后派发的 input 都走同一条路。
  useElementEvent(input, "input", () => settle(() => paint({ saveDisabled: !changed() })));

  return (
    <>
      <label htmlFor={prefix + "-turns"}>全局 · 每个新请求的追加执行上限<small id={prefix + "-current-turns"}>{view.current}</small></label>
      <input id={prefix + "-turns"} ref={input} type="number" min={lowest} max={highest} step={1} required
        disabled={view.inputDisabled} />
      <button type="button" id={prefix + "-save-turns"} disabled={view.saveDisabled}
          onClick={() => settle(save)}>设置上限</button>
    </>
  );
}

// 窗口里“当前打开了什么”：会话管理面板、本机接入窗口、通讯录分类和侧栏是否收起。
// 分类编号由 app 按 model 的组织规则生成，这里只保存。
// 与入口和选中项（window-state）分开保存，都不持有会话数据。
// 各功能可能在点击里、也可能在请求返回后回调到这里。统一放在页面状态之外，
// 同一轮里连续的几项变更由页面合并成一次绘制，不会出现只生效一半的中间画面。
// 不引用 React 和 DOM。

/** 会话管理面板。创建不依赖选中的联系人，其余三项针对当前打开的对话。request 是要核对的原请求号。 */
export type Panel = null | { kind: "create" | "details" | "controls" | "recovery"; request?: string };

export interface ViewSnapshot {
  readonly panel: Panel;
  readonly localOpen: boolean;
  /** 通讯录当前分类：全部联系人、星标联系人或某个部门，编号见 model 的组织规则。 */
  readonly category: string;
  /** 每次选择分类加一，分类没变也算。列表据此清空筛选并回到顶部。 */
  readonly epoch: number;
  /** 用户收起了侧栏。只有支持收起的骨架据此改变排法。 */
  readonly sideCollapsed: boolean;
}

export interface View {
  getSnapshot(): ViewSnapshot;
  subscribe(listener: () => void): () => void;
  /** 打开一个面板，或传 null 收起。重复打开同一种面板也会通知，面板可据此重新读取。 */
  showPanel(panel: Panel): void;
  /** 新建成功后收起创建面板。此时若已换成别的面板则不动。 */
  closeCreate(): void;
  showLocal(open: boolean): void;
  chooseCategory(category: string): void;
  toggleSide(): void;
  dispose(): void;
}

export function createView(): View {
  let snapshot: ViewSnapshot = Object.freeze({
    panel: null, localOpen: false, category: "all", epoch: 0, sideCollapsed: false,
  });
  const listeners = new Set<() => void>();
  let closed = false;

  function publish(patch: Partial<ViewSnapshot>): void {
    if (closed) return;
    snapshot = Object.freeze({ ...snapshot, ...patch });
    for (const listener of Array.from(listeners)) listener();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    showPanel(panel) {
      if (panel === null && snapshot.panel === null) return;
      publish({ panel: panel === null ? null : Object.freeze({ ...panel }) });
    },
    closeCreate() {
      if (snapshot.panel?.kind === "create") publish({ panel: null });
    },
    showLocal(open) {
      if (snapshot.localOpen !== open) publish({ localOpen: open });
    },
    chooseCategory(category) {
      publish({ category, epoch: snapshot.epoch + 1 });
    },
    toggleSide() {
      publish({ sideCollapsed: !snapshot.sideCollapsed });
    },
    dispose() {
      closed = true;
      listeners.clear();
    },
  };
}

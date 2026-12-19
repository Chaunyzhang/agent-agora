// 会话模型是原地更新的可变对象，变更时只回调一次“已变化”。
// 这里把它换成一个递增的版本号，页面按版本号重新读取模型，不复制会话数据。
// 不引用 React 和 DOM。

export interface Revision {
  /** 模型已变化。同一轮里多次调用由页面合并成一次绘制。 */
  bump(): void;
  read(): number;
  subscribe(listener: () => void): () => void;
}

export function createRevision(): Revision {
  let version = 0;
  const listeners = new Set<() => void>();
  return {
    bump() {
      version += 1;
      for (const listener of Array.from(listeners)) listener();
    },
    read: () => version,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

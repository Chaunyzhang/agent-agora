import { Component, createRef } from "react";
import type { ReactNode } from "react";

/** 离底部不超过这个距离算作在看最新消息，新内容到达后继续跟随。 */
const nearBottom = 36;
/** 展开处理经过后，原消息上下各留出的空隙。 */
const margin = 12;
/** 正被按住的取消或立即发送按钮。 */
const pressed = ".send-now:active, .cancel-turn:active";

/** 视口顶端的那条消息，以及它的上沿到视口上沿的距离。 */
interface Mark {
  readonly id: string;
  readonly offset: number;
}

/** 页面改动之前量到的阅读状态。 */
interface Snapshot {
  readonly follow: boolean;
  readonly restore: boolean;
}

/** 一次翻页。gap 是按下时视口上沿到内容末尾的距离。 */
interface Paging {
  readonly scope: object;
  readonly gap: number;
}

export interface ScrollerProps {
  /** 对话的联系人编号。写在 data-id 上，换了对话回到底部。 */
  id: string;
  /** 当前这段历史。重新读取后是另一个对象，针对旧对象记下的翻页位置随之作废。 */
  scope: object;
  /** 历史页读取中。 */
  loading: boolean;
  /** 版式名。变化时行距和留白都会变，阅读位置按消息编号恢复。 */
  layout: string;
  /** 绘制完成后查询：读者刚展开处理经过的那条原消息的编号。没有则为 undefined。 */
  revealed: () => string | undefined;
  /** 那条原消息已离开视口或已收起，之后恢复按底部距离跟随。 */
  onReleased: () => void;
  children: ReactNode;
}

function rowOf(box: HTMLElement, id: string): HTMLElement | null {
  for (let row = box.lastElementChild; row; row = row.previousElementSibling) {
    if (row instanceof HTMLElement && row.dataset["id"] === id) return row;
  }
  return null;
}

// 从末尾往回找，读者通常离底部不远。预览行和“查看更早消息”没有消息编号，不作为位置依据。
function topRow(box: HTMLElement): Mark | null {
  const top = box.getBoundingClientRect().top;
  let found: Mark | null = null;
  for (let row = box.lastElementChild; row; row = row.previousElementSibling) {
    if (!(row instanceof HTMLElement)) continue;
    const rect = row.getBoundingClientRect();
    if (!rect.height) continue;
    if (rect.bottom <= top) break;
    const id = row.dataset["id"];
    if (id !== undefined) found = { id, offset: rect.top - top };
  }
  return found;
}

// 历史列表的滚动区域。行由调用方提供，这里只管阅读位置。
//
// 用类组件是为了在页面改动之前量一次位置（getSnapshotBeforeUpdate）：
// 读者展开折叠、调整窗口都不经过绘制，只有改动前一刻量到的距离才反映他此刻在看哪里。
// 所有影响历史内容的变化都须经过本组件的绘制，行组件不自带会改变高度的状态。
//
// 位置规则，按先后：
// 1. 读完更早的消息：保持到内容末尾的距离，读者看到的还是按下时的那几条。
// 2. 取消或立即发送正被按住：不挪动，按钮留在指针下。
// 3. 刚展开处理经过的原消息仍在视口内：把它完整露出来，新消息和长回复不能把它的开头卷走。
// 4. 其余情况：改动前离底部很近就跟到底，已经离开底部则不动。
// 版式切换和窗口尺寸变化不是新内容：原先在底部就留在底部，否则回到原先那条消息的位置。
export class Scroller extends Component<ScrollerProps, Record<string, never>, Snapshot> {
  private readonly box = createRef<HTMLDivElement>();
  private pinned = true;
  private mark: Mark | null = null;
  private width = -1;
  private height = -1;
  /** 按住期间错过了跟随时记下的滚动位置。松开后读者没有挪动过，就补上跟随。 */
  private resume: number | null = null;
  private paging: Paging | null = null;
  private watcher: ResizeObserver | null = null;

  /** 按下取消或立即发送时调用。按住期间预览行保持按下时的高度，仍由原生 click 判断是否在同一按钮上松开。 */
  hold(): void {
    const box = this.box.current;
    if (!box) return;
    const preview = box.querySelector(".progress");
    box.style.setProperty("--held-preview", preview ? "grid" : "none");
    // 先撤掉上一次记下的高度再量，量到的才是预览此刻的自然高度。
    box.style.removeProperty("--held-height");
    box.style.setProperty("--held-height", `${preview?.getBoundingClientRect().height ?? 0}px`);
  }

  /** 开始读取更早的消息后调用。读完时回到此刻的阅读位置。 */
  keep(): void {
    const box = this.box.current;
    if (box) this.paging = { scope: this.props.scope, gap: box.scrollHeight - box.scrollTop };
  }

  /** 读者自己展开或收起了一段内容后调用。内容高度变了但没有滚动，按此刻的位置重新记。 */
  settle(): void {
    const box = this.box.current;
    if (box && !this.resized(box)) this.read(box);
  }

  override componentDidMount(): void {
    const box = this.box.current;
    if (!box) return;
    box.scrollTop = box.scrollHeight;
    this.read(box);
    if (typeof ResizeObserver === "function") {
      // 按外框观察。滚动条出现或消失只改变内框，不算版式变化。
      this.watcher = new ResizeObserver(this.observed);
      this.watcher.observe(box, { box: "border-box" });
    }
  }

  override getSnapshotBeforeUpdate(previous: Readonly<ScrollerProps>): Snapshot {
    const box = this.box.current;
    if (!box) return { follow: false, restore: false };
    if (previous.id !== this.props.id) return { follow: true, restore: false };
    const kept = this.resume !== null && Math.abs(box.scrollTop - this.resume) < 1;
    // 版式或窗口尺寸刚变时，此刻量到的已是变化后的距离，按变化前记下的阅读状态决定。
    if (previous.layout !== this.props.layout || this.resized(box)) {
      return { follow: this.pinned || kept, restore: !this.pinned };
    }
    return { follow: box.scrollHeight - box.scrollTop - box.clientHeight < nearBottom || kept, restore: false };
  }

  override componentDidUpdate(_previous: Readonly<ScrollerProps>, _state: Readonly<Record<string, never>>,
      snapshot?: Snapshot): void {
    const box = this.box.current;
    if (!box || !snapshot) return;
    if (snapshot.restore) this.restore(box);

    const paging = this.paging;
    if (paging) {
      if (paging.scope !== this.props.scope) this.paging = null;
      else if (!this.props.loading) {
        this.paging = null;
        box.scrollTop = box.scrollHeight - paging.gap;
        this.read(box);
        return;
      }
    }

    if (box.querySelector(pressed)) {
      this.resume = snapshot.follow ? box.scrollTop : null;
      return;
    }
    this.resume = null;

    const id = this.props.revealed();
    const opened = id === undefined ? null : rowOf(box, id);
    if (opened) {
      const area = box.getBoundingClientRect();
      const rect = opened.getBoundingClientRect();
      if (rect.top >= area.top && rect.top < area.bottom) {
        // 只往下挪，且不把原消息的上沿推出视口。
        box.scrollTop += Math.max(0, Math.min(rect.bottom - area.bottom + margin, rect.top - area.top - margin));
        this.read(box);
        return;
      }
    }
    this.props.onReleased();
    if (snapshot.follow) box.scrollTop = box.scrollHeight;
    this.read(box);
  }

  override componentWillUnmount(): void {
    this.watcher?.disconnect();
    this.watcher = null;
  }

  /** 外框尺寸与上次记下的不同：窗口或版式变了，而这里还没有处理。 */
  private resized(box: HTMLDivElement): boolean {
    return box.offsetWidth !== this.width || box.offsetHeight !== this.height;
  }

  private read(box: HTMLDivElement): void {
    this.width = box.offsetWidth;
    this.height = box.offsetHeight;
    this.pinned = box.scrollHeight - box.scrollTop - box.clientHeight < nearBottom;
    this.mark = this.pinned ? null : topRow(box);
  }

  private restore(box: HTMLDivElement): void {
    const mark = this.mark;
    const row = mark ? rowOf(box, mark.id) : null;
    if (mark && row) box.scrollTop += row.getBoundingClientRect().top - box.getBoundingClientRect().top - mark.offset;
  }

  private readonly scrolled = (): void => {
    const box = this.box.current;
    // 尺寸刚变而尚未处理时，这一次滚动不是读者的选择，留给尺寸变化的处理。
    if (box && !this.resized(box)) this.read(box);
  };

  private readonly observed = (): void => {
    const box = this.box.current;
    // 绘制时已经按新尺寸处理过的不再重复。按住按钮期间不挪动，留给下一次绘制。
    if (!box || !this.resized(box) || box.querySelector(pressed)) return;
    if (this.pinned) box.scrollTop = box.scrollHeight;
    else this.restore(box);
    this.read(box);
  };

  override render(): ReactNode {
    return (
      <div id="history" className="scroll history" role="log" aria-label="聊天记录" data-id={this.props.id}
        ref={this.box} onScroll={this.scrolled}>
        {this.props.children}
      </div>
    );
  }
}

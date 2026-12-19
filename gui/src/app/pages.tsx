// 页面清单。导航、入口、各页面的选择和按页面保存的外观都按这里的登记生成。
// 新增页面只在这里登记一条：编号、名称、图标、可打开对话的位置、视图，以及侧栏和内容区各显示什么。
// 页面之间不互相引用组件。对话由窗口统一打开，任何页面都可以通过 openChat 打开。
import type { ReactNode } from "react";
import { ContactDirectory, ContactGroups } from "../features/contacts/index.ts";
import { Messages, Welcome } from "../features/messages/index.ts";
import type { createSessions } from "../model/index.ts";

type Sessions = ReturnType<typeof createSessions>;

/** 窗口交给页面的数据和操作。各页面按需取用。 */
export interface PageContext {
  sessions: Sessions;
  online: boolean;
  /** 连接状态的文字说明。 */
  connection: string;
  createBlocked: boolean;
  createTitle: string;
  localHidden: boolean;
  /** 本页面选中的联系人。 */
  selectedId: string | null;
  /** 本页面当前是否打开着对话。 */
  chatOpen: boolean;
  /** 通讯录当前分类，已按当前组织核对过。 */
  category: string;
  epoch: number;
  /** 本页面当前采用的视图编号。没有保存过选择时是本页面的默认视图。 */
  view: string;
  openChat(id: string): void;
  create(): void;
  openLocal(): void;
  switchEntry(entry: string): void;
  changeCategory(category: string): void;
}

/** 页面登记的一种视图。同一页面的各种视图显示同一份数据，只是排法不同。 */
export interface PageView {
  readonly id: string;
  readonly label: string;
}

export interface PageDefinition {
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  /**
   * 可打开的对话列在哪里。side：侧栏列出，宽窗下侧栏一直可见，不需要返回按钮；
   * content：内容区列出，对话打开后盖住列表，需要返回按钮。骨架据此决定返回按钮和窄窗排法。
   */
  readonly opens: "side" | "content";
  /** 本页面登记的视图，第一项是默认视图。登记多项时，设置里出现本页视图选择。 */
  readonly views: readonly PageView[];
  side(context: PageContext, hidden: boolean): ReactNode;
  content(context: PageContext, hidden: boolean): ReactNode;
}

/** 新建会话和本机接入完成后回到的页面。 */
export const directoryPage = "contacts";

export const pages: readonly PageDefinition[] = [
  {
    id: "messages",
    label: "消息",
    icon: "bubble",
    opens: "side",
    views: [{ id: "list", label: "列表" }],
    side: (c, hidden) => (
      <Messages sessions={c.sessions} hidden={hidden} online={c.online} selectedId={c.selectedId}
        offline={c.connection} createBlocked={c.createBlocked} createTitle={c.createTitle}
        localHidden={c.localHidden} onOpen={c.openChat} onCreate={c.create} onLocal={c.openLocal} />
    ),
    content: (c, hidden) => (
      <Welcome hidden={hidden || c.chatOpen} localHidden={c.localHidden}
        onBrowse={() => c.switchEntry(directoryPage)} onLocal={c.openLocal} />
    ),
  },
  {
    id: "contacts",
    label: "通讯录",
    icon: "book",
    opens: "content",
    views: [{ id: "list", label: "列表" }, { id: "cards", label: "卡片" }, { id: "tree", label: "树状" }],
    side: (c, hidden) => (
      <ContactGroups sessions={c.sessions} hidden={hidden} category={c.category}
        onCategory={c.changeCategory} />
    ),
    content: (c, hidden) => (
      <ContactDirectory sessions={c.sessions} hidden={hidden || c.chatOpen} online={c.online}
        category={c.category} epoch={c.epoch} offline={c.connection} createBlocked={c.createBlocked}
        createTitle={c.createTitle} localHidden={c.localHidden} view={c.view} onOpen={c.openChat}
        onCreate={c.create} onLocal={c.openLocal} />
    ),
  },
];

/** 每个页面登记的视图，交给外观偏好判断按页面保存的选择。 */
export const pageCatalog: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  pages.map(page => [page.id, page.views.map(view => view.id)]),
);

export function pageOf(id: string): PageDefinition {
  const page = pages.find(item => item.id === id) ?? pages[0];
  if (page === undefined) throw new Error("页面清单为空");
  return page;
}

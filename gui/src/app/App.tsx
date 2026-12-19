import { useCallback, useRef, useSyncExternalStore } from "react";
import type { ReactElement, RefObject } from "react";
import { flushSync } from "react-dom";
import type { Appearance } from "../appearance/index.ts";
import { Chat } from "../features/chat/index.ts";
import { ContactDirectory, ContactGroups } from "../features/contacts/index.ts";
import { Messages, Welcome } from "../features/messages/index.ts";
import { SessionPanels, TurnLimit } from "../features/sessions/index.ts";
import { LocalSetup } from "../features/settings/index.ts";
import { hint } from "../model/index.ts";
import type { createOperations, createSessions, Turn } from "../model/index.ts";
import { Notice } from "../ui/Notice.tsx";
import { Navigation } from "./Navigation.tsx";
import { Settings } from "./Settings.tsx";
import type { Preferences } from "./preferences.ts";
import type { Revision } from "./revision.ts";
import type { Panel, View } from "./view.ts";
import type { Entry, WindowState } from "./window-state.ts";

type Sessions = ReturnType<typeof createSessions>;
type Operations = ReturnType<typeof createOperations>;

export interface AppProps {
  /** 每个窗口唯一的会话模型。事件订阅、历史、草稿和发送都在它里面。 */
  sessions: Sessions;
  ops: Operations;
  /** 入口和各入口选中的联系人。 */
  state: WindowState;
  /** 打开的面板、本机接入窗口和通讯录分类。 */
  view: View;
  preferences: Preferences;
  /** 会话模型的变更版本。模型原地更新，页面按版本重新读取。 */
  revision: Revision;
  /** 恢复面板在这里挂接请求进度的观察者，由会话模型收到回执时调用。 */
  observer: RefObject<((turn: Turn) => void) | null>;
}

const settingsId = "preferences";

// 打开对话时优先聚焦可用的加入按钮或输入框，受阻时可直接查看详情。
// 这些元素由对话功能绘制，这里只按约定的 id 定位，找不到就不动焦点。
function focusChat(): void {
  const chat = document.getElementById("chat");
  if (!chat || chat.hidden) return;
  const join = document.getElementById("join");
  const draft = document.getElementById("draft");
  if (join instanceof HTMLButtonElement && !join.hidden && !join.disabled) join.focus();
  else if (draft instanceof HTMLTextAreaElement && !draft.disabled) draft.focus();
  else document.getElementById("session-details")?.focus();
}

// 窗口组装。只决定显示哪些功能、把导航回调接到一起，会话数据和连接都留在模型里。
// 用户直接触发的入口切换、选中对话、打开面板和换外观，在回调返回前同步完成绘制，
// 紧接着的键盘输入和检查都落在新界面上。请求返回后才发生的跳转不需要同步，由页面合并成一次绘制。
export function App({ sessions, ops, state, view, preferences, revision, observer }: AppProps): ReactElement {
  useSyncExternalStore(revision.subscribe, revision.read);
  const nav = useSyncExternalStore(state.subscribe, state.getSnapshot);
  const shown = useSyncExternalStore(view.subscribe, view.getSnapshot);
  const look = useSyncExternalStore(preferences.subscribe, preferences.getSnapshot);
  const popover = useRef<HTMLDivElement>(null);

  const contacts = nav.entry === "contacts";
  const selectedId = contacts ? nav.contactsId : nav.messagesId;
  // 选择只记 contact_id。联系人不在目录里时不打开对话，等它出现后自动恢复。
  const item = selectedId === null ? undefined : sessions.contacts.get(selectedId);
  const online = sessions.connection === "online";
  const connection = online ? "后台已连接" : sessions.error === "runtime_mismatch" ? "版本不一致" :
    sessions.connection === "offline" ? "正在重连" : "正在连接";
  const createBlocked = !online || !sessions.profiles.length;
  const createTitle = online && !sessions.profiles.length ? "后台未开放新建会话" : "新建会话";
  const localHidden = online && sessions.contacts.size > 0;

  // 后台报告的错误优先显示。断线期间由连接状态说明，不重复弹出。
  const failure = sessions.error ||
    (selectedId === null ? undefined : sessions.interrupts.get(selectedId)?.error) || "";
  const failing = failure !== "" && !(failure === "disconnected" && !online);
  const notice = failing ? hint(failure) : look.notice;
  const dismiss = (): void => {
    if (!failing) {
      preferences.dismiss();
      return;
    }
    if (sessions.error) sessions.error = "";
    else if (selectedId !== null) sessions.interrupts.delete(selectedId);
    revision.bump();
  };

  const switchEntry = useCallback((entry: Entry): void => {
    flushSync(() => state.switchEntry(entry));
  }, [state]);
  const browse = useCallback((): void => switchEntry("contacts"), [switchEntry]);
  const openChat = useCallback((id: string): void => {
    flushSync(() => state.select(id));
    focusChat();
  }, [state]);
  const back = useCallback((): void => {
    flushSync(() => state.clearSelection());
  }, [state]);
  const changeCategory = useCallback((starredOnly: boolean): void => {
    flushSync(() => {
      view.chooseCategory(starredOnly);
      state.clearSelection();
    });
  }, [state, view]);

  const openPanel = useCallback((panel: Panel): void => {
    flushSync(() => view.showPanel(panel));
  }, [view]);
  const create = useCallback((): void => openPanel({ kind: "create" }), [openPanel]);
  const details = useCallback((): void => openPanel({ kind: "details" }), [openPanel]);
  const controls = useCallback((): void => openPanel({ kind: "controls" }), [openPanel]);
  const recovery = useCallback((request?: string): void => {
    openPanel(request === undefined ? { kind: "recovery" } : { kind: "recovery", request });
  }, [openPanel]);
  const closePanel = useCallback((): void => view.showPanel(null), [view]);
  // 新会话创建成功：回到通讯录的全部联系人并打开它。创建窗口此时可能还没关，焦点等这一轮结束后再移。
  const created = useCallback((id: string): void => {
    view.closeCreate();
    view.chooseCategory(false);
    state.switchEntry("contacts");
    state.select(id);
    queueMicrotask(focusChat);
  }, [state, view]);

  const openLocal = useCallback((): void => {
    popover.current?.hidePopover();
    flushSync(() => view.showLocal(true));
  }, [view]);
  const closeLocal = useCallback((): void => view.showLocal(false), [view]);
  // 本机接入完成：回到通讯录的全部联系人，从列表开始。
  const connected = useCallback((): void => {
    view.showLocal(false);
    view.chooseCategory(false);
    state.switchEntry("contacts");
    state.clearSelection();
  }, [state, view]);

  // 外观立即生效。对话、输入框和列表都不重建，保存在后台按顺序进行。
  const changeAppearance = useCallback((next: Appearance): void => {
    flushSync(() => preferences.change(next));
  }, [preferences]);

  return (
    <>
      <Navigation entry={nav.entry} settings={settingsId} onEntry={switchEntry} />
      <aside aria-label="二级导航">
        <Messages sessions={sessions} hidden={contacts} online={online} selectedId={nav.messagesId}
          offline={connection} createBlocked={createBlocked} createTitle={createTitle} localHidden={localHidden}
          onOpen={openChat} onCreate={create} onLocal={openLocal} />
        <ContactGroups sessions={sessions} hidden={!contacts} starredOnly={shown.starredOnly}
          onCategory={changeCategory} />
        <small className="source status connection" id="connection" role="status"
          data-state={sessions.connection} data-running={online}>
          {connection}
        </small>
      </aside>
      <main>
        <Welcome hidden={contacts || !!item} localHidden={localHidden} onBrowse={browse} onLocal={openLocal} />
        <ContactDirectory sessions={sessions} hidden={!contacts || !!item} online={online}
          starredOnly={shown.starredOnly} epoch={shown.epoch} offline={connection}
          createBlocked={createBlocked} createTitle={createTitle} localHidden={localHidden}
          onOpen={openChat} onCreate={create} onLocal={openLocal} />
        {/* 同一联系人的对话在换入口、换外观时保持同一个实例，草稿、选区和阅读位置留在原处。 */}
        {item
          ? <Chat key={item.contact_id} sessions={sessions} item={item} appearance={look.appearance}
              onBack={back} onDetails={details} onControls={controls} onRecovery={recovery} />
          : null}
      </main>
      <Settings ref={popover} id={settingsId} appearance={look.appearance} problem={look.notice}
        onAppearance={changeAppearance} onLocal={openLocal} />
      <LocalSetup ops={ops} online={online} count={sessions.contacts.size} open={shown.localOpen}
        onClose={closeLocal} onConnected={connected} TurnLimit={TurnLimit} />
      <Notice id="notice" text={notice} onDismiss={dismiss} />
      <SessionPanels sessions={sessions} ops={ops} item={item} panel={shown.panel}
        onClose={closePanel} onCreated={created} observer={observer} />
    </>
  );
}

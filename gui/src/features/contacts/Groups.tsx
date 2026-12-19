import type { ReactElement } from "react";
import type { createSessions } from "../../model/index.ts";
import { Icon } from "../../ui/Icon.tsx";
import { dormant } from "../../ui/dormant.ts";

type Sessions = ReturnType<typeof createSessions>;

export interface ContactGroupsProps {
  sessions: Pick<Sessions, "contacts">;
  /** 当前入口不是通讯录时隐藏。 */
  hidden: boolean;
  starredOnly: boolean;
  /** 选择分类。再次点击当前分类也会回到该分类的列表顶部。 */
  onCategory: (starredOnly: boolean) => void;
}

// 通讯录入口的侧栏：全部联系人和星标联系人两个分类，各自显示人数。分类是单选导航，不是开关。
export const ContactGroups = dormant(function ContactGroups({
  sessions, hidden, starredOnly, onCategory,
}: ContactGroupsProps): ReactElement {
  let starred = 0;
  for (const item of sessions.contacts.values()) if (item.starred) starred += 1;

  return (
    <section id="groups" className="panel groups" hidden={hidden}>
      <header>
        <h1>通讯录</h1>
      </header>
      <button type="button" id="all" aria-current={starredOnly ? undefined : "true"} onClick={() => onCategory(false)}>
        <Icon name="book" />
        全部联系人
        <span>{sessions.contacts.size}</span>
      </button>
      <button type="button" id="starred" aria-current={starredOnly ? "true" : undefined}
        onClick={() => onCategory(true)}>
        <Icon name="star" />
        星标联系人
        <span>{starred}</span>
      </button>
    </section>
  );
});

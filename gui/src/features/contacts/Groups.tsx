import type { ReactElement } from "react";
import { allContacts, branches, inCategory, nodeCategory, starredContacts } from "../../model/index.ts";
import type { createSessions } from "../../model/index.ts";
import { Icon } from "../../ui/Icon.tsx";
import { dormant } from "../../ui/dormant.ts";

type Sessions = ReturnType<typeof createSessions>;

export interface ContactGroupsProps {
  sessions: Pick<Sessions, "contacts" | "nodes">;
  /** 当前入口不是通讯录时隐藏。 */
  hidden: boolean;
  /** 当前分类，已按当前组织核对过。 */
  category: string;
  /** 选择分类。再次点击当前分类也会回到该分类的列表顶部。 */
  onCategory: (category: string) => void;
}

// 通讯录入口的侧栏：全部联系人和星标联系人两个固定分类，后台配置了部门时按部门树列出，各自显示人数。
// 部门人数包含下级部门。分类是单选导航，不是开关。没有部门（没有组织或平铺）时只有两个固定分类。
export const ContactGroups = dormant(function ContactGroups({
  sessions, hidden, category, onCategory,
}: ContactGroupsProps): ReactElement {
  const { contacts, nodes } = sessions;
  const count = (id: string): number => {
    let total = 0;
    for (const item of contacts.values()) if (inCategory(item, id, nodes)) total += 1;
    return total;
  };
  const current = (id: string): "true" | undefined => (category === id ? "true" : undefined);
  const tree = branches(nodes);

  return (
    <section id="groups" className="panel groups" hidden={hidden}>
      <header>
        <h1>通讯录</h1>
      </header>
      <button type="button" id="all" aria-current={current(allContacts)} onClick={() => onCategory(allContacts)}>
        <Icon name="book" />
        全部联系人
        <span>{contacts.size}</span>
      </button>
      <button type="button" id="starred" aria-current={current(starredContacts)}
        onClick={() => onCategory(starredContacts)}>
        <Icon name="star" />
        星标联系人
        <span>{count(starredContacts)}</span>
      </button>
      {tree.length ? (
        <nav className="branches" aria-label="组织">
          <h2>组织</h2>
          {tree.map(({ node, depth }) => {
            const id = nodeCategory(node.id);
            return (
              <button key={node.id} type="button" className="branch" data-node={node.id} data-depth={depth}
                aria-current={current(id)} onClick={() => onCategory(id)}>
                <Icon name="folder" />
                <strong>{node.name}</strong>
                <span>{count(id)}</span>
              </button>
            );
          })}
        </nav>
      ) : null}
    </section>
  );
});

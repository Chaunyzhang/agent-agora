// 通讯录入口：侧栏的分类，以及内容区的联系人列表、搜索、筛选和星标。
// 当前分类由 app 保存并同时交给两处。打开对话、新建会话和本机接入通过回调交给 app，这里不导入其他功能。
export { ContactGroups } from "./Groups.tsx";
export type { ContactGroupsProps } from "./Groups.tsx";
export { ContactDirectory } from "./Directory.tsx";
export type { ContactDirectoryProps } from "./Directory.tsx";

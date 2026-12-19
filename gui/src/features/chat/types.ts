import type { createSessions } from "../../model/index.ts";

/** 会话模型由 app 创建后注入。对话里的各部分只 Pick 自己用到的成员。 */
export type Sessions = ReturnType<typeof createSessions>;

# Agent 交互能力

宿主为每个独立配置范围创建一个 `createInteraction(app)` 实例。`app` 可以是已有的应用管理对象，也可以是实现 `discover`、`read`、`send` 的本地管理接口客户端。宿主确认调用者身份后，给它绑定对应的会话。调用者可以通过 `list` 查看动作摘要，通过 `definitions` 读取已启用动作的参数和结果定义，再用 `invoke` 执行。

假定 A 和 B 已加入通信，底层允许双方互发消息。以下示例由宿主执行。

```ts
import { createInteraction } from "./invoke.ts";

const control = createInteraction(app);
control.configure({
  sessions: [
    { session_id: "A", enabled: ["discover", "send", "reply"] },
    { session_id: "B", enabled: ["discover", "reply"] },
  ],
});
const a = control.bind("A");
const b = control.bind("B");
const first = await a.invoke("send", { to: "B", content: "请回复" });
await b.invoke("reply", { reply_to: first.id, content: "收到" });
```

## 配置与调用

- `control.list()` 列出已登记的动作。`b.list()` 列出会话启用的动作。调用时仍要通过外层规则和底层地址权限检查。
- `configure` 整体替换内存配置，校验失败保留旧配置。未列出的会话默认无权调用。可传顶层 `enabled` 限定整个范围的可用动作，会话只能从中选取。重启后由宿主重新提供配置。
- `discover` 接受可选的 `offset`，沿用应用层的可见范围和分页。只返回身份描述与地址，省略运行状态。
- `send` 接受 `to` 和 `content`。`reply` 接受 `reply_to` 和 `content`，只能回复当前会话真实收到的消息，目标由原信的发件人确定。两者均可传 `request_id`。遇到未确认结果时，调用方可用原编号和原内容补交。
- 新动作通过 `defineAction` 声明，由宿主在 `createInteraction(app, { actions, authorize })` 中装配。`prepare` 只读，`execute` 才产生实际效果。可选的 `authorize` 接收会话、动作及解析后的目标，配置该回调时仅明确返回 `true` 才放行。开始执行前会复核开关，已发出的请求继续按底层回执处理。

## 把动作提供给 Agent

`startApplication({ directory, instances, tools: { actions, grants, authorize, observe } })` 负责装配。命令行启动后台时可用 `HUBDEK_ACTIONS` 传入与上面 `configure` 相同结构的 JSON。未提供授权配置时，已加入通信的会话默认延续发现、发送和回复的能力。传入配置后，未列出的会话和动作均关闭。可用 `app.configureActions(grants)` 整体替换，旧凭证发起的新请求也会重新检查。工具清单是否在原连接里刷新由外部 Agent 决定。

- 直接提供 `discover`、`send`、`reply` 中该会话获准使用的项。加入至少一个扩展动作后，额外提供 `search_tools` 和 `call_tool` 两个固定入口。没有启用的扩展不会出现在搜索结果里。
- 常驻应用提供可选扩展 `presence`，显式授权后通过 `call_tool` 调用。分页与可见范围沿用发现接口，额外报告连接、执行和收件状态，隐藏执行详情及模型清单。默认不开启。只授予 `discover` 时，兼容的 `list_sessions` 也不提供这些状态。
- 扩展用 `defineAction` 声明稳定的 `id`、`name`、`description`、`category`、Zod 的 `input` 和 `output`，以及 `prepare`。输入使用严格对象，输出使用可序列化结构。扩展需由受信的宿主注册，并在会话配置中明确启用。动作获得的参数来自 `input` 校验，输出不符合声明则返回 `invalid_result`，不会自动重做。
- 搜索支持中英文关键词和精确 ID。每次最多返回 10 项，MCP 结果预算为 8000 个 UTF-8 字节。用 `next` 作为下一次的 `offset`。单个定义超限时只提供带 `abbreviated` 标志的摘要，不截断 JSON。整个目录保存在进程内，不会自动写入提示词。
- 执行扩展时传入 `{"name":"动作编号","arguments":{}}`。通用入口按真实动作及目标检查权限，禁止递归调用工具入口。Skill 可以引用动作编号，不参与授权。
- 可选的 `observe` 接收动作名称、会话、已解析的目标、耗时和结果状态。运行日志只保留其原有的字段白名单。正文和完整工具参数不进入观察事件。

## 会话 CLI

受信宿主从 `app.contact(session_id)` 或 `member.mcp` 取得临时凭证，以单个子进程的环境变量 `HUBDEK_MCP_URL` 和 `HUBDEK_MCP_TOKEN` 传入。执行 `node agent/contact.ts help` 获取结构版本和当前工具清单。参数可以直接传 JSON，或传 `-` 从标准输入读取，标准输入上限 16 MiB。以下示例中的地址和编号应替换为实际值。

```sh
node agent/contact.ts discover
node agent/contact.ts send '{"to":"B","content":"你好","request_id":"letter-001"}'
node agent/contact.ts reply '{"reply_to":"收到的消息编号","content":"收到"}'
node agent/contact.ts search_tools '{"query":"查询"}'
node agent/contact.ts call_tool '{"name":"动作编号","arguments":{}}'
node agent/contact.ts batch '{"batch_id":"demo-01","items":[{"action":"send","input":{"to":"B","content":"你好"}},{"action":"send","input":{"to":"C","content":"你好"}}]}'
```

扩展动作也可直接以编号作为 CLI 命令名。CLI 自动通过 `call_tool` 调用它。成功时输出 JSON，工具失败或批次部分失败时输出 JSON 并以非零状态退出。发送返回 `stored` 只表示落盘。

### 断线与批量恢复

- CLI 发信前分配 `request_id`。调用后连接丢失时返回 `unconfirmed` 和原编号。需要跨进程崩溃恢复的单次调用应自己预存编号。原生 MCP 调用者需要在发送前自行指定并保留编号，不能依赖已丢失的回执。
- 一次批次只连接一次，依次执行 `send`、`reply` 或兼容命令 `send_message`，每项再次检查权限。输入的 `batch_id` 对同一发件方必须唯一。每项可指定请求编号，省略时从批次编号及从零开始的绝对位置生成。重复编号在执行前拒绝。
- 默认返回成功数和逐项失败详情。传 `details: true` 可同时获取成功回执。明确拒绝的项目会列入 `failures`，其后项目继续执行。遇到 `gateway_unavailable`、`unavailable` 或 `unconfirmed` 时立即停止，`resume_from` 指向当前失败项的绝对下标，可以为 0。保留原输入，恢复时在原批次根对象中加入 `start`，值为原 `resume_from`，不能删去前面的项目或调整顺序。
- 调用程序负责保存输入和进度。进程崩溃而没有回执时，可按原编号、原内容从头补交。已经写入的消息会复用原记录。批次不跨消息回滚，也不自动重试。

## 边界

配置隔离仅覆盖本入口的操作权限。共用同一地址的不同范围仍共用该地址的收件记录。回复验证保证引用关系与方向正确，同一封真实来信可以多次回复。回复次数、时限和正文语义由后续规则决定。

兼容名称 `list_sessions` 仍检查发现权限。旧命令 `send_message` 根据是否提供 `reply_to` 转为发送或回复。回复目标和真实原信不符时拒绝。管理套接字、宿主内部的成员方法和网关凭证属于受信程序，不提供给受限会话。若外部 Agent 具有与宿主相同的系统权限，需由其运行环境限制对管理目录的直接访问。

在项目根目录运行 `node --test --test-reporter=spec interaction/*.test.ts` 可单独验证。跨进程测试通过本机管理套接字访问独立后台，使用本地 ACP 测试程序，无需模型账号。

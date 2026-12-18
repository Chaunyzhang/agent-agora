# Hubdek 消息核心与 Agent 接入

服务只监听本机 `127.0.0.1`。正式消息只经网关写入，网关在运行期间独占 SQLite 文件。订阅者各自保存阅读进度。同址多条连接各收一份，谁能执行、是否已经执行由外部程序判断。

| 文件 | 负责的事 |
| --- | --- |
| `message-log.ts` | 一张八字段表，追加、查重、按条件读取和确定最后序号 |
| `gateway-router.ts` | 校验操作权限、广播、补收和有限历史查询 |
| `gateway-server.ts` | WebSocket 握手、调用鉴权回调、连接管理和积压保护 |
| `gateway.ts` | 启动入口，读取配置、装配默认权限与可选日志、处理退出信号 |
| `allow-list.ts` | 解析允许列表，按凭证给出身份与操作权限 |
| `observation.ts` | 按连接汇总流式发布，隔离观察回调的异常并限制积压 |
| `runtime-log.ts` | 可拔掉的运行日志插件 |
| `naming.ts` | 品牌、配置前缀、数据目录与 MCP 名称 |

## 名称与数据

应用名称为 `Hubdek`，MCP 服务名为 `hubdek`。项目配置使用 `HUBDEK_*`，产品策略使用 `PRODUCT_*`。地址和令牌必须成对提供。程序不会搜索其他命名空间。

后台及桌面默认共用项目根目录下的 `.hubdek/`。自定义目录请将双方的 `HUBDEK_HOME` 设为同一个绝对路径。运行目录为私有目录，权限为 0700。独立网关的数据库路径由 `HUBDEK_DB` 指定。

迁移前停止写入，完整备份数据库、工作区、收件游标、启动配置和外部会话引用。先在副本中核对数据结构、绝对路径、原生会话与工具授权，再切换数据目录。运行库缺少必要字段时会报 `unsupported_schema`。请离线迁移并复核，不要删除数据库或让空目录代替已有数据。

## 启动和验证

使用 Node.js 24.16 或以上，运行 `npm ci`。用 `npm run typecheck` 和 `npm test` 检查类型并运行磁盘及网络测试。只部署网关和 ACP 时可用 `npm ci --omit=dev --omit=optional`。完整测试与类型检查需要默认安装。缺少 Claude SDK 时，只有启动对应会话才返回 `sdk_missing`。

用环境变量 `HUBDEK_ACCESS` 提供凭证到权限的 JSON 映射。下面两个占位符须替换成不同的私有随机令牌，避免把实际凭证写进仓库。

```json
{
  "<令牌甲>": { "from": "A", "read": ["A"], "write": ["B"] },
  "<令牌乙>": { "from": "B", "read": ["B"], "write": ["A"], "readSent": ["B"] }
}
```

运行 `node gateway.ts`，从标准输出读取连接地址。默认使用空闲端口和工作目录下的 `messages.sqlite3`，可用 `HUBDEK_PORT` 和 `HUBDEK_DB` 指定。握手请求头为 `Authorization: Bearer <令牌>`。缺少有效凭证返回 401，鉴权回调异常返回 503，超过 5 秒返回 504。

连接身份决定发件地址。允许列表中的 `read` 授权指定收件地址的历史与实时内容，`write` 授权向目标发送正式消息和临时内容，`readSent` 单独授权读取指定发件地址的全部已发消息，默认关闭。嵌入时可以通过 `startGateway` 的 `authenticate` 回调分别判断四种通道权限和发件历史权限。

嵌入程序可以直接从 `gateway-server.ts` 导入 `startGateway`，自行提供鉴权函数，无需默认允许列表、启动入口和文件日志插件。

## 消息约定

每帧一个 JSON 文本对象。请求可带非空字符串 `requestId` 来关联响应。输入上限 1 MiB，每条连接最多订阅 128 个地址，输出积压超过 12 MiB 会关闭慢连接，关闭码为 1013。

| 请求示例 | 结果 |
| --- | --- |
| `{"type":"send","id":"m1","to":"B","content":"你好"}` | 返回 `stored` 和正式记录，表示写入已确认。在线订阅者收到 `message` |
| `{"type":"publish","to":"B","data":"正在输入"}` | 仅向选择接收实时内容的在线连接发送 `live`，不落盘、不补收、不逐条确认 |
| `{"type":"read","to":"B","afterSeq":0,"limit":20}` | 返回一页 `history`，不会建立订阅 |
| `{"type":"subscribe","to":"B","afterSeq":0,"sync":true}` | 返回 `subscribed`，按序补收正式消息，发出一次 `synced` 后继续推送 |
| `{"type":"unsubscribe","to":"B"}` | 取消此连接在该地址上的订阅，返回 `unsubscribed` |

正式消息的 `seq` 和 `created_at` 由存储生成。可带 `reply_to` 和 `meta`。元数据可为文本、空值或形如 `{"base64":"AP8="}` 的字节串。相同 ID 重试时，发件人、收件人、内容、回复目标和元数据都一致才返回原记录。冲突返回 `id_conflict`。请求错误以 `type=error` 和 `code` 返回。

**有限读取**。可组合 `to`、`from`、`id` 精确筛选，至少给一个。查询须具备指定收件地址或发件地址的相应读取权限。只按 ID 查到不可见的消息时返回空结果。起点 `afterSeq` 不含，终点 `throughSeq` 包含。每页 1 至 100 条，默认上限 100 条，大消息可能提前分页。响应带 `messages`、匹配的最后序号 `throughSeq`、`nextAfterSeq` 和 `hasMore`。续页时保持筛选条件和返回的终点不变，把 `nextAfterSeq` 传作下一页起点。

**持续订阅**。相同连接重新订阅同一地址时替换原订阅。起点默认 0，非零值须是该地址的消息序号，可加 `afterId` 核对，失配返回 `invalid_cursor`。序号全库递增，单个地址可有空隙。`sync` 默认关闭，开启时 `synced.throughSeq` 标出订阅建立时该地址最后一条正式消息的序号，空地址为 0。标记只表示补收边界，接收程序自行决定何时保存进度。用 `live:true` 同时接收临时内容，用 `live:true, afterSeq:null` 只接收临时内容。临时内容没有正式序号。

## 可选运行日志

设置 `HUBDEK_LOG_DIR` 后启动，插件向该目录追加 JSONL 文件，每个文件约 8 MiB 后换新，旧文件由使用者管理。取消该变量后启动，消息查询和订阅不受影响。嵌入时也可注入自己的 `observe` 回调。

日志插件独立接收只读记录，只写入约定的字段，包括时间、操作、连接编号、状态、错误码以及适用的序号、耗时、数量和短 ID。不要把秘密放进 ID。正文、元数据、临时内容和握手凭证不写入日志。连续实时发布按连接汇总，在下一项其他操作、累计 4096 次或断开时记录。`queued` 表示当次进入连接发送队列的份数，不能证明对方已处理。观察积压或进程中断时可能缺失诊断记录。文件写入失败会在标准错误输出 `runtime_log_unavailable`，正式历史始终以 SQLite 为准。

## 独立的 Agent 接入程序

只启动网关时不会加载适配器或调用模型。读取历史、订阅和收到预览都不会触发执行。由长期运行的 Node.js 程序持有一个 `AgentRuntime`，多次调用复用它。单次命令行进程退出后无法保留连接。

- `runtime.run` 在指定会话里执行一次，向调用方提供事件和结果。生成的正文不会自动发到网关。
- `connectGateway({ url, token })` 打开一条连接。用 `read(地址, 消息ID)` 读取一条消息，`publish(目标地址, 数据)` 发送临时内容，`send({ id, to, content })` 提交正式消息并等待网关回执。三次操作的地址可以各自指定。发件身份由网关按凭证确定。预览返回值只表示是否进入本地发送队列。用完连接后在 `finally` 中调用 `close()`。
- `replyOnce` 组合上述操作，沿用点对点回复规则。它要求凭证对应收件地址，读取指定问题并调用 Agent，向原发件人转发预览。执行完成或确认打断且有正文时，向同一人提交一条正式回复。

| 文件 | 职责 |
| --- | --- |
| `agent/contract.ts` | 单次执行、常驻连接、能力声明、控制请求、输出与审批回调 |
| `agent/runtime.ts` | 按会话管理连接，单个会话的执行与控制互斥，不同会话可以并发 |
| `agent/session-store.ts` | 用独立的磁盘 SQLite 文件保存会话绑定、输入摘要和执行状态 |
| `agent/adapters/acp.ts` | 用标准输入输出启动指定的 ACP 程序，协商恢复能力，处理材料引用、单次工具审批和取消 |
| `agent/adapters/claude-sdk.ts` | 调用官方 SDK，按外部会话 ID 续聊，合并流式预览和最终正文。默认关闭内置工具，不接受附件 |
| `agent/adapters/child.ts` | 只回收适配器创建的进程。POSIX 使用独立进程组，Windows 仅回收直接子进程 |
| `agent/adapters/environment.ts` | 子进程只继承基本运行环境和调用方明确提供的专用变量 |
| `agent/gateway-client.ts` | 提供独立的网关读写操作，以及可选的点对点回复组合 |

### 启动配置、进程与会话

| 名称 | 标识与职责 |
|---|---|
| Agent 品牌与接入方式 | `agent` 标明品牌，`adapter` 选择接入协议或 SDK。 |
| Agent 启动配置 | `instance_id` 是 Hubdek 查找一组接入参数的编号。多个会话可共用一组配置。 |
| 系统进程 | 由操作系统分配 PID。会话可以跨进程重启恢复，多个 Codex 会话也可能共用一个进程。 |
| 内部会话 | `session_id` 由 Hubdek 管理，关联启动配置编号、品牌、接入方式和登记时的实际工作目录 `cwd`。 |
| 外部会话引用 | 适配器登记 `external_ref`，用于向外部 Agent 请求恢复。实际能否恢复取决于外部程序。 |
| 一次执行 | `run_id` 标识一次模型调用或控制操作。同一会话可先后执行多次。 |

`runtime.open` 重新登记同一会话时，绑定字段不一致会报 `session_conflict`。`describe` 找不到配置时返回 `instance_missing`。运行管理按已登记的 `instance_id` 选取适配器，此时找不到该启动配置，或品牌、接入方式与登记不符，会返回 `instance_mismatch`。同编号背后的账号或启动命令变化无法靠这些字段识别。换启动配置、账号或工作目录时，调用方应新建会话。外部程序可能自行保留历史。

### 连接与控制

- `runtime.open` 登记绑定。`runtime.status(session_id)` 只读查询，返回连接状态、执行状态、恢复能力及已发现的操作。读取状态不启动程序。
- `await runtime.start(session_id)` 可预先连接，也可让 `run` 按需连接。ACP 按会话区分连接，符合共享条件的 Codex 会话可以复用同一个 ACP 进程。Claude SDK 为每个已连接会话保留一个流式输入的 Query。只实现 `execute` 的适配器仍按次执行。
- 空闲时等待输入，不轮询。已确认取消只结束该轮。空闲连接断开后，下次执行用原生会话号恢复，无法恢复时明确失败。失联时已经提交但结局不明的工作不自动重发。
- `await runtime.release(session_id)` 释放指定连接，保留绑定与执行记录。运行中的会话先取消并等待结果。退出宿主前用 `await runtime.close()` 等待所有连接回收并释放运行库。
- 控制操作需要显式配置 `allowControl(session, request)` 并同步返回 `true`。默认拒绝。先查看 `status` 的 `actions`，再针对已连接、空闲的会话调用 `await runtime.control({session_id, run_id, action: "model", value})`。值从该操作的 `values` 中选取，作用于后续执行。重连后以外部程序报告的模型为准。
- 手动压缩使用 `action: "compact"`，不传 `value`。只在外部程序公布该命令时提供，需有原生压缩完成事件。仅收到普通结束回执时结果为 `unknown`。压缩不会改写消息历史。
- [ACP](https://agentclientprotocol.com/protocol/v1/slash-commands) 通过普通消息传递斜杠命令。聊天输入以 `/compact`、`/help 参数` 等命令形式开头时，ACP 适配器返回 `command_as_text`。可以改为“请解释 /help 的含义”。
- [Claude SDK](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusermessage) 在 Claude Code 报告版本为 2.1.248 或更高时，对斜杠开头的聊天逐条设置 `client_composed`。例如发出 `/compact` 时模型收到原文。这类消息也会跳过 `@路径` 展开和回合开始时的自动上下文附加。其他消息不受影响。版本过旧或无法确认时，适配器保留对命令形式输入的拦截。
- 控制请求与执行共用编号和忙碌检查。相同编号不能更换操作或参数，控制响应不会作为聊天正文发出。未声明的操作或取值返回 `unsupported`。运行期间的控制请求返回 `session_busy`，等待策略交给调用方。
- 可选运行日志通过构造参数 `observe: plugin.observe` 挂载，使用 `runtimeLog(directory)` 创建插件。先关闭运行层，再等待 `plugin.close()`。日志仅记录连接、断开、执行与控制状态、短编号和错误码。不要在编号中包含凭据。携带正文的 `hooks.onEvent` 只交给有权读取内容的调用方。

### 调用示例

在项目根目录使用 Node.js 的 ES 模块环境。准备好网关地址 `HUBDEK_URL`、发件身份为 B 的令牌 `HUBDEK_TOKEN`、受信任的工作目录 `AGENT_CWD` 和已发给 B 的消息 ID `MESSAGE_ID`。调用真实 Agent 需要相应的安装、授权与可用额度。示例的执行编号由调用方提供，每一次独立执行都应使用唯一值。

```js
import { AgentRuntime } from "./agent/runtime.ts";
import { acp } from "./agent/adapters/acp.ts";
import { claudeSdk } from "./agent/adapters/claude-sdk.ts";
import { replyOnce } from "./agent/gateway-client.ts";

const instances = new Map([
  ["local-1", acp({ agent: "opencode", command: "opencode", args: ["acp"] })],
  ["local-2", claudeSdk()],
]);
const runtime = new AgentRuntime("agent-runs.sqlite3", instances);
try {
  runtime.open("conversation-b", "local-1", process.env.AGENT_CWD);
  const { result, delivery } = await replyOnce(runtime, {
    url: process.env.HUBDEK_URL, token: process.env.HUBDEK_TOKEN, address: "B",
    message_id: process.env.MESSAGE_ID, session_id: "conversation-b", run_id: process.env.RUN_ID,
  });
  console.log(result.status, delivery);
} finally {
  await runtime.close();
}
```

- `runtime.describe(instance_id)` 给出适配器支持的能力，ACP 的恢复还要看对方协商结果。可直接调用 `runtime.run`，或给 `replyOnce` 传入第三个参数 `{ onEvent, approve }`。只有 ACP 主动请求授权且回调明确同意才返回单次允许。外部程序自身已有的工具权限仍由它的配置控制。请只使用受信任的接入配置，不要将网关凭证传给适配器。
- `sessions` 保存绑定，`runs` 保存执行编号、输入摘要、时间、状态与错误码。运行库由一个运行程序独占，不写入问题、回复、流式片段或凭证。相同编号和输入返回 `duplicate` 与已有状态，编号冲突报 `run_conflict`。摘要包含来源消息编号和材料引用。网关连接程序只读取原消息正文，不解释 `meta`。
- `runtime.cancel(run_id)` 返回是否发起了停止请求。收到停止回执才将已生成的部分作为 `cancelled` 正文提交。结果不确定时记为 `unknown`，包括失联、等待到期和运行中退出后重启。通过 `runtime.inspect(run_id)` 核查。`released_at` 为空时会话仍被占用，已确认停止后允许新执行。旧 `run_id` 始终只返回原回执。关闭前须等待执行结束。
- 执行结果与写入回执分开。只有 `delivery === "stored"` 表示网关已确认，`none` 表示没有提交，`rejected` 表示明确拒绝，`unconfirmed` 表示结果未确认。调用方可保留返回的 `reply`，用 `storeReply({ url, token }, reply)` 按原 ID 补交。网关逐帧上限仍为 1 MiB，积压时预览可丢弃。运行库与网关之间没有跨库事务，进程若在生成正文和写入确认之间崩溃，未持久化的正文无法从运行库恢复。

`npm test` 使用磁盘库、独立进程、回环网关、ACP 协议测试对端和官方 Claude SDK。安装了 `opencode` 的机器还可以运行 `npm run test:opencode`，用真实 OpenCode 进程执行相同的网关用例。两种集成测试都由本机 HTTP 服务返回可控的模型片段，使用临时目录与测试凭证，不验证线上模型的访问权限。测试追踪真实子进程，检查连续十轮复用、两个会话的上下文和实际请求模型、压缩能力、取消后续聊及进程退出后的恢复。

## 交互规则的归属

排队、话权与自动唤醒规则留给外层。交互控制程序自行保存消费进度，按消息 ID 去重，按外部规则决定谁能发言、谁能打断和谁先执行。消息序号始终保留写入顺序。同一地址可以有多个订阅者，每次执行只交给一个受控的适配器。

- 普通请求进入等待队列。唤醒和打断请求可在执行中处理。启动下一次自动回复前检查轮次上限，触顶时暂停自动接力，仍允许接收消息。流式片段不触发新回合。
- 每次执行有独立标识。运行程序按标识汇集片段，调用方决定是否发布预览。打断获准时先封住这次输出，再请求外部 Agent 停止，迟到的片段不能进入下一次执行。停止失败或超时要如实报告，不能宣告已停或直接交接。
- 是否发送正文、由谁接话和如何处理被截断的回答由外层决定。

## 会话之间的通信

应用后台按会话提供 `discover`、`send` 和 `reply`。可通过 `HUBDEK_ACTIONS` 单独配置动作权限，例如 `{"sessions":[{"session_id":"A","enabled":["discover","send","reply"]},{"session_id":"B","enabled":["discover","reply"]}]}`。有扩展动作时会提供按需搜索和调用。详见[动作授权、CLI 批量调用与恢复](interaction/README.md)。

嵌入宿主调用 `app.configureActions(grants)` 后，MCP 服务端立即按新授权检查后续请求。Claude SDK 在连接时读取工具名清单。若新授权增加了工具入口（例如首次出现 `search_tools` 和 `call_tool`），请等对应会话空闲后调用 `stop` 和 `start` 重新连接。撤权无需等待重连。

通信由外层程序按需挂载。只运行 `npm start` 仍然只会启动网关。应用接线与真实测试见 `application/tools.live.ts`。下文介绍独立使用通信模块的方式，见 `agent/roundtrip.ts`。

1. 用 `await startCommunication(gateway.url)` 创建一个本机通信服务 `chat`。给 ACP 的可选 `mcpServers` 传 `chat.acpServers`，给 Claude SDK 传 `chat.claudeServers` 和 `allowedTools: chat.claudeToolsFor`。这两个函数按会话提供原生配置，也可以自行组合其他 MCP 服务。配置在新建和重新连接时读取，常驻连接变更配置需要空闲时先 `release`。可通过第三个参数 `{ actions, grants }` 提供扩展动作及授权。ACP 需要对方声明 HTTP MCP 能力，工具审批仍由调用方逐次授权。
2. 先用 `runtime.open` 登记会话，再在连接前用 `chat.join(runtime, session_id, { token, title, targets })` 加入。会话直连仍以内部会话 ID 为地址。网关凭证须对应此地址并允许读取自身。可选的标题用于区分同品牌会话，`targets` 限制发送范围，省略 `discover` 时沿用它限制发现范围。默认面向本服务内其他已加入的地址。网关仍按自己的权限检查每次写入。
3. 每个会话获得独立的临时 MCP 凭证，只在本机使用。只向受信的本机调用者提供返回对象的 `mcp.url` 和 `mcp.token`。网关令牌留在宿主。执行 `await member.leave()` 使本次加入的 MCP 凭证失效。退出时依次关闭通信服务、运行管理和网关。

| 操作 | 约定 |
| --- | --- |
| `discover` | 只返回可见地址、品牌和标题。独立地址在 `addresses` 中。每页最多 50 条，用 `next` 作为下一页 `offset`。宿主的 `member.list()` 还含运行状态。会话查询状态需要单独授予 `presence`。 |
| `send` | 提交 `to`、`content` 及可选的 `request_id`。只按目标地址投递。`stored` 表示网关已落盘。结果为 `unconfirmed` 时沿用原请求号和内容核对，同号异文会报冲突。 |
| `reply` | 提交 `reply_to`、`content` 及可选的 `request_id`。由收到的原信确定目标，不能另填收件人。 |
| `await member.listen({ cursorFile, onMessage })` | 订阅正式消息。回调按序收到 `(letter, run)`，`letter.replay` 标记建立订阅前的历史。流式片段不会进入回调。只有外层显式调用 `await run(hooks)` 才交给对应会话，输入为包含消息编号、发件人、正文和回复关系的 JSON。普通模型输出不会自动发回，模型可以显式调用发送工具。 |

每个收件程序为每个地址单独指定游标文件。回调正常返回即确认消费，先检查执行状态，处理未完成时抛错，接收器会停在上一个成功位置。未提供文件时只保留内存进度，新订阅从头补收。同条消息交给同一运行库时使用固定执行号，重复调用返回先前状态。保留 `listen` 的返回值，用 `await inbox.done` 获取停止原因，断线后由宿主用同一文件重新订阅。用 `await inbox.close()` 主动停止。外层自行决定对历史消息、忙碌或不确定执行如何处理。

命令行使用同一组 MCP 工具。将本会话的临时地址及令牌分别放入 `HUBDEK_MCP_URL`、`HUBDEK_MCP_TOKEN`，输出为 JSON，失败退出码为 1。

```sh
node agent/contact.ts discover
node agent/contact.ts send '{"to":"B","content":"你好","request_id":"greeting-1"}'
```

`npm test` 使用本机模型测试服务。另行运行 `npm run test:live` 会实际调用模型，可能产生费用。需要已授权的 Claude Code 和 Codex，以及可执行的 `@agentclientprotocol/codex-acp`。可用 `CODEX_ACP` 指定桥接程序路径，`CODEX_PATH` 指定 Codex CLI。测试使用临时空目录、随机地址与校验码，要求双方通过工具发送，校验回复关系后重开网关回读。缺授权或未收到正式消息都会报错。使用系统代理时给适配器的子进程环境设置 `NO_PROXY` 和 `no_proxy`，让 `127.0.0.1,localhost` 直连。

## 常驻应用与会话管理

`npm start` 保留独立网关入口。`npm run app` 启动一个常驻的 Node.js 进程，其中包含网关、通信服务和 Agent 运行管理。另开终端运行管理命令，命令退出不影响会话。向后台发送 SIGTERM 或按 Ctrl+C 关闭，后台结束观察流，等待已有请求并释放连接和数据库。状态查询和历史补收都不会触发模型。

### 启动与连接

管理接口通过本机 Unix Socket 工作，使用 HTTP 请求和持续的事件流。默认数据目录为项目下的 `.hubdek/`。可用 `HUBDEK_HOME` 指定同一个私有目录，要求属于当前用户、仅本人可访问。套接字路径上限为 103 个 UTF-8 字节。数据目录太长时，在后台和管理 CLI 同时设置 `HUBDEK_SOCKET` 为较短的绝对路径，父目录须已存在且仅本人可访问。嵌入服务可传 `socketPath`。使用 `node application/api.ts --help` 可离线查看参数。每个数据目录只运行一个后台。能访问该套接字的程序可控制所有会话，请仅交给受信的本机程序使用。

为每个后台分配独立的套接字路径。重启时，只有当前用户的套接字明确拒绝连接（`ECONNREFUSED`）、后台已取得应用库独占锁、复查仍为同一文件时，才会清理残留的套接字。活跃监听、探测超时、普通文件和符号链接均按路径冲突处理。

`HUBDEK_INSTANCES` 是 [Agent 启动配置](#启动配置进程与会话)的集合，键为 `instance_id`。不配置时可启动空后台。下面的示例要求本机已安装并登录要使用的 Agent，`codex-acp` 可从 PATH 执行，也可将 `command` 设为绝对路径。

```sh
export HUBDEK_INSTANCES='{"local":{"adapter":"acp","agent":"codex","command":"codex-acp","args":[],"env":{"INITIAL_AGENT_MODE":"read-only"}},"claude":{"adapter":"claude-sdk"}}'
npm run app
```

在相同项目目录的另一个终端执行下列命令。示例使用两个不同的内部会话编号。工作目录相对于后台进程解析，也可以传入绝对路径。

```sh
npm run --silent app -- open '{"session_id":"A","instance_id":"local","cwd":"."}'
npm run --silent app -- open '{"session_id":"B","instance_id":"local","cwd":"."}'
npm run --silent app -- configure '{"session_id":"A","settings":{"title":"Desk A","auto_start":true,"join_communication":true}}'
npm run --silent app -- configure '{"session_id":"B","settings":{"title":"Desk B","join_communication":true}}'
npm run --silent app -- start '{"session_id":"A"}'
npm run --silent app -- discover '{"session_id":"A"}'
npm run --silent app -- send '{"session_id":"A","message":{"to":"B","content":"hello","request_id":"example-1"}}'
npm run --silent app -- start '{"session_id":"B"}'
npm run --silent app -- list
npm run --silent app -- stop '{"session_id":"B"}'
```

- `open` 登记固定的会话绑定，`list` 列出运行库中全部会话，`status` 接受 `session_id`。只有加入通信的会话出现在其他成员的 `discover` 里。使用 `configure` 修改部分设置，传 `title: null` 恢复无标题。已加入的会话将标题提供给通信发现。
- 受信管理端可用 `status '{"session_id":"A","include_cwd":true}'` 或 `app.status("A", { includeCwd: true })` 查看登记时的工作目录。查询不会启动会话。默认状态、会话列表和事件快照都省略该路径。
- `auto_start` 只控制后台启动时的行为。手动启动后保持运行，手动停止保留设置及通信成员资格。关闭 `join_communication` 会退出通信。切换加入状态需要重新加载 MCP 工具，空闲且可恢复时后台自动重连，忙碌或不支持恢复时会明确报错。改标题不需要重连。
- `watch` 推送初始快照和逐行 JSON 事件。`changed` 的 `reason` 区分 `opened`、`settings`、`connection`、`disconnected`、`inbox_closed`、`execution_started`、`execution_finished` 和 `recovered`。状态由 `status` 查询，执行开始和结束分开通知，重复提交和未变更的设置不重复推送。`received` 含消息 ID、序号和补收标记。使用 `read` 并传入 `session_id` 与 `message_id` 查询收件正文。离线成员的正式消息保存在网关，启动时先补收再实时订阅。应用的游标只记录收件进度，查询、补收和流式片段均不授权执行。
- `run` 对已启动的会话显式发起一次模型调用，参数为 `session_id`、唯一的 `run_id` 和 `input`。ACP 请求审批时，`allow_communication: true` 仅放行本次调用中该会话的通信工具入口。Claude SDK 在加入通信时按会话挂载工具。两条路径都要通过实际动作和目标检查。ACP 的本机工具由外部 Agent 及其权限配置管理。
- Claude SDK 内置工具默认关闭。启动配置可以在 `native_tools` 列出 `Read`、`Glob`、`Grep`、`Write`、`Edit`、`Bash` 的子集。管理 CLI 还要为每次 `run` 设置 `allow_native_tools`，例如 `["Read"]`。仅两边都列出的名字可用，通信授权不授予文件和命令权限。嵌入时用 `app.run` 的 `approve` 根据当前会话、执行编号、工具和具体参数逐次审批。宿主未批准、审批异常或请求被取消都拒绝执行。自建适配器使用 `nativeTools`。SDK 的 MCP 预授权与此分开。
- 工具名授权没有限定目录、文件和命令内容。特别是 `Bash` 能执行本机命令，仅可在受信环境显式开启。需要限制文件或命令范围时，配合系统隔离与按参数审批。
- 管理 CLI 的 `describe` 接受 `instance_id`，返回该启动配置对应的适配器声明的能力。`status` 接受 `session_id`，返回当前连接协商的 `resume` 与 `actions`。列表不包含模型选项。控制默认关闭。在受信后台设置 `HUBDEK_ALLOW_CONTROL=1` 或嵌入时提供 `allowControl`。示例为 `node application/api.ts control '{"session_id":"A","run_id":"change-1","control":"model","value":"模型选项"}'`。从会话的可用值中选取模型。原生压缩用 `"control":"compact"` 并省略 `value`。命令体的 `action` 留给管理接口路由。两种操作均登记执行编号、遵守会话互斥，且只在收到完成回执时退出 0。
- 设置 `HUBDEK_RUN_TIMEOUT_MS` 或 `startApplication({…, runTimeoutMs})` 调整普通执行时限，单次 `run` 传 `timeout_ms` 覆盖。取值为 1 到 2147483647 之间的整数毫秒，不影响预热握手。`npm run app` 和 `npm run product` 均在未设置时默认使用 120000 毫秒。显式传入空串或超出范围的值会以 `invalid_timeout` 拒绝启动。使用默认值时请移除该环境变量。管理端可传本次输入的 `attachments` 数组，每项为 `{name, uri}`。原生接入不支持时返回 `unsupported_attachments`。不会在消息之间转移附件。
- `stream: true` 配合 `include_activity: true` 可在预览中接收 `tool`、`permission`、`usage` 事件。活动出现前先送出缓存文本，最终正文保持原样。事件不带工具参数，供调用方决定展示方式。
- 受信的管理程序可用 `cancel` 同时指定 `session_id` 和原调用的 `run_id`。`requested: true` 仅表示已请求中止，仍需等待原 `run` 的回执并确认会话已解除占用。`stop` 仍用于关闭空闲会话。Agent 的 MCP 工具没有取消权限。
- `status` 的 `last_run` 记录最近一次执行。连接空闲与执行成功是两回事。管理 CLI 的 `run` 仅在本次或原回执的状态为 `completed` 时退出 0，流式和普通请求一致。启动失败时观察事件 `agent.connect_failed` 会记录原因码，例如 `command_not_found`、`permission_denied`、`process_exited`、`protocol_mismatch`。其中 `permission_denied` 指操作系统拒绝访问（`EACCES` 或 `EPERM`）。应用授权拒绝使用 `forbidden`。日志不含命令参数或原始错误。
- 宿主异常退出，且无法自动核实旧执行停止时，保留占用。只有管理者已从外部确认旧执行停止，才可在启动后台时显式开启 `HUBDEK_ALLOW_RECOVERY=1` 并调用 `confirm_stopped`，传原 `session_id`、原 `run_id`、`verified_stopped: true` 和 `evidence`（核实记录编号，只用字母数字开头及字母数字、点、横线、下划线、冒号，至多 128 字符）。不要填入密钥。该开关信任私有套接字的操作者，不自动证明远端任务已停。嵌入宿主可提供 `verifyStop` 严格校验。成功只写入 `release_ref` 和 `released_at`，结果保留 `unknown`。无法核实时请保持占用。
- 人工确认成功写入运行库后，运行时发出一次 `agent.recovery_confirmed` 观察事件。启用 `HUBDEK_LOG_DIR` 可在运行日志中查看该事件，原执行状态仍为 `unknown`。核实依据只存入运行库。拒绝或重复确认不会产生成功事件。
- 使用同一数据目录和启动配置重启。启动配置、临时凭证及连接状态均不写入设置表。单个会话恢复失败时检查该行的 `error`，其余会话仍可使用。排除订阅故障后可显式再次 `start`。如需记录运行事件可设置 `HUBDEK_LOG_DIR`。

### 独立读者、独立地址与通信范围

可通过 `startApplication` 的 `communication` 参数或后台启动时的 `HUBDEK_COMMUNICATION` JSON 传入配置。省略配置时保留原有会话互通行为。配置由宿主提供，切换配置需重启后台，不写入数据库。下面的令牌是占位符，实际使用时应分别生成私有随机值并由宿主注入。

```json
{
  "clients": [
    { "token": "<只读令牌>", "read": ["B"] },
    { "token": "<独立地址令牌>", "address": "X" }
  ],
  "rules": [
    { "from": "A", "discover": ["B", "X"], "send": ["X"] },
    { "from": "X", "discover": [], "send": ["B"] }
  ]
}
```

- `clients` 中每项只选一种。指定 `read` 的程序可读取和订阅所列收件地址，包括历史和实时内容，不能发送。明确授权在本次后台运行期间生效，独立于 B 的启停和成员资格。指定 `address` 的程序拥有独立收发地址，无需建 Agent 会话。地址不能和已有会话重名。
- 仅独立地址可配置 `readOwnSent: true`，默认关闭。开启后，X 可向网关发送 `{"type":"read","from":"X"}` 查询该地址的全部已发历史，包括开启前的记录。收件仍按 `to` 查询。此授权不增加发送或订阅权限。请勿把同一地址分配给不同所有者。
- `rules` 省略时已加入的成员默认互通。提供后，未列出的发件方无发现和发送权限。`discover` 控制会话能列出哪些地址，`send` 独立控制可发往哪些地址。示例中 A 看得见 B，但只能发给 X。X 用网关收发，能发给已加入的 B。读取历史不会触发执行。
- 由宿主用 `npm run --silent app -- gateway` 或 `app.gateway()` 获取本机网关 URL，只把 URL 和对应的单独凭证交给读者。不要交出管理套接字或其他凭证。后台重启后重新获取 URL。沿用网关的 `read`、`subscribe` 和 `afterSeq`，每个程序为每个收件地址保存独立进度。使用 `agent/inbox.ts` 的 `subscribe` 时给每个读者指定各自的游标文件。

### 数据和验证

`application.sqlite3` 只保存有自定义设置的 `session_settings(session_id, title, auto_start, join_communication)`。会话绑定与运行记录归 `runtime.sqlite3`，消息归 `messages.sqlite3`，每个收件地址独立保存游标。应用通过运行管理的只读 `listSessions()` 获取会话。应用不会扫描或搬运其他目录里的数据库。

`node --test --test-reporter=spec application/tools.live.ts` 会调用真实的 Codex 和 Claude，检查搜索、回复及 Claude SDK 上下文计数，需要登录，可能产生费用。

`npm test` 包含独立后台进程的回归测试。显式执行 `npm run test:application:live` 会通过已登录的 Codex 调用在线模型，创建三个原生会话、验证互发和跨进程恢复。可设置 `CODEX_ACP` 和 `CODEX_PATH` 指定桥接程序与 Codex 可执行文件。测试清理临时应用数据，原生会话历史由 Codex 自行维护。显式执行 `node --test --test-reporter=spec application/controls.live.ts` 会调用在线 Codex 和 Claude，验证活动、控制、指定临时文件的审批、执行去重和恢复。

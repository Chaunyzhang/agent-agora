# Hubdek 桌面产品接口

## 连接和权限

项目根目录用 `npm run product` 启动常驻后台。收到 `{"status":"ready"}` 后可连接。关闭窗口不停止后台。发送 SIGTERM 或 SIGINT 时，服务等已受理的执行结束后退出。

- 产品进程直接托管 Application，每个数据目录只运行一个宿主。原来的 `npm run app` 与产品后台不能同时占用同一目录。产品模式对外提供 `product.sock`。既有会话从同一数据目录加载。
- `HUBDEK_HOME` 指向私有数据目录，兼容原 `AGORA_HOME`。默认使用启动目录下的 `.hubdek`，已有 `.agora` 时原地复用。两者并存时必须指定路径。客户端和后台使用同一个绝对路径。目录归当前系统用户所有，权限为 0700，`product.sock` 的完整路径限 103 字节。信任同一系统账户下可访问该目录的本机程序。
- 参阅[升级说明](../README.md#从-agent-agora-升级到-hubdek)。原目录的 MCP 名称依旧是 `agora`，新目录为 `hubdek`。工具授权和重复执行校验按目录选定的名称处理。
- 实例、权限与超时继续读取 `HUBDEK_INSTANCES`、`HUBDEK_COMMUNICATION`、`HUBDEK_ACTIONS`、`HUBDEK_RUN_TIMEOUT_MS`。已有会话要保留原来的实例配置。未配置实例时没有可新建的品牌。
- 一个目录对应一个用户。首次运行自动生成稳定地址，也可在首次启动前用 `PRODUCT_ADDRESS` 指定。不要在 `HUBDEK_COMMUNICATION.clients` 重复登记它。后台为用户地址开通已发历史。显式通信规则需允许用户与会话双向发送。
- `PRODUCT_SESSIONS` 控制可见、可管理的会话。省略时显示目录内全部受管理会话。指定清单后禁止新建。
- `HUBDEK_ACTIONS` 控制 Agent 自主使用的通信工具。`PRODUCT_REPLY_SESSIONS` 单独指定允许后台代答私聊的会话。代答只会回给当前用户，必须匹配已核验的原消息，仍受会话可见范围与双向通信规则约束。代答清单不会给 Agent 增加工具。
- 为兼容既有授权，省略 `PRODUCT_REPLY_SESSIONS` 时沿用原行为。若配置了 `HUBDEK_ACTIONS`，代答沿用其 `reply` 范围，否则默认允许双向可通信的可见会话代答。
- 两份 `PRODUCT_*SESSIONS` 清单均须为会话 ID 字符串构成的 JSON 数组。`[]` 表示该范围内不允许任何会话，`null`、空字符串或其他无效值会拒绝启动。
- 例如，将 `HUBDEK_ACTIONS` 设为 `{"sessions":[]}`，同时将 `PRODUCT_REPLY_SESSIONS` 设为 `["S01"]`，即可允许后台提交 S01 的私聊回答，同时禁用 Agent 自主通信工具。
- Electron 主进程从 `product/client.mjs` 导入 `productClient`，传入数据目录的绝对路径。客户端只依赖 Node 内置模块。通过 preload 逐项开放界面操作。不要让渲染进程选择路径、透传任意命令或持有网关凭证。

`call(command)` 对应私有 Unix 套接字的 `POST /`，成功返回 JSON，异常的 `error.message` 为错误码。`events({after, signal})` 是异步迭代器，对应 `GET /events?after=…` 的逐行 JSON。用 AbortSignal 主动断开，重连由客户端负责。

## 操作

`target` 只传 `{contact_id}` 或 `{conversation_id}` 其中一种。所有编号都当作不透明字符串。通信地址由后台解析。

| action | 同一命令内的其他字段 | 返回 |
|---|---|---|
| `contacts` | 无 | `{contacts, profiles}`，每个 profile 含 `instance_id, agent` |
| `history` | `target`，可选 `cursor, limit` | `{contact_id, conversation_id, messages, next_cursor}` |
| `recent` | 可选 `cursor, limit` | `{conversations, next_cursor}`，每项含 `contact_id, conversation_id, last`，last 为正式消息 |
| `join`、`start`、`stop` | `session_id` | 操作后的联系人 |
| `send` | `target, request_id, content` | 发送回执，后台继续执行 |
| `exchange` | `from, to, request_id, content` | 仅限明确启用的一对会话，等待两封信和收件确认 |
| `turn` | `request_id` | 当前回执 |
| `create` | `request_id, instance_id, title` | 新联系人。后台分配工作目录，默认未启动、未加入通信 |
| `star` | `contact_id, starred` | 更新后的联系人，starred 传布尔值 |

- 联系人包含 `contact_id, conversation_id, session_id, name, agent, starred, connected, joined, receiving, state, error, can_start, can_stop, can_join, can_send, blocked`。`state` 可取 `offline, idle, busy, running, unknown`。按钮以 `can_*` 和 `blocked` 为准。
- 正式消息包含 `id, seq, created_at, mine, content, reply_to, contact_id, conversation_id`。由本产品发起的原消息还可带 `turn`。时间为 UTC，`seq` 按网关写入递增，用户可见的序号允许跳号。
- 回执包含 `request_id, contact_id, conversation_id, message_id, seq, created_at, stored, status, error, reply_id`。存储未确认时序号和时间为空。`stored` 仅说明用户原消息已落盘。最终回复的 `reply_to` 指向 `message_id`。
- 最近对话按最新正式消息倒序。历史从最新一页开始，每页内部按时间正序。`limit` 默认 25，范围 1 至 50。`next_cursor` 为空表示到头，其他值原样传回同一查询的 `cursor`。翻页固定上界。

## 打开 Codex 01

1. 先建立订阅，读取联系人与最近对话。选择 Codex 01，按联系人 ID 查询历史。没有消息时返回空数组和稳定对话编号。
2. 未加入通信时让用户明确选择 `join`，再按需 `start`。已启动时加入通信可能重连。`start` 单独调用不会自动加入。
3. `can_send` 为真时提交 `send`。提交前生成稳定的 `request_id`，例如 UUID。重试须保持收件目标、正文、请求号一致。只有正式消息落盘后才把对话加入最近列表。
4. 按对话编号分流，按消息 `id` 合并回执与推送。先收到哪一个都可以。按 `message_id` 匹配预览和执行状态，按 `reply_to` 关联最终回复。切换或关闭窗口只断开相应订阅，不调用 `stop`。

## 用户发起的一问一答

只从受信的产品客户端发起。先从 `contacts` 取出 Claude 01、Codex 01 的真实 `session_id`，下例分别用 A、B 表示。沿用同一个数据目录与实例配置，在产品进程启动环境中设置以下值。

```sh
export PRODUCT_EXCHANGE_PAIR='["A","B"]'
export HUBDEK_ACTIONS='{"sessions":[{"session_id":"A","enabled":["send"]},{"session_id":"B","enabled":["reply"]}]}'
```

示例仅授予两项工具。若有 `HUBDEK_COMMUNICATION.rules`，还须允许 A 发给 B、B 发给 A。用户私聊的代答授权独立，若要保留请显式配置原有 `PRODUCT_REPLY_SESSIONS` 及其双向路径。配对配置会限制这两个会话的自主动作，只在指定步骤放行相应工具一次。未配置配对时不改变已有行为。

两个会话须可见、已加入通信、在线、空闲且正在收件。产品客户端在项目根目录调用以下操作，使用与后台一致的绝对路径。每次新委派由用户确定一个新的请求号。

```js
import { productClient } from "./product/client.mjs";
const client = productClient(process.env.HUBDEK_HOME);
const result = await client.call({
  action: "exchange", from: "A", to: "B", request_id: "question-01", content: "23 加 19 是多少？"
});
console.log(result);
```

发起方用 `send` 原样发送问题，收到新信后才执行接收方的 `reply`，最后由发起方读回信并复述回信编号。返回 `question` 和 `reply`，均含经收件通知及原信核对的 `id, seq, from, to, reply_to, content`。`reply.reply_to` 等于 `question.id`。只有复述的编号匹配才返回 `confirmed: true`。确认不发第三封信。两封信均不进入用户的最近对话、历史或消息推送。

并发占用返回 `session_busy`。已执行的请求号重提交返回 `exchange_duplicate`，更改内容返回 `run_conflict`。没有实际调用工具或缺少投递证明时停止，可能出现 `send_not_invoked`、`reply_not_invoked` 或 `delivery_unconfirmed`。已完成的动作不会回滚。断线、补收或重启均不自动重新执行，请勿改号自动重试。

## 订阅与断线

| type | 处理 |
|---|---|
| `reset` | 首次连接、后台重启或游标过期。保留后续事件，重读联系人、最近对话、打开的历史和未确认回执，再合并后续事件 |
| `ready` | 已完成补收并进入实时流 |
| `contact` | `contact` 为完整联系人 |
| `message` | `message` 为正式消息，按编号去重 |
| `turn` | `turn` 为执行进度或结果 |
| `preview` | `contact_id, conversation_id, message_id, mode, text`。按 `append` 追加或 `replace` 替换。断线丢弃不完整预览，最终以正式回复为准 |

除预览外事件均有 `cursor`，重连时将已处理的最后一个游标原样作为 `after`。它与历史分页和底层收件进度相互独立。内存最多保留 512 个事件且不超过 2 MiB。补收和查看历史均不触发执行。

## 回执与错误

- 正常进度为 `sending → stored → running → reply_pending → replied`。网关确认与收件索引对应到同一条回复后才算 `replied`。用户连接断开时，补收会自动更新回执。发件确认丢失时后台用相同编号补交一次。若仍未获确认，保留待提交正文，重启或重交原请求均不会重新执行模型。
- `unconfirmed` 表示原消息存储结果待核实。用 `turn` 查询，必要时使用原请求号重交。`failed` 表示已知失败，`unknown` 表示结果未确认，不自动重跑。模型执行完成与后台暂存回答之间崩溃时可能报告 `reply_missing`。
- `not_joined` 需要加入通信，`offline` 需要启动，`not_receiving` 可重新启动收件。`session_busy` 等待当前操作结束，`session_uncertain` 等待核实旧执行是否停止，`resume_unavailable` 表示不支持当前重连接续。
- `forbidden`、`not_found`、`invalid_request`、`id_conflict` 分别表示无权限、对象不可用、参数错误、同号内容冲突。不要通过自动换请求号绕开冲突。
- `frame_too_large` 表示超过传输上限，命令和网关单帧上限各为 1 MiB，包含编码开销。`history_mismatch` 时停止展示可疑记录，检查数据目录。

## 验证

`npm test` 覆盖真实磁盘、独立后台进程、并发发送、断线恢复和权限边界。`npm run typecheck` 包含后台与客户端。`npm run test:product:live` 会禁用 Agent 自主通信工具，只授权本次测试会话由后台代答，并用已登录的 Codex 与 Claude 发出真实模型请求，可用 `CODEX_ACP`、`CODEX_PATH` 指定本机桥接器及 Codex 路径。临时项目目录会清理，外部 Agent 的原生历史由各自客户端维护。

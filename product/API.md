# Hubdek 桌面产品接口

## 连接和权限

项目根目录用 `npm run product` 启动常驻后台。收到 `{"status":"ready"}` 后可连接。关闭窗口不停止后台。发送 SIGTERM 或 SIGINT 时，服务等已受理的执行结束后退出。

- 产品进程直接托管 Application，每个数据目录只运行一个宿主。原来的 `npm run app` 与产品后台不能同时占用同一目录。产品模式对外提供 `product.sock`。既有会话从同一数据目录加载。
- 如果 `product.sock` 已存在，启动时最多等待 1 秒探测连接。连接成功或探测超时都保留原路径并以 `socket_path_in_use` 退出。仅当系统明确拒绝连接且复查仍是原套接字时才清理。该时限只适用于探测，独立于模型执行时限。
- `HUBDEK_HOME` 指向私有数据目录，默认使用项目根目录的 `.hubdek/`。客户端和后台使用同一个绝对路径。目录归当前系统用户所有，权限为 0700，`product.sock` 的完整路径限 103 字节。
- 工具服务名固定为 `hubdek`。嵌入选项和产品启动命令只接受已声明的配置。命令行按名称检查 `PRODUCT_*` 和 `HUBDEK_*` 两个保留前缀。前缀大小写错误、未知键或错误组合（如 `HUBDEK_PRODUCT_SESSIONS`、`HUBDEK_ACTION`）会在打开数据目录前返回 `invalid_configuration`。普通变量名会通过 `key` 标明首个错误项，不回显配置值。已有网关、管理和工具客户端专用环境变量可以共存，不会替代产品的权限配置。测试命令专用的变量仅传给对应测试进程。启动前核对配置、会话引用和数据结构，见[名称与数据](../README.md#名称与数据)。
- `HUBDEK_INSTANCES` 提供 [Agent 启动配置](../README.md#启动配置进程与会话)。恢复已有会话时保留对应的配置。缺少启动配置时无法新建会话。`HUBDEK_COMMUNICATION` 和 `HUBDEK_ACTIONS` 分别约束通信路径和可用动作，`HUBDEK_RUN_TIMEOUT_MS` 指定执行时限。
- `HUBDEK_COMMUNICATION` 和嵌入选项 `communication` 必须是对象，配置 `clients` 时必须用数组。传入 `null`、`false` 或把数组当作整个对象会报 `invalid_communication`。省略或 `{}` 沿用默认路径，`{"rules":[]}` 明确禁止发送和发现。
- 一个目录对应一个用户。首次运行自动生成稳定地址，也可在首次启动前用 `PRODUCT_ADDRESS` 指定。不要在 `HUBDEK_COMMUNICATION.clients` 重复登记它。后台为用户地址开通已发历史。后台代答需要双向路径，自主通信按每封信的方向核验。
- `PRODUCT_SESSIONS` 控制可见、可管理的会话。省略时显示目录内全部受管理会话。指定清单后禁止新建。
- `HUBDEK_ACTIONS` 控制 Agent 自主使用的通信工具。`PRODUCT_REPLY_SESSIONS` 单独指定允许后台代答私聊的会话。代答只会回给当前用户，必须匹配已核验的原消息，仍受会话可见范围与双向通信规则约束。代答清单不会给 Agent 增加工具。
- 省略 `PRODUCT_REPLY_SESSIONS` 时，若配置了 `HUBDEK_ACTIONS`，代答沿用其 `reply` 范围，否则默认允许双向可通信的可见会话代答。
- 两份 `PRODUCT_*SESSIONS` 清单均须为会话 ID 字符串构成的 JSON 数组。`[]` 表示该范围内不允许任何会话，`null`、空字符串或其他无效值会拒绝启动。
- 例如，将 `HUBDEK_ACTIONS` 设为 `{"sessions":[]}`，同时将 `PRODUCT_REPLY_SESSIONS` 设为 `["S01"]`，即可允许后台提交 S01 的私聊回答，同时禁用 Agent 自主通信工具。
- Electron 主进程从 `product/client.mjs` 导入 `productClient`，传入数据目录的绝对路径。客户端只依赖 Node 内置模块。通过 preload 逐项开放界面操作。不要让渲染进程选择路径、透传任意命令或持有网关凭证。

桌面和服务启动时各自计算本机后端源码摘要，运行中固定。`productClient` 自动在每次请求附带 `revision` 并核对响应头 `Hubdek-Revision`。缺失或不同会报 `runtime_mismatch`，新后台会在分派命令或建立订阅之前拒绝请求。更新后重启后台和窗口。版本校验独立于授权。

`call(command)` 对应私有 Unix 套接字的 `POST /?revision=…`，成功返回 JSON，异常的 `error.message` 为错误码。`events({after, signal})` 是异步迭代器，对应 `GET /events?after=…&revision=…` 的逐行 JSON。用 AbortSignal 主动断开，重连由客户端负责。

### 产品数据库离线核对

停机并备份后，用 `node tools/migrate-product.ts <私有目录> --check` 核对产品请求和工具记录表。在隔离副本中先执行 `--apply`，复查 `--check` 返回 `[]`，确认历史和授权后再对原目录应用。迁移只补 `turns.intent` 列和 `tool_runs` 表，不推测历史意图、不补录工具调用、不触发重试。产品正常启动不执行这两项迁移。缺少必需的产品表字段会拒绝启动，活动库结构不匹配时报告记录不可用。

### 从桌面接入本机程序

没有后台时，打开空白页或「设置」中的「本机接入与诊断」。选择程序，核对系统确认框中的范围和费用说明，确认后启动。取消不写入配置。连接后到通讯录新建会话、加入通信、启动并发送消息。窗口关闭后后台继续运行。已管理的服务停机后从同一入口重开。

- 需要 Node.js 24.16 或更高版本。根项目正常安装依赖时会尝试安装可选的 Claude Agent SDK 和 Codex ACP。Codex 还需要受信任的本机 CLI 或项目安装的对应平台程序。安装检测、后台就绪、模型登录和请求成功分开核实。缺少程序时先完成安装，缺少登录时在对应产品完成授权。
- 本机入口只管理空白的私有目录或自己登记的目录。已由外部启动、带宿主权限配置、无法核实归属的部署保留原启动方式。运行中不能更换启动程序。停机后可增加接入项，不撤销既有绑定。程序或目录被替换时拒绝静默续接。不要通过删除登记文件解决冲突。
- 自管服务采用后台代答，默认追加执行上限为 0，各方向的触发许可默认关闭。不开放模型控制或确认停止权限。加入通信的会话按宿主默认配置获得发现、发送和回复工具。用户可在会话详情的协作权限中分别调整发送限制、方向触发许可和每个用户请求的追加执行上限。
- 桌面自管的 Codex 使用临时命名的原生只读配置。启动入口 `product/codex-readonly.mjs` 以原进程执行已核验的 CLI，要求保留执行权限，不修改用户配置。原生沙箱提权请求由 Codex 拒绝并把原因返回模型，MCP 审批仍走原授权路径。这个配置名不参与接力授权绑定。新建和恢复时，若已核验的桥接程序没有确认指定模式，返回 `protocol_mismatch`，不发送对话输入。外部启动的宿主自行选择启动配置。
- 受信主进程使用 `product/local-launch.mjs` 的 `createLocalLauncher({directory})`。只读 `inspect()` 返回 `state, profiles, version, error?`，状态为 `empty / configured / running / external / unavailable`，启动项为 `instance_id, agent, available, enabled`。目录、命令、启动参数和环境均不从页面接收。确认后用 `apply({version, enabled})` 携带已核对的版本和完整选项，重开时同样绑定确认时的版本。另有 `start()` 供可信本地调用按当前登记重开。它们不属于 `product.sock` 命令。
- `local-launch.json` 记录数据目录、程序绑定、本机套接字的标识和已登记工作区编号与启动配置的对应关系。目录路径和身份仍由产品库的 `workspace_roots` 保存。`local-launch.lock` 用于并发启动互斥。启动时要能从实际服务读回配置，失败保留上次已登记的选项。`service_unconfirmed` 表示启动结果尚未确认，重新检测再决定是否操作，不强杀或自动改用另一配置。监听开始前会标记启动尚未完成。登记更新前若服务崩溃，保留上次确认的绑定，重新检测并明确启动。只有连接确实被拒绝且复查仍是同一个套接字时，服务才可清理残留路径。遇到仍在运行的其他服务或无法核实的首次目录登记时拒绝接管。

### 在桌面选择与复核目录

- 在「通讯录」新建会话。选择启动配置，再选专用、默认或该配置下已登记的目录。详情只列出当前可见且通过核验的同目录会话。切回受阻会话或点「重新检查」会重新读取状态，不会启动会话、迁移已有绑定或授予读写工具。
- 当 `inspect().can_manage` 为真，启动该后台的桌面主进程可以调用 `launcher.addWorkspace({version, instance_id}, {choose, confirm, valid})`。主进程负责系统目录选择、展示真实路径并确认、检查窗口授权是否仍有效。普通创建请求只提交 `workspace_id`。同一目录供不同启动配置使用时，分别进行登记。
- 原生确认后，宿主通过启动时持有的专用通道核对后台、配置版本及目录身份。成功返回 `workspace_id`，按 `workspaces` 回读。取消、目录替换、版本过期不能切换到其他目录。操作结果不确定时先重新读取清单。数据目录本身、其上级或内部目录及文件系统根目录不能选。
- 关闭窗口不停止服务。失去原启动主进程的受信通道时，`manage_error` 为 `missing_authority`，仍能用原清单创建和管理会话。外部管理的服务从其配置来源登记，不能凭本机产品连接取得写入权。

## 选择通信方式

`PRODUCT_PUBLISHER` 指定正式消息的发布方，内嵌宿主使用 `publisher`。省略或填 `host` 沿用后台代答和原有授权。填 `agent` 将发送决定交给 Agent，停用代答和普通输出预览。其他值报 `invalid_publisher`。存在 ACP 实例时即使接力额度为零，也须核实隔离并声明 `PRODUCT_ACP_ISOLATION_VERIFIED=1`。

### 交互规则

产品宿主通过 `interactionRules` 指定规则，独立服务通过 `PRODUCT_INTERACTION_RULES` 读取同一个 JSON 对象。省略沿用默认值，未知字段或非法值拒绝启动。修改配置在停止受理、排空在途请求并重启后生效。移除字段可恢复对应默认值。普通产品客户端不能更改授权。

- `notify_sessions` 是允许独立通知当前用户的会话编号数组。省略时后台代答模式关闭通知，自主发布模式按已有动作和路径授权。指定后仅清单内会话可以用 `send` 向用户另发消息，空数组全部关闭。仍需已加入通信、有效执行、发送工具和有效目标授权。提供用户地址还要求已授权发现。独立通知无引用，不会结束原请求。后台代答时只有后台可引用用户消息发布答复。
- `host_output` 控制后台代答选用哪次输出，默认 `last_nonempty` 取发起会话最后一次非空输出。`initial` 只取发起轮，后续执行仍受原有许可和额度约束。选择不影响自主发布。
- `relay_on` 选择哪些已核实收件的动作可以触发接力。默认包含 `send` 与 `reply`，空数组关闭两者的触发。未选中的动作仍按原有授权投递，记录 `not_requested`，不预占执行名额。
- `append_replies` 选择是否允许把同伴的引用回复追加给尚在运行的原执行，默认开启。该选项不授予通信权限或执行权。只有启用了 `reply` 接力、回复方向有执行许可、尚有接力额度且接入端支持时才尝试。回复必须引用触发回复方本轮执行的消息，且该消息由目标仍在运行的这一轮亲自发出。普通新消息、历史补收和其他引用均不追加。开关关闭或明确未能追加时，获准的接力仍按原顺序等待新的执行。一次接力只用一个名额，追加和排队不能同时生效。
- `busy_peer_wait_ms` 默认 0，允许指定 0 至 30000 的整数。正值仅等待其他产品请求释放目标一次，暂留一个可用名额，超时归还。等待期间不抢占、不轮询、不提前启动目标程序。释放后重新核对执行许可及版本、占用、工作区和额度。超时保留消息并记录 `peer_busy`，不在重启后补跑。
- `queue_by_default` 默认为真。关闭仅改变普通请求省略 `queue` 时的处理。联系人返回同名字段，`can_queue` 仍表示能否显式排队。
- `cancel_scope` 默认为 `request`。选择 `origin` 时，取消或立即发送只向发起会话请求停止，并阻止本请求继续接力。已在运行的其他会话可继续完成并按原授权发送。当前请求收尾后才交接队列。
- 未限定会话范围的 `contacts.policy.interaction` 返回上述处理选项，不暴露通知授权名单。`permissions` 返回 `relay_on`、`append_replies` 及 `busy_peer_wait_ms`，是否能触发还需核对动作、方向许可和剩余额度。
- 联系人及 `permissions` 双端各自提供 `user_delivery_allowed` 和 `notifications_allowed`。前者核对用户去程权限和成员资格，后者核对会话对用户的独立通知规则、路径、成员资格及工具登记。实际动作仍需执行期核验。普通私聊看 `can_send`，后台代答资格看 `reply_allowed`。

### 组织

产品宿主通过 `organization` 提供组织，独立服务读取 `PRODUCT_ORGANIZATION` 中的同一个 JSON 对象。组织包含模板、部门树、成员和撤下的方向，启动时只翻译成通信规则里的发现路径和发送路径，与按同一张组织图手写的通信规则效果相同。省略时沿用原有配置。切换组织需重启后台，不写入数据库。

```json
{
  "template": "hierarchy",
  "nodes": [
    { "id": "hq", "name": "总部" },
    { "id": "eng", "name": "研发部", "parent": "hq", "order": 1 }
  ],
  "members": [
    { "session_id": "A", "node": "hq", "lead": true },
    { "session_id": "B", "node": "eng", "lead": true },
    { "session_id": "C", "node": "eng" }
  ],
  "withhold": [
    { "from": "C", "to": "B", "action": "discover" }
  ]
}
```

- `template` 为 `flat` 时成员两两互通，不能填部门、`node` 或 `lead`。为 `hierarchy` 时每位成员必须属于一个部门。同一部门内互通，上下级部门之间只由双方负责人相连。没有负责人的部门不与上下级相连。
- 用户与每位成员双向可发、可见。能互通的方向同时获得发现和发送路径。`withhold` 逐条撤下某个方向的 `discover` 或 `send`，其余三项不变。只能撤下模板本来给出的方向，撤下不存在或重复的方向报 `invalid_organization`。组织之外的会话不在通信规则里，不能收发。
- 组织不产生执行许可和接力额度。执行许可仍只由 `PRODUCT_PEER_EXECUTION`（内嵌用 `peerExecution`）提供，省略时任何方向都不能触发对方执行。接力上限仍只由 `PRODUCT_PEER_TURNS`（内嵌用 `peerTurns`）提供。两者可以与组织同时配置，各自校验，修改额度或成员归属都不会新增执行许可。例如两人都能互发，只有 A 能触发 B，就在组织之外只授权 `[{"from":"A","to":"B"}]`。
- 部门编号只用字母数字开头及字母数字、点、横线、下划线，至多 64 字符。名称 1 至 64 字。编号重复、上级不存在或成环、成员重复或不符合模板都报 `invalid_organization` 并拒绝启动。
- 组织与 `HUBDEK_COMMUNICATION.rules` 或桌面受管协作 `relayManagement` 同时提供时报 `invalid_configuration`，不合并。前者是同一项授权的第二个来源，后者尚未接入组织。`HUBDEK_COMMUNICATION.clients` 可以同时使用。动作授权不由组织翻译，仍由 `HUBDEK_ACTIONS` 单独配置。
- `contacts` 返回 `organization: {template, nodes}`，`nodes` 每项含 `id, name, parent, order`，按上级和顺序排好。不限会话范围时返回全部部门。用 `PRODUCT_SESSIONS` 限定范围时只返回范围内联系人所在的部门及其上级，范围内没有联系人时为空数组，范围外部门的编号、名称和层级都不返回。组织成员的联系人带 `node` 和 `lead`，平铺时 `node` 为 null。没有组织时这些字段都不出现。

### 自主通信

- 联系人和请求回执增加 `publisher:"agent"`。联系人 `reply_allowed` 为假，表示没有后台代答。`can_send` 只要求联系人可见、已加入通信且用户有去程权限。普通发送在空闲时执行，在 `can_queue:true` 且 `queue_by_default:true` 时默认排队。已加入且可处理的待机会话会按需连接。占用未知、忙碌且不能排队或明确禁止准备连接时，不能立即执行的消息只保存。选择仅保存时带上 `delivery_only:true` 固定意图，不能与唤醒、排队或读取目录并用。
- 来信包含 `id,from,to,content,reply_to`。发起会话可取得用户原信编号 `user_message_id`。允许发现和投信给用户时提供 `user_address`。工具仍受动作清单及地址授权约束。只有收到原信的会话可以用 `reply` 回复原发件人。另发通知用 `send`。一条通知不会关闭原请求。
- `HUBDEK_ACTIONS` 中撤销 `send` 后，若保留 `reply`，会话仍能引用收到过的旧信回信。要禁止 B 联系 A，请从 `HUBDEK_COMMUNICATION.rules` 中 B 的 `send` 目标清单里移除 A。这个方向的发信和回信都会受限，`discover` 可单独保留。
- `PRODUCT_PEER_TURNS` 为 0 时允许按授权发送消息，收件不会触发模型。正值限制每个用户请求的追加执行次数。`PRODUCT_PEER_EXECUTION` 单独控制每个方向的触发许可。向用户发消息不占用额度。
- `stored_only` 终态说明只投信。`completed` 说明执行结束，尚未确认关联回信。后台不判断沉默意图。用户收件箱核实相同原信、对端和方向后，首封关联回信填入 `reply_id`，已完成的回执前进到 `replied`。其他正式信件按各自 ID 展示。已发信与执行失败、未知可以并存。迟到的预览不得覆盖终态。
- `notice` 为空或记录首个附加情况，如 `delivery_only`、`offline`、`not_receiving`、`session_busy`、`session_uncertain`、`not_started`、`peer_execution_denied`、`peer_busy`、`peer_offline`、`peer_turn_limit`、`peer_incomplete`、`delivery_unconfirmed`。查询正式历史核实已发送的内容。重试相同动作应复用请求号，不凭猜测补发。
- 对不支持工具的 Agent 保留 `host`。切换前停止新请求，等候执行和待交回复处理完毕，保留停机备份。产品库按请求记录发布方和提示。切回 `host` 不重跑已处理的请求。切换后核对终态，禁止覆盖新增数据。

### 在会话详情核对一个方向

从会话 A 的详情选择可见会话 B，或切到反向。一对会话只核对一次，刷新时重新读取。查询不会试发消息、开启工具、扣减接力额度或触发模型。

- `permissions` 需要 `session_id` 和 `target_session_id`。不可见或不存在统一返回 `not_found`。结果中的 `actions.discover/send/reply` 分列动作授权 `granted`、已登记 `registered`、路径 `path`、ACP 显式审批条件 `approval`、该方向的调用阻断 `blocked`。阻断为空也不能保证模型已加载工具、会主动使用或一定成功。引用回复还要核对原消息。`outside_turn` 说明当前不在获准执行中。`send` 和 `reply` 只在执行期间可用，空闲时仍可核对各自动作和路径的授权。
- `source`、`target` 分列连接、加入通信、收件、执行和工作区状态。模型是否已加载工具缺少可验证依据时，`model_tools` 返回 `unknown`。用户发起执行看 `execution_blocked`，后台能否代答看 `host_reply`。`execution:{allowed,version}` 只说明该方向能否触发目标执行。`relay:{peer_turns,version,blocked}` 单列配置上限、上限版本和是否能继续执行。活动请求的阻断原因考虑剩余额度。没有剩余额度时优先返回 `peer_turn_limit`，有额度但未获许可时返回 `peer_execution_denied`。`peer_busy` 和 `peer_offline` 分别表示被其他请求占用和无法实时收件。两类版本独立于发送限制的版本。
- ACP 申请使用已登记的 `discover`、`send` 和 `reply` 时，后台核对会话、当前执行、服务名、工具名与参数。额度为零也允许申请。显式审批仅允许尝试调用。MCP、命令行和 SDK 都要按实际动作和解析后的目标检查授权，禁止通过工具转发绕过方向限制。
- 受信宿主可以通过 `manageRestrictions` 获取单方向的额外限制设置入口。没有该入口或只有部分会话可见时管理只读。仅由持有原管理通道的桌面主进程用 `setPeerRestriction` 请求更改。原生确认列出双方与作用范围，同时校验本机启动版本和方向查询返回的 `expected:{version,restricted}`。重启、旧窗口、修改后又恢复原值均需重查。普通产品请求没有授权写入命令。
- `restricted:true` 从下一次 Hubdek 动作授权起阻止 A 对 B 发送和引用回复。反向、发现、未来对象、用户私聊代答和已授权的在途动作均不变。解除额外限制不会改变原授权。规则只适用于本产品的通信工具，不控制外部程序的其他渠道。
- 首次更改才在产品库建立 `peer_restrictions`。保留最新修订以拒绝旧提交。丢失确认后先查该方向的实际值。旧程序不能安全解释此表，禁止删表降级。

### 受管桌面授权

- 只有持有原启动器管理通道的可信主进程可写。普通产品套接字只提供查询。先用 `inspect().version` 标识启动实例，每次操作由原生窗口确认。更改前和提交时分别核对版本与原值，发生 `version_conflict` 或结果不明时重新查询，不自动重试。
- `setPeerExecution({version,session_id,target_session_id,expected:{version,allowed},allowed},{valid,confirm})` 用 `permissions.execution` 作为 expected。确认发起方、接收方和许可变更，返回 `{session_id,target_session_id,version,allowed}`。撤权阻止尚未开始的执行，已开始的执行须另行取消。重新授权不会恢复旧请求的待执行项。
- `setPeerTurns({version,expected:{version,peer_turns},peer_turns},{valid,confirm})` 用 `contacts.policy` 中的上限及版本作为 expected，返回 `{version,peer_turns}`。上限范围 0 至 32，适用于所有会话。一个请求从开始执行时取得上限，中途不追加或收回。每次设为正数须重新确认下述 ACP 隔离条件。
- 可信宿主内嵌时以 `relayManagement:{binding,checkBinding,manage}` 独占策略来源，禁止同时配置固定上限、方向列表或受限会话范围。仅在首次修改时建立产品库的 `relay_policy` 表。重启保留方向授权，上限绑定到目录、Node、启用的启动程序及其参数。启动时发现绑定变更会将正上限归零。受管 ACP 宿主若没有固定的隔离声明，必须提供实时 `checkBinding`，每次确认正上限后由可信通道调用 `manage` 注册的写入函数，第二个参数传 `true` 表明已核对隔离。只读查询遇到绑定失效时只展示零。受管连接建立前后也核验绑定，失效时拒绝连接。运行中连接核验、执行或确认正上限发现失效，会使原额度作废，切回旧绑定也不恢复。工作目录另按会话核验，新增目录不影响其他会话。外部程序自己的权限设置可能在绑定未变时改变，须由操作者复核。旧程序会拒绝新增表，禁止删表降级。

### 后台代答与协作

| 用途 | 设置 | 结果 |
|---|---|---|
| 日常私聊 | 提供启动配置，`PRODUCT_PEER_TURNS` 省略或填 0 | 创建会话并明确加入通信后可直接发送。已有动作和路径限制仍然生效。收到 Agent 消息不会自行调用模型 |
| 受信会话间协作 | 单独指定 `PRODUCT_PEER_EXECUTION`，并设置 `PRODUCT_PEER_TURNS` 为 1 至 32 的十进制整数。有 ACP 启动配置时还须核对下述隔离条件 | A 让 B 处理一次需 A 到 B 的许可和一个名额。B 发回复不消耗名额。要让 A 读到回复后继续执行，还需 B 到 A 的许可和第二个名额 |

外部服务的 `PRODUCT_PEER_EXECUTION` 取 JSON 数组，如 `[{"from":"A","to":"B"}]`，将 A 和 B 替换为实际会话编号。省略或 `[]` 关闭全部方向。显式 JSON 字符串 `"all"` 包含所有可见会话之间的方向，也包括以后加入的会话。格式错误拒绝启动。内嵌固定配置用 `peerExecution` 和 `peerTurns`。已有部署即使设置正额度，也要单独授权。外部服务不继承桌面管理值。

已在 `communication.clients` 登记的外部地址可按已有通信授权收消息，不消耗接力额度，也不触发执行。没有保存回执时仅报告投递未确认。同一用户请求中，方向执行权限变更前存在未核实的投递时，同方向同类工具的后续调用仍可保存。底层未返回原消息编号，无法排除迟到收件来自旧投递时，暂停该方向该类消息的自动执行，其他方向不受影响。发起轮结果未知时，已保存的消息仍可查询，不再启动等待中的后续执行。同伴可以沉默、转发或另发消息。后台不按地址、是否继续执行或有无普通输出推断答复。核对引用关系请查看正式消息和处理经过。接收方按消息自带的 `reply_to` 区分引用回复和未引用的新消息，收到本轮收发方及输出去向说明。Agent 自行决定是否正式回复，后台不会把同伴的本地输出转发给发起方。

**协作的权限前提**　宿主只能拒绝外部 Agent 实际提交的审批请求。免审批的本地动作可能直接发生。开启协作之前，管理员必须逐一确认每组 ACP 启动配置下的新建会话和恢复会话都使用只读或需要审批的权限配置，并核对可访问的目录、网络和其他工具。确认后设置 `PRODUCT_ACP_ISOLATION_VERIFIED=1`，内嵌宿主使用 `acpIsolationVerified: true`。缺失时拒绝启动并返回 `acp_isolation_required`。该声明本身没有隔离能力。修改启动配置或权限后须重新核对。不能保证时将协作额度设为 0 并移除声明。不要把收到的消息当作本地操作许可。

只读模式仍可能允许外部 Agent 读取本机文件。下文的 `read_workspace` 仅指 Hubdek 对 Claude 原生 Read 的额外授权。其他工具的可读范围取决于外部程序和系统权限。模型接收的内容也可能交给模型服务商处理。请将敏感材料与协作环境隔离。

**发现权限**　日常私聊会审批已授权的 ACP `discover`，允许查看通信规则中可发现的已加入会话标题和地址。需要限制时配置动作清单及 `HUBDEK_COMMUNICATION` 的发现范围。`PRODUCT_SESSIONS` 只控制产品客户端可见范围。ACP 桥接器的工具标题和参数格式必须能被宿主核验，未知格式拒绝审批。工具已注册无法保证当前桥接器能调用。

启动前核对启动配置、数据目录、用户地址、回复范围和动作授权。测试限制不得进入日用配置。

不限定会话清单时，`contacts.policy` 返回 `mode`、`peer_turns`、上限的 `version`、`reply_restricted`、`actions_restricted` 与 `sharing_configured`。后者列出指定工作目录的启动配置编号，不保证会复用进程。受限列表仍保留原有顶层返回结构。联系人上的 `reply_allowed` 表示代答授权，不含连接状态，当前是否可发送仍看 `can_send`。`mode` 只概括是否配置正上限。是否允许发送、触发和实际执行须分别核对。

## 操作

下表中的编号均按不透明字符串处理。`target` 只传 `{contact_id}` 或 `{conversation_id}` 其中一种。

| 字段 | 含义与使用位置 |
|---|---|
| `instance_id` | 启动配置编号，创建会话时从 `contacts.profiles` 选择。 |
| `contact_id` | 用户视角的联系人编号，用于查找对象或设置星标。 |
| `conversation_id` | 用户与该会话之间的对话编号。打开空历史也能取得，最近列表以正式消息为准。 |
| `session_id` | Hubdek 内部会话编号，用于加入通信、启停和查询。会话加入通信后用这个值作为地址。独立通信地址未必对应会话。 |
| `request_id` | 产品客户端为一次请求分配的编号。重试保留原值，查询发送回执用 `turn`。 |
| `run_id` | 运行管理记录的一次执行编号。一个发送请求可能没有执行，也可能关联多次执行。核实停止时使用对应的执行编号。 |
| `message_id`、`reply_to` | 发送回执的 `message_id` 对应原消息的 `id`。回复消息的 `reply_to` 指向被回复的消息。 |

| action | 同一命令内的其他字段 | 返回 |
|---|---|---|
| `contacts` | 无 | `{contacts, profiles}`，每个 profile 含 `instance_id, agent`。配置了组织时另含 `organization` |
| `history` | `target`，可选 `cursor, limit, view` | `{contact_id, conversation_id, messages, next_cursor}` |
| `recent` | 可选 `cursor, limit` | `{conversations, next_cursor}`，每项含 `contact_id, conversation_id, last`，last 为正式消息 |
| `join`、`start`、`stop` | `session_id` | 操作后的联系人 |
| `session_settings` | `session_id` | 设置、启动配置编号、实际通信状态和可修改范围 |
| `update_session` | `session_id, expected, changes`，仅校正保存值时可传 `expected_joined` | 核对原值后提交部分修改，返回与 `session_settings` 相同的结构 |
| `send` | `target, request_id, content`，可选布尔值 `queue`、`wake`、`read_workspace`、`delivery_only` | 保存、排队或执行的回执 |
| `send_now` | `request_id` 为已排队项，`interrupt_request_id` 为同会话当前用户请求 | `requested:true` 表示已受理打断，实际执行看后续回执 |
| `cancel` | `request_id` | `requested` 表示受理取消。执行中仍需核对后续回执与占用 |
| `inspect` | `session_id` | 当前状态、可用控制项、最近执行、注册的工具、协作方式和宿主允许的管理操作。不会返回凭证或工作目录路径 |
| `confirm_stopped` | `session_id, run_id, verified_stopped: true, evidence` | 已由操作者核实停止后解除占用，保留原执行结果 |
| `permissions` | `session_id, target_session_id` | 指定方向的权限和当前条件，只读 |
| `control` | `session_id, request_id, control`，切模型时带 `value` | 模型或压缩的独立执行结果，重复请求复用原记录 |
| `turn` | `request_id` | 当前回执 |
| `request_activity` | 原用户消息的 `request_id` 和必填的 `view:"session"` | 只读查询该请求可核实的协作经过 |
| `workspaces` | `instance_id` | 该启动配置的默认选项和可选工作区，不返回路径 |
| `create` | `request_id, instance_id, title`，可选 `workspace_id` | 新联系人。默认未启动、未加入通信 |
| `star` | `contact_id, starred` | 更新后的联系人，starred 传布尔值 |

- 联系人包含 `contact_id, conversation_id, session_id, name, agent, starred, connected, joined, receiving, state, error, can_start, can_stop, can_join, can_send, blocked`。`connected` 表示 Agent 连接可用，`joined` 表示已加入通信，`receiving` 表示收件订阅已连接。三项各自独立。`preparing` 表示产品正在为这个会话准备运行连接，不能据此认定模型已执行。
- 会话的 `state` 区分未连接 `offline`、连接空闲 `idle`、连接变更中 `busy`、执行中 `running`、执行结果未确认且占用未解除 `unknown`。产品调度还可能占用空闲会话。按钮以 `can_*` 和 `blocked` 为准。
- `turn.status` 描述用户请求进度。连接建立后会话仍可空闲。执行结束后，正式回复可能还在等待存储确认。
- 正式消息包含 `id, seq, created_at, mine, content, reply_to, contact_id, conversation_id`。由本产品发起的原消息还可带 `turn`。时间为 UTC，`seq` 按网关写入递增，用户可见的序号允许跳号。
- 回执包含 `request_id, contact_id, conversation_id, message_id, seq, created_at, stored, status, error, reply_id`。存储未确认时序号和时间为空。`stored` 仅说明用户原消息已落盘。最终回复的 `reply_to` 指向 `message_id`。
- 最近对话只按当前用户直接收发的正式消息倒序。历史从最新一页开始，页内按 `seq` 正序。`limit` 默认 25，范围 1 至 50。`next_cursor` 为空表示到头，其他值原样传回同一查询的 `cursor`。翻页固定上界。

## 会话详情与设置

从聊天标题栏打开「详情」。`session_settings` 返回 `session_id, instance_id, settings, joined, connected, receiving, can_edit, can_change_communication, blocked`。工作区和最近执行仍查 `inspect`。设置保存在原应用会话表。联系人列表不批量加载详情。

| `settings` 字段 | 含义 |
|---|---|
| `title` | 新名称会去除首尾空白，长度为 1 至 256。传 `null` 恢复默认显示。名称不改变会话、联系人、历史或创建请求的原始参数 |
| `auto_start` | 是否随后台启动预热。预热不执行模型，关闭预热仍可按需处理新请求。关闭不停止当前连接，手动停止也不改变此值 |
| `join_communication` | 期望的通信成员设置。切换时已连接的会话可能重连。退出会保留历史和星标，停止该会话在产品中的消息收发 |

写入时把读取的完整 `settings` 原样放进 `expected`，`changes` 只含要修改的字段，至少一个。若目标设置已全部生效，重交只读回结果。另一窗口已改成不同设置时返回 `settings_conflict`，重新读取并请用户确认，不要自动覆盖。指定了 `PRODUCT_SESSIONS` 的客户端只能查看范围内会话的设置，`instance_id` 返回 `null`，新增修改操作返回 `forbidden`，原有 `join` 权限保持不变。范围外返回 `not_found`。

`can_edit` 表示一般设置可改，修改通信还须看 `can_change_communication`。操作实际提交时复核。会话占用、结果尚未核实或工作区创建待确认时拒绝写入。连接不能续接时，涉及切换的修改整组拒绝。保存设置和改变连接可能分别成功或失败。失败后重新读取，对照 `joined`、`connected`、`receiving`。若设置与实际成员不符，确认后明确提交 `join_communication` 修复，防止只改名时意外重连（`communication_mismatch`）。只校正保存值、不改变实际成员时，传入读取时的 `expected_joined`，同时将 `changes.join_communication` 设为同一布尔值。如果另一窗口已经改变实际成员，本次修正会被拒绝，不能触发重连。成员正确但收件或连接尚未恢复时使用 `start`。

## 完整会话记录

省略 `view` 时，历史和事件沿用当前用户直接收发的范围。需要查看某个会话中的 Agent 往来时，在产品客户端同时选择以下两个入口。

| 入口 | 用法 |
|---|---|
| 历史 | `call({action:"history", target:{contact_id}, view:"session", limit:25})`，也可用 `{conversation_id}` 定位 |
| 订阅 | `events({view:"session", after, signal})` 对应 `GET /events?view=session&revision=…`，重连时带同一视图的 `after` |

完整视图保留原有 `message`、`turn`、`contact` 和 `preview`。两端均为产品可见会话的正式往来另发 `{type:"peer_message", message, cursor}`。同一条信分别在收发双方返回，`id, seq, created_at, content, reply_to` 一致，`conversation_id, contact_id` 指向各自的窗口。只有这类消息带 `peer`，其结构如下。

| 字段 | 含义 |
|---|---|
| `peer.from`、`peer.to` | 发件和收件会话的 `session_id`，用联系人列表查显示名 |
| `peer.direction` | 相对所在窗口的 `outgoing` 或 `incoming`。两边 `mine` 均为 false，只有用户自己发的消息为 true |

Claude 给 Codex 发信，Claude 窗口可折叠展示发出的正文和目标，Codex 窗口显示带发件人的来信。回复用 `reply_to` 找原信。这里只能证明正式消息写入，无法据此还原未发出的工具参数、执行结果、模型思考或流式草稿。

1. 先订阅并缓存事件，再读快照。按 `(conversation_id, id)` 合并、按 `seq` 排序。收到 `peer_message` 不改个人最近列表、未读提醒或用户请求状态。不要用它触发执行。
2. 切换时丢弃与当前窗口不匹配的旧查询结果。个人原消息上的 `turn` 和 `turn(request_id)` 可用于核对已存储与已回复。缺少预览不能推断发送失败或自动重发。
3. 分页游标只用于同一会话的同一视图，误用会返回 `invalid_cursor` 或 `invalid_request`。两种订阅独立补收，混用游标、进程重启、回放过期或需要重新核对记录时会收到 `reset`。重新取快照并合并后续事件。
4. 后台通过独立只读凭据查询受管理地址的收发记录，按 `PRODUCT_SESSIONS` 过滤双方，不把凭据交给 Agent 或 GUI。外部地址、不可见会话以及它们与可见会话之间的往来不在完整视图内。读取历史不要求启动目标或改变其通信、收件和执行状态。撤去两个入口的 `view` 即可回到个人视图，无需迁移数据库。

## 按请求查看处理经过

从用户原消息的 `turn.request_id` 发起一次 `request_activity`。只能用本产品当前用户的请求号，禁止传入其他身份或任意执行号。缺少完整会话视图返回 `invalid_request`。原会话不可见和请求不存在都返回 `not_found`。只撤销发送权限不撤销历史可见性。

返回 `{request_id, state, root_run, attempts, tool_activity?}`。请求的进度、原消息和后台最终回复关联仍取自 `turn`，消息正文仍取自 `history`。活动项不新增对话、未读或执行。历史按消息编号去重，按尝试编号区分多次动作。普通文字输出、工具调用和正式回复的含义不同。

| state | 记录覆盖范围 |
|---|---|
| `untracked` | 没有可核验的活动组。包括未进入协作的请求、仅投递和历史数据 |
| `recording` | 本次处理范围尚未收尾，部分证据稍后才会出现 |
| `closed` | 处理范围已收尾。并不保证发送、接力或执行成功，也可能再收到迟到的保存回执 |
| `partial` | 程序中断、记录受限或部分证据无法核对。只展示能证实的部分 |
| `unavailable` | 活动存储不可用或原请求关联核对失败。请保留原有对话功能 |

每项含 `id, parent_id, from, to, action, at`。编号只用于阅读，不能用于重发。`parent_id` 为空表示在首次执行范围内观察到的动作，非空指向引出当前执行的尝试。授权回调携带来源会话、动作、目标和可选的动作调用编号。该编号只能关联同一次平台调用。异常滞留的同会话工具请求可能在下一次处理期间才到达。尝试时间供展示，不能推出因果。仅显示从原请求出发、沿途会话都可见且执行关系得到核实的分支。不会返回被隐藏的分支计数。未进入协作授权回调的动作可能没有尝试记录，空列表不能证明从未尝试。

- `action` 为 `send` 或 `reply`。`delivery` 区分等待回执 `pending`、已核实保存 `stored`、明确拒绝 `rejected`、未确认 `unconfirmed`。`message_id` 与 `reply_to` 只引用可核实的正式消息。重复提交可能指向旧消息，回复历史消息不会合并两个请求。
- `received` 为 `true` 表示本次处理匹配到应用实时收件且回读核对成功。空值表示没有这项证据。历史补收不产生这项证明。
- `relay` 区分已安排新执行 `scheduled`、追加已获接入端确认 `appended`、被阻止 `blocked`、本次无需接力 `not_requested`、重复 `duplicate` 和未确认 `unconfirmed`。`reason` 只保留明确的原因码。自主发布时向用户直接发送也会单独列出，不能据此推断它回复了原请求。
- 仅 `appended` 带 `input_run_id`，指向发出被引用消息的原执行。此项 `run` 仍为空，不重复计入执行列表。接入端确认接纳不能证明模型已读或采纳。追加结果不确定记录 `unconfirmed` 和 `input_unconfirmed`，不会自动补投。请求的 `notice` 仅报告首个附加情况。
- `root_run` 和尝试上的 `run` 可为空。核实后返回 `run_id, session_id, status, error_code, started_at, finished_at, released_at`。接力执行编号需满足调用前未登记、收到本次开始通知、同会话同编号已在执行三项条件，或由本次新执行的结束结果核实。已安排后可能暂时没有可归属的执行。收尾后可见接力仍未核实则标记 `partial`。解除占用不改变原执行结果，执行完成也不证明已经发布回复。

展开、重新打开或收到相关 `turn`、`peer_message`、`session_reset`、`reset` 后按需重查。沿用原订阅，不能保证每次记录变动都单独通知。窗口切换、权限或连接变化时清空旧视图并丢弃过期查询结果。查询失败不得触发重新发送。

### 查看每次执行的工具证据

例如要核对接收方是否正式回复，先找到对应 `attempts[].run`，按 `session_id` 和 `run_id` 找到 `tool_activity.runs[]`。检查 `actions` 内是否有 `reply`，再用它的 `attempt_id` 查对应的 `attempts[].id`。用已核实的 `delivery: "stored"`、`message_id` 和 `reply_to` 判断是否保存、引用了哪条原消息。回复后能否继续执行要单独看 `relay` 和 `reason`。

- `tool_activity` 可缺省。旧记录、无法核实根执行或有被过滤的分支时不展示。缺省和空数组都不能作为未调用的证明。`state` 沿用上述含义。`closed` 只表示平台观察窗口已结束，外部程序可能没有报告工具终态。工具记录单独损坏时可返回 `unavailable`，请求与投递状态独立保留。
- 每次执行有两组独立证据。`tools` 记录工具活动和审批。同一次 ACP 调用的更新按不透明的 `id` 合并，可选 `name` 只显示识别出的平台工具名。`status` 可为 `approval_only`、`started`、`updated`、`completed`、`failed`。`approval_only` 表示仅观察到审批相关信息。`approval` 记录宿主规则返回的 `allowed` 或 `denied`，缺省表示无对应审批记录。批准和工具自报成功均不足以证明平台收到了动作。
- `tools[].selection` 记录适配器选择的选项，缺省表示没有对应记录。一次允许为 `allow_once`，仅拒绝本次操作为 `decline`，取消选项为 `cancel`，通用单次拒绝为 `reject_once`。适配器无法确定选择或同一工具编号出现冲突选择时记为 `unknown`。选择不证明外部程序已经执行或停止。核对整轮是否取消，请查看对应的 `root_run.status` 或 `attempts[].run.status`。
- Codex 的普通命令和 MCP 工具选择 `cancel` 后，整轮结果可能不同。仅提供该拒绝选项时适配器不会伪造 `decline`。若原生策略已在 ACP 请求前拒绝，工具事件和审批均可能缺失。不能从记录为空推断没有尝试，也不能据此补记平台审批或自动重跑。
- `actions` 是当前会话在这段执行期间进入 Hubdek 已登记动作入口的调用。每项含独立 `id`、`name`、`stage`、`status`，可选 `error` 和 `attempt_id`。`stage` 依次为 `start`、`check`、`prepare`、`authorize`、`recheck`、`execute`、`result`，仅保存最新位置。`status` 区分 `started`、`rejected`、`failed`、`completed`。参数和引用在 `prepare` 就可能被拒绝。未抵达该入口的请求无此记录。可选运行日志里 `action.*` 的 `requestId` 对应动作编号，和用户的 `request_id` 分开。
- ACP 与平台动作没有共同的端到端编号。不得按名称、时间或数组位置将它们逐项配对，也不能凭会话授权判断模型的意图。一个会话的其他合法调用方也可能调用同一动作。
- `output` 只报告结束结果的普通文字是否非空，无法核实时为 `null`。`finished` 表示这段观察已结束。`unidentified` 表示出现过只有粗粒度标记的工具活动。每轮最多保存 64 条工具和 64 条动作，超限置 `truncated`，已记项仍可更新。观察故障不发起重试，也不改变授权、投递或执行。

产品后台在同一私有目录管理 `activity.sqlite3`。它保存关联、尝试、接力决定和工具摘要，不复制聊天正文、工具参数、审批内容、原生调用编号、模型提示或运行输出。每请求最多记录 128 次尝试，任一端地址超过 4096 个字符时跳过该项。首次打开原有活动库时，独占并核对属主及结构后增加空表 `tool_runs`，不回填或改写历史。工具写入故障单独停用本次进程的工具记录。修复后重开服务。切换前应在服务正常关闭后将整个数据目录一致保存，不能遗漏未合并的 WAL。旧后台无法识别新增表，回退请保留切换后的完整数据，使用切换前的配套副本核验，禁止覆盖新产生的记录。

## 打开 Codex 01

1. 先建立订阅，读取联系人与最近对话。选择 Codex 01，按联系人 ID 查询历史。没有消息时返回空数组和稳定对话编号。
2. 未加入通信时让用户明确选择 `join`。查看、切换、退出窗口均不改变运行连接。已启动时加入通信可能重连。`start` 单独调用不会自动加入。
3. `can_send` 为真时提交 `send`。提交前生成稳定的 `request_id`，例如 UUID。重试须保持收件目标、正文、请求号一致。只有正式消息落盘后才把对话加入最近列表。
4. 按对话编号分流，按消息 `id` 合并回执与推送。先收到哪一个都可以。按 `message_id` 匹配预览和执行状态，按 `reply_to` 关联最终回复。切换或关闭窗口只断开相应订阅，不调用 `stop`。

## 后台代答模式的私聊协作

用户发起轮按原文交给会话。额度只约束追加执行。收到其他会话的消息时，后台提供收发关系、引用关系、普通输出去向和已登记工具的用途。没有引用仅表示未指定引用编号，消息含义及下一步由接收者判断。

1. 由宿主明确授权协作。会话按正常流程创建并加入通信，双方都可以待机。用户只需向发起会话提交普通 `send`。无需提供目标地址、工具名或额外执行命令。Agent 自行选人并组织正文。收到多个候选时可以继续澄清。
2. 会话使用自己的通信工具，真实授权由动作清单、收发路径与本次执行共同决定。注册名称只说明工具已挂载。私聊不能给其他会话授予本地操作权限。跨会话消息不能冒充用户私聊的最终回复。
3. 在已授权的执行中，产品按具体方向登记一次发送尝试。工具保存回执和非重放收件事件均到达后核对真实收件箱的编号、顺序、方向及回复关系。通过执行许可和剩余额度检查才预占目标及名额，等待后开跑前重新核验原授权。已确认未启动的重复执行或撤权不扣额度，结果未知不自动重试。新消息可立即交给独立空闲的接收方。正在处理同一请求的会话串行续接。其他请求占用的会话按等待规则处理。不可见、未授权、未加入通信的目标不会被自动执行。
4. 回复由收件人自己发出。符合条件的引用回复可通过 `append_replies` 进入原执行。后台按 `host_output` 选择发起会话的输出。每一轮都可能产生模型费用。普通调用不要求模型复述消息编号。用户历史和最近对话中仅包含用户参与的正式消息。回执 `replied` 只能证明用户收到正式回答，无法证明回答所声称的每项外部工作均已完成。

   Codex 的已核验 ACP 桥接可在执行结束时用 `replace` 修正预览。存在明确最终阶段时优先采用完整最终段。缺少阶段时，只对连续且边界清楚的多段消息采用末段作为展示结果。编号缺失或交错时保留原文，禁止按文字相同删重。该策略不能证明每段文字的原生阶段。
5. 单轮结束后最多再等 5 秒核对该轮投递。后台按配置选取发起会话可发布的答复，针对原请求只代答一次。可选 `notice` 单列首个附加情况，含 `delivery_unconfirmed`、`peer_execution_denied`、`peer_busy`、`peer_offline`、`peer_incomplete`、`peer_turn_limit`。`replied` 可以同时带提示。按活动逐项查消息保存、收件证据和执行结果。没有收件证据时 `received` 为 `null`。已经写入的消息不回滚，补收和重启不触发旧消息的执行。

预览只覆盖发起会话的起始轮。收到同伴回复后的续轮可能没有预览，客户端等待正式回复或错误回执，不要将预览当作最终结果。

## 待机收件与执行边界

- 对可能触发执行的新工具调用，产品在写入前按需调用常驻应用的进程内接口 `ensureReceiving(session_id)`。它只复用该成员的独立订阅和游标，不启动外部程序。已经在收件时无需额外订阅。准备期间发送限制发生变化，原发送授权失效。
- 收件不可用时，仍允许符合发送授权的操作保存消息。没有本次写入回执和匹配的实时收件证据，不会安排目标执行。补收、历史查询和重复回执不触发执行。
- 取得本轮执行名额及目标占用后，服务在连接前和连接完成后复核方向许可及版本、工作区、安装状态和请求取消情况。对方自主选择是否正式回复，回复本身不占追加执行名额。反向续接仍须反向执行授权和剩余名额。

## 排队、取消、唤醒和恢复

- 两种发布方式下，联系人 `can_send` 表示允许提交，`execution_blocked` 表示不能马上执行的原因。用户请求已经确认写入且会话可收发、允许继续执行时，`can_queue:true`，启用 `queue_by_default` 后普通 `send` 按提交顺序排队，返回 `queued`。显式 `queue:true` 同样处理。`queue:false` 禁止排队，忙碌时后台代答返回 `session_busy`，自主发布仅保存。工作目录读取请求不进入等待队列。管理操作、其他请求借用的协作会话、首条消息尚未确认的会话均不开放排队。
- 等当前用户请求及其接力执行收尾，后台逐项核对回执、权限、收件和执行占用。排队项可以取消。关闭窗口不取消执行。异常重启后，保留已保存消息，未开始的请求标记 `not_started`，不根据历史自动执行。
- **立即发送** 只对同一会话已确认的 `queued` 项开放。界面取联系人事件或快照中的 `running_request_id` 作为 `interrupt_request_id`，连同选中项原请求号调用 `send_now`。不重复调用 `send`。仅在 `can_queue` 为真、有当前请求、`interrupting_for` 为空时提供按钮。成功后 `interrupting_for` 指向所选项。等当前请求收尾且确认该会话空闲后优先执行它，其他项相对顺序不变。已存消息序号、正文与请求号不变。受理打断不保证执行成功，状态以 `turn` 和会话实际占用为准。
- 目标不在队列返回 `not_queued`，当前请求已变返回 `request_changed`。同一打断等待期间重复点击同一项不重复取消，改选其他项返回 `interrupt_pending`。无法受理打断时返回 `interrupt_unavailable` 或具体权限错误。刷新原请求与联系人，禁止自动改用新请求号再打断。
- 联系人 `can_wake:true` 表示运行连接或收件需要准备，且本次普通请求具备按需准备条件。此时 `execution_blocked:null`，运行状态仍可为 `offline`。两种发布方式下，新普通 `send` 省略 `wake` 时，由服务按首次提交状态决定是否准备。调用方不应先发 `start`。明确禁止启动的客户端应传 `wake:false`。读取工作区的请求仍需显式选择 `wake:true` 才允许准备。服务保存原请求意图，重试不借机扩大范围。连接完成后重新核验工作区、授权和收件，核验失败不写入这次用户消息。
- 两种发布方式均可显式指定 `delivery_only:true`，只要求可见、已加入、允许用户向目标发送。不能与唤醒、排队、读取工作目录并用。返回 `stored_only` 后无执行、无代答。不会改变普通私聊所需的资格或开关。
- `cancel` 接收用户原请求号。排队项可以撤销执行并保留已保存消息，执行中的请求可以申请取消仍在处理的接力。早先的失败记录继续保留。`requested:true` 只表示已受理，需再查请求回执和执行占用。管理端的 `stop` 释放运行连接并关闭该地址的当前收件订阅，保留成员设置和历史。它不撤销后续执行授权。
- 默认 `cancel_scope:request` 下，协作和自主发布的 `cancel` 会向该用户请求仍在执行的各轮请求停止，保留已存消息。有活跃执行时至少一轮受理才返回 `requested:true`。没有活跃执行、仍有接力待核对时，受理表示停止这次请求的后续接力。发起会话已有执行记录时可能收到 `status: unknown` 和 `error: cancelled`。这表示整次请求没有可确认的最终结果，不能据此认定所有同伴已停或自动重跑。继续执行前仍须等请求收尾并核验目标会话的占用。撤销已选等待项会清除其优先标记，无法撤回已经发出的停止请求。
- 交接时目标占用未知或无法启动，后台代答回执为 `failed`，自主发布回执为 `stored_only`，分别用 `error` 或 `notice` 标出 `session_uncertain`、`not_started` 或启动被拒的具体原因。若已经有执行记录，异常时仍按执行结果处理。产品服务正常关闭时停止接收新请求，等待已受理的队列处理完再退出。关闭窗口不关闭后台。需要放弃某项时应在关闭后台前显式取消。
- `inspect` 的 `last_run` 可核对仍占用会话的执行。`HUBDEK_ALLOW_RECOVERY=1` 明确信任本地管理客户端对停止的核验。核实实际子进程或远程任务已停止后，调用 `confirm_stopped`，提供原会话号、原执行号、显式确认和不可含密钥的记录编号。状态一直未知时保持占用。不能只因窗口关闭、超时或后台崩溃就核销。
- `HUBDEK_ALLOW_CONTROL=1` 允许私有产品客户端显式请求 `control`，可用项由 `inspect.actions` 提供。模型切换使用 `model` 与候选值，压缩使用 `compact` 且省略值。普通聊天不会转换为控制命令。不支持的请求返回具体错误或失败状态。管理开关默认关闭。
- `inspect.can_control` 和 `inspect.control_blocked` 分别说明能否使用至少一项控制及不可用原因。它们只反映查询时的状态。后台执行 `control` 时重新核实权限、工作区、占用、连接和具体操作。若回执未确认，使用原请求号、会话和参数重试，以免重复发起操作。

## 目录、本地工具和运行日志

- `PRODUCT_WORKSPACES` 接受从启动配置编号到已存在绝对目录的 JSON 对象。只由可信宿主配置。禁止根目录和与数据目录相互包含的目录。首次登记时不存在或无法访问会返回 `invalid_workspace`。默认选择仅影响新建会话。省略时沿用逐会话隔离。指定同一目录意味着共享文件可见性，不要给互不信任的会话共用目录。
- Codex 会话须共用同一组启动配置和同一实际工作目录，且桥接器支持安全关闭会话、未显式隔离，才可能共享进程。可在启动配置中设 `process_mode` 为 `isolated`。Claude SDK 不使用该进程池。
- 协作额度为正时禁止同时授予 `read_workspace`。已获准读取的请求固定不追加执行，异步唤醒期间调高额度也不改变此限制。即使关闭协作也只应使用受信、不会被其他进程替换文件或符号链接的目录。路径核验与原生工具打开文件并非原子操作。Claude 启动配置须显式开放原生 `Read`，配置指定工作目录，并且用户当次请求传 `read_workspace: true`，才能批准目录内已有文件的读取。拒绝越界路径、与排队同时使用、同伴转交和未授权动作。该选项不开放写入、Shell 或网络，也不能替代操作系统级隔离。不要在受信目录中放凭证。
- `HUBDEK_LOG_DIR` 为可选运行日志目录，复用既有运行观察插件。日志不含消息正文，不能用作收件事实。仅向受信客户端开放管理接口。GUI 应按需逐项桥接。

### 在本机选择工作区

可信宿主通过 `PRODUCT_WORKSPACE_CATALOG` 登记可复用的目录。内嵌宿主使用 `workspaceCatalog`。示例假定启动配置编号为 `codex` 和 `claude`，实际目录已存在。

```json
[{"workspace_id":"docs","name":"资料","path":"/Volumes/Projects/docs","profiles":["codex","claude"]}]
```

- 编号由 1 至 64 位 ASCII 字母、数字、下划线或短横线组成，首字符为字母或数字。编号不可重复，`private` 保留给专用目录。名称为公开显示名，不要填写敏感路径。仅接受绝对路径，根目录、私有数据目录及其父子目录均不可登记。启动配置必须存在。
- 调用 `{"action":"workspaces","instance_id":"codex"}`，查看 `default_workspace` 的 `source,status` 和 `workspaces` 中的 `workspace_id,name,status`。新建可传 `"workspace_id":"docs"` 或 `"workspace_id":"private"`。省略时使用 `PRODUCT_WORKSPACES` 的对应默认目录，未指定默认目录时创建专用目录。创建接口不接受路径。指定了 `PRODUCT_SESSIONS` 的客户端不能列出选项或新建会话。
- 第一次提交前确定选择。重复提交同一请求号要保留原启动配置、标题和选择，包括是否省略。换选择使用新请求号。同号不同输入报 `id_conflict`。已确认的创建重试只取回原联系人。默认设置变更不迁移已有会话。创建未完成时同号重试按原选择核对，绝不改绑到新默认目录。
- `inspect.workspace` 中 `source` 为 `private`、`default`、`catalog` 或 `unverified`。登记项在许可范围内返回编号及名称。`session_ids` 包含本会话及可见且核验为同一目录的其他会话，不代表正在运行。已绑定的目录无法随请求更换。共享只表示使用相同文件，不能防止并发改写，也不构成系统沙箱。
- `status` 为 `ready`、`pending`（创建未确认）、`unavailable`（无法访问）、`changed`（位置或对象不符）、`revoked`（清单移除或收回该配置的选择资格）、`reconnect_required`（连接建立时无法核实，先停止再启动）、`unverified`（存量会话没有创建回执）。产品在操作时核验，没有文件系统监听。目录异常时返回相应的 `workspace_*` 原因，历史、已确认回执、取消和停止继续按原规则处理。自主发布仍允许仅保存消息。
- 仅未标记且没有创建回执的会话沿用运行层保存的绝对路径，不推断来源或补填目录身份。路径失效、改指其他位置或变成普通文件时阻止产品启动该会话和发起新执行。原路径仍有效时可继续使用，但无法识别原地替换的同名目录。受管会话缺失创建回执或回执与标记不匹配时拒绝启动。
- 登记时记录原路径、解析后的目录和设备号、文件编号、创建时间。重启后不以同名目录覆盖原登记。更换目录请用新编号创建新会话。外部目录不自动创建。专用目录仅在首次分配时创建，若在创建目录后、确认其身份前崩溃，不自动认领遗留目录。未取得原目录证据时先人工核对。停止或撤销登记不会删除文件。
- 清单选择不增加工具权限。Claude 的特殊读取仍需前述全部条件，显式选择清单或专用目录不附带该授权。系统选择器、远程执行和 Git 工作树的创建与清理不在此接口内。

**保护范围**　产品会检查显式启动、加入通信、唤醒、控制及交付执行的入口。产品接管前不开放 Agent 通信动作。产品接管后对可管理范围内自动启动且核验异常的空闲连接请求停止，无法确认已停止时保留阻断。异常目录的 Agent 不能通过产品发起新的通信动作。历史、已取得的结果和停止操作不依赖目录可用。

产品在应用宿主自动恢复前传入 `validation`。可信嵌入宿主提供两个同步判断，均只读且可被多次调用。

- `requiredOnOpen(session_id)` 在新建绑定时决定是否持久标记为必须核验。产品对已有创建计划的会话返回 `true`。同一宿主仍可创建和重开独立会话。决定不明确则拒绝创建。重复打开无法撤销已有标记。
- `validate(binding, required)` 接收只读的会话编号、启动配置编号、实际工作目录和单独的标记，必须明确返回 `true` 才能放行。独立宿主缺少核验函数时，受管会话无法自动或手动启动，返回 `permission_denied`，其他会话照常处理。管理服务对离线会话发起执行会先返回 `offline`。

运行层在创建连接、内部重连、复用连接和新执行（含控制）时核验，异步释放旧连接和握手后复查。核验先于新执行记录写入。若在握手中撤权，拒绝交付执行，并按已有规则记录失败或清理未确认。原请求的回执和内容冲突仍按原有规则判断。核验不会终止在途执行，也不会赋予工具权限。

保护范围截至运行层交给适配器。宿主和适配器本身须可信。适配器内部延迟拉起子进程、核验后到系统实际使用目录之间的变化没有原子保证。请勿将可被不受信任方替换的目录交给自动启动的会话。

首次登记时缺少目录或配置不合规会拒绝启动。已登记的默认目录或清单目录失联、被替换，或清单同号改指其他路径时，只将该项标为异常。不会改选别的目录或阻止其他会话启动。外置盘重挂、复制目录或更换文件系统也可能使目录身份发生变化，需核对原件再处理。请优先使用本地磁盘，网络盘故障可能拖慢同步核验。

## 订阅与断线

| type | 处理 |
|---|---|
| `reset` | 首次连接、后台重启或游标过期。保留后续事件，重读联系人、最近对话、打开的历史和未确认回执，再合并后续事件 |
| `ready` | 已完成补收并进入实时流 |
| `contact` | `contact` 为完整联系人 |
| `message` | `message` 为当前用户的正式收发消息，按编号去重 |
| `peer_message` | 仅完整视图返回。按所在对话和消息编号去重，详见完整会话记录 |
| `turn` | `turn` 为执行进度或结果 |
| `preview` | `contact_id, conversation_id, message_id, mode, text`。按 `append` 追加或 `replace` 替换。断线丢弃不完整预览，最终以正式回复为准 |

除预览外事件均有 `cursor`，重连时将已处理的最后一个游标原样作为 `after`。它与历史分页和底层收件进度相互独立。每种视图最多保留 512 个事件且不超过 2 MiB。补收和查看历史均不触发执行。

## 回执与错误

### 核对待确认请求

- 会话详情用 `pending_requests` 查询 `session_id` 下的 `unconfirmed` 和 `reply_pending`。即使尚无正式消息也能查到回执。可选 `limit` 默认 25，上限 50。续页时只对同一会话传回 `next_cursor` 作为 `cursor`。不要用事件游标或对话历史游标。
- 每条含 `turn`、原始 `intent`、当前可提交的 `retry` 和 `blocked`。使用 `recover_request` 时同时给出原始 `session_id`、`request_id` 和 `operation`。先用 `check` 核对正式消息和执行事实，只更新已证实的结果，不发送或启动。
- `storage_only:true` 表示本次请求已限定为仅保存，重试不能改成执行。原始意图和实际限制共同绑定在已有 `turns.intent` 中，`notice` 只用于说明。自主发布请求曾经可能因离线等条件收紧到仅保存。如果早先的未确认请求缺少可核验的执行范围且原意图未指明仅保存，只能核对，返回 `intent_unavailable`。不改写历史，不按提示文字推测。切换前先处理未决请求，回退时保留新写入并使用可识别该记录的程序。
- `retry:"send"` 时，用户确认后使用 `operation:"send"`，`content` 须与原文完全一致。仅当无法查到原消息及原执行、原意图可验证且当前条件仍允许时，才按原编号重新提交。产品库保存发送意图和指纹，不补造原文。找不到原文或意图不可核实时不要重交。已经保存、未开始的请求不会自动转为新执行。
- `retry:"reply"` 时，用户可确认用 `operation:"reply"` 补交原代答。不能提供新正文，不重跑模型。撤权、发布方式变化、执行证据不足时保留待核实状态。
- 执行结果与占用独立。详情看 `inspect.last_run`，协作看 `request_activity.root_run` 及各项 `run`。一个参与者结束不表示其他人都停止。缺失的活动不能按时间推断。结果为 `unknown` 且占用未解除时，保留历史及保护。窗口没有核销入口。需要继续新工作可选独立会话和专用目录，不自动复制上下文。

### 回执状态

- 正常进度为 `sending → stored → running → reply_pending → replied`。网关确认与收件索引对应到同一条回复后才算 `replied`。用户连接断开时，补收会自动更新回执。发件确认丢失时后台用相同编号补交一次。若仍未获确认，保留待提交正文，重启或重交原请求均不会重新执行模型。
- `unconfirmed` 表示原消息存储结果待核实。先核对原请求和发送意图。重试不能升级唤醒、读取目录或执行权限。`failed` 表示已知失败，`unknown` 表示结果未确认，不自动重跑。模型执行完成与后台暂存回答之间崩溃时可能报告 `reply_missing`。
- `not_joined` 需要加入通信，`offline` 需要启动，`not_receiving` 可重新启动收件。`session_busy` 等待当前操作结束，`session_uncertain` 等待核实旧执行是否停止，`resume_unavailable` 表示不支持当前重连接续。
- `forbidden`、`not_found`、`invalid_request`、`id_conflict` 分别表示无权限、对象不可用、参数错误、同号内容冲突。不要通过自动换请求号绕开冲突。
- `frame_too_large` 表示超过传输上限，命令和网关单帧上限各为 1 MiB，包含编码开销。`history_mismatch` 时停止展示可疑记录，检查数据目录。

超过网关单帧上限的用户私聊回答由产品保留完整正文，网关只写一条与原消息绑定的摘要引用。产品历史按原收件人和消息关系校验摘要后还原正文。直接读取网关的外部程序只会看到引用。备份必须包含同一时点的产品库。请求输入和 Agent 互发的单条消息仍服从网关上限。预览可能在积压时省略，单个过大事件改发 `reset`，客户端重读当前快照。

## 切换与回退

工作区登记和创建回执在 `product.sqlite3` 的 `workspace_roots`、`session_creations` 中。实际绑定和必须核验的会话编号在 `runtime.sqlite3` 的 `sessions`、`session_validation` 中。新建数据目录无需迁移。旧运行库有会话但没有核验表时，程序返回 `validation_migration_required`，不会启动任何会话或推断授权。旧程序会拒绝带新表的运行库，禁止删表降级。

产品库的建表和工作区登记在应用宿主接受启动后才提交。因 `validation_migration_required` 拒绝时，原有产品库保留原结构和记录，没有产品库的独立宿主也不会多出该文件。等待期间若原本缺失的产品库已被其他启动者初始化，返回 `startup_conflict`，需先核对数据目录和启动者。此保护只覆盖产品库，不能替代离线核对与完整备份。

切换前停止新请求，等执行和排队项结束，核对未确认回执。正常关闭服务后，将整个私有数据目录与旧启动配置一同备份，核对数据库完整性。切换后先核对原联系人、双向历史、收件和授权状态。

1. 先在同一时点的完整副本上演练。使用属主账号，保证目录私有。在仓库根目录执行 `node tools/migrate-session-validation.ts <私有目录> --check`。只读核对创建回执、对应的会话编号及启动配置编号。仅确知从未接入产品且没有产品库的独立宿主，才可在两条命令末尾加 `--standalone`。
2. 工具核对数据库完整性、外键、表清单和创建回执。默认拒绝缺少创建回执表的产品库。仅在确认整套备份确实早于工作区功能且产品库严格只有 `owner, stars, letters, turns` 四张表时，才在两条命令末尾加 `--before-workspaces`。不要通过删表满足条件。
3. 逐项确认 `unmanaged` 里的会话确实没有受管要求，并核对总数和 `required`。`review` 列出需重点核对的无回执会话。线索包括产品星标、对话、执行请求、命中登记目录或符合专用目录布局。线索单独不能证明是否曾受管。旧运行库不能区分缺失的回执和从未存在的回执。若产品库或回执可能不全，停止迁移并找回完整备份。清单摘要检查来源、属主地址、会话绑定（包括工作目录）和分类。它不能验证文件系统中的目录对象。
4. 确认后执行 `node tools/migrate-session-validation.ts <私有目录> --apply <核对输出的plan>`。只在运行库事务中建立核验标记。存在绑定的待确认回执也必须标记，产品在确认完成前拒绝启动。出现 `plan_mismatch` 或 `binding_mismatch` 时检查整套数据。迁移不会重新登记目录。复制、移动或恢复专用目录可能改变目录身份，须核对原始位置和对象。正式切换时在停服且留有备份的原目录重复核对和迁移。

若只需停止追加执行，自管桌面可将上限改为 0，外部服务将 `PRODUCT_PEER_TURNS` 设为 0 后重启。旧程序无法处理 `queued`，也不能从产品库还原超长正文。回退程序前须停止服务，单独保留切换后的完整目录，先在独立目录验证旧程序和切换前的成套备份。恢复旧备份将缺少切换后的新消息和执行记录，有新增数据时先核对差异，禁止覆盖活跃目录或混搭不同时间点的库。

## 验证

使用 `node --test --test-reporter=spec product/validation.live.ts` 在临时目录记录真实程序的启动次数，覆盖异常自动恢复、无核验的独立宿主、正常恢复、内部重连与重复请求。需要已登录的 Codex ACP 和 Claude SDK。Claude 默认使用本机平台对应的 SDK 配套程序，可用 `CLAUDE_PATH` 单独指定。会调用收费模型。

运行 `node --test --test-reporter=spec product/workspace.live.ts` 会启动隔离产品后台并调用真实模型。需要已登录的 Codex、Codex ACP 和 Claude SDK。测试通过公开接口创建、选择和重启会话，核对同名文件的随机内容、重复请求、实际目录以及 Claude 的逐次读取授权。协作配置与单独启用原生 Read 的配置分开验证。

使用 `node --test --test-reporter=spec product/collaboration.live.ts` 验证真实协作和目录授权。需要可用的 Codex ACP、Claude SDK、两者的登录态和本机进程查询能力。测试另建临时目录，并通过产品入口新建会话。会发出收费模型请求，不随普通自动测试启动。该入口覆盖后端，从窗口操作仍须另验。

`npm test` 覆盖真实磁盘、独立后台进程、并发发送、断线恢复和权限边界。`npm run typecheck` 包含后台与客户端。`npm run test:product:live` 会禁用 Agent 自主通信工具，只授权本次测试会话由后台代答，并用已登录的 Codex 与 Claude 发出真实模型请求，可用 `CODEX_ACP`、`CODEX_PATH` 指定本机桥接器及 Codex 路径。临时项目目录会清理，外部 Agent 的原生历史由各自客户端维护。

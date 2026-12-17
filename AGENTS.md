# 功能设计前的五项检查

在本项目中，每次设计或实现功能前，先逐项考虑以下五个问题，判断这项能力应放在消息内核、网关还是外层。

1. **通用性**　换成完全不同的业务，这项能力是否依然成立？
2. **必要性**　独立外部程序能否完成这件事？
3. **独立性**　删除所有业务模块，内核还能否正常工作？
4. **可替换性**　替换一个上层模块，是否需要修改内核？
5. **兼容性**　内部实现发生变化，原有外部程序能否继续工作？

如果独立外部程序或插件能在保持已有承诺的前提下完整实现这项能力，就把它留在内核外。

## 复用与适配器边界

新增能力前先查本模块的现有实现和上游协议。已有协议能通过参数表达的能力，优先增加可选参数，省略时保留原有行为。只有出现新的协议或独立职责时，才新增适配器。工具清单和授权由外层按会话提供，适配器只处理协议差异。

## 交流决策与执行

**智能属于参与者，机制属于基础设施。**

由 Agent 或人决定要和谁交流、说什么。基础设施按地址、权限和外部明确配置的规则执行。需要智能判断的协调者也作为参与者接入。

平台动作在 `interaction/` 定义。会话 MCP、通信 CLI 和兼容命令均调用同一份会话授权和参数校验。新增动作通过目录和宿主配置接入。禁止给受限 Agent 额外提供管理套接字、网关凭证或绕过动作检查的发送入口。

## 消息内核已锁止

- 自动摘要校验覆盖 `message-log.ts`，包括 `messages` 八字段表、开库和关闭、追加、按条件读取与查询最新序号。地址按原文匹配，`meta` 原样保存。同一 ID 和相同内容返回原记录，任一输入字段不同则拒绝。
- 网关、权限、Agent 接入和运行、会话、运行日志均在内核外。身份绑定、排队、打断、轮次、执行权和补偿规则放在上层。在线正式消息统一经网关写入，外围模块不得绕过网关改库。
- 日常改动运行 `node --test message-log.test.ts` 或 `npm test`。可以增加测试，禁止绕过锁止校验或自动更新源码摘要。
- 只有用户明确同意解锁后才能修改内核。先说明外层为何做不到、兼容性影响和回退方式，再补回归测试。重新核对上述五项检查，验证旧库读写和全套测试后，再确认并记录新基线。

## 底层实现已锁止

以下 25 个文件的统一验收基线为 Git 注释标签 `core/foundation-repairs-locked-20261216`。本次重新锁止 `agent/contract.ts`、`agent/runtime.ts`、`agent/session-store.ts`、`agent/adapters/acp.ts`、`agent/adapters/claude-sdk.ts`、`agent/communication.ts`、`agent/mcp.ts`、`application/api.ts`、`application/host.ts`、`application/manager.ts`。其余 15 个文件与 `core/foundation-tools-locked-20261216` 一致。再次修改其中任一文件前，需由用户明确解锁。消息内核的源码摘要校验继续生效。

- 消息、网关和运行日志包括 `message-log.ts`、`gateway.ts`、`gateway-server.ts`、`gateway-router.ts`、`allow-list.ts`、`observation.ts`、`runtime-log.ts`。
- Agent 运行管理和适配器包括 `agent/contract.ts`、`agent/runtime.ts`、`agent/session-store.ts`、`agent/adapters/acp.ts`、`agent/adapters/claude-sdk.ts`、`agent/adapters/child.ts`、`agent/adapters/environment.ts`。
- 通信接入包括 `agent/gateway-client.ts`、`agent/inbox.ts`、`agent/communication.ts`、`agent/contact.ts`、`agent/mcp.ts`、`agent/packet.ts`。
- 常驻应用包括 `application/access.ts`、`application/api.ts`、`application/host.ts`、`application/manager.ts`、`application/settings.ts`。
- 网关推送到订阅连接。由外部应用提供收件地址与会话的对应关系，并显式发起执行。仅订阅、收到流式预览或读到历史记录都不授权执行。
- 外部程序通过公开接口决定排队顺序、打断资格和唤醒条件。取消请求被接受后，仍需核实执行已停止并解除占用，再交给同一会话处理下一条消息。

# 运行中给子代理发消息：`send`（立即插话 / 下一条 / 打断再继续）

原始设计记录（2026-11-15）。当前行为见 [send 与任务说明](../skills/cli-delegate/references/send-and-jobs.md)。

## 为什么

`run` 现在是一次性的：任务书交进去，子进程跑完才能 `resume` 接着说。宿主想中途补一句要求、改方向或叫停，只能等它跑完或杀掉。因此需要支持插话、排队和打断。

## 三种方式

| 方式 | 含义 | 当前没有在跑的回合时 |
|---|---|---|
| `now` 立即插话 | 塞进正在跑的这一轮，子代理在下一个安全点（两次工具调用之间）看到 | 等同 `next`，立即开新一轮 |
| `next` 下一条 | 排队，这一轮结束后作为新一轮发出 | 立即开新一轮 |
| `interrupt` 打断再继续 | 中断这一轮，然后立刻用这条消息开新一轮（同一会话，上下文保留） | 等同 `next` |

## 各家实测能力（2026-11-15，本机版本）

| CLI | 常驻协议 | now | next | interrupt |
|---|---|---|---|---|
| Claude 2.1.322 | `claude -p --input-format stream-json --output-format stream-json --verbose` + 现有参数 | 往 stdin 写一条 `{"type":"user","message":{...}}`；回合中写入会在下一个工具边界并入当前回合（实测：只有一个 result，最终回复带上了插话要求） | 回合结束（`result` 事件）后再写 user 消息 | 写 `{"type":"control_request","request_id":…,"request":{"subtype":"interrupt"}}`，立即收到 `control_response success`，当前回合以 `result` subtype `error_during_execution` 结束；随后写 user 消息开新回合 |
| Codex 0.167.1 | `codex app-server`（stdio JSON-RPC）：`initialize` → `initialized` 通知 → `thread/start`（或 `thread/resume`）→ `turn/start` | `turn/steer {threadId, expectedTurnId, input}`，回复 `{turnId}`，随后出现 userMessage item，同一回合最终回复体现插话 | `turn/completed` 后 `turn/start` | `turn/interrupt {threadId, turnId}` → `turn/completed` status `interrupted` → `turn/start` |
| Grok 1.0.77 | `grok agent [--always-approve] [-m] [--effort] stdio`（ACP）：`initialize` → `session/new`（或 `session/load` 续会话）→ `session/prompt` | `_x.ai/interject {sessionId, text, content, interjectionId}`，回复 `{"status":"queued"}`，安全点并入当前回合（实测通过） | 上一个 `session/prompt` 返回后再发 | `session/cancel` 通知 → 等 `session/prompt` 返回（stopReason cancelled）→ 新 `session/prompt` |
| agy（2026-11-29） | `agy -p= --input-format stream-json --output-format stream-json`。启动即有 `init.conversation_id`。续聊加 `--conversation <id>` | 没有中途注入。写成下一条 user 行，回执 `fallback-next` | 立刻往 stdin 写 `{"event":"user","message":{"role":"user","content":"…"}}`，agy 自己排队，每行一轮，结果取 `result.response` | 没有取消 event。杀进程，用 init 里的 id `--conversation` 拉起新进程再发这条消息 |
| Cursor | 无常驻协议 | 不支持：退化为 `next` 并在回执里标明 | 子进程结束后 `resume` | 杀进程树后 `resume` |

## 设计

- **运行器常驻驱动一个子进程**：claude / codex / grok / agy 的 `run` 与 `resume` 走常驻协议（「live 驱动」），一个子进程内可跑多轮。agy 的 `interrupt` 例外：杀掉进程后用已知会话 ID 再拉起一个。cursor 保持一次性路径。
- **控制通道 = 任务目录里的收件箱**：`send --id <jobId> --mode now|next|interrupt (--prompt "…" | --prompt-file <abs>)` 原子写入 `<jobDir>/inbox/<seq>-<uuid>.json` 后立即返回 `{status:"accepted", messageId}`；不等投递。运行器按现有 `extend` 的轮询节奏（250ms）读收件箱并投递，投递后把文件移到 `inbox/done/` 并记结果（`steered` / `queued` / `interrupted` / `fallback-next` / `failed` 与原因）。
- **运行器何时结束**：当前没有回合在跑、且收件箱里没有待投递的消息 → 关闭子进程、输出最终 JSON、退出。所以宿主的后台任务照常在全部做完时收到一次通知。
- **对已结束任务 `send`**：返回错误 `job_finished`，提示用 `resume`；不偷偷复活。
- **输出 JSON 向后兼容**：保留现有字段（`status`、`result` = 最后一轮的最后一条回复、`sessionId`、`continued` 等）；新增 `turns: [{index, trigger: "initial"|messageId, status, result}]` 与 `messages: [{messageId, mode, delivery, at}]`。
- **超时**：现有内层 deadline 与 `extend` 语义不变，覆盖整个任务（所有回合）。超时 → 中断当前回合并结束，`status: "partial"`。
- **权限**：与现有一次性参数等价映射——写模式：claude `--permission-mode bypassPermissions`；codex `thread/start` 的 `sandbox: "danger-full-access"`, `approvalPolicy: "never"`（即现有 5094fee 的语义）；grok `--always-approve`。只读：claude `plan`、codex `read-only` 沙箱、grok 拒绝写类权限请求。常驻协议里的权限请求（codex 的 approval 请求、grok 的 `session/request_permission`）按此自动应答。
- **`--schema`**：结构化输出暂时继续走一次性路径（各家 live 协议的结构化输出未逐一验证）；这类任务的 `send` 只支持 `next` / `interrupt`（通过等待/杀进程 + `resume`），`now` 退化为 `next` 并标明。
- **`status`** 增加收件箱待投递数和最近投递结果。
- **会话记录**：live 驱动下 `sessionId` 取法：claude 用现有 `--session-id` 预分配；codex 取 `thread/start` 返回的 thread id；grok 取 `session/new` 返回的 sessionId。`list` / `resume` 照常能找到。

## 不做

不做多个宿主同时控制一个任务的仲裁（最后写入的按顺序投递即可）；不做消息撤回；不加 TUI。

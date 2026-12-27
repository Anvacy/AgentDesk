# 设计说明

## 目标

把 Agent CLI 的能力放到浏览器里，让一个用户能够：交给助手一件事（写代码，或处理文件、分析材料、整理报告）→ 了解进展 → 查看并取走成果 → 提出修改意见继续推进；同时开多个会话；离开后回来还能找到之前的工作并继续交流。

不做：多用户与鉴权、公网部署、每会话独立容器、逐字流式输出、在工作台里运行并访问 Agent 启动的常驻服务。

## 方案对比

| 方案 | 说明 | 结论 |
|---|---|---|
| **Codex CLI，每轮一个 `codex exec --json` 进程** | 原生走 Responses API；结构化事件；`resume` 续接 | **采用** |
| Claude Code + 协议转换 | 平台 API 不开放 Anthropic 协议，需要额外的 Anthropic↔OpenAI 转换层，工具调用和流式的转换是主要风险 | 放弃 |
| 常驻 Agent 进程（如 `codex app-server` / 伪终端里跑交互式 TUI） | 可以做到逐字流式和运行中追加指示；但进程即状态，服务重启后恢复复杂，协议也更不稳定 | 放弃：120 分钟内优先保证“关掉再回来”可靠 |

选型依据是对平台 API 的实际探测，而不是文档假设：

1. `GET /models`、`POST /chat/completions`、`POST /responses`（含流式与 function 工具）可用；`POST /messages` 返回“此接口未开放”。
2. Codex 0.180.0 直连时失败：`仅支持客户端执行的 function/custom 工具`——它附带了 `web_search` 和 `namespace` 两类工具。
3. 请求体含 `reasoning.effort`（任意取值）时返回 HTTP 400。

4. 请求体过大时返回 HTTP 413（探测：1.1 MB 通过，2 MB 被拒）。这一点是在演示任务中真实撞到的：Agent 用 `view_image` 逐张检查自己画的图表，图片以 base64 留在 thread 历史里，请求涨到约 2.5 MB。

第 2–4 点由本地代理解决，见下文。

另有一个与模型无关的环境问题：Codex 通过在 PATH 前面插入临时目录来提供 `apply_patch` 命令，但它用 `bash -lc` 执行命令，而 Debian 的登录 shell 会重置 PATH，导致 Agent 调用 `apply_patch` 失败（它会自行改用 heredoc，但白白多一步失败）。镜像里加了一个指向 Codex 原生二进制的固定软链接解决。

## 核心模型

```
会话 Session
 ├─ meta.json        标题、状态(idle/running/error/interrupted)、Codex threadId、轮次
 ├─ events.jsonl     追加写的事件日志（界面时间线的唯一数据源）
 └─ workspace/       Agent 的工作目录；uploads/ 存放用户上传的材料
```

- **会话 ↔ Codex thread 一一对应**。首轮 `codex exec`，之后 `codex exec resume <threadId>`。Codex 自己的会话记录放在卷内的 `CODEX_HOME`，所以容器重建后仍可 resume。
- **一轮（turn）= 一条用户消息 + 一次 Codex 进程**。进程退出即本轮结束，结果只有四种：完成、失败、被用户停止、被服务重启中断。
- **事件日志先落盘再推送**。运行器把 Codex 的 JSON 事件翻译成一小组界面事件（消息、思考、命令、文件修改、计划、提示、轮次结束），追加写入 `events.jsonl`，然后通知订阅者。SSE 接口在同一个事件循环 tick 内完成“回放 + 订阅”，不会漏事件；浏览器重连时带 `Last-Event-ID`，只补发缺失部分，前端再按序号去重。
- **成果判定用工作区快照比对**（路径 + 大小 + 修改时间），而不是依赖 Agent 的 `file_change` 事件：Agent 经常用 shell 重定向、Python 脚本生成文件，这些不会产生文件修改事件。

## 模型代理（`server/llmProxy.js`）

Codex 的模型地址指向 `http://127.0.0.1:<port>/llm/v1`，由服务端转发到真实接口：

- 只保留 `type` 为 `function` / `custom` 的工具，去掉 `reasoning.effort`；其余请求体原样转发，响应以流的方式透传。
- 请求体预算（`shrinkToFit`）：超过预算时按“信息价值由低到高”裁剪——先把最旧的图片换成一句文字说明（只换到够用为止，最新的图片尽量保留），仍超限再截掉过长工具输出的中段（保留首尾），最后压缩最旧条目里的长文本。第三步是边界测试时补上的：Codex 自己已把每条工具输出限制在约 4 KB，第二步几乎不会触发，而多轮会话里反复重写的大段脚本会让纯文本历史同样逼近上限。压缩时不删除条目（工具调用与输出必须成对）、工具参数保持合法 JSON、不动加密的推理条目、保留开头的指令和最近 8 条。之所以放在代理而不是只靠提示词约束 Agent：thread 历史由 Codex 保存并在每次请求时整体重发，一旦某次超限，这个会话之后的每一次请求都会失败，必须有一个能让“已经超限的会话”恢复的机制。提示词（AGENTS.md）里同时提醒 Agent 不要逐张查看图表，作为第一道防线。
- 真实密钥只在这里加到请求头。Codex 的配置文件里写的是环境变量名，环境变量里放的是每次启动随机生成的代理令牌；代理只接受来自本机回环地址且带该令牌的请求，所以它不会成为一个对外开放的免费模型中转。
- Codex 的 `shell_environment_policy` 另外把该令牌从 Agent 执行命令的环境里排除（已验证 `env | grep` 结果为 0）。

取舍：多了一跳转发和一处需要维护的兼容逻辑；换来的是不必改动或分叉 CLI，适配点集中在两个可单测的纯函数（`sanitizeResponsesBody`、`shrinkToFit`）里，换平台时只需改这里。

## 执行与隔离

- 以 `--dangerously-bypass-approvals-and-sandbox` 运行：容器内无法启用 Codex 的 Landlock/seccomp 沙箱，而无人值守的 Web 场景也无法逐条人工审批。隔离交给 Docker 容器：非 root 用户、应用代码只读、数据只在 `/data` 卷。
- “停止”和超时向 Codex 发 SIGTERM，由它终止自己正在执行的命令。实测发现 Codex 把每条命令放在独立的进程组里，所以单靠“杀 Codex 的进程组”够不着这些命令；为了不依赖 Codex 的自觉，每个会话的进程都继承一个会话标记环境变量，服务端在轮次结束、停止和超时强杀时按标记扫描 `/proc` 清理残留（`sweepSessionProcesses`）。
- 同一会话同一时刻只允许一轮在跑（避免两个 Agent 同时改一个目录）；全局并发有上限。
- 文件接口统一经过 `resolveInWorkspace`：拒绝 `..`、绝对路径、指向工作区外的符号链接。
- 预览 Agent 生成的 HTML 时，响应头带 `Content-Security-Policy: sandbox ...`，iframe 也带 `sandbox`，页面在不透明源里运行，无法调用工作台接口。聊天和 Markdown 预览经过 DOMPurify 净化。

## 故障处理

见 README 的“异常情况的处理”表。两点补充：

- 服务正常停止（SIGTERM）时会终止正在运行的 Agent，但故意不写入“失败”事件，而是保留 `running` 状态，由下次启动统一标记为“已中断”——这样用户看到的是“服务重启打断了任务”，而不是一个误导性的 Agent 错误。
- Codex 流中的顶层 `error` 事件可能只是“正在重连”之类的暂时性提示，所以它只作为提示展示；一轮是否失败由 `turn.failed` 事件和进程退出码共同决定。

## 如果继续做

1. 每会话一个容器（或 gVisor/Firecracker），密钥放到容器外的网关，解决会话间隔离和 `/proc` 读取问题。
2. 改用 `codex app-server` 协议，获得逐字流式、命令增量输出、运行中追加指示和人工审批。
3. 消息排队、任务完成的浏览器通知、会话搜索与归档、工作区版本快照（每轮自动 git commit，支持回滚）。
4. Office/PDF 在线预览，端口转发以便预览 Agent 启动的 Web 服务。

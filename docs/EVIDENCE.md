# 运行结果与验证证据

以下内容全部来自一次真实运行（2026-12-26 23:43 – 12-27 00:03，Codex CLI 0.180.0，模型 `linext-5.3-luna`），在浏览器里操作 `docker compose` 启动的工作台完成。原始材料都在 [`evidence/`](evidence/) 下：截图、每个会话的原始事件日志 `events.jsonl`、会话元数据 `meta.json`、Agent 产出的成果文件 `workspace/`。

演示用的输入和提示词见 [`demo/README.md`](../demo/README.md)；[`demo/agentdesk-demo.mp4`](../demo/agentdesk-demo.mp4) 是之后另外录的一遍完整流程的演示视频（两个新会话，带分步字幕，制作方式见 demo/README.md）；下面的时间线、截图和日志记录的是最初那次运行。

## 时间线

三个会话的各轮起止时间取自事件日志（本地时间），可以看到会话 A、B 的前两轮是**同时运行**的：

| 会话 | 轮次 | 用户消息（节选） | 起止 | 结果 |
|---|---|---|---|---|
| A 代码任务 | 1 | 开发番茄钟网页小工具 + README | 23:43:39 → 23:46:44 | 完成，12 条命令，产出 2 个文件 |
| B 日常工作 | 1 | 上传销售 CSV：查数据质量、分析趋势异常、画图、写报告 | 23:44:05 → 23:50:09 | **失败**：平台返回 413（见“一次真实故障”） |
| — | — | *修复代理，重建镜像并重启容器* | 23:52 左右 | 两个会话及历史完整保留 |
| B 日常工作 | 2 | 点击“让助手接着做” | 23:53:26 → 23:56:30 | 完成，产出 report.md 等 17 个文件 |
| A 代码任务 | 2 | 修改意见：浅色主题 + 今日完成计数 | 23:53:59 → 23:56:49 | 完成，修改 2 个文件 |
| — | — | *再次重建并重启容器* | 23:58 左右 | — |
| B 日常工作 | 3 | 追问：基于报告写一封给销售总监的邮件草稿 | 23:59:28 → 00:02:10 | 完成，新增 email.md |
| C 异常演示 | 1 | 写并运行一个要跑 5 分钟的脚本 | 23:59:41 → 00:00:07 | 用户点击“停止” |
| C 异常演示 | 2 | 继续写完并运行 | 00:00:24 → 00:02:15 | `docker compose restart` 打断，标记为“已中断” |

## 1. 代码开发任务及后续修改（会话 A）

- 过程时间线：助手的说明、每条命令及其成败、最终总结和“本轮成果”。
  ![](evidence/01-code-task-timeline.jpg)
- 成果直接在右侧预览里运行（点击“开始”后倒计时正常走动）。
  ![](evidence/02-code-task-preview.jpg)
- 提出修改意见后（此时容器已重建过一次），助手在同一上下文里继续：换成浅色主题，新增“今日已完成 N 个番茄”。
  ![](evidence/03-code-task-followup-preview.jpg)
- 成果文件：[`pomodoro.html`](evidence/sessions/code-task-pomodoro/workspace/pomodoro.html)、[`README.md`](evidence/sessions/code-task-pomodoro/workspace/README.md)；原始事件日志：[`events.jsonl`](evidence/sessions/code-task-pomodoro/events.jsonl)。

## 2. 日常工作任务及后续追问（会话 B）

输入是 [`demo/sales_2026.csv`](../demo/sales_2026.csv)（590 行订单，我在里面埋了三处问题：一笔 5000 件的异常大单、一笔负数量订单、华北 7–8 月销量骤降）。

- 助手完成数据质量检查、趋势与异常分析、3 张图表和管理层报告，三处问题都被找出并在报告里说明了处理口径。报告在右侧渲染，图表内嵌显示。
  ![](evidence/07-analysis-report-preview.jpg)
  ![](evidence/08-analysis-report-chart.jpg)
  ![](evidence/09-analysis-report-heatmap.jpg)
- 追问“写一封给销售总监的邮件草稿”，助手基于同一会话里的分析结果完成，并指出了需要我替换的占位内容。
  ![](evidence/12-analysis-followup-email.jpg)
- 成果文件：[`report.md`](evidence/sessions/analysis-task-sales/workspace/report.md)、[`email.md`](evidence/sessions/analysis-task-sales/workspace/email.md)、[`analysis.py`](evidence/sessions/analysis-task-sales/workspace/analysis.py)、`charts/`、`outputs/`；原始事件日志：[`events.jsonl`](evidence/sessions/analysis-task-sales/events.jsonl)。

## 3. 一次真实故障：413 请求体过大，以及会话如何恢复

这不是刻意安排的演示，而是会话 B 第一轮真实撞到的问题，过程本身说明了异常处理是否可用。

1. 助手画完图后用 `view_image` 逐张检查并反复修图，图片以 base64 进入对话历史，请求体涨到约 2.3 MB，平台返回 `413 请求体过大`。Codex 重试 5 次后放弃。
2. 工作台把这一轮标记为失败并显示原因；已生成的 16 个文件原样保留。重建镜像、重启容器并刷新页面后，会话、失败记录和文件都还在：
   ![](evidence/05-failure-413-persisted-after-restart.jpg)
3. 定位后在模型代理中加入“请求体预算”（`shrinkToFit`），随后在**原会话**点击“让助手接着做”。代理把同一个 thread 的历史裁到了预算以内，第 2 轮当时的日志是 `request 2258 KB over the 977 KB budget; trimmed images:9 -> 663 KB`。那个容器随后被重建，日志没有保留；[`server-log-excerpt.txt`](evidence/server-log-excerpt.txt) 里留存的是第 3 轮（追问邮件草稿）时同一会话的同类记录：
   ```
   [llm-proxy] request 2280 KB over the 977 KB budget; trimmed images:9 -> 684 KB
   ```
4. 助手接着已有成果写完了报告，没有从头重做：
   ![](evidence/06-analysis-recovered-and-done.jpg)

## 4. 多会话、离开后回来

- 并行：见上面时间线，A、B 两个会话的第 1 轮和第 2 轮都是重叠运行的；侧栏分别显示各自状态。
- 持久化：整个过程中容器被**重建 2 次、重启 1 次**，页面多次刷新。每次回来三个会话的标题、完整过程、文件都在，并且都能继续对话（A 的第 2 轮、B 的第 2、3 轮都发生在容器重建之后，使用的是同一个 Codex thread，thread id 见各会话的 `meta.json`）。

## 5. 停止与重启中断（会话 C）

- 运行中点击“■ 停止”：进程组被终止，时间线显示“已停止”，已产生的文件保留。
  ![](evidence/10-stop-task.jpg)
- 任务运行中执行 `docker compose restart`：页面自动重连（没有手动刷新），该轮显示“任务被中断”并提供“让助手继续”，侧栏状态为“已中断”；另外两个会话不受影响。
  ![](evidence/11-interrupted-by-restart.jpg)

## 6. 接口层检查

[`api-checks.txt`](evidence/api-checks.txt) 是对运行中服务的实际请求结果：

| 场景 | 结果 |
|---|---|
| 会话运行中再次发送消息 | 409 `该会话正在执行任务…` |
| 路径穿越（`../../etc/passwd`、URL 编码的 `..`） | 400 `非法的文件路径` |
| 不存在的会话 / 文件 | 404 |
| 空消息 | 400 |
| 不带令牌或带错误令牌访问模型代理 | 403 |
| 预览 HTML 的响应头 | `Content-Security-Policy: sandbox …` |

同一文件第 8 项：在最终镜像里让 Agent 自己执行检查命令，结果为 `token=0 key=0 base=0 cfg=0`——它的命令环境里没有代理令牌、没有真实密钥和接口地址，Codex 配置文件里也没有密钥。（如 README“已知限制”所述，这不等于强隔离：同一容器内仍可通过 `/proc` 读取服务进程的环境。）

## 7. 边界情况实测

[`edge-cases.txt`](evidence/edge-cases.txt) 记录了 37 项针对运行中容器的实测及结果，要点：

| 类别 | 验证了什么 |
|---|---|
| 进程与生命周期 | 停止时 Agent 正在执行的命令被终止；中途停止、重启中断后的会话都能带着上下文续接；后台残留进程被清理；运行中删除会话；单轮超时；并发上限 |
| 配置错误 | 未配置、Key 错误、接口不可达时的提示；Key 修好后原来失败的会话可继续 |
| 文件 | 含中文、空格、`#`、`%20` 的文件名在上传、预览、下载、打包中保持一致；超限上传；伪造文件名的路径穿越；HTML 预览的沙箱响应头 |
| 接口与界面 | 标题中的 HTML 按纯文本显示；非法 JSON；事件流断点续传；无效会话链接回退；重命名与删除；两个客户端同时订阅同一会话 |
| 重试 | Key 修好后点“从头重试这条消息”，原消息重发并成功（[截图](evidence/14-retry-after-fixing-key.jpg)） |
| 从零部署 | 完全按 README：干净克隆 → 复制 `.env` → `docker compose up -d --build` → 在浏览器完成一轮真实任务 |
| 浏览器行为 | 两个标签页看同一会话内容一致；任务运行中关掉标签页，回来后过程完整；拖拽上传；三种宽度下的布局（[截图](evidence/17-narrow-layouts.jpg)） |
| 强杀与裁剪 | 真实 Codex 被冻结、或 CLI 无视终止信号时，超时和停止仍能强杀并清理；请求体裁剪的三个步骤在真实会话中触发后，平台接受、助手回答正确 |

缺少配置时的界面（顶部横幅，发送时给出具体原因，输入内容保留）：

![](evidence/13-missing-config-banner.jpg)

测试中发现并修复了 7 处问题（长文本历史仍会撞上请求体上限、进程清理的兜底、固定 Codex 版本、默认只监听本机、超时提示文案、“修改文件”步骤样式错乱、窄屏布局），详见该文件末尾。

## 8. 单元测试

[`unit-tests.txt`](evidence/unit-tests.txt)：在 Linux 容器内运行 `node --test`，11 项全部通过，覆盖路径安全（含符号链接逃逸）、文件快照比对、文件名净化、Codex 事件翻译、请求体适配与裁剪。

## 没有验证的部分

- 没有做长时间稳定性和大量会话下的性能测试。
- 拖拽上传是用脚本派发的拖放事件验证的，不是真实的鼠标拖拽；窄屏布局是用固定宽度的内嵌框架验证的，没有在真实手机或触屏上测试。
- 历史压缩会让助手“记不清”很早的细节，这对回答质量的影响没有评估（有意不测），只验证了会话不会因此出错。
- README 里“同一浏览器开 6 个以上标签页会受连接数限制”是按浏览器的通用规则写的，没有实测。
- 只在 Windows 11 + Docker Desktop（linux/amd64）上构建运行过。

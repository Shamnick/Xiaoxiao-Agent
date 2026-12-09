# 混合 Agent：哪些决定交给模型，哪些不能

Xiaoxiao 保留 Node.js 自研执行循环。模型可以根据结果调整计划；**是否提交一个可能收费的新任务，由本机工作流决定，不交给模型猜。** 这种分工不需要替换模型协议，也不依赖 LangChain 或 LangGraph。

| 公开机制 | 在 Xiaoxiao 如何取舍 |
| --- | --- |
| [Claude Code：模型与工具的执行循环](https://code.claude.com/docs/en/how-claude-code-works) | 已有：模型选工具，宿主校验参数、审批写入、记录结果。文件写回核对证明内容匹配，不代表通过了项目测试。 |
| [Google Gemini CLI：循环检测](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/services/loopDetectionService.ts) | 0.6.23 新增：连续两次单项工具调用失败，第三次仍是同名同参时不再执行。忽略服务商调用 ID 和对象键顺序，保留数组顺序。正常成功、不同操作或新的用户要求不沿用之前的连续失败计数。并行读取组仍由总步数限制保护。这是本项目自己的规则。 |
| [Google ADK：显式工作流](https://google.github.io/adk-docs/agents/workflow-agents/) / [LangGraph：持久化执行](https://docs.langchain.com/oss/javascript/langgraph/durable-execution) | 0.6.23 把图片、视频的提交、查询、取消分成不同执行路径。断线后不重放整个生成步骤；恢复使用原任务回执，不从聊天文本猜测服务端状态。 |
| [OpenAI Agents SDK：Tracing](https://openai.github.io/openai-agents-python/tracing/) | 已有本机工具记录、模型用量和媒体运行指标。下一步是给用户可发起的跨模态任务一个统一运行编号，串起审批、模型调用和交付物。尚未实现统一追踪，不上传会话遥测。 |

这些是公开资料中的设计模式，不是对 ChatGPT、Claude 或其他产品私有后端的判断。

## 生图中断后怎么继续

1. 从创作历史打开原任务。只有服务返回同一 API 范围内、可安全持久化的查询路径时，才有「继续查询原图片」。
2. 点击后用原连接和模型查询；连接配置的模型或地址已改动时，不发送该查询。原来的参考图不需再次上传。
3. 「继续查询」不会创建新任务；「重新生成」是另一次提交。提交结果未知时，先查服务商记录。软件不能替服务商判断或保证是否计费。
4. 图片和历史在同一 IndexedDB 事务内写入，写入成功后释放回执。只有同步响应、查询地址含签名参数、或任务尚未取得可恢复的地址时，不能保证重启后找回；带签名参数的同源查询仍可在当次运行使用。

## 复现与边界

- `npm test`：覆盖同参连续失败、正常调用、用户插话、服务明确拒绝、提交不明、终止状态、连接范围以及签名查询地址不落入回执。
- `node scripts/image-recovery-smoke.cjs`：临时目录、本地模拟 HTTP 服务和真实 Electron 进程；拿到回执后强制终止应用，重启、阻止改过模型的查询，然后取回并核对 PNG 原始字节。另验证丢失提交响应时取消重新提交。视频对应 `node scripts/video-recovery-smoke.cjs`。
- 没有全局“恰好一次”保证；服务商可能不提供任务号或永久保存结果。此版本没有新增语音重启续查、跨设备恢复或自动串联图像、视频和语音的工作流。

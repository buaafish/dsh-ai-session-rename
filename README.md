# dsh-ai-session-rename

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的插件：**右键会话 → 根据对话内容重新命名**。

读取这个会话里你自己发过的消息，用这个会话**当前使用的模型**生成一个简短标题，写回成会话标题。名字比内置的自动标题更长、更具体（中文约 8–14 字）。

## 装

已发布到 [npm](https://www.npmjs.com/package/dsh-ai-session-rename)。两种装法，任选一种：

- **图形化（桌面应用内）**：打开「插件管理」页，在安装框里填 `dsh-ai-session-rename`，不用开终端。
- **命令行**：`dsh plugin --profile <profile> add dsh-ai-session-rename`，`<profile>` 按你在用的界面填——`dsh web` 填 `web`，桌面应用（Electron 版）填 `desktop`。

不从 npm 装、或本地改代码调试时，安装框里改填下面其中一条（命令行把包名换成同一条）：

- **GitHub 预构建包**——不用克隆、不用装依赖：`https://github.com/buaafish/dsh-ai-session-rename/releases/latest/download/dsh-ai-session-rename.tgz`
- **本地目录**：`<本仓库绝对路径>`

装完**刷新页面**菜单项就出现；`index.js` 那部分要重启一次应用才加载。

卸载走「插件管理」，别手动删目录。命令行：`dsh plugin --profile <profile> remove dsh-ai-session-rename`。

## 用

两种方式，同一份实现：

1. **侧边栏右键**：在会话列表里右键某个会话 → 「根据对话重新命名」（排在「重命名」下面）。
   顶部先出现「正在根据对话生成标题…」，成功显示「已重命名为「…」」，失败给出**中文**的具体原因（模型调用失败、标题为空、撞到输出上限、会话已关闭等分别提示）。

2. **对话里直接说**：让 agent 调工具 `session_rename_ai`。它只能改**当前**会话，传别的会话 id 会被拒绝，避免 agent 悄悄改掉你没在看的会话。

## 标题长什么样

- 中文 / 日文 / 韩文约 **8–14 字**，其它语言约 3–6 个词。
- 一行纯文本：不带引号、编号、Markdown、emoji、句尾标点。
- 描述具体话题或任务，不写「聊天」「对话」这类空词。
- 只用真人输入（`source.kind === 'user'`），注入的上下文和目标续轮不算；**你的提问全部原样送进去**，不限条数、不截断长度。

## 用哪个模型

优先用**这个会话自己最后一次请求的路由**，也就是你在会话里选了什么模型就用什么。会话还没发过请求时退回全局默认模型。

生成是一次独立调用（`maxTokens: 96`、温度 0.2、45 秒超时），不会混进会话历史。

## 一个取舍：标题会被锁定

DSH 里显式改标题的事件源是 `user`，而 `user` 源会让自动标题生成**不再调度**这个会话。本插件复用了内置的重命名通路，因此：

- 好处：侧边栏和标签页会像手动重命名一样立刻更新，行为和官方「重命名」一致。
- 代价：这个会话之后不会再有自动标题，直到你再次显式改标题。

「不锁定」只能自己 append 一条 `source: { kind: 'provider', … }` 的标题事件绕过 `rename()`，但那样标题会在下次 `refresh()` 时被 provider 覆盖，反而更不可控，所以没这么做。

## 可调参数

都在 `index.js` 顶部：

| 常量 | 默认 | 作用 |
|---|---|---|
| `MAX_OUTPUT_TOKENS` | 512 | 生成上限（推理模型的思考 token 也计入同一预算，96 不够用） |
| `TIMEOUT_MS` | 45000 | 单次调用超时 |
| `MAX_TITLE_CHARS` | 24 | 标题硬截断 |
| `SYSTEM_PROMPT` | — | 改风格/长度要求改这里 |

推理档位取模型支持里**最低的一档**（`none`/`minimal`/`low` 优先）：起标题不需要深度思考，高档位只会把输出预算吃光。

输入侧不设上限：不限制消息条数、不截断单条长度、不限制 prompt 字节数。

## 结构

```
index.js          Host 端：POST /api/ai-session-rename 生成标题 + session_rename_ai 工具
client.js         Client 端：右键菜单项、自有图标、生成中/失败提示
cordis.patch.yml  把插件插进 Loader
locale/*.json     插件列表里的名称与描述（en / zh）
docs/DETAIL.md    插件详情页文档
icon.svg          插件图标
```

两个入口共用 `generateTitle()`，标题逻辑不重复实现。写入交给内置 `remote.session.rename`（会恢复冷会话、校验标题、更新投影），自己再写一遍只会多一条不一致的路径。

## 已知限制

- 生成失败时不会自动重试。
- 会话里一条用户消息都没有时无法命名。
- 会话没记录模型路由、也没配置默认模型时会明确报错。
- 对话很长时整段都会送进模型：不裁剪，所以慢一点、也更费 token；40 条 / 2000 字这类裁剪已经在 0.1.2 去掉了。

## License

MIT

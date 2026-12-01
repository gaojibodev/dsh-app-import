# dsh-app-import

把 **DeepSeek App / 网页版会话导出包**（`deepseek_data-*.zip`）导入 **DeepSeek Harness（DSH）** 的会话里。

支持两种形态：

| 形态 | 结果 |
| --- | --- |
| **完整导入** | 每个提问一个 turn，写入你的原话、助手回复、图片、工具调用标记 |
| **机械摘要** | 只写一个 turn，内容是整段会话的机械摘要（与 DSH `/digest` 同一套渲染器） |

机械摘要会被包在 `<compacted-summary>` 信封里，和 DSH 自己的压缩检查点格式一致，所以之后的 `/digest` 会把它当作既有摘要继续携带，而不是当成你说过的话。

## 为什么需要它

DSH 的会话日志是 `session.v4.jsonl.zstd`：一串 zstd 帧，每帧解压后是 JSONL，第一行是会话头，之后每行是一个事件，事件的 `seq` 必须从 0 开始连续。

DSH 官方插件 `dsh-deepseek-chat-import` 导入时会**新建**会话；本工具解决的是另一个场景：把导出的历史**追加到已有的会话**里，并按需压缩成摘要，避免几个月的老对话继续占上下文。

## 要求

- Node.js **24 或更高**（用到 `node:zlib` 的 zstd 接口）
- 没有任何第三方依赖
- 执行 `--apply` 前请**完全退出 DSH**：运行中的 app 会一直持有会话文件

## 安装

```bash
git clone https://github.com/gaojibodev/dsh-app-import.git
cd dsh-app-import
```

## 配置

复制示例并改成你自己的路径：

```bash
cp dsh-import.config.example.json dsh-import.config.json
```

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `dshRoot` | `$DSH_HOME` 或 `~/.dsh` | DSH 的数据根目录 |
| `sessionsRoot` | `<dshRoot>/sessions` | 会话库 |
| `objectsRoot` | `<dshRoot>/attachments/v1/objects` | 附件内容寻址库 |
| `workspaceRegistry` | `<dshRoot>/storages/workspace.json` | 工作区登记表 |
| `workspacePath` | 当前目录 | 目标工作区路径 |
| `zipDir` | `./网页版对话` | 存放导出 zip 的目录 |
| `archiveDir` | `<zipDir>/_已导入归档` | 导入后归档目录 |
| `mapFile` | `./_session-map.json` | 记录每个 App 会话的映射与基线 |
| `digestDir` | 当前目录 | 摘要 md 的输出目录 |
| `digestCore` | 自动探测 | `digest-core.cjs` 路径（来自 [dsh-mech-compact](https://github.com/gaojibodev/dsh-mech-compact)） |
| `systemHeadSession` | 空 | 新建会话时用来复制系统提示头的既有会话 id |

配置查找顺序：`--config <file>` → `./dsh-import.config.json` → `~/.dsh-import.json`。缺省的键一律按上表推导，所以只写你要改的那几行也可以。

## 用法

```bash
node bin/dsh-import.js                 # 自动挑 zipDir 里最新的 zip，只列计划
node bin/dsh-import.js --zip <file>    # 指定 zip
node bin/dsh-import.js --apply         # 真正写入
node bin/dsh-import.js --print-config  # 打印实际生效的路径
```

交互流程：

1. 列出导出包里的所有会话，已映射过的会标出目标会话
2. 输入编号选择，支持 `1,3` 和 `2-4`
3. 为每个会话选目标：`编号`（追加到该会话）、`n`（新建会话）、`s`（只导出摘要文件）
4. 选形态：`1` 完整导入，`2` 机械摘要（默认）

最后打印计划（事件数、轮数、token 估算），`--apply` 才落盘。

## 写进会话的东西

完整模式每个提问写一组事件：

```
turn/start → step/start → user/message → assistant/message → step/end → turn/end
```

- `user/message` 里是块数组：图片在前（`image` 块，指向附件库），文字在后
- `assistant/message` 的 source 固定为 `deepseek-chat-export`，表示这不是模型现场生成的
- 有工具调用时补 `tool/call` / `tool/result`，`sourceEventSeqs` 指回对应的 call

摘要模式一个 turn 写五条事件，`user/message` 的正文是：

```
【App 会话导入 · 标题 · N 轮 · 机械摘要】

<compacted-summary>
## 机械压缩摘要（规则生成，未调用模型）
...
</compacted-summary>
```

## 安全设计

- **默认 dry-run**：不加 `--apply` 只打印计划，不碰会话
- **写入前自检**：`seq` 必须连续、时间不许倒退，任何一条不满足就整批放弃，会话文件原样不动
- **同一次导入多个会话到同一目标**：后一批会接着前一批的 `seq`/`turn`/时间往下排；这是必须的，否则两批共用编号会让日志直接读不出来
- **先备份再写**：`--apply` 会把目标会话拷到 `_backup-import-<时间戳>/`
- **幂等基线**：`_session-map.json` 记录每个 App 会话上次导入到哪条消息，下次只追加新的部分

## 已知限制

- 只认官网导出包的结构：`chat_session_index.json` + `chat_sessions/<id>.json` + 图片条目
- “只导入新增部分”依赖 `_session-map.json`；文件丢了就按整段重新导入
- 新建会话需要 `systemHeadSession` 配置，否则只支持追加
- 写入的日志格式跟随 DSH v4。DSH 升级存储格式时要跟着改

## 相关

- [dsh-mech-compact](https://github.com/gaojibodev/dsh-mech-compact) — `/digest` 机械压缩插件，本工具的摘要渲染器来自它
- [dsh-composer-plugins](https://github.com/gaojibodev/dsh-composer-plugins) — DSH 输入框插件合集

## License

MIT

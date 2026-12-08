# 自迭代实验 2026-12-08 → 12-09 14:00 CST

分支 `exp/self-iterate-20261208`（从 3d888a3 开出），不合 main、不推送。实验的规则和进度记在作者自己的 Trace Canvas 上。
按 Autopilot 跑：决定依据作者的决策规则（文中的 H/R 编号）和以往的决定，每个决定在线上记一条。
测试一律用临时数据目录（`TRACE_CANVAS_HOME=<scratchpad 里的临时目录>`，与 test/run.mjs 的做法相同）。

## 第 1 轮：数据读写层

### 发现

| # | 严重程度 | 问题 | 复现 | 状态 |
|---|---|---|---|---|
| 1 | 丢数据（整张画布） | data.json 被截断、为空或不是 JSON 对象时，`readData` 返回空画布；下一次写入（钩子、页面、`log`、sync）会用空画布覆盖整个文件 | 见下方 A | 已修 734f97a |
| 2 | 丢数据（一次写入） | `withLock` 等满 4 秒就删掉别人的锁，即使持锁进程还活着、正在写；持锁进程随后的写入覆盖等待者的写入。子 agent 另测：6 万条记录、20 个并发写入者，旧代码丢 4 条，现在 0 条 | 见下方 B | 已修 a488a61 |
| 3 | 崩溃（页面打不开） | #1 修复之后，页面服务的 3 处后台读取（10 秒定时器、watchFile、启动时）遇到坏文件会抛错，服务直接退出；页面拿到 500 后又把已经显示的线全部清掉（1 条变 0 条） | `echo '{"thr' > $TRACE_CANVAS_HOME/data.json; trace-canvas serve --port 4799` | 已修 64712c8 |
| 4 | 卡死 | `.lock` 是一个旧的普通文件或非空目录时，所有写入以 100% CPU 无限空转（rmdir 失败被吞掉，循环里不 sleep） | `touch -d '1 hour ago' $TRACE_CANVAS_HOME/.lock; timeout 5 trace-canvas log x` → 124 | 已修 351076f |
| 5 | 错误行为 | MCP 收到 method 不是字符串的请求时不回复，同一批里的其他请求也都不回复，客户端会一直等 | `printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":5}' \| trace-canvas mcp` 没有输出 | 已修 351076f |
| 6 | 错误行为 | 线名是 constructor / __proto__ / toString 时，记录静默落进收件箱 | `trace-canvas log hi --thread constructor` | 已修 351076f |
| 7 | 错误行为（持续） | 导入一条 ts 不是数字的记录后，`find`、`trace_read_thread` 每次都报 Invalid time value | `echo '{"commits":[{"id":"cY","title":"bad","thread":"inbox","ts":"soon"}]}' \| trace-canvas import -; trace-canvas find bad` | 已修 351076f |
| 8 | 两台机器不一致 | 对方机器时钟偏快（或本机偏慢）时，本机在拿到对方版本之后做的修改既不同步出去也不被覆盖，两边一直不一致，直到时钟追上 | 子 agent 的 probe/sync.mjs 里的 S2 | 已修 290935b |
| 9 | 小问题 | 很大的提示词会整段存进会话状态文件（5 MB 的提示词 → 5 MB 的状态文件，每个事件都要整份读写一遍） | 见 2ab60ba 的提交说明 | 已修 2ab60ba（5 MB → 20 KB） |
| 10 | 丢一边的修改 | 同步按整条记录比时间先后：A 改了标题、B 勾了完成，最后只留下一边 | probe/sync.mjs S1 | **没修**：要改同步的语义，已记成 Question |

A（修复前：画布从 2 条记录变成 1 条；修复后：命令报错，文件不变）：
```sh
export TRACE_CANVAS_HOME=$(mktemp -d) TRACE_CANVAS_MAP=/nonexistent; f=$TRACE_CANVAS_HOME/data.json
node bin/trace-canvas.mjs log one --thread L1; node bin/trace-canvas.mjs log two --thread L1
s=$(stat -c%s $f); head -c $((s-5)) $f > $f.cut && mv $f.cut $f
node bin/trace-canvas.mjs log three --thread L1   # 修复前：静默覆盖；修复后：exit 1 并给出原因
```
B（修复前：只剩 `slow`，`fast` 等了 4005 毫秒后写入，随后被覆盖）：
```sh
export TRACE_CANVAS_HOME=$(mktemp -d); S=$PWD/src/store.mjs
node --input-type=module -e "import {mutate,addCommit} from '$S'; mutate(d=>{addCommit(d,{title:'slow'}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,6000);})" &
sleep 0.5; node --input-type=module -e "import {mutate,addCommit} from '$S'; mutate(d=>{addCommit(d,{title:'fast'})})"; wait
```

发现 3–10 来自测试子 agent 的探测（复现脚本在 <scratchpad>/probe/，scratchpad 被清理就没了；关键复现已经写进上表和测试）。每一条我都自己重新复现过，再动手修。子 agent 报的另外几条没有成立：
- `history nonexistent` 返回 0：我复现的结果是返回 1，不成立。
- `merge L --into nope` 会建出新线：这是有意的设计（`newName || target`，合并进一条新线）；`bind` 遇到新名字建线也写在工具说明里。不算 bug。
- 怀疑但没验证：`PUT /api/docs/threads/__proto__`（只在本次写入的内存里生效，JSON 序列化时会被丢掉）；钩子输入缺 session_id 时所有会话都并到 `unknown` 下（Claude Code 总会带 session_id）；MCP 参数类型不对时被静默修正（例如 `thread:{a:1}` 建出名为 "[object Object]" 的线）。

### 修了什么
- 734f97a：只有文件不存在才算空画布；读不出来就抛错，什么都不写。钩子照旧以 0 退出，并把原因写进 hook-errors.log，`doctor` 会显示；命令行以 exit 1 退出并给出原因；页面接口返回 500。
- a488a61：只把超过 15 秒的锁当成被杀进程留下的；等待者不再因为自己等得久而抢锁。
- 64712c8：页面服务的后台读取遇到坏文件时跳过；页面的请求返回 500 并带原因；页面弹出原因，保留已经显示的内容。
- 351076f：残留锁用 rmSync 清理，删不掉就报错；MCP 每条请求都有回复，意外失败返回 -32603；查线只认自己的属性（Object.hasOwn）；导入时把 ts 转成数字、title 转成字符串（用已有的 parseTs）。
- 290935b：同步时本地修改的时间戳至少比本机上次写出的版本大 1。
- 2ab60ba：会话状态里的提示词截到 2 万字。

### 测了什么
- 本轮新增 7 个单元测试（store-server 5 个、ops-mcp 2 个、sync 1 个，其中 store-server 有一个是页面服务的）和 1 个浏览器检查。
- 全量 `node test/run.mjs`：215/215 通过（新增的测试都先在修复前跑过，确认会失败，只有残留锁那一条例外：修复前它会卡死，是用手动复现 `timeout 5` → 124 确认的）。
- 浏览器 `node test/browser/run.mjs`：5/5 通过。hand-copy 里新加的检查在修复前失败（`{"before":1,"after":0,"toast":""}`）。
- 子 agent 的同步脚本：修复后 S2 两边一致，S3/S4/S5 结果不变。
- 手动：20 秒前留下的锁目录，`log` 用 0.06 秒清掉并写入成功。

### 没修的和原因
- 没给写入加 fsync：先 rename 后断电，文件可能为空。现在出这种情况会报错，不会被静默清空；ext4 默认的 auto_da_alloc 会处理「先写后 rename」的情况。真遇到了再加（H1）。
- 锁不记录持有者的 pid：理由见画布上的一条决定。
- #10 按字段合并：会改变同步的语义（目前整条记录「最后写入者赢」），按 H4/H7 记成 Question，等作者定。
- 本轮没有借鉴外部项目。

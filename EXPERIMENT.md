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

## 第 2 轮：派发、大数据量和窄屏下的页面、上次没验证的两项、同步冲突的频率

决定（画布上记了一条决定）：同步规则这一轮不改，先量出冲突实际发生的频率（H1）。轮与轮之间不停（监督方 12/8 的更正）。

### 发现（派发部分来自测试子 agent，都用替身 tmux/ssh/claude 跑，没起过真的 agent；每条我都重新复现过）

| # | 严重程度 | 问题 | 复现 | 状态 |
|---|---|---|---|---|
| 11 | 待办卡住 | 派发失败（ssh 连不上、终端打不开）后，待办仍被记成已分派，之后的派发（包括 `--all`）都把它当成已有人做，再也派不出去 | `STUB_ssh_EXIT=255 trace-canvas dispatch --on otherbox; trace-canvas dispatch --on otherbox` → "Nothing new to dispatch" | 已修 53730a5 |
| 12 | 误报 | 没有终端的机器上，CLI 的 dispatch 只打印命令、什么都不启动（MCP 和页面在同样情况下会用 tmux 启动），待办却已被记成已分派 | `TRACE_CANVAS_PLATFORM=freebsd trace-canvas dispatch`，替身 tmux 收不到调用 | 已修 d046f3d |
| 13 | 误报成功 | 本机会话的工作目录已经不在了，dispatch 仍报「已恢复」，命令 `cd <目录> && claude --resume` 会在 cd 那一步失败 | 会话的 cwd 改成不存在的目录后 `dispatch --json` → action resume | 已修 7dc2589 |
| 14 | 错误行为 | `hand <已合并的线>` 给出的是在已合并的那条线上启动的命令（它的待办早已转到目标线上） | `merge "Line B" --into "Line A"; hand "Line B" --to claude` | 已修 b013d82 |
| 15 | 小问题 | 启动失败、stderr 又为空时，提示里是几 KB 的整条命令，标题还是「No terminal window opened」 | 同 #11 | 已修 1db0750 |
| 16 | 重复启动 | 按待办 id 点名派发两次，会起两个 agent | `dispatch <id>` 两次 | **不修**：点名就是「再派一次」的明确意图（H7）；#11 修好以后，点名也不再是补救失败派发的唯一办法 |
| 17 | 误判 | live 文件里没有 pid 的会话，12 小时内都被当成在运行，待办被交给一个已经死掉的会话 | 子 agent 的 probe2/c6.sh | **没修**：要先查清哪些 agent 写的 live 文件不带 pid，下一轮做 |
| 18 | 怀疑 | tmux new-session 后面接的是 `;` 而不是 `&&` | — | 不修：用真的 tmux 时，后面的 set-option 也会失败，最终仍会报失败 |

子 agent 试过、没有发现问题的：特殊字符（引号、`$()`、反引号、换行、ESC、U+202E、emoji）经过本机终端、ssh→tmux 三层引用、macOS 临时脚本三条路径，`sh -n` 都通过，`$(touch PWNED)` 没有执行；12 万字符的标题；hand 的各种错误输入。

### 页面：大数据量和手机窄屏（合成数据，临时数据目录，无头 Chrome；脚本在 scratchpad/big/run.mjs）

| 记录数 / 线数 | 视图 | 桌面 1440 宽 | 手机 390 宽 |
|---|---|---|---|
| 2 万 / 150（5 MB） | 分支视图第一次打开时卡住 | 1.5 秒 | 54 毫秒（页面已加载过） |
| 4 万 / 200（10 MB） | 分支视图第一次打开时卡住 | 3.2 秒 | 0.39 秒 |
| 4 万 | 时间线 / 画布 | ≤ 17 毫秒 | ≤ 3 毫秒 |
| 4 万 | JS 堆 | — | 284 MB |

- 页面没有报错；两种宽度都没有横向溢出；搜索框在 390 宽度下可见。
- **上次没验证的第 2 项（搜索框拆词在手机宽度上）：已验证。** 390 宽度下输入「1717 Record」（顺序和记录里的相反），4 万条里亮起 14 条，都是含 1717 的记录（按子串匹配，17170–17179 等也算在内），和桌面结果一致。
- 分支视图在 4 万条时第一次打开要卡 3 秒，这是性能问题，不是 bug。按 H1 暂不优化，留到接近这个规模时再做（和上次评估的档 2 同一时间点）。
- 顶部芯片「全部 197」，但造了 200 条线：这个数是去掉已合并、隐藏的线之后的个数，没查清 197 是不是对的。

### 上次没验证的第 1 项：同步仓库的自动打包（scratchpad/gc/run.mjs）
本地临时 bare 仓库，合成 10 MB 画布，连续 60 次真实 `runSync`，每次改 50 条记录：
- 第 36 次同步时触发（打包前有 148 个松散对象；git 是抽样估计，阈值 100 时实际在一百多个时触发）。触发打包的那次同步用了 3.6 秒，平时约 1.4 秒。`.git` 从 19.0 MB 降到 1.2 MB。
- 提交数连续（打包前后都在增长），历史没有丢。脚本最后的 fsck 因为我写错了参数（`-q`）没有跑成，所以连通性只看了提交数，没做 fsck。
- **已验证**：大小接近真实的快照下，自动打包会触发，而且有效。

### 同步冲突的频率：没做成
想只读回放 ~/agent-map 的提交历史来数「两台机器在两次同步之间改了同一条记录」的次数（脚本 scratchpad/conflicts.mjs，只输出计数），运行时被自动模式的权限分类器拦下了（判为越权访问）。我没有绕过它。需要作者决定要不要放行这次只读访问；放行后一条命令就能跑出结果。

### 测了什么
- 单元测试 220/220（本轮新增 5 个：dispatch 4 个、cli 1 个；每个都先在修复前跑过、确认会失败）。
- 本轮没有动页面代码，所以没有重跑浏览器测试。
- 进程：我和子 agent 起的进程没有残留。残留的 Chrome 是 19 天前和 1 天前别的会话起的，没动。

### 借鉴
本轮没有借鉴外部项目。

## 第 3 轮：live 会话误判、MCP 参数类型、缺 session_id 的钩子、借鉴调研

### 发现和修复
| # | 严重程度 | 问题 | 复现 | 状态 |
|---|---|---|---|---|
| 19 | 错误行为 | MCP 的文本参数传成对象时被转成字符串：`trace_log {thread:{a:1}}` 建出一条叫 "[object Object]" 的线；`links:"http://x"` 被静默丢掉 | 见 test/ops-mcp.test.mjs 最后一个测试 | 已修 50b976f |
| 20 | 错误行为 | 钩子输入没有 session_id 时，所有这类会话都记到同一个 "unknown" 下：一个会话、一条线、一个 live 条目 | `echo '{"hook_event_name":"UserPromptSubmit","cwd":"/tmp","prompt":"..."}' \| trace-canvas hook` 两次，cwd 不同 | 已修 34aa050 |
| 17 | 误判 | （第 2 轮遗留）live 文件没有 pid 时，12 小时内都当作在运行 | — | **不修**：这是有意的取舍（live.mjs 的注释写明了），pid 拿不到时没有更好的信号；也只在人为构造的场景里出现过。候选借鉴见下 |

- #19 的第一版做了完整的类型校验，结果改变了 `trace_tasks` 的 `ids` 原有的宽松行为，有现成测试守着它（dispatch-chain.test.mjs）。我收窄到只修 bug 本身：文本传成对象或数组就拒绝，数组参数传了单个文本就当作一项（decision，依据 H7）。

### 借鉴（调研子 agent，只读公开页面）：本轮都不落地
没有对应到已经实际发生的问题，按 H1 不落地（decision）。按性价比排好，作为最终报告的候选：
1. 写入前保留几份带时间戳的备份，读不出来时提示最近一份能用的备份（Redis 持久化文档：https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/ ）。对应 #1 损坏之后的恢复。代价：每次写都备份，写盘量翻倍，所以要限制频率，例如每小时最多一份。
2. 用 tmux 窗格的前台命令（`#{pane_current_command}`）判断 agent 还在不在，而不只看心跳文件（firstmate 的 tmux 后端文档：https://raw.githubusercontent.com/kunchenguid/firstmate/master/docs/tmux-backend.md ）。对应 #17。
3. fsync，加上对所在目录的 fsync（SQLite 原子提交：https://www.sqlite.org/atomiccommit.html ）。对应断电后 data.json 可能为空。
4. 锁目录里写持有者的 pid 和主机名（proper-lockfile：https://github.com/moxystudio/node-proper-lockfile ）。第 1 轮因为新旧版本混用的风险没有做。
5. 按字段的时间戳合并（Figma：https://www.figma.com/blog/how-figmas-multiplayer-technology-works/ ），以及取见过的最大时间戳再加机器名（HLC，James Long：https://jlongster.com/using-crdts-in-the-wild ）。就是待定的 Question，等冲突频率的数据。
- 没有借的：beads 现在用 Dolt 存储，是重依赖；supervisord 的 STARTING 状态，「启动失败就回滚」已经用更简单的方式做了（53730a5）。

### 测了什么
- 单元测试 222/222（本轮新增 2 个，都先在修复前跑过、确认会失败）。
- 进程：没有残留。

## 第 4 轮：会话记录解析、逐行 JSON 的读取、config.json，页面服务的 HTTP 接口

### 发现和修复（我自己找的）
| # | 严重程度 | 问题 | 复现 | 状态 |
|---|---|---|---|---|
| 21 | 捕获失败 | 会话记录里出现一行合法 JSON 但不是对象的内容（`null`、`42`），或者回复内容里有一个 null 块，整份记录的解析就抛错，这个会话捕获失败；非字符串的文件路径也会被收进去 | 见 test/ops-mcp.test.mjs 的 "a transcript with odd lines" | 已修 4db08fa |
| 22 | 同步失败 | 同一类问题还在另外 5 处逐行读取里：读别的机器同步文件的 sync（一行 `null` 就让整次同步失败）、token 统计、最近一条回复、Codex 的复盘、live 的尾部读取 | 在 `canvas/lab.jsonl` 里插入一行 `null` 后同步 | 已修 29dc8a5（store.mjs 里一个共用的 jsonLine，6 处都改用它） |
| 23 | 丢设置 | config.json 是原地写入的（被杀会留下半截文件）；读不出来时被当成空的，下一次保存任何一项设置都会把整个文件覆盖成只有这一项：手机令牌、map、homeId 全部丢失，丢了 homeId 之后同步还会拒绝写入 | `echo '{"lang":"zh","homeId":"abc","map":"/x"' > config.json; trace-canvas lang en` → 只剩 `{"lang":"en"}` | 已修 58e755f（先写临时文件再 rename；读不出来就报错、不写；只读时照旧退回默认值） |

- 看过但不修：MCP 的 `trace_capture_session` 接收的 `session_id` 可以带 `../`，从而读到别的 .jsonl 文件。调用方是本机同一个用户的 agent，它本来就能直接读这些文件，不跨越权限边界。
- 看过但不修：另外 29 处原地 `writeFileSync`（会话状态、live、同步状态等）。读不出来时它们都只是退回默认值，影响限于单个会话或一次显示，下一次写入就会自愈。
- 实测锁的余量（scratchpad/gc/run.mjs，合成数据，临时仓库）：一次同步（锁里跑 syncDocs，加上锁外的 git）10 MB 时约 1.3 秒，52 MB 时约 6.5 秒，大致线性。按这个比例，133 MB 时约 16 秒，持锁的部分会接近第 1 轮定的 15 秒残留上限；余量十几倍。旧代码（等 4 秒就抢锁）在 52 MB 时就已经会在同步途中抢锁。到那个规模时按 a488a61 里 ponytail 注释写的办法升级（锁里记 pid）。

### 页面服务 HTTP 接口（测试子 agent，临时端口、只监听 127.0.0.1、合成的「秘密」文件，没碰 4777；每条我都核对过代码）
| # | 严重程度 | 问题 | 状态 |
|---|---|---|---|
| 24 | **安全**（前提是持有手机令牌） | 手机端可以 PUT 一条 links 指向任意本机路径的记录，再用 /api/md、/api/img 读出那个文件；用 {repo, gitCommit} 能读任意仓库的提交和 diff | **没修，记成 Question**：修法会改变手机端能做的事，附了两个方案 |
| 25 | 安全（本机） | 记录的 `files` 里写 `../secret.md`，用 root 拼出来的路径跑到了仓库外面 | 已修 3fd754c |
| 26 | 安全（偏低） | 被链接的报告里写的图片路径可以指向报告目录以外的任何地方（`../../`、绝对路径、`%2e%2e`） | 并进 Question：限制它会影响引用 `../figs` 这类合法用法 |
| 27 | 错误行为 | PUT /api/docs 不校验字段：一条 `links:"abc"` 的记录让之后所有 /api/md、/api/img、/api/pull 都返回 500 | 已修 3fd754c（列表、文本、时间这几类字段校验类型，不对就 400） |
| 28 | 小问题 | id 为 `__proto__` 的 PUT 返回 ok，实际什么都没存（改到了集合的原型上） | 已修 3fd754c（400） |
| 29 | 错误行为 | 有进程占着数据锁时，整个页面服务卡住（同步等锁），最长 15 秒 | **不修**：这是 a488a61 的副作用（以前最长 4 秒，代价是丢写入）。正常持锁只有几十毫秒，只有崩溃进程留下锁时才会等满 15 秒；改成异步等锁是更大的改动 |
| — | 小问题 | 请求体超过 4 MB 时直接断开连接，不回 413；请求体不是 JSON 时回 500 并带出内部报错 | 不修：服务没有崩，内存也没涨（200 MB 的请求，RSS 66→81 MB） |

子 agent 试过、没发现问题的：没带 X-Trace-Canvas 头的写请求一律 403；Host 头不对（DNS rebinding）一律 403；没带令牌或令牌错误一律 403；各种编码绕不过「仅限本机」的接口；50 个只发了一半的慢请求不会挡住别的请求；git 读取不会执行恶意仓库里配置的 fsmonitor、pager、diff.external。

顺带修的：服务关闭时，取消监听用的是关闭那一刻的数据目录名，目录名在这期间变过（测试里会），旧的监听就一直留着，进程无法退出（3fd754c）。这是我加第 13 个测试时撞上的。

### 自动打包（更正第 2 轮的说法）
第二次跑 45 次同步，一次都没打包（fsck 通过）。`git gc --auto` 是抽样估计松散对象的数量（只看 objects/17 这一个子目录），什么时候触发带随机性：每次同步约 4 个对象，平均约 60 次同步触发一次，期间 `.git` 会涨到几十 MB。所以第 2 轮写的「在第 36 次触发」只是那一次的结果，上次评估里「约过一百个就打包」的说法也不准确。结论不变：会打包，不会无限增长。

### 我自己的失误
调试第 13 个测试时，我把「可能卡住的测试」和「还原、恢复源码」串在同一条命令里。测试卡住后我结束了进程，命令链接着往下跑，源码一度处于被还原的状态。我在它跑完之前就发现了，用保存下来的 patch 恢复，并用 git status 核对过。以后这两件事分开做。

### 测了什么
- 单元测试 226/226（本轮新增 4 个，都先在修复前跑过、确认会失败；第 13 个测试修复前的失败是只撤掉 git-view 的修复后确认的）。浏览器测试 5/5（PUT 加了校验以后，页面自己的写入不受影响）。
- 进程：没有残留。

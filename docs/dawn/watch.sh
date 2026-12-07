#!/usr/bin/env bash
# dawn 的巡检闸门。后台跑，每 30 分钟比较一次画布状态（不经过模型，不花 token）。
# 有变化或每天 8 点：起一个全新的 Sonnet 小会话（没有工具，一轮答完）按 patrol-prompt.md 判断。
# 小会话说 QUIET：脚本写好状态文件接着等。说 REPORT 或出错：脚本退出，长会话被叫醒去推送和转告 用户，再重启本脚本。
# 所以本脚本任何一次退出都会叫醒 dawn；~/dawn/watch-alive 每轮更新，可以看它是不是还活着。
# ponytail: 只看待办文本和「在等 用户」的会话；working↔idle 的来回不算变化。邮件、微信看不到；
# 其他机器上的会话只能从待办被勾掉看出来。后台小会话连不上 Remote Control，推不了手机。
set -u
TC="node $HOME/trace-canvas/bin/trace-canvas.mjs"
INTERVAL="${WATCH_INTERVAL:-1800}"
D="$HOME/dawn"; BASE="$D/watch-baseline.txt"; OUT="$D/patrol-out"; mkdir -p "$OUT"

snapshot() {
  $TC tasks 2>&1
  echo "== 在等 用户 的会话"
  $TC live --json 2>/dev/null | python3 -I -c '
import json,sys
try: d=json.load(sys.stdin)
except Exception: sys.exit(0)
s=d.get("sessions",d) if isinstance(d,dict) else d
for x in sorted(s,key=lambda x:x.get("id","")):
    if x.get("status")=="waiting" and x.get("cwd")!=sys.argv[1]:
        print("waiting",x.get("id"),x.get("threadId"),(x.get("title") or "")[:60])
' "$D"
}

recent() {  # stdin: diff；输出 diff 里出现的待办所在线的最新 3 条记录
  python3 -I -c '
import json,re,sys,os
ids=set(re.findall(r"\[(c[a-z0-9]{10,})\]",sys.stdin.read()))
d=json.load(open(os.path.expanduser("~/.trace-canvas/data.json")))
c=d["commits"]; c=list(c.values()) if isinstance(c,dict) else c
t=d["threads"]; t=list(t.values()) if isinstance(t,dict) else t
name={x["id"]:x.get("name","") for x in t}
for th in sorted({x.get("thread") for x in c if x.get("id") in ids}-{None}):
    print("### 线：",name.get(th,th))
    for r in sorted((x for x in c if x.get("thread")==th),key=lambda x:int(x.get("ts") or 0))[-3:]:
        print("-",r.get("kind"),"|",(r.get("title") or "")[:160]); b=(r.get("body") or "").strip()
        if b: print("  ",b[:700].replace("\n"," "))
        if r.get("links"): print("   links:",r["links"][:4])
' 2>/dev/null
}

patrol() {  # $1 = 触发原因和 diff。回显 REPORT/QUIET 那部分；状态文件由这里写
  local f="$OUT/$(date +%Y%m%d-%H%M).json"
  { cat "$D/patrol-prompt.md"; printf '\n## 现在时间\n%s\n\n## 上次的状态文件\n' "$(date '+%F %H:%M %Z')"; cat "$D/last-patrol.md"
    printf '\n## 触发和变化\n%s\n\n## 有变化的线上的最新记录\n' "$1"; echo "$1" | recent; } \
    | ( cd "$D" && claude -p --model sonnet --tools "" --strict-mcp-config --disable-slash-commands --output-format json > "$f" 2>"$f.err" ) \
    || { echo "PATROL-FAILED：小会话没跑成，见 $f.err"; return 1; }
  python3 -I - "$f" "$D/last-patrol.md" <<'PY' || { echo "PATROL-FAILED：回复解析不了，见 $f"; return 1; }
import json,sys
r=json.load(open(sys.argv[1])).get("result","").strip()
head,sep,state=r.partition("=====STATE=====")
if not head.strip().split("\n")[0].strip() in ("REPORT","QUIET"): sys.exit(1)
if sep and len(state.strip())>200: open(sys.argv[2],"w").write(state.strip()+"\n")
print(head.strip())
PY
}

case "${1:-}" in
  --snapshot) snapshot; exit 0;;
  --patrol-once) patrol "${2:-TEST 手动试跑，没有真实变化}"; exit $?;;
esac

trap 'echo "watch.sh 退出了 $(date "+%F %H:%M")：处理完上面的内容后要重新启动它"' EXIT
snapshot > "$BASE"
last_day_woken=$(date +%F)
[ "$(date +%H)" -lt 8 ] && last_day_woken=""   # 8 点前启动：今天 8 点还要叫一次

while true; do
  date '+%F %H:%M' > "$D/watch-alive"
  sleep "$INTERVAL"
  now=$(snapshot); why=""
  if [ "$now" != "$(cat "$BASE")" ]; then
    why="CHANGED $(date '+%F %H:%M')
$(diff <(cat "$BASE") <(echo "$now") | cut -c1-260 | head -60)"
  fi
  if [ "$(date +%H)" -ge 8 ] && [ "$last_day_woken" != "$(date +%F)" ]; then
    why="MORNING $(date '+%F %H:%M') 今天第一次：做早上的重提
$why"
    last_day_woken=$(date +%F)
  fi
  [ -z "$why" ] && continue
  reply=$(patrol "$why"); rc=$?
  echo "$now" > "$BASE"; $TC tasks > "$D/last-patrol-tasks.txt" 2>&1
  if [ $rc -eq 0 ] && [ "$(echo "$reply" | head -1 | tr -d '[:space:]')" = "QUIET" ]; then continue; fi
  echo "$reply"; exit 0
done

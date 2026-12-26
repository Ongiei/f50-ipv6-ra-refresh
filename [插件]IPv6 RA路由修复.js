//<script>
(async () => {
    // 防止重复加载
    if (document.querySelector('#IFRAME_XL_RRA')) return

    // ================= 常量配置（统一使用插件标准目录 /data/xl_ipv6_ra） =================
    const RRA = {
        name: 'IPv6 RA路由修复',
        dir: '/data/xl_ipv6_ra',                                     // 插件专属目录
        scriptPath: '/data/xl_ipv6_ra/refresh_route.sh',             // 核心修复脚本
        watchPath: '/data/xl_ipv6_ra/refresh_route_watch.sh',        // 定时调度器
        confPath: '/data/xl_ipv6_ra/refresh_route_watch.conf',       // 调度间隔(秒)
        pidPath: '/data/xl_ipv6_ra/refresh_route_watch.pid',         // 调度器 pid
        rdPath: '/data/xl_ipv6_ra/rdisc6',                           // rdisc6 aarch64 静态构建
        strategyPath: '/data/xl_ipv6_ra/last_strategy',              // 上次刷新成功策略
        logPath: '/data/xl_ipv6_ra/refresh_route.log',
        bootPath: '/sdcard/ufi_tools_boot.sh',                         // UFI-TOOLS 平台标准开机脚本

    }

    // 上次刷新成功策略 => 中文标签
    // 保留上游调度器与面板，续期只使用内核收到的 RA。
    // 并发锁：同一时刻仅允许一个实例执行（watcher 调度与手动刷新互斥）；
    // 锁带存活校验与竞态重试，陈旧锁自动清理，PID 复用不会导致锁永久卡死
    // 返回值：0=正常或无需操作  1=出错  2=条件不满足而跳过（含并发锁让位）
    const REFRESH_SH = String.raw`#!/system/bin/sh
umask 077

RA_LIFETIME=65535           # 与网关 RA 下发的 Router Lifetime 一致（约 18.2h）

STATE_DIR="/data/xl_ipv6_ra"
LOG="/data/xl_ipv6_ra/refresh_route.log"
LOG_MAX=65536               # 日志超过 64KB 清空重记
STRATEGY_FILE="/data/xl_ipv6_ra/last_strategy"
RDISC6="/data/xl_ipv6_ra/rdisc6"

PATH=/system/bin:/system/xbin:/vendor/bin:/odm/bin:/sbin
export PATH

log() { echo "[$(date '+%m-%d %H:%M:%S')] $*" | tee -a "$LOG" 2>/dev/null; }
set_strategy() { printf '%s\n%s\n' "$1" "$(date +%s)" > "$STRATEGY_FILE" 2>/dev/null; }

# 目录/日志自愈：目录缺失会让并发锁永远拿不到（每次都误报"已有实例在运行"），
# 日志打不开会让 2>>"$LOG" 重定向失败、导致后面的 ip route 命令根本不执行（刷新静默失效）
mkdir -p "$STATE_DIR" 2>/dev/null
# 确保日志文件存在；实在创建不了就降级为 /dev/null，绝不让日志问题阻断刷新本身
touch "$LOG" 2>/dev/null || LOG="/dev/null"

[ -f "$LOG" ] && [ "$(wc -c < "$LOG")" -gt "$LOG_MAX" ] && : > "$LOG"

# ================= 并发锁（watcher 调度与手动刷新互斥，自动清理陈旧锁） =================
LOCK="$STATE_DIR/.refresh_route.lock"
# 持锁进程确认：cmdline 必须含 refresh_route.sh。
# 注意用 refresh_route[.]sh 精确区分核心脚本与调度器 refresh_route_watch.sh——
# 否则调度器进程复用了残留锁里的 PID 时会被误判为"持锁进程存活"，陈旧锁永远清不掉
lock_busy() {
    [ -n "$1" ] && [ -d "/proc/$1" ] && grep -q 'refresh_route[.]sh' "/proc/$1/cmdline" 2>/dev/null
}
take_lock() {
    mkdir "$LOCK" 2>/dev/null || return 1
    echo $$ > "$LOCK/pid"
    trap 'rm -rf "$LOCK" 2>/dev/null' EXIT INT TERM
    return 0
}
acquire_lock() {
    if take_lock; then return 0; fi
    LP=$(cat "$LOCK/pid" 2>/dev/null)
    if lock_busy "$LP"; then return 1; fi
    if [ -z "$LP" ]; then
        # 锁目录存在但 pid 尚未写入：多为并发加锁竞态（对方 mkdir 成功、还没来得及写 pid）。
        # 短暂重试让位，而不是当作陈旧锁贸然 rm -rf——否则会误删对方刚建好的锁，造成双实例并发
        sleep 1
        take_lock && return 0
        LP=$(cat "$LOCK/pid" 2>/dev/null)
        if lock_busy "$LP"; then return 1; fi
    fi
    [ -n "$LP" ] || LP="<未写入>"
    log "清理陈旧锁 $LOCK（原持锁进程: $LP）"
    rm -rf "$LOCK"
    take_lock
}
if ! acquire_lock; then
    [ -n "$LP" ] || LP=未知
    log "已有实例在运行（持锁 PID: $LP），跳过本次"
    exit 2
fi
# 双保险：防两实例交叉清理同一把陈旧锁的极小竞态窗口（自己刚 mkdir 好的锁被对方 rm 重建），
# 回验锁内 PID 归属，不是自己就立刻让位，绝不双实例并发执行；
# 让位前先解除 EXIT trap，否则退出时会把对方的锁 rm 掉
if [ "$(cat "$LOCK/pid" 2>/dev/null)" != "$$" ]; then
    trap '' EXIT INT TERM
    log "并发锁竞态让位，跳过本次"
    exit 2
fi

# ================= 运营商白名单 =================
OPERATOR=$(getprop gsm.sim.operator.alpha 2>/dev/null | tr -d '\r\n\t ,' | tr '[:upper:]' '[:lower:]')
case "$OPERATOR" in
    *移动*|*cmcc*|*chinamobile*|*电信*|*ctcc*|*chinatelecom*|*telecom*)
        log "运营商: $OPERATOR"
        ;;
    "")
        log "错误：读取运营商属性失败，跳过"
        exit 1
        ;;
    *)
        log "非中国移动/电信($OPERATOR)，跳过"
        exit 2
        ;;
esac
# 唯一活动蜂窝口，路由表由 Android 的 IPv4 默认路由确定
DEV=$(ip -4 route show table all | awk '$1=="default" {for(i=1;i<NF;i++) if($i=="dev" && $(i+1)~/^sipa_eth[0-9]+$/) print $(i+1)}' | sort -u)
echo "$DEV" | grep -Eq '^sipa_eth[0-9]+$' && [ "$(echo "$DEV" | wc -w)" -eq 1 ] || { log "无法确定唯一蜂窝出口"; exit 2; }
ip -6 addr show dev "$DEV" | grep -q 'inet6 [23].*scope global' || { log "无公网地址"; exit 2; }
TABLE=$(ip -4 route show table all | awk -v d="$DEV" '$1=="default" {dev="";t="";for(i=1;i<NF;i++){if($i=="dev")dev=$(i+1);if($i=="table")t=$(i+1)} if(dev==d && t!=""){print t;exit}}')
case "$TABLE" in "$DEV") ;; ''|*[!0-9]*|0|253|254|255) log "无法确认蜂窝路由表"; exit 2;; esac
route_line() { ip -6 route show table "$TABLE" | grep '^default' | head -1; }
ttl() { echo "$1" | sed -n 's/.*expires \([0-9][0-9]*\)sec.*/\1/p'; }
probe() {
    for host in www.baidu.com www.qq.com; do
        code=$(/data/data/com.minikano.f50_sms/files/curl -q -6 --noproxy '*' -Is -m 4 -o /dev/null -w '%{http_code}' "https://$host/")
        case "$code" in [1-5][0-9][0-9]) return 0;; esac
    done
    return 1
}
# Opt-in. Mirror only rex_Tailscale's active IPv4 rule, never replace another rule.
ts_running() {
    for p in $(pidof tailscaled); do
        [ "$(readlink /proc/$p/exe)" = /data/rex_Tailscale/bin/tailscaled ] && return 0
    done
    return 1
}
ts_rule() {
    [ -f "$STATE_DIR/rex.enabled" ] || return 0
    ts_running || return 0
    ip -4 rule show | grep -Eq "^5240:.*fwmark 0x80000/0xff0000 lookup $TABLE( |$)" || return 0
    rules=$(ip -6 rule show) || return 1
    echo "$rules" | grep -q '^5240:' && return 0
    echo "$rules" | grep -q '^5250:.*fwmark 0x80000/0xff0000 unreachable' || return 0
    ip -6 rule add fwmark 0x80000/0xff0000 lookup "$TABLE" priority 5240 || return 1
    if ip -6 route get 2400:3200::1 mark 0x80000 | grep -q "dev $DEV "; then
        log "已补齐 Tailscale IPv6 规则 5240"
        echo "$TABLE" > "$STATE_DIR/added5240"
    else
        ip -6 rule del fwmark 0x80000/0xff0000 lookup "$TABLE" priority 5240
        log "带标记的路径验证失败，已撤回"
        return 1
    fi
}
line=$(route_line)
left=$(ttl "$line")
before=0; [ -z "$left" ] || before=$left
if [ -n "$line" ]; then
    case " $line " in *" dev $DEV "*) ;; *) log "默认路由属于其他接口，跳过"; exit 2;; esac
    ts_rule || exit 1
    if [ -z "$left" ]; then log "静态或未知寿命，保留"; exit 0; fi
    if [ "$left" -gt 14400 ] && [ "$1" != "--renew" ]; then
        log "$DEV 路由剩余 $left 秒，无需续期"
        exit 0
    fi
fi
[ "$(sha256sum "$RDISC6" | awk '{print $1}')" = "d1fd8cfa320f2dc48065724fd19a6ba4a4197f1befbdc33b1488134ad746febe" ] || { log "rdisc6 校验失败"; exit 1; }
"$RDISC6" -1 -q -r 2 -w 3000 "$DEV" >>"$LOG" 2>&1
ret=$?
sleep 1
new=$(route_line)
after=$(ttl "$new")
if [ -z "$after" ] || [ "$after" -le "$before" ]; then
    log "未确认续期，保留现有路由，RS=$ret"
    exit 1
fi
ts_rule || exit 1
if probe; then
    set_strategy nd_renew
    log "$DEV 已收到 RA，剩余 $after 秒，IPv6 HTTPS 可达"
    exit 0
fi
log "路由已刷新，IPv6 HTTPS 未通过"
exit 1

`

    // 定时调度器：每隔 INTERVAL 秒执行一次 refresh_route.sh，直到被 kill
    // 单实例保护：mkdir 原子锁 + 存活校验（防 PID 复用），杜绝双击「启动调度」、
    // 开机脚本重复拉起、残留多行自启等情况下出现双调度器（双实例会周期性撞并发锁，
    // 在日志里间歇性打出"已有实例在运行，跳过本次"）
    const WATCH_SH = String.raw`#!/system/bin/sh
# refresh_route_watch.sh —— IPv6 RA 路由保活调度器（由 UFI-TOOLS 插件生成）
CONF=/data/xl_ipv6_ra/refresh_route_watch.conf
PIDF=/data/xl_ipv6_ra/refresh_route_watch.pid
WLOCK=/data/xl_ipv6_ra/.watcher.lock
INTERVAL=3600
if [ -f "$CONF" ]; then
    V=$(timeout 2s awk '{print}' "$CONF" | tr -d '\r\n \t')
    case "$V" in
        ''|*[!0-9]*) ;;
        *) INTERVAL="$V" ;;
    esac
fi
[ "$INTERVAL" -ge 60 ] 2>/dev/null || INTERVAL=3600

take_wlock() {
    mkdir "$WLOCK" 2>/dev/null || return 1
    echo $$ > "$WLOCK/pid"
    echo $$ > "$PIDF"
    # 退出时仅清理仍属于自己的锁与 PID（避免"停旧起新"时延迟触发的 trap 误删继任者刚建好的锁）
    trap '[ "$(cat "$WLOCK/pid" 2>/dev/null)" = "$$" ] && rm -rf "$WLOCK" 2>/dev/null; [ "$(cat "$PIDF" 2>/dev/null)" = "$$" ] && rm -f "$PIDF" 2>/dev/null' EXIT INT TERM
    return 0
}
if ! take_wlock; then
    OP=$(cat "$WLOCK/pid" 2>/dev/null)
    if [ -n "$OP" ] && [ -d "/proc/$OP" ] && grep -q refresh_route_watch "/proc/$OP/cmdline" 2>/dev/null; then
        exit 0   # 已有调度器存活，让位
    fi
    rm -rf "$WLOCK"   # 陈旧锁（原持锁进程已不在）
    take_wlock || exit 0
fi
# 双保险：防两实例交叉清理同一把陈旧锁的极小竞态窗口，回验锁内 PID 归属，不是自己就让位
[ "$(cat "$WLOCK/pid" 2>/dev/null)" = "$$" ] || exit 0

umask 077
while true; do
    sh /data/xl_ipv6_ra/refresh_route.sh >/dev/null 2>&1
    rc=$?
    if [ "$rc" = 1 ] || [ "$rc" = 2 ]; then sleep 300; else sleep "$INTERVAL"; fi
done

`

    // ================= 小工具 =================
    let seconds = 3600, saving = false
    const getInterval = () => seconds
    const el = id => document.getElementById('rra_' + id)
    const humanInterval = (sec) => {
        if (sec % 3600 === 0) return (sec / 3600) + ' 小时'
        if (sec >= 3600) return (sec / 3600).toFixed(1) + ' 小时'
        return (sec / 60) + ' 分钟'
    }

    const formatTs = (ts) => {
        if (!Number.isFinite(ts) || ts <= 0) return ''
        const d = new Date(ts * 1000)
        const p = (n) => String(n).padStart(2, '0')
        return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }

    const isInstalled = async () => {
        const res = await runShellWithRoot(`ls ${RRA.scriptPath} >/dev/null 2>&1 && ls ${RRA.watchPath} >/dev/null 2>&1 && echo INSTALLED`)
        return (res?.content || '').includes('INSTALLED')
    }

    const isWatcherRunning = async () => {
        // 除 PID 存活外，再校验 cmdline 确为自动续期，防止重启后 PID 复用导致误判
        const res = await runShellWithRoot(`P=$(timeout 2s awk '{print}' ${RRA.pidPath} 2>/dev/null); if [ -n "$P" ] && grep -q refresh_route_watch "/proc/$P/cmdline" 2>/dev/null; then echo running; else echo stopped; fi`)
        return (res?.content || '').includes('running')
    }

    // 写文本文件到设备（目录需已存在）
    const writeTextFile = async (text, filename, outputFile) => {
        const file = new File([text], filename, { type: 'text/plain' })
        return await saveConfig(file, outputFile)
    }

    // ================= 状态显示 =================
    let bootBusy = false

    const refreshStatus = async () => {
        try {
            const opEl = document.querySelector('#rra_op')
            const ifaceEl = document.querySelector('#rra_iface')
            const pingEl = document.querySelector('#rra_ping')
            const routeEl = document.querySelector('#rra_route')
            const expEl = document.querySelector('#rra_exp')
            if (!opEl || !routeEl || !expEl) return

            const res = await runShellWithRoot(String.raw`
OP=$(getprop gsm.sim.operator.alpha 2>/dev/null | tr -d '\r\n\t ,')
echo "OP:$OP"
DEV=""
for i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
    if ip link show dev sipa_eth$i 2>/dev/null | grep -q 'state UP'; then DEV=sipa_eth$i; break; fi
done
[ -n "$DEV" ] || DEV="unknown"
echo "IFACE:$DEV"
RL=$(ip -6 route show table all 2>/dev/null | grep '^default via fe80' | grep -m1 " dev $DEV ")
echo "ROUTE:$RL"
ping6 -c 1 -W 2 2400:3200::1 >/dev/null 2>&1 && echo "PING6:ok" || echo "PING6:fail"
`)
            const text = res?.content || ''
            const kv = (k) => {
                const m = text.match(new RegExp('^' + k + ':(.*)$', 'm'))
                return m ? m[1].trim() : ''
            }

            opEl.textContent = kv('OP') || '未知'
            ifaceEl.textContent = kv('IFACE') || '--'

            const pingOk = kv('PING6') === 'ok'
            if (!kv('PING6')) throw Error('设备未响应')
            pingEl.textContent = pingOk ? '连接正常' : '未收到回应'
            pingEl.style.color = pingOk ? '#4caf50' : '#e9a44b'
            const route = kv('ROUTE')
            el('hint').textContent = !route ? '缺少默认路由，可尝试手动续期。' : pingOk ? '' : '单次 Ping 失败，请重新检测或查看路由详情。'
            routeEl.textContent = route || '未找到蜂窝 IPv6 默认路由'
            const expMatch = route.match(/expires (-?\d+)sec/)

            if (!route) {
                expEl.textContent = '无'
                expEl.style.color = '#f44336'
            } else if (!expMatch) {
                expEl.textContent = '未标明到期时间'
                expEl.style.color = ''
            } else {
                const exp = Number(expMatch[1])
                if (exp <= 0) {
                    expEl.textContent = '已过期'
                    expEl.style.color = '#f44336'
                } else {
                    expEl.textContent = Math.floor(exp/3600) + ' 小时 ' + Math.floor(exp%3600/60) + ' 分钟'
                    expEl.style.color = '#4caf50'
                }
            }
        } catch (e) {
            el('ping').textContent='检测失败'
            el('ping').style.color='#e9a44b'
            el('hint').textContent='请检查后台登录状态和高级权限。'
            el('exp').textContent='—'
            el('route').textContent='未读取到路由'
        }
    }

    const refreshStates = async () => {
        try {
            const [res, stRes] = await Promise.all([
                runShellWithRoot(`
echo "IV:$(cat ${RRA.confPath} 2>/dev/null)"
ls ${RRA.rdPath} >/dev/null 2>&1 && echo "RD:1" || echo "RD:0"
P=$(timeout 2s awk '{print}' ${RRA.pidPath} 2>/dev/null)
if [ -n "$P" ] && grep -q refresh_route_watch "/proc/$P/cmdline" 2>/dev/null; then echo "WATCH:1"; else echo "WATCH:0"; fi
grep -qF 'refresh_route_watch' ${RRA.bootPath} 2>/dev/null && echo "BOOT:1" || echo "BOOT:0"
ls ${RRA.scriptPath} >/dev/null 2>&1 && echo "INST:1" || echo "INST:0"
`),
                // 上次刷新策略：第1行策略key，第2行时间戳
                runShellWithRoot(`timeout 2s awk '{print}' ${RRA.strategyPath} 2>/dev/null`)
            ])
            const text = res?.content || ''
            const kv = (k) => {
                const m = text.match(new RegExp('^' + k + ':(.*)$', 'm'))
                return m ? m[1].trim() : ''
            }

            if(!kv('WATCH') || !kv('BOOT')) throw Error('无法读取状态')
            const running=kv('WATCH')==='1', installed=kv('INST')==='1', rd=kv('RD')==='1'
            const iv=Number(kv('IV'))
            if(!saving && [300,900,1800,3600].includes(iv)) seconds=iv
            if(!saving && document.activeElement!==intervalSel) intervalSel.value=String(seconds)
            intervalSel.disabled=saving || !installed
            el('watch').textContent=running?'运行中':'已停止'
            el('watch').style.color=running?'#4caf50':'inherit'
            el('plan').textContent=!installed||!rd?'请在脚本管理中安装维护脚本和续期工具。':running?
                '路由缺失或有效期剩余 4 小时以内，自动请求续期。':'当前不会自动续期，仍可手动续期。'
            el('auto').title=el('plan').textContent
            el('manage').title=installed&&rd?'管理本机维护脚本':'请安装维护脚本和续期工具'
            el('rd').textContent=rd?'已安装':'未安装'
            el('install').textContent=installed?'更新维护脚本':'安装维护脚本'
            mmBox.replaceChildren(running?stopBtn:startBtn)
            startBtn.disabled=!installed||!rd
            runNowBtn.disabled=!installed||!rd||renewing
            const [key,ts]=(stRes?.content||'').trim().split(/\s+/)
            el('strategy').textContent=key==='nd_renew'?formatTs(Number(ts)):'暂无记录'
            if(!bootBusy) bootSwitch.update(kv('BOOT')==='1')
        } catch (e) {
            el('watch').textContent='读取失败'; el('plan').textContent='请重新展开面板刷新状态。'; mmBox.replaceChildren()
        }
    }

    const refreshAll = async () => {
        await Promise.all([refreshStatus(), refreshStates()])
    }

    // ================= 日志回显 =================
    let prevLogText = ''
    const genLog = async () => {
        const ta = document.querySelector('#rra_log')
        if (!ta || ta.hidden) return
        const res = await runShellWithRoot(`timeout 2s awk '{print}' ${RRA.logPath} 2>/dev/null | tail -n 40`)
        const text = res?.content || ''
        if (text === prevLogText) return
        const follow=!prevLogText || ta.scrollHeight-ta.scrollTop-ta.clientHeight<12
        const pos=ta.scrollTop
        prevLogText = text
        ta.value = text
        if(!follow){ ta.scrollTop=pos; return }
        ta.scrollTo({
            top: ta.scrollHeight,
            behavior: "smooth",
        })
    }

    // ================= 动作 =================
    const installScript = async () => {
        if (!(await checkAdvancedFunc())) return createToast('请先启用高级功能', 'pink')
        createToast('正在写入脚本...')
        const mk = await runShellWithRoot(`umask 077; mkdir -p ${RRA.dir} && chmod 700 ${RRA.dir}`)
        if (!mk.success) return createToast('创建目录失败', 'red')

        if (!await writeTextFile(REFRESH_SH, 'refresh_route.sh', RRA.scriptPath)) {
            return createToast('写入 refresh_route.sh 失败', 'red')
        }
        if (!await writeTextFile(WATCH_SH, 'refresh_route_watch.sh', RRA.watchPath)) {
            return createToast('写入 refresh_route_watch.sh 失败', 'red')
        }
        const chmod = await runShellWithRoot(`chmod 700 ${RRA.scriptPath} ${RRA.watchPath}`)
        if (!chmod.success) return createToast('设置执行权限失败', 'red')
        // 自动续期正在运行则自动重启，确保新版自动续期（单实例锁）/核心脚本立即生效
        let restarted = false
        if (await isWatcherRunning()) {
            await stopWatcher(true)
            restarted = await startWatcher(true)
        }
        createToast(restarted ? '脚本安装/更新成功（自动续期已重启加载新版）' : '脚本安装/更新成功', 'green')
        await refreshAll()
    }

    const runNow = async () => {
        if (!(await checkAdvancedFunc())) return createToast('请先启用高级功能', 'pink')
        if (!(await isInstalled())) return createToast('请先安装脚本', 'red')
        createToast('正在申请续期...')
        // 末尾回显退出码：0=成功 1=出错 2=条件不满足而跳过（非移动/电信卡 / 并发锁让位）
        const res = await runShellWithRoot(`sh ${RRA.scriptPath} --renew; echo "RRA_EXIT:$?"`, 60 * 1000)
        await Promise.all([refreshAll(), genLog()])
        const m = (res?.content || '').match(/RRA_EXIT:(\d+)/)
        if (!m) createToast('执行超时或无输出，详情见日志', 'red')
        else if (m[1] === '0') createToast('续期检查完成，详情见日志', 'green')
        else if (m[1] === '2') createToast('已跳过本次刷新（非移动/电信卡或已有实例在运行），详情见日志', 'orange')
        else createToast('执行出错，详情见日志', 'red')
    }

    const finalizeRdisc6 = async () => {
        const r = await runShellWithRoot(`cd ${RRA.dir} && test "$(sha256sum rdisc6.new | awk '{print $1}')" = d1fd8cfa320f2dc48065724fd19a6ba4a4197f1befbdc33b1488134ad746febe && chmod 700 rdisc6.new && mv rdisc6.new rdisc6 && echo VERIFIED`)
        return r?.content?.trim() === 'VERIFIED' ? '' : 'SHA-256 校验失败，保留原文件'
    }

    // 手动上传 rdisc6：从浏览器选择本地文件上传到设备
    const uploadRdisc6 = async () => {
        if (!(await checkAdvancedFunc())) return createToast('请先启用高级功能', 'pink')
        const picker = document.createElement('input')
        picker.type = 'file'
        picker.accept = '*/*'
        picker.onchange = async () => {
            const file = picker.files && picker.files[0]
            if (!file) return
            createToast(`正在上传 ${file.name}（${formatBytes(file.size)}）...`)
            await runShellWithRoot(`umask 077; mkdir -p ${RRA.dir} && chmod 700 ${RRA.dir}`)
            const ok = await saveConfig(file, RRA.rdPath + '.new')
            if (!ok) return createToast('上传 rdisc6 失败', 'red')
            const err = await finalizeRdisc6()
            if (err) return createToast(`上传失败：${err}`, 'red')
            createToast('rdisc6 上传安装成功', 'green')
        }
        picker.click()
    }

    const stopWatcher = async (silent = false) => {
        // 仅当 PID 的 cmdline 确为自动续期时才 kill，防止 PID 复用误杀无关进程
        // 1 秒后仍存活则升级 kill -9（避免 trap 被 sleep
        // 拖延导致旧实例长期占着 .watcher.lock，新实例起不来；-9 留下的陈旧锁由新实例自愈清理）
        await runShellWithRoot(`P=$(timeout 2s awk '{print}' ${RRA.pidPath} 2>/dev/null); if [ -n "$P" ] && grep -q refresh_route_watch "/proc/$P/cmdline" 2>/dev/null; then kill "$P" 2>/dev/null; sleep 1; [ -d "/proc/$P" ] && grep -q refresh_route_watch "/proc/$P/cmdline" 2>/dev/null && kill -9 "$P" 2>/dev/null; fi; rm -f ${RRA.pidPath}; true`)
        if (!silent) createToast('自动续期已停止', 'green')
        await refreshStates()
    }

    const startWatcher = async (silent = false) => {
        if (!(await checkAdvancedFunc())) {
            createToast('请先启用高级功能', 'pink')
            return false
        }
        if (!(await isInstalled())) {
            createToast('请先安装脚本', 'red')
            return false
        }
        // 防止重复启动：自动续期已在运行则直接返回（多实例会并发重复调度）
        if (await isWatcherRunning()) {
            if (!silent) createToast('自动续期已在运行中，无需重复启动')
            await refreshStates()
            return true
        }
        // 写入当前调度间隔
        await runShellWithRoot(`umask 077; mkdir -p ${RRA.dir} && chmod 700 ${RRA.dir}`)
        if (!await writeTextFile(String(getInterval()), 'refresh_route_watch.conf', RRA.confPath)) {
            createToast('写入调度间隔失败', 'red')
            return false
        }
        await runShellWithRoot(`sh -c '${RRA.watchPath} </dev/null >/dev/null 2>&1 &'`)
        await new Promise(r => setTimeout(r, 1200))
        const running = await isWatcherRunning()
        if (running) {
            if (!silent) createToast(`自动续期已启动（间隔 ${humanInterval(getInterval())}）`, 'green')
        } else {
            createToast('自动续期启动失败', 'red')
        }
        await refreshStates()
        return running
    }

    // ================= UI 挂载 =================
    const mmContainer = document.querySelector('.functions-container')
    if (!mmContainer) return
    mmContainer.insertAdjacentHTML("afterend", `
            <div id="IFRAME_XL_RRA" style="width: 100%; margin-top: 10px;">
                <div class="title" style="margin: 6px 0 ;">
                    <strong>IPv6 RA 路由修复</strong>
                    <div style="display: inline-block;" id="collapse_rra_btn"></div>
                </div>
                <div class="collapse" id="collapse_rra" data-name="close" style="height: 0px; overflow: hidden;">
                    <div class="collapse_box">
                        <ul class="deviceList">
                            <li id="rra_split" style="padding:10px 16px;display:flex;flex-wrap:wrap;gap:10px;align-items:flex-start">
                                <div id="rra_menu" style="flex:1 1 410px;min-width:0;display:grid;grid-template-columns:minmax(0,1fr);gap:10px">
                                    <div style="line-height:1.9">
                                        <div>IPv6 联网　<span id="rra_ping">检测中</span>　<span id="rra_op">—</span></div>
                                        <div id="rra_hint"></div>
                                        <div style="display:flex;flex-wrap:wrap;column-gap:18px">
                                            <span>剩余时间　<span id="rra_exp">—</span></span>
                                            <span>上次续期　<span id="rra_strategy">—</span></span>
                                        </div>
                                    </div>
                                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                                        <span>手动操作</span>
                                        <button id="rra_probe" title="只检查 IPv6 连通性">重新检测</button>
                                        <span id="rra_manual"></span>
                                    </div>
                                    <div style="display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap">
                                        <div style="display:flex;align-items:center;gap:8px">
                                            <span id="rra_auto">自动续期　<span id="rra_watch">—</span></span>
                                            <span id="rra_action_box"></span>
                                        </div>
                                        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                                            <label id="rra_every" title="检查间隔"></label>
                                            <div id="rra_boot" title="下次开机时启动自动续期，不改变当前运行状态"></div>
                                        </div>
                                    </div>
                                    <div style="display:flex;gap:8px">
                                        <button id="rra_network" aria-expanded="false" aria-controls="rra_info">路由详情 ▸</button>
                                        <button id="rra_manage" aria-expanded="false" aria-controls="rra_scripts">脚本管理 ▸</button>
                                    </div>
                                    <div id="rra_info" hidden style="line-height:1.7;overflow-wrap:anywhere">
                                        <div id="rra_plan"></div>
                                        <div>蜂窝接口　<span id="rra_iface">—</span></div>
                                        <div id="rra_route">—</div>
                                    </div>
                                    <div id="rra_scripts" hidden>
                                        <div>续期工具 rdisc6　<span id="rra_rd">—</span></div>
                                        <div id="rra_tools" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px"></div>
                                    </div>
                                </div>
                                <div id="rra_log_column" style="flex:1 1 410px;min-width:0">
                                    <div class="title">
                                        <button id="rra_log_toggle" aria-controls="rra_log" aria-expanded="false" style="padding:2px 6px;margin:0">运行日志 ▸</button>
                                        <button id="rra_log_refresh" style="padding:2px 6px;margin:0" hidden>刷新</button>
                                        <button id="rra_log_clear" style="padding:2px 6px;margin:0" hidden>清空</button>
                                    </div>
                                    <textarea id="rra_log" aria-label="最近 40 行运行日志" readonly hidden style="font-family:monospace;font-size:12px!important;line-height:18px;border:none;margin:8px 0 0;vertical-align:top;padding:0;width:100%;height:126px;resize:none;overflow:auto;background:transparent;color:inherit"></textarea>
                                </div>
                            </li>
                        </ul>
                    </div>
                </div>
            </div>
            `)
    let renewing=false
    el('probe').onclick=async function(){
        this.disabled=true
        this.textContent='检测中…'
        try { await refreshStatus() } finally { this.disabled=false; this.textContent='重新检测' }
    }
    // ---------- 动作按钮 ----------
    const mmBox = document.querySelector('#rra_action_box')

    const installBtn = document.createElement('button')
    installBtn.id = 'rra_install'
    installBtn.textContent = '安装脚本'
    installBtn.onclick = installScript

    const runNowBtn = document.createElement('button')
    runNowBtn.textContent = '手动续期'
    runNowBtn.onclick = async () => {
        renewing=true
        runNowBtn.disabled=true
        runNowBtn.textContent='续期中…'
        try { await runNow() } finally { renewing=false; runNowBtn.disabled=false; runNowBtn.textContent='手动续期' }
    }

    const uploadBtn = document.createElement('button')
    uploadBtn.textContent = '上传续期工具'
    uploadBtn.onclick = uploadRdisc6

    const startBtn = document.createElement('button')
    startBtn.textContent = '启动'
    startBtn.onclick = () => startWatcher()

    const stopBtn = document.createElement('button')
    stopBtn.textContent = '停止'
    stopBtn.onclick = () => stopWatcher()

    // 卸载（点击3次确认，参考示例防误触写法）
    let uniCount = 0
    let uniTimer = null
    const uninstallBtn = document.createElement('button')
    uninstallBtn.textContent = '卸载维护脚本'
    uninstallBtn.onclick = async () => {
        if (!(await checkAdvancedFunc())) return createToast('请先启用高级功能', 'pink')
        if (uniTimer) clearTimeout(uniTimer)
        uniTimer = setTimeout(() => { uniCount = 0 }, 2000)
        if (uniCount++ < 2) return createToast(`危险操作！再点击 ${3 - uniCount} 次确认卸载`, 'pink')
        uniCount = 0
        await stopWatcher(true)
        await runShellWithRoot(`sed -i '\\|^/data/xl_ipv6_ra/refresh_route_watch[.]sh |d' ${RRA.bootPath}`)
        const res = await runShellWithRoot(`rm -rf ${RRA.dir}`)
        if (!res.success) return createToast('卸载失败', 'red')
        createToast('卸载成功（插件目录已删除，含日志）', 'green')
        await refreshAll()
    }

    // 调度间隔选择
    const intervalWrap = document.createElement('span')
    intervalWrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font-size:.7rem;'
    intervalWrap.innerHTML = `<select id="rra_interval" aria-label="自动续期检查间隔" style="padding:4px 6px;border-radius:8px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;font-size:.7rem;">
                <option value="300">每 5 分钟</option>
                <option value="900">每 15 分钟</option>
                <option value="1800">每 30 分钟</option>
                <option value="3600">每小时</option>
            </select>`

    // 开机自启开关
    const bootSwitch = createSwitch({
        text: '开机自启',
        value: false,
        fontSize: 13,
        onChange: async (newVal) => {
            if (bootBusy) {
                bootSwitch.update(!newVal)
                return
            }
            bootBusy = true
            try {
                if (!(await checkAdvancedFunc())) {
                    bootSwitch.update(false)
                    return createToast('请先启用高级功能', 'pink')
                }
                if (!(await isInstalled())) {
                    bootSwitch.update(false)
                    return createToast('请先安装脚本', 'red')
                }
                if (newVal) {
                    const r = await runShellWithRoot(`grep -qF 'refresh_route_watch' ${RRA.bootPath} || echo '${RRA.watchPath} </dev/null >/dev/null 2>&1 &' >> ${RRA.bootPath}`)
                    if (!r.success) {
                        bootSwitch.update(false)
                        return createToast('写入开机自启失败', 'red')
                    }
                    createToast('已设置开机自启（下次开机自动检查）', 'green')
                } else {
                    const r = await runShellWithRoot(`sed -i '\\|^/data/xl_ipv6_ra/refresh_route_watch[.]sh |d' ${RRA.bootPath}`)
                    if (!r.success) {
                        bootSwitch.update(true)
                        return createToast('移除开机自启失败', 'red')
                    }
                    createToast('已取消开机自启', 'green')
                }
            } finally {
                bootBusy = false
                await refreshStates()
            }
        }
    })
    runNowBtn.title='立即向运营商申请 IPv6 路由续期'
    startBtn.title='现在启动自动续期'
    stopBtn.title='停止本次自动续期，不改变开机自启设置'
    const groups=[['network','info','路由详情'],['manage','scripts','脚本管理']]
    for(const [id,target] of groups) {
        el(id).onclick=()=>{
            const opening=el(target).hidden
            for(const [key,box,label] of groups) {
                const open=opening && id===key
                el(box).hidden=!open
                el(key).setAttribute('aria-expanded',String(open))
                el(key).textContent=label+(open?' ▾':' ▸')
            }
        }
    }
    function showLog(open) {
        for (const id of ['log','log_refresh','log_clear']) el(id).hidden=!open
        el('log_toggle').textContent='运行日志'+(open?' ▾':' ▸')
        el('log_toggle').setAttribute('aria-expanded',String(open))
        if(open && document.querySelector('#collapse_rra').dataset.name==='open') {
            el('log').scrollTop=el('log').scrollHeight
            genLog()
        }
    }
    el('log_toggle').onclick=()=>showLog(el('log').hidden)
    let wide
    function syncColumns() {
        const menu=el('menu')
        if (!menu.offsetWidth) return
        const sideBySide=el('log_column').offsetTop===menu.offsetTop
        if (wide===sideBySide) return
        wide=sideBySide
        showLog(wide)
    }
    syncColumns()
    new ResizeObserver(syncColumns).observe(el('split'))
    el('manual').appendChild(runNowBtn)
    el('tools').append(installBtn,uploadBtn,uninstallBtn)
    el('every').appendChild(intervalWrap)
    el('boot').appendChild(bootSwitch)
    // ---------- 日志按钮 ----------
    document.querySelector('#rra_log_refresh').onclick = () => {
        genLog()
        createToast('日志已刷新')
    }
    document.querySelector('#rra_log_clear').onclick = async () => {
        // 清空而非删除：顺带确保目录与日志文件存在（防止日志缺失影响脚本自愈与记录），
        // 并用标记校验结果，避免"清空后文件消失"这类静默异常
        const res = await runShellWithRoot(`umask 077; mkdir -p ${RRA.dir} && chmod 700 ${RRA.dir} && : > ${RRA.logPath} && chmod 600 ${RRA.logPath} 2>/dev/null; [ -f ${RRA.logPath} ] && echo RRA_LOG_OK || echo RRA_LOG_FAIL`)
        const ok = (res?.content || '').includes('RRA_LOG_OK')
        const ta = document.querySelector('#rra_log')
        prevLogText = ''
        if (ta) ta.value = ''   // 直接清显示：genLog 的内容去重会跳过空结果，导致旧日志残留
        await genLog()
        ok ? createToast('日志已清空', 'green') : createToast('清空失败：日志文件无法创建，请检查插件目录', 'red')
    }

    // ---------- 调度间隔选择 ----------
    const intervalSel = document.querySelector('#rra_interval')
    intervalSel.value = String(getInterval())
    intervalSel.onchange=async () => {
        const v=Number(intervalSel.value)
        if(saving||![300,900,1800,3600].includes(v)) return
        saving=true
        intervalSel.disabled=true
        try {
            const wasRunning=await isWatcherRunning()
            if(!await writeTextFile(String(v),'refresh_route_watch.conf',RRA.confPath)) throw Error()
            seconds=v
            if(wasRunning){await stopWatcher(true); if(!await startWatcher(true)) throw Error()}
            createToast('检查间隔已保存','green')
        } catch {createToast('请核对检查间隔和运行状态','red')}
        finally {saving=false;await refreshStates()}
    }

    let statusTimer = null
    let logTimer = null
    const startTimers = () => {
        stopTimers()
        statusTimer = requestInterval(() => { if (!document.hidden) refreshAll() }, 30000)
        logTimer = requestInterval(() => { if (!document.hidden) genLog() }, 15000)
        refreshAll()
        genLog()
    }
    const stopTimers = () => {
        statusTimer && statusTimer()
        logTimer && logTimer()
        statusTimer = null
        logTimer = null
    }

    collapseGen("#collapse_rra_btn", "#collapse_rra", "#collapse_rra", (newVal) => {
        newVal == 'open' ? startTimers() : stopTimers()
    })
    if (localStorage.getItem("#collapse_rra") == 'open') {
        startTimers()
    }

    // ---------- 主入口按钮 ----------
    const mainBtn = document.createElement('button')
    mainBtn.textContent = 'IPv6 RA 路由修复'
    mainBtn.onclick = async () => {
        if (!(await checkAdvancedFunc())) return createToast('请先启用高级功能', 'pink')
        const collapseEl = document.querySelector('#collapse_rra')
        if (collapseEl && collapseEl.dataset.name !== 'open') {
            // createSwitch 的事件绑定在 checkbox input 上
            document.querySelector('#collapse_rra_btn input')?.click()
        }
        scroolToTop()
    }
    document.querySelector('.actions-buttons')?.appendChild(mainBtn)
})()
//</script>

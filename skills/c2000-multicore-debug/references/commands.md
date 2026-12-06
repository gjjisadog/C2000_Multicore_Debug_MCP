# MCP 命令速查与调用示例

用于已获授权的 C2000 板卡操作。示例中的路径、板卡 ID、探针序列号、
会话 ID 和固件变量名需要替换为当前任务的真实值；不要直接提交示例值。
工具名使用完整的 `c2000_` 前缀；客户端可能额外显示 MCP 服务命名空间。
以下 JSON 是工具的参数对象，不是 shell 命令。

## 先选任务，再选命令

| 目的 / 当前条件 | 使用的命令 | 后续动作 |
| --- | --- | --- |
| 开始操作已注册的板卡 | `c2000_getDaemonHealth` → `c2000_listBoards` | 确认板卡、worker、租约；同一有效会话内复用结果 |
| 板卡列表为空 | `c2000_registerBoard` | 使用当前板卡真实序列号及绑定它的 `.ccxml` |
| 无会话，只烧 CPU1 | `c2000_launchMulticoreDebugSafe` | `cores` 只放 CPU1 及其 `.out` / `.map` |
| 已有连接的会话，只烧 CPU1 | `c2000_loadProgram` | `coreId: 0`；无需能力会话，不额外 reset/run |
| 有多个明确要加载的镜像 | `c2000_loadPrograms` | 每个条目明确 `coreId`、`programUri`、`mapUri` |
| Flash 已有正确固件，只载入符号 | `c2000_loadSymbols` | 先满足当前租约的镜像身份要求；不替换为烧写 |
| 无会话，观察驻留 Flash | `c2000_launchResidentIpcDebug`，`mode: attach-only` | 使用精确的 CPU1/CPU2 镜像对；不显式 halt/reset/run |
| 有有效会话，观察驻留 Flash | `c2000_runResidentIpcDebug`，`mode: attach-only` | 工具检查连接，只重连断开的核心，然后载符号、读证据 |
| 明确要求受控重启与 IPC 调试 | `c2000_runResidentIpcDebug`，`mode: restart-and-diagnose` | 先恢复断开核心；按固件契约选 `runMode` |
| 已释放租约 / 关闭会话 / worker 已替换 | 新的 `c2000_launchResidentIpcDebug` 或编程 launch | 不继续调用旧 `sessionId` |
| 查询状态 / PC | `c2000_getMulticoreSnapshot` | 显式给出 `coreIds`，按核读取结果 |
| 读取几个固件变量 | `c2000_evaluateMany` | 同一核心合并成一个 `expressions` 数组 |
| 明确要求双核重新烧写并诊断 | `c2000_runReloadAndDiagnose` | 要求两个不同核心和两份镜像；默认先 reset，不用于单核烧写 |
| 手动连接、暂停、运行或断点 | `debug.manual` 能力下的对应命令 | 仅执行用户要求或任务必要的操作 |
| 观察租约持有者 / 释放会话 | `c2000_releaseBoardLease` | 先预览；按返回的确认要求处理，释放不是恢复运行 |
| 排查 worker / 探针所有权 | `c2000_recoverBoard`，`dryRun: true` | 先看证据，不杀外部 CCS / DSS |
| 等待后台测试结束 | `c2000_getTestRun` | 保留 `jobId`，使用 `waitForTerminalMs: 30000` |

F28P65x：CPU1 是 `coreId: 0` / `C28xx_CPU1`，CPU2 是 `coreId: 2` /
`C28xx_CPU2`。`corePattern` 使用这些精确名称，不用正则。

## 常用参数

### `c2000_registerBoard`

仅在确认需要注册时使用。`.ccxml` 必须绑定表中的同一真实探针序列号。

```json
{
  "boardId": "board-a",
  "probeSerial": "ACTUAL_XDS_SERIAL",
  "device": "F28P65x",
  "ccxmlPath": "C:/project/targetConfigs/board-a.ccxml"
}
```

### `c2000_launchMulticoreDebugSafe`

无会话的 CPU1-only 烧写。此例保留会话供后续调试；纯编程结束可省略
`autoCloseOnComplete: false`，使用默认空闲自动关闭。不要添加 CPU2 镜像、
startup preset、reset、run sequence 或 IPC 检查。

```json
{
  "boardId": "board-a",
  "autoCloseOnComplete": false,
  "cores": [
    {
      "coreId": 0,
      "coreName": "C28xx_CPU1",
      "corePattern": "C28xx_CPU1",
      "programUri": "C:/project/CPU1/FLASH/cpu1.out",
      "mapUri": "C:/project/CPU1/FLASH/cpu1.map"
    }
  ]
}
```

保存返回的 `sessionId`。需要继续运行时再按固件契约执行运行操作；编程成功
不等于已运行、冷启动成功或 IPC 验收通过。

### `c2000_loadProgram`

已有有效且目标已连接的会话。`programUri` 指向这次确实要写入的镜像。
新镜像与旧 Flash 的哈希不同是正常情况，不要先走 resident attach 来获取
编程会话。此工具没有 MCP 层的前置 reset / 显式 run；CCS / GEL 的底层行为
仍需用真实硬件验证。

```json
{
  "sessionId": "dbg-current",
  "coreId": 0,
  "programUri": "C:/project/CPU1/FLASH/cpu1.out",
  "mapUri": "C:/project/CPU1/FLASH/cpu1.map"
}
```

`.bin` 还需 `binaryLoadAddress`（C28x 字地址整数）。CPU2 `.hex` / `.bin`
还需 `flashBanks` 和已连接、暂停的 CPU1；不要猜地址或 Flash bank。
已授权的重复 CPU2 Flash 写入需显式传 `allowDestructiveFlashReload: true`。
失败或结果不明时先检查证据，不能原样自动重试。

### `c2000_loadSymbols`

只载入已经驻留镜像的调试符号。先通过 manifest 等方式满足镜像身份要求。
它不会烧写；`loadProgram` 不能作为其替代品。

```json
{
  "sessionId": "dbg-current",
  "coreId": 0,
  "programUri": "C:/project/CPU1/FLASH/cpu1.out",
  "mapUri": "C:/project/CPU1/FLASH/cpu1.map"
}
```

### `c2000_launchResidentIpcDebug`

无会话、固件已经驻留时使用。`.out` 必须对应实际 Flash，不能拿待烧写的
新版 `.out` 冒充驻留镜像。默认的 operator-confirmed 身份策略不等于读回验证；
需要读回证明时提供精确镜像绑定的 `residentImageManifests`。

```json
{
  "boardId": "board-a",
  "mode": "attach-only",
  "cpu1OutPath": "C:/project/CPU1/FLASH/cpu1.out",
  "cpu2OutPath": "C:/project/CPU2/FLASH/cpu2.out"
}
```

### `c2000_runResidentIpcDebug`

仅用于仍有效的当前会话。先按实际固件选择 `runMode`：CPU1 负责启动 CPU2
用 `cpu1_boots_cpu2`；明确支持调试器分别运行两核时用 `debugger_runs_both`；
明确支持 CPU2 先运行时用 `cpu2_pre_running`。不要在重试中随意切换契约。
下例会执行受控启动；仅观察时把 `mode` 改为 `attach-only`。

```json
{
  "sessionId": "dbg-current",
  "cpu1CoreId": 0,
  "cpu2CoreId": 2,
  "cpu1OutPath": "C:/project/CPU1/FLASH/cpu1.out",
  "cpu2OutPath": "C:/project/CPU2/FLASH/cpu2.out",
  "mode": "restart-and-diagnose",
  "runMode": "cpu1_boots_cpu2"
}
```

固件负责 CPU2 启动时，还需有效 CPU1 map 中的入口证据或明确的
`cpu1EntryAddress`。IPC 判定条件使用项目真实的 `ipcReadyExpressions`；
省略它们不能声称 IPC ready。工具的 `residentConnection` 返回检查及重连的核心。

### `c2000_getMulticoreSnapshot`

```json
{ "sessionId": "dbg-current", "coreIds": [0, 2] }
```

### `c2000_evaluateMany`

确认当前核心的镜像身份及符号后读取。变量名必须来自当前固件，不猜测示例名。
实时 UART / IPC 观察中避免高频轮询；目标读取可能扰动时序。

```json
{ "sessionId": "dbg-current", "coreId": 0, "expressions": ["g_status", "g_error"] }
```

### `c2000_openCapabilitySession`

只有需要手动控制时才开启 `debug.manual`；保存返回的能力会话 ID，结束后
用它调用 `c2000_closeCapabilitySession`。能力会话 ID 与调试 `sessionId` 不同。
已有板卡操作授权时不为开启能力额外重复索取授权。

```json
{ "capability": "debug.manual", "reason": "恢复当前调试会话中断开的 CPU2 连接" }
```

能力下常用工具：`c2000_connectTarget`、`c2000_haltCore`、`c2000_runCore`、
`c2000_getTargetState` 的参数都是 `sessionId`、`coreId`；`c2000_reset`
还需选定的 `resetType`。`.out` / `.map` 和状态必须属于同一有效会话与板卡。

## 失败时直接按证据分流

| 返回 / 现象 | 下一步 |
| --- | --- |
| `unknown tool`，尤其能力开启后仍不可见 | 这是工具暴露、客户端缓存或版本问题，不是 Flash 故障。新版加载三工具应在初始列表中；检查实际运行入口 / 构建 / profile，并重连客户端刷新初始列表。需要更新进程时保留正在运行的任务与所有权，按维护流程更换；不要为找工具反复重启守护进程。 |
| 手动工具开启能力后仍 `unknown tool` | 客户端可能不支持 `tools/list_changed`。需要手动工具时，可在下次连接前将 Tool Surface 设为 `advanced`，保留原 Safety Profile；不自动切到 `full`。不要改用私有 RPC、shell 或 CCS active-target 绕过。 |
| `target is not connected` | 区分仍有效会话中的核心断连与已失效会话。新版 resident 工具在符号加载前只重连断开的核心；若重连失败，保留失败阶段和 per-core 错误。租约已释放或会话已关闭则新建会话，不能复用旧 ID。 |
| reset / auto-run-to-main 等待 halt 超时 | 记录失败阶段；旧 Flash 与当前符号不一致是一种待验证原因。单核编程回到直接加载入口，不借双核 reload 反复 reset，不直接归因于固件。 |
| `TargetImageMismatch` / 身份未知 | resident 路径停止符号相关结论；核对精确镜像与 manifest。若任务本来是写新版固件，使用编程入口；不放宽身份检查来伪造驻留匹配。 |
| `DestructiveFlashReloadBlocked` | 先检查是否已有成功加载证据。已有明确重烧授权且需要再次写入时传授权参数；不把符号加载改成烧写。 |
| 超时、失效租约或 worker 身份变化 | 先保留结构化错误与任务证据，不重放旧 reset/run/load，不无限重试。 |

`leaseStatus: NONE` 只表示没有当前租约，不说明 CPU 已运行或已恢复出厂状态。
释放租约、关闭调试会话不会自动承诺恢复断开的 CPU2、运行 CPU1 或执行物理重启。
不要仅因这个状态建议断电；需要电源恢复时应有对应硬件故障证据及已授权的流程。

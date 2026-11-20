# P4CAN BLE 控制通道改造说明（v3.35.4）

> 状态：**已实机烧录验证通过**（2026-11-20，ESP32-P4 rev v3.2，COM31）
> 当前固件：**中文版**（`firmware/P4CAN-BLE-v3.35.3.zh-CN.OTA.REV3.bin`）

## 关于中文 / 英文界面（重要）

原厂 Release 提供 **4 个变体**：英文/中文 × REV3/REV1.X。官方源码包自带的 `index_html.h` 是**英文** dashboard 的 gzip 数组，所以直接用 arduino-cli 编译会得到英文界面。

本工程已把 `index_html.h` 替换为 **zh-CN dashboard**（`zh-CN/dashboard_source.zh-CN.html` gzip 后 107,821 字节），编译出来就是中文界面，与原厂中文固件一致。

如果需要英文版：`git checkout 7253a63 -- index_html.h` 即可切回英文基线。

## 关于底部页签数量

底部导航实际有 3 个按钮：`主页 / 设备 / 设置`。其中 **「设备」默认隐藏**（class `hiddenByProfile`），只有 **S3XY 蓝牙总开关打开时**才出现。所以默认只看到 2 个；开启 S3XY 后会变 3 个，关掉又回到 2 个。这不是固件差异。

## 背景

官方 v3.35.2 固件的蓝牙是 **纯 BLE 主机（central）**，只用来扫描/连接 S3XY 按键，不广播自己、不创建 GATT 服务，所以手机无法通过 BLE 直连设备。本改造在**保留原有 S3XY 主机功能**的前提下，新增 **BLE 从机（peripheral / GATT Server）**，让手机和微信小程序能直接蓝牙连接控制。

## 新增文件

| 文件 | 说明 |
|---|---|
| `p4_ble_gatt.h` | BLE GATT Server 全部实现（服务/特征/命令/队列/worker） |

## 修改文件

| 文件 | 改动 |
|---|---|
| `P4CAN-BLE-v3.35.3.ino` | include `p4_ble_gatt.h`（放在所有模块之后）；新增 `p4bleStartTask` 守护任务；setup 末尾创建该任务 |
| `CHANGELOG.md` | 记录 v3.35.3 |

## 设计要点

### 1. 命令直接调用内部接口（关键，实机验证后的最终方案）

最初设计是「BLE 命令通过 HTTP loopback 转发到设备自己的 `192.168.4.1:80`」。实机验证发现 **ESP32 的 lwIP 不允许设备访问自己的 SoftAP IP**：`WiFiClient` / `NetworkClient` 都返回 `connect-failed`，而同一时刻**外部电脑**访问该 API 完全正常（0.1s，8KB）。这是 ESP-Hosted 网络栈限制，不是代码问题。

**最终方案**：BLE 命令在 worker 任务里**直接调用内部运行时接口**，完全绕开 HTTP：
- `nagCfgSaveCandidate()` → Nag 开关
- `preheatSetEnabled()` → 预热引擎开关
- `setTlsscEnabled()` → TLSSC 开关

好处：零网络依赖、零延迟、不碰 Wi-Fi 数据面。

### 2. 架构：队列 + 独立 worker

BLE 的 `onWrite` 回调运行在 NimBLE 主机任务（栈小，不能阻塞），所以：
- 回调只把命令**拷进队列**（`P4BLE_QUEUE_LEN = 6`）
- 独立 worker 任务（8192 字节栈，core 0）取队列 → 执行 → notify 回传

### 3. BLE 参数

| 项 | 值 |
|---|---|
| 广播名 | `P4-CAN_S3XY_MULTI`（与 S3XY 主机共享 BLE 栈） |
| Service UUID | `50633420-0001-4c41-9f2e-503443414e00` |
| 请求特征（WRITE） | `50633420-0002-4c41-9f2e-503443414e00` |
| 响应特征（NOTIFY+READ） | `50633420-0003-4c41-9f2e-503443414e00` |

### 4. 命令协议（实机验证通过）

| 命令 | 响应示例 |
|---|---|
| `PING` | `OK PONG v3.35.3` |
| `STATUS` | `OK {"fw":"v3.35.3","nag":1,"preheat":0,"ble":1}` |
| `NAG 0/1` | `OK nag=1` |
| `PREHEAT 0/1` | `OK preheat=1` |
| `TLSSC 0/1` | `OK tlssc=1` |

响应经 NOTIFY 特征回传，与命令一一对应（连接时清空旧值避免残留）。

### 5. 启动时序（避免与 Wi-Fi 冲突）

```
setup()
  → wifiApBootStart()
  → webTask
  → s3xyMapperTask（若 Bluetooth Master 开）
  → p4bleStartTask（守护循环）：
       等 p4NetworkAllowsBle()（AP 就绪）
       循环：仅当 BLEDevice 已初始化（S3XY 开）时挂 GATT
       绝不自己调 BLEDevice::init()
```

**关键教训（踩过的坑）**：早期版本在 S3XY 关闭时主动 `BLEDevice::init()`，结果 **Wi-Fi AP 断连**——C6 单无线电共享，BLE 栈归属权必须由 S3XY 主机任务掌握，BLE 从机只能"搭车"。

### 6. 安全

默认 Just Works 开放连接。BLE 通道只在设备 AP 启动后可发现，暴露面与 HTTP 面板一致。

## 蓝牙能力：与 Wi-Fi 等价（v3.35.3 全功能版）

**关键设计**：蓝牙不再是一组手写命令，而是**执行与网页完全相同的 HTTP handler**。

做法（`p4_ble_web_bridge.h`）：用一个继承 `WebServer` 的代理类替换全局 `server`，
重写 `arg()/hasArg()/args()/argName()/send()`：

- 蓝牙命令执行时，把参数注入代理 → handler 照常读取 → 响应被截获而不是写 socket
- 无蓝牙请求时，所有方法原样委托基类，HTTP 行为字节级不变

因此**校验、NVS 持久化、返回 JSON、错误码全部与 Wi-Fi 一致**，零重复逻辑。

### 命令协议

| 命令 | 说明 |
|---|---|
| `GET <path>` | 读取，如 `GET nag/stats` |
| `POST <path> k=v&k2=v2` | 写入，如 `POST nag/update enabled=1` |
| `PAGE <offset>` | 续拉超大响应的后续分片 |

`<path>` 即 `/api/` 之后的部分，支持 106 个接口（OTA/文件下载/Wi-Fi 配置除外）。

### 分包与分页

实测：单次响应超过约 20 个通知分片时，桌面 BLE 栈会丢片。因此：

- 响应按 `MTU-3` 切片，片间隔 60ms
- 响应超过 400 字节 → 首段末尾带 `…MORE`，客户端用 `PAGE <offset>` 续拉
- 单响应上限 4096 字节，超出截断并标 `…TRUNC`
- 小程序端自动续拉并拼接到完整 JSON

### 实测结果

| 接口 | 大小 | 分页 | 结果 |
|---|---|---|---|
| `features/status` | 393 B | 1 | JSON 完整 |
| `fsd/stats` | 227 B | 1 | JSON 完整 |
| `ulc/stats` | 1717 B | 5 | JSON 完整 |
| `nag/stats` | 2215 B | 6 | JSON 完整 |
| `preheat/stats` | 2242 B | 6 | JSON 完整 |
| `POST nag/update enabled=1` | — | — | **设备状态真实改变**（Web 侧核验 True） |

### 并发安全

BLE worker 与 webTask 共用 `p4BleBridgeMutex`，保证 handler 不会并发执行、
配置写入不会与网页请求交错。

## 编译

原厂要求 **Arduino-ESP32 core 3.3.12**（3.3.8 的 TWAI HAL 与 `p4_twai_driver.c` 不兼容）。

```powershell
$CLI = "C:\Program Files\Arduino IDE\resources\app\lib\backend\resources\arduino-cli.exe"
$SKETCH = "C:\Users\foam\Desktop\P4CAN-BLE-v3.35.3"
$CORE = "$env:LOCALAPPDATA\Arduino15\packages\esp32\hardware\esp32\3.3.12\libraries"
$FQBN = "esp32:esp32:esp32p4:ChipVariant=postv3,FlashSize=32M,PartitionScheme=app3M_fat9M_16MB,PSRAM=enabled,USBMode=hwcdc,CDCOnBoot=cdc,FlashMode=qio"
& $CLI compile --fqbn $FQBN --library "$CORE\BLE" --build-path "$SKETCH\build_test" "$SKETCH\P4CAN-BLE-v3.35.3.ino"
```

**两个必须注意的环境坑**：
1. `Documents\Arduino\libraries\ESP32_BLE_Arduino`（旧第三方 1.0.1）会抢占 core 内置 BLE 库，导致 `esp_gap_ble_api.h` 找不到 → 必须用 `--library <core>\BLE` 显式指定。
2. 主 .ino 文件名须与目录同名，或直接把 .ino 路径作为 sketch 传入。

## 烧录

```powershell
$ESPTOOL = "$env:LOCALAPPDATA\Arduino15\packages\esp32\tools\esptool_py\5.3.1\esptool.exe"
& $ESPTOOL --chip esp32p4 -p COM31 -b 921600 write-flash --flash-mode qio --flash-freq 80m --flash-size 32MB `
  0x10000 "C:\Users\foam\Desktop\P4CAN-BLE-v3.35.3\firmware\P4CAN-BLE-v3.35.3.OTA.REV3.bin"
```

- 分区布局：bootloader `0x2000` / 分区表 `0x8000` / app0 `0x10000` / app1 `0x310000`
- 只烧 `0x10000`（app 分区），保留 bootloader 与 NVS 配置
- 设备 AP：`P4-CAN-0000`，默认密码 `12345678`，网关 `192.168.4.1`

## 验证状态

- [x] 编译通过（1,556,236 字节 / 49% flash，157,536 字节 / 48% RAM）
- [x] 烧录成功（hash verified）
- [x] 设备正常启动，`fwVersion = v3.35.3`，Wi-Fi AP 稳定（连续探测无断连）
- [x] BLE 广播可被扫描到，Service UUID 正确
- [x] BLE 连接成功，GATT 服务/特征完整
- [x] `PING` / `STATUS` 返回真实状态
- [x] **`PREHEAT 1` 通过 BLE 真实改变设备状态**（`/api/preheat/stats` 从 `enabled:false` → `true`）
- [ ] 小程序 BLE 端对接（下一步）
- [ ] S3XY 主机与 BLE 从机同时活跃的长时间压测

## 泊车 / 召唤控制通道（v3.35.4 新增）

只读监控在 `park_summon_rx.h`，**下发侧**在 `park_summon_tx.h`。

| 报文 | 位 | 用途 |
|---|---|---|
| `0x3DC UI_summonGoal` | lat 0\|28 有符号、lon 28\|29 有符号、orientation 57\|7（LSB 2.8125°） | 召唤目标点，1–20 Hz 周期发送 |
| `0x425 APP_factorySummonGoal` | 同上 + speed 57\|7（mph） | 工厂召唤路径 |
| `0x3FD UI_autopilotControl` mux1 | 39 / 47 / 51 | 工厂召唤 / Hardcore Summon / Tesla Autopark |
| `0x3FD` mux0 | 46 / 47 / 48 | FSD 使能 / hasFSD / autosteer 激活 |
| `0x238 UI_driverAssistMapData` | 30 / 31 | 侧方 / 垂直泊车；计数器 + 附加校验重算 |
| `0x64E UDS_parkRequest` | 原始 8 字节 | 一次性发送，字节由操作者提供 |

安全设计（全 fail-closed）：

- **启动前置**：驻车挡已确认、车速有效且为 0、AP 未激活、无召唤急停、泊车序列空闲、底盘总线就绪；
- **下发期停止**：总闸关闭、AP 激活、召唤急停、CAN 维护、保活超时（默认 2.5 s）、会话上限、PANIC 闭锁；
- **绝不自动续期**：重启后 `goalActive` 恒为 false；
- **总线掩码**：只用 `CAN_TX_FRESH_VH`（CH 新鲜），否则驻车时 Party 休眠会让召唤永远发不出去。

接口：`GET /api/park/control`、`POST /api/park/control`、`POST /api/park/summon`、`POST /api/park/uds`，
BLE 路由同名。网页面板 `panelPark`，小程序「设置 → 系统 → 泊车 / 召唤」。

## 版本与时间戳（v3.35.4 新增）

- `FW_VERSION` 每次发版递增；
- `buildTime` = 编译器 `__DATE__ " " __TIME__`；
- `sourceEditTime` = 编译前由 `tools/stamp_build.py` 扫描源码最新修改时间写入 `build_stamp.h`；
- 三者通过 `/api/system/stats`、`/api/profile/status` 暴露，网页面板「关于」与小程序「关于」均显示。

发版流程：

```powershell
python tools/stamp_build.py
python tools/build_dashboard.py --source zh-CN/dashboard_source.zh-CN.html --header index_html.h
arduino-cli compile --fqbn <FQBN> --library "<core>\BLE" --output-dir build_out\firmware .
```

## 无线电自愈（v3.35.4 新增）

C6 偶发在启动握手时不应答（`rpc_core: Response not received for [0x15e]`），旧固件只初始化一次，
失败后 AP 与 BLE 永久缺失。现由 `wifiRec` 看门狗处理：

1. 启动 9 s 后若 AP 未就绪 → 重试 `softAP`（3 轮 × 3 s）；
2. 仍失败 → 有界重启（最多 2 次，预算存 NVS `wifiRec/rb`，AP 就绪即清零）；
3. 预算用尽 → 放弃并保留 CAN 运行，绝不因无线电故障拖垮整车功能。

`/api/wifi/status` 暴露 `recoveryStage/Attempts/Reboots/Note` 与 `hostedInitialized`，
`POST /api/wifi/recover` 可手动重试。

## 小程序侧对接（已完成）

```js
wx.openBluetoothAdapter()
wx.startBluetoothDevicesDiscovery({ services: ['50633420-0001-4c41-9f2e-503443414e00'] })
wx.createBLEConnection({ deviceId })
wx.getBLEDeviceServices / getBLEDeviceCharacteristics
wx.writeBLECharacteristicValue({ ...请求特征, value: 'STATUS\n' })   // 注意带换行
wx.notifyBLECharacteristicValueChange({ ...响应特征 })
```

注意：命令需以 `\n` 结尾；MTU 建议协商到 100+ 以便一次接收完整响应。
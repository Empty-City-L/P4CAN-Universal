# P4CAN_S3 — P4-CAN Universal v3.35.2 移植到 ESP32-S3

上游工程：`P4CAN-v3.35.2-官方最新/source`（ESP32-P4 + 3×SN65HVD230，3 路片上 TWAI）
本工程：ESP32-S3 + **1 路片上 TWAI + 2 片 MCP2515**，共 3 路 CAN，功能面保持一致。
原工程目录未做任何修改。

---

## 1. 硬件拓扑

| 固件内的物理总线 | 控制器 | 角色 | 挂在哪 |
|---|---|---|---|
| CAN 1 (bus 0) | MCP2515 #1 | BODY | SPI |
| CAN 2 (bus 1) | **ESP32-S3 片上 TWAI** | CHASSIS | 内部 |
| CAN 3 (bus 2) | MCP2515 #2 | PARTY | SPI |

两片 MCP2515 共用一条 SPI 总线，用各自独立的 CS 区分。

## 2. 引脚定义

### 2.1 片上 TWAI（CAN 2 / CHASSIS，主发送总线）

| 信号 | ESP32-S3 引脚 |
|---|---|
| CAN_TX → 收发器 TXD | **GPIO7** |
| CAN_RX ← 收发器 RXD | **GPIO6** |

配置：500 kbit/s（`TWAI_TIMING_CONFIG_500KBITS`），RX 队列 256，TX 队列 `TWAI_TX_QUEUE_LEN`（16）。

收发器用 3.3V 的 SN65HVD230 / TJA1051-3V3；两端 120 Ω 终端电阻按总线实际情况取舍。

### 2.2 共用 SPI 总线

| 信号 | ESP32-S3 引脚 |
|---|---|
| SCK | **GPIO12** |
| MOSI | **GPIO11** |
| MISO | **GPIO13** |

SPI 时钟 8 MHz，模式 0，MSB first。

### 2.3 MCP2515 #1（CAN 1 / BODY）

| 信号 | ESP32-S3 引脚 |
|---|---|
| CS | **GPIO10** |
| INT | **GPIO9**（驱动未使用，SPI 轮询收发；仅作 GPIO 映射占位，可不接） |
| SCK / MOSI / MISO | 共用 GPIO12 / 11 / 13 |

### 2.4 MCP2515 #2（CAN 3 / PARTY）

| 信号 | ESP32-S3 引脚 |
|---|---|
| CS | **GPIO8** |
| INT | **GPIO15**（驱动未使用，SPI 轮询收发；仅作 GPIO 映射占位，可不接） |
| SCK / MOSI / MISO | 共用 GPIO12 / 11 / 13 |

### 2.5 调试串口（UART0）

| 信号 | ESP32-S3 引脚 |
|---|---|
| UART0 TX → USB-TTL RX | **GPIO43** |
| UART0 RX ← USB-TTL TX | **GPIO44** |
| GND | GND |

板载 USB 口（COM34）被 CAN USB logger 协议占用，人类可读日志走 UART0。

### 2.6 MCP2515 模块注意事项

- 模块晶振默认 **8 MHz**。若模块是 16 MHz，把 `pin_config.h` 里的 `MCP2515_OSC_MHZ` 改成 16。
- 模块上的 120 Ω 终端电阻按总线位置决定是否保留。
- MCP2515 是 **CAN 2.0B 经典帧**，最高 1 Mbit/s；本固件按 500 kbit/s 配置，与上游一致。

## 3. 与上游的差异（重要）

| 项目 | P4 上游 | S3 本工程 |
|---|---|---|
| CAN 控制器 | 3× 片上 TWAI | 1× 片上 TWAI + 2× MCP2515 |
| R79 私有优先级传输 | `p4_twai_driver.c`（打过补丁的私有 TWAI 驱动） | **取消**。R79 授权门全部保留，帧走普通 TX 路径 |
| RX 原始时序元数据 | 私有驱动的 `p4_twai_rx_metadata_v2` | 用 `millis()`/`esp_timer` 合成序号，仅用于 input-current 判定 |
| Wi-Fi / BLE | ESP32-P4 + C6 ESP-Hosted over SDIO | **片上 Wi-Fi/BLE**，无 Hosted、无 C6 |
| 界面语言 | 上游编译出英文/中文两个独立固件 | **同一工程可切换**，`tools/set_language.py` 重新嵌入 |
| 界面内容 | — | 已切为 **中文（zh-CN）** |
| 分区/Flash | 32 MB / app3M_fat9M_16MB | 16 MB / app3M_fat9M_16MB（实测板为 16 MB） |
| PSRAM | 16 MB | 8 MB OPI（`PSRAM=opi`） |
| 启动失败策略 | 任一 CAN 起不来 → 安全重启 | **降级启动**，仪表盘保持可访问，监督器继续重试 |
| 调试日志 | 原生 USB CDC | UART0（GPIO43/44） |

## 4. 目录与文件

```
P4CAN_S3/
├─ P4CAN_S3.ino          ← 原 P4-CAN-Universal-v3.35.2.ino（已改名并改端口相关行）
├─ pin_config.h          ← 重写：S3 引脚定义
├─ p4_can.h              ← 重写：三总线的 S3 传输层（TWAI + 2×MCP2515）
├─ mcp2515_s3.h          ← 新增：MCP2515 寄存器级驱动
├─ p4_network.h          ← 重写：片上 Wi-Fi，无 ESP-Hosted
├─ can_gpio_pure.h       ← 重写：S3 的 49 个 GPIO 约束
├─ can_runtime.h         ← 改：TWAI 调用改走 p4CanGetStatus/ReadAlerts/InitiateRecovery；降级启动
├─ vehicle_logic.h       ← 改：队列状态查询改走 p4CanGetStatus
├─ build_s3.ps1          ← 新增：编译/烧录脚本
├─ src/can_selftest_html.h ← 新增：/can-selftest 诊断页面
├─ third_party/tinycrypt ← 保留（P4 侧 ECC 移植代码仍在）
├─ src/p4_tinycrypt/     ← 保留
├─ tests/ tools/ zh-CN/  ← 保留
└─ 其余 *.h              ← 原样保留
```

已移除的 P4 专有文件：
`p4_twai_driver.c`、`p4_twai_hal_v1.c`、`p4_twai_priority.h`、`tests/fakes/`、
`tools/p4_twai_driver_patch.json`、`tools/verify_p4_twai.py`、
`P4_TWAI_SOURCE.json`、`P4_TWAI_DRIVER_SOURCE.json`。

## 5. 界面语言（中文 / 英文）

固件只服务一份预嵌入的 gzip 界面包（`index_html.h`）。上游的做法是编译两遍、
出英文和中文两个固件；本工程改成**同一个工程内切换**：

```powershell
python tools/set_language.py zh-CN   # 切中文（当前状态）
python tools/set_language.py en      # 切英文
```

脚本把对应的 `dashboard_source*.html` 重新压进 `index_html.h`，
之后照常编译即可。两种语言的 API 端点已核对一致（各 85 个，无差异）。

> 注意：`zh-CN/dashboard_demo.zh-CN.html` 只是离线预览页，不参与固件编译；
> 真正生效的是 `zh-CN/dashboard_source.zh-CN.html`。

## 6. 编译

```powershell
# 只编译（沿用当前语言）
.\build_s3.ps1

# 切中文并编译
.\build_s3.ps1 -Language zh-CN

# 切中文、编译并烧录到 COM34
.\build_s3.ps1 -Language zh-CN -Upload -Port COM34
```

等价的 arduino-cli 命令：

```
arduino-cli compile \
  --fqbn esp32:esp32:esp32s3:FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,PSRAM=opi,USBMode=hwcdc,CDCOnBoot=cdc,FlashMode=qio,CPUFreq=240 \
  --library <core>/libraries/BLE --library <core>/libraries/WiFi \
  --build-path build .
```

`--library` 是必须的：`Documents/Arduino/libraries` 里若装着第三方
"ESP32 BLE Arduino" 1.0.1，会盖掉内核自带的 BLE 栈并导致 `esp_gap_ble_api.h` 找不到。

## 7. 首次使用流程

1. 烧录后板子开 `P4-CAN-<MAC后4位>` 热点（默认密码 `12345678`）。
2. 连上热点，打开 <http://192.168.4.1>。
3. 首次是 **SETUP MODE**，必须先选车型（例如 Model 3 Legacy + BODY+CHASSIS+PARTY），
   选完自动重启，CAN 才会初始化。
4. 之后 `/api/profile/status` 里 `canNReady` 为 `true` 即该路控制器已起来。
5. MCP2515 是否真的能收发，看 **<http://192.168.4.1/can-selftest>**（详见第 9 节）。

## 8. 已验证

| 项目 | 结果 |
|---|---|
| 编译 | 通过，1.74 MB / 3 MB（55%），静态 RAM 60%，无错误 |
| 烧录 | COM34 写入 + 校验通过 |
| 启动 | 稳定运行，不再重启循环 |
| Wi-Fi AP | `P4-CAN-4F90` 正常广播（BSSID `fa:5b:1b:8d:4f:90` = MAC `f8:5b:1b:8d:4f:90`） |
| Web 面板 | `http://192.168.4.1` HTTP 200，全部 130 条路由注册正常 |
| 界面语言 | 已切中文：实际下发 HTML 414 KB，含 10601 个汉字；`Settings` 仅存于内部 CSS/JS 标识 |
| 车型选择 | POST `/api/profile/select` → 重启后 `profile=5 Model 3 Legacy`、`topology=2` |
| CAN 2（片上 TWAI） | `can2Ready=true`，状态 RUNNING |
| CAN 1 / CAN 3（MCP2515） | **已接硬件，`can1Ready=true`、`can3Ready=true`** |
| MCP2515 内部回环 | 两片均通过，连测 5 次稳定，数据零差错 |
| 故障恢复 | 控制器缺失时不再触发整机重启，监督器每秒重试一次 |

MCP2515 实物接上后，`/api/profile/status` 的 `can1Ready` / `can3Ready` 会变 `true`，
`canNTxPin`/`canNRxPin` 显示的就是上表的 CS/INT。

## 9. MCP2515 自检

### 怎么看

浏览器打开：

```
http://192.168.4.1/can-selftest
```

先连设备热点 `P4-CAN-xxxx`（默认密码 `12345678`），然后访问上面地址。
页面打开即自动跑一次；点「运行自检」重测，点「自动刷新」每 3 秒重测。

不想要页面也可以直接取 JSON 或用脚本：

```powershell
curl http://192.168.4.1/api/system/can-selftest
python tools\selftest.py
```

### 测的是什么

对两片 MCP2515 做**内部回环往返测试**：

- 把芯片切到 Loopback 模式
- 装载一帧 `0x321 / DLC8 / A0A1A2A3A4A5A6A7`
- 读回并逐字节比对
- 结束后切回原模式

因为回环模式由控制器自己应答，**总线不用接车、不用接终端电阻**就能验证：
SPI 写入、TX 缓冲区装载、RTS 触发、RX 缓冲区解析。返回字段里 `stage` 会指出卡在哪一步。

### 实测输出（8 MHz 晶振，500 kbit/s）

| 总线 | CS | INT | CNF1/2/3 | 回环 | 数据 |
|---|---|---|---|---|---|
| BODY | 10 | 9 | 0/152/1 | 通过 | A0A1A2A3A4A5A6A7 → A0A1A2A3A4A5A6A7 |
| PARTY | 8 | 7 | 0/152/1 | 通过 | A0A1A2A3A4A5A6A7 → A0A1A2A3A4A5A6A7 |

> 自检会独占控制器（`p4CanSpiTestBusy`），期间 RX/TX 任务跳过该总线，
> 不会吃掉总线上的真实帧，也不会被 CAN 任务抢走测试帧。

## 10. 排查

| 现象 | 处理 |
|---|---|
| `can1Ready=false` / `can3Ready=false` 一直不变 | 查 CS/INT 接线、SPI 四线、MCP2515 供电；看 UART0 的 `[P4-CAN] CAN1 MCP2515 ...: ESP_FAIL` |
| 全部 CAN 都 false | SPI 总线没通，先量 SCK/MOSI/MISO |
| 波特率不对 | 确认模块晶振频率与 `MCP2515_OSC_MHZ` 一致 |
| 想看人类可读日志 | USB-TTL 接 GPIO43（TX）/ GPIO44（RX），115200 8N1 |
| 寄存器能读、TEC 恒为 0、就是不发帧 | RTS 必须单独一个 CS 帧；LOAD TX 是定长 13 字节指令，同帧续写会被丢弃（本工程已修） |
| 板子反复重启 | 已在本工程修复；若复现请贴 UART0 日志 |

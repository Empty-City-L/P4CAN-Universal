# P4CAN_NoReboot_S3 — P4can-unlock-more v3.29.3 移植到 ESP32-S3

上游工程：`P4can-No-Reboot-新版/source/firmware/P4can-unlock-more`（ESP32-P4 + 3 路片上 TWAI）
本工程：ESP32-S3 + **1 路片上 TWAI + 2 片 MCP2515**，共 3 路 CAN。
原工程目录未做任何修改。

---

## 1. 硬件拓扑

| 固件内物理总线 | 控制器 | 角色 | 挂在哪 |
|---|---|---|---|
| CAN 1 (bus 0) | MCP2515 #1 | BODY | SPI |
| CAN 2 (bus 1) | **ESP32-S3 片上 TWAI** | CHASSIS | 内部 |
| CAN 3 (bus 2) | MCP2515 #2 | PARTY | SPI |

两片 MCP2515 共用一条 SPI 总线，各自独立 CS。

## 2. 引脚定义

### 2.1 片上 TWAI（CAN 2 / CHASSIS，主发送总线）

| 信号 | ESP32-S3 |
|---|---|
| CAN_TX → 收发器 TXD | **GPIO4** |
| CAN_RX ← 收发器 RXD | **GPIO5** |

收发器用 3.3V 的 SN65HVD230 / TJA1051-3V3。

### 2.2 共用 SPI

| 信号 | ESP32-S3 |
|---|---|
| SCK | **GPIO12** |
| MOSI | **GPIO11** |
| MISO | **GPIO13** |

SPI 8 MHz，Mode0，MSB first。

### 2.3 MCP2515 #1（CAN 1 / BODY）

| 信号 | ESP32-S3 | 是否接线 |
|---|---|---|
| CS | **GPIO10** | 接 |
| INT | **GPIO9** | **不接**（占位值，见 2.6） |

### 2.4 MCP2515 #2（CAN 3 / PARTY）

| 信号 | ESP32-S3 | 是否接线 |
|---|---|---|
| CS | **GPIO8** | 接 |
| INT | **GPIO15** | **不接**（占位值，见 2.6；旧版为 GPIO7） |

### 2.5 调试串口 UART0

| 信号 | ESP32-S3 |
|---|---|
| TX | **GPIO43** |
| RX | **GPIO44** |

板载 USB 口（COM34）被 CAN USB logger 协议占用，人类可读日志走 UART0，115200 8N1。

### 2.6 MCP2515 注意

- **INT 脚不参与通讯。** `p4_can.h` 给 `begin()` 传的是 `P4_CAN_NO_INT_PIN`（0xFF），
  驱动内部只按标志跳过该脚，收帧完全靠 `Mcp2515::poll()` 轮询 SPI 状态/INTF 寄存器，
  全程没有 `digitalRead`/`attachInterrupt`。因此 GPIO9、GPIO15 只是
  `p4CanRxPins[]` 里的占位值，给 Web GPIO 页显示用，**硬件上不用接**。
  （GPIO15 是 S3 的 MTDO strapping 脚，本工程启动时完全不碰它。）
- 模块晶振默认 8 MHz（`MCP2515_OSC_MHZ 8`）；若是 16 MHz，改 `pin_config.h` 的
  `MCP2515_OSC_MHZ` 为 16，否则算出的 CNF1/CNF2/CNF3 波特率是错的。
- 120 Ω 终端电阻按总线位置决定取舍。

### 2.7 本工程（NewIO）与原工程的 IO 差异

| 信号 | 原工程 | 本工程 |
|---|---|---|
| MCP2515 #1 CS / INT | GPIO10 / GPIO9 | GPIO10 / GPIO9（不变） |
| MCP2515 #2 CS / INT | GPIO8 / **GPIO7** | GPIO8 / **GPIO15** |
| SPI SCK / MOSI / MISO | 12 / 11 / 13 | 12 / 11 / 13（不变） |
| 片上 TWAI TX / RX | 4 / 5 | 4 / 5（不变） |
| `begin()` 的 INT 参数 | `p4CanRxPins[bus]`（9/7） | `0xFF`（驱动不再碰 INT 脚） |
| 晶振 | 8 MHz | 8 MHz |

## 3. 与上游的差异

| 项目 | P4 上游 | S3 本工程 |
|---|---|---|
| CAN 控制器 | 3× 片上 TWAI | 1× 片上 TWAI + 2× MCP2515 |
| 私有 TWAI 驱动 | 无（这版用标准 API） | 无，移植代价最低 |
| Wi-Fi / BLE | P4 + C6 ESP-Hosted over SDIO | **片上 Wi-Fi/BLE**，无 Hosted |
| Flash / 分区 | 32 MB / app5M_fat24M_32MB | 16 MB / app3M_fat9M_16MB |
| PSRAM | 16 MB | 8 MB OPI |
| 启动失败策略 | 任一 CAN 起不来 → 安全重启 | **降级启动**，仪表盘保持可访问 |
| 调试日志 | 原生 USB CDC | UART0（GPIO43/44） |
| 界面语言 | 自带中文 | 保持中文（10769 汉字） |

## 4. 目录

```
P4CAN_NoReboot_S3_NewIO/
├─ P4CAN_NoReboot_S3_NewIO.ino  ← 原 P4can-unlock-more.ino（改名 + 端口相关行）
├─ pin_config.h           ← 重写：S3 引脚
├─ p4_can.h               ← 重写：三总线 S3 传输层
├─ mcp2515_s3.h           ← 新增：MCP2515 寄存器级驱动
├─ p4_network.h           ← 重写：片上 Wi-Fi
├─ can_gpio_pure.h        ← 重写：S3 的 49 个 GPIO 约束
├─ can_runtime.h          ← 改：TWAI 调用改走适配器；降级启动
├─ vehicle_logic.h        ← 改：队列状态/清队列改走适配器
├─ web_api.h              ← 改：新增 /can-selftest 与 /api/system/can-selftest
├─ src/can_selftest_html.h← 新增：自检页面
├─ build_s3.ps1           ← 新增：编译/烧录脚本
└─ feifan_*.h 等          ← 原样保留（灯光、EAP 免重启、三 CAN 等）
```

## 5. 编译

```powershell
.\build_s3.ps1                      # 只编译
.\build_s3.ps1 -Upload -Port COM34  # 编译并烧录
```

`--library` 指定内核 BLE/WiFi 是必须的：`Documents/Arduino/libraries` 里若装着第三方
"ESP32 BLE Arduino"，会盖掉内核栈并导致 `esp_gap_ble_api.h` 找不到。

## 6. MCP2515 自检

浏览器打开：

```
http://192.168.4.1/can-selftest
```

或取 JSON / 跑脚本：

```
GET http://192.168.4.1/api/system/can-selftest
python tools\selftest.py
```

自检把芯片切到 Loopback，装载 `0x321/DLC8/A0A1A2A3A4A5A6A7` 再读回逐字节比对，
验证 SPI 写入、TX 装载、RTS 触发、RX 解析。**不接车也能测**。

## 7. 已验证（实机 COM34）

| 项目 | 结果 |
|---|---|
| 编译 | 通过，1.70 MB / 3 MB（54%），静态 RAM 37%，无错误 |
| 烧录 | 写入 + 校验通过 |
| 启动 | 稳定，未重启 |
| Wi-Fi AP | `P4-CAN-4F90` 正常广播 |
| Web | `http://192.168.4.1` HTTP 200 |
| 中文界面 | 10769 汉字，正常下发 |
| 车型配置 | Model 3 Legacy / BODY+CHASSIS+PARTY，已保留 |
| CAN 1 BODY（MCP2515） | ready=true，回环自检通过 |
| CAN 2 CHASSIS（片上 TWAI） | ready=true RUNNING |
| CAN 3 PARTY（MCP2515） | ready=true，回环自检通过 |
| 灯光模块 | `/api/lighting/stats` 正常，owner=NONE |
| WiFi 中继 | `/api/wifi/uplink` 正常，enabled=false（未配置上游） |

回环实测（8 MHz 晶振，500 kbit/s）：

| 总线 | CS | INT | CNF1/2/3 | 回环 | 数据 |
|---|---|---|---|---|---|
| BODY | 10 | 9（不接） | 0/152/1 | 通过 | A0A1A2A3A4A5A6A7 → 一致 |
| PARTY | 8 | 15（不接） | 0/152/1 | 通过 | A0A1A2A3A4A5A6A7 → 一致 |

三路 RX 都是 0，因为总线未接车；回环证明收发链路已通。

## 7.1 本工程（NewIO）首次烧录记录

| 项目 | 结果 |
|---|---|
| 端口 / 芯片 | COM6，ESP32-S3 QFN56 rev v0.2，MAC f8:5b:1b:8d:4f:90，8 MB 嵌入式 PSRAM |
| 编译 | 通过，1700779 B / 3 MB（54%），静态 RAM 37% |
| 烧录 | app 写入 0x10000，1700928 B，Hash verified |
| 启动日志 | `CAN1 BODY MCP2515(INT n/c) TX10 RX9 ESP_OK` / `CAN2 CHASSIS nativeTWAI TX4 RX5 ESP_OK` / `CAN3 PARTY MCP2515(INT n/c) TX8 RX15 ESP_OK` |
| USB 协议 | `@HELLO,2,v3.29.3` |

两片 MCP2515 都在总线上被识别（CS10 / CS8 回读到 ESP_OK）。回环自检仍可跑：
`http://192.168.4.1/can-selftest` 或 `GET /api/system/can-selftest`。

## 7.2 CAN 2 CHASSIS（片上 TWAI）收不到数据 — 已定位

片上 TWAI 这路在板上的实测结果（详见 `docs/CAN2-CHASSIS-排查.md`）：

| 检查项 | 结论 |
|---|---|
| 固件引脚 | CAN2 = TX **GPIO7** / RX **GPIO6**（原 4/5，已改） |
| 收发器 RXD → GPIO6 | 电气实测“上拉=1、下拉=1”，被真实推挽驱动拉高 → **接线正确** |
| GPIO4/5 | 上拉=1、下拉=0，悬空 → 没东西接在旧脚上 |
| GPIO6 边沿（8 秒） | ≈0 → 收发器看到的总线是连续隐性，**线上没有帧** |
| TWAI 状态 | `state=1 tec=0 rec=0 busErr=0 arbLost=0 rxQueue=0` → 驱动正常、无错误帧 |
| 同时刻 BODY / PARTY | 8 秒内 422 / 429 帧 → 另外两路和 SPI 都正常 |

→ 结论：MCU、驱动、收发器、GPIO7/6 都没问题，问题在**取信号那一段 CANH/CANL**。
一分钟定性：把收发器 CANH/CANL 临时并到 BODY 那对线上（已知有流量），若 CAN2 立刻来帧，
则证明收发器和 7/6 全部正常，故障在 CHASSIS 段（取错针脚 / 该段未唤醒 / 线没搭上）。

固件已内置启动诊断，可直接看：

```
[P4-CAN] CAN2 diag TX7 RX6 state=1 tec=0 rec=0 busErr=0 arbLost=0 rxQueue=0
[P4-CAN] CAN2 diag t=8s  ... rxCount=0
[P4-CAN] CAN2 diag t=30s ... rxCount=0
```

rec/busErr 一直为 0 且 rxCount=0 = 线上没信号；rec 往上涨 = 有信号但波特率/极性不对。

## 8. 与上一版（v3.35.2）移植的对比

| 项目 | v3.35.2 移植 | 本版 v3.29.3 移植 |
|---|---|---|
| 私有 TWAI 驱动 | 有，需整体剥离 | **无**，只需适配器 |
| 需替换的 TWAI 调用点 | 19 处 | 11 处 |
| 静态 RAM | 60% | **37%** |
| 额外模块 | R79 时序捕获等 | 灯光 / EAP 免重启 / WiFi 中继 |

这版因为不带私有 R79 优先级传输，移植面小很多，风险也低。

## 9. 排查

| 现象 | 处理 |
|---|---|
| `can1Ready`/`can3Ready` 恒 false | 查 CS/INT、SPI 四线、MCP2515 供电；看 UART0 的 `[P4-CAN] CAN1 MCP2515 ...: ESP_FAIL` |
| 寄存器能读、TEC 恒 0、不发帧 | RTS 必须单独一个 CS 帧（LOAD TX 是定长 13 字节指令）；本工程驱动已按此实现 |
| 波特率不对 | 确认模块晶振与 `MCP2515_OSC_MHZ` 一致 |
| 想看人类可读日志 | USB-TTL 接 GPIO43(TX)/GPIO44(RX)，115200 8N1 |
| 板子反复重启 | 本工程已改为降级启动；若复现请贴 UART0 日志 |

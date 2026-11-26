# P4CAN-FwTool

ESP32 固件镜像的**转换 / 校验 / 烧录**工具链。图形界面 + 命令行，纯 Python 标准库
（抓串口日志时才需要 pyserial，Windows 上通常已随 Arduino 环境装好）。

最初是为了把一份**为 32MB flash 构建**的 P4CAN 固件装进 **16MB 的板子**，
现在做成了通用工具：任意容量之间整包换尺寸、刷前体检、刷后回读校验 + 启动日志判定。

---

## 快速开始

双击 **启动.bat**，或：

```bash
python main.py            # 图形界面
python main.py --help     # 命令行
```

---

## 它解决什么问题

一份固件「刷不进去」通常是四个原因，这个工具逐条处理：

| 问题 | 现象 | 工具的处理 |
|---|---|---|
| 文件比 flash 大 | esptool 报 `File is larger than flash` | 按目标容量重新生成文件 |
| 镜像头 flash size 写死 | 映射范围不对，可能启动异常 | 改镜像头字节并重算哈希 |
| 分区表越界 | 串口报 `partition ... invalid`，分区被丢弃 | 重建分区表 + 重算 MD5 |
| 改完没重算哈希 | `invalid checksum` / 启动失败 | 自动重算校验和 + sha256 |

**关键点**：全程二进制改写，不需要源码、不需要 ESP-IDF/Arduino 重新编译。
镜像头和分区表本来就是固件里的**数据**，不是代码算出来的。

---

## 图形界面

### 转换页

- 选源固件 → 选目标容量 → 选布局 → 点「开始转换」
- 自动判断整包还是裸镜像（也可强制指定）
- 转完可一键跳去体检

布局说明：

| 布局 | app 槽位 | 文件区 | 适用 |
|---|---|---|---|
| `auto` | 自适应（单槽上限 4.5MB） | 剩余全部给 ffat | **默认**，任意容量都装得下 |
| `ota` | app0 + app1 各 4.5MB | 剩余给 ffat | 固定双槽，需要 ≥16MB |
| `single` | factory 4.5MB | 剩余给 ffat | 不需要 OTA |
| `ota-small` | app0 + app1 各 2MB | 剩余给 ffat | 8MB 板子 |

`auto` 会按目标容量和镜像实际长度算槽位，装不下直接报错并提示换布局，
不会生成越界的表。16MB 下 `auto` 与 `ota` 结果完全一致。

### 体检页

刷之前先看结论：**可用 / 可用（有隐患）/ 不可用**。

检查项包括分区表 MD5、分区重叠与对齐、镜像校验和、追加 sha256、
app 是否装得下分区、otadata 指向、容量匹配、fat 分区状态、数据范围等。
每条都有等级（PASS / WARN / FAIL）和具体数值。

**烧录页会先自动跑一遍体检，有 FAIL 就拒绝烧**，不会让坏固件上板。

### 烧录页

1. **刷新串口** → **探片**（读芯片型号 / flash 容量 / MAC，并自动把容量同步到体检页）
2. 选固件 → 自动识别整包/裸镜像并设好偏移
3. 开始烧录：`擦除 → 写入 → 回读逐字节校验 → 抓启动日志判定`

启动日志会用特征词判定：

- 失败特征：`invalid magic` / `invalid checksum` / `MD5 mismatch` / `Guru Meditation` / `panic'ed` …
- 正常特征：`ESP-ROM` / `load:0x` / `app_main` / `Setup` / `WiFi` / `ready` …

结果直接显示 **启动正常 / 启动异常 / 无法判定**，并列出命中原因。

---

## 命令行

```bash
python main.py info    <file>                       # 镜像 / 分区表详情
python main.py check   <file> --flash 16M           # 体检（有 FAIL 时退出码 1）
python main.py convert <src> <dst> --flash 16M --layout ota
python main.py otaconv <src> <dst> --flash 16M      # 裸 app 镜像换容量
python main.py ports                                # 列串口
python main.py probe   COM7                         # 探片
python main.py flash   COM7 <file> --offset 0x0 --erase --bootlog
```

`convert` 和 `otaconv` 完成后会自动跑体检；体检不过退出码非 0，方便脚本串联。

---

## 校验链：改了什么不影响启动

ESP 镜像的完整性靠两层，工具会把两层都维持自洽：

```
[镜像头]
  magic / 段数 / flash mode / flash size / 入口地址 / chip_id
[段表 + 段数据]
  ├─ 段数据校验和（XOR，1 字节）
  └─ 16 字节对齐 → appended SHA-256（32 字节）
```

几个容易踩的点：

1. **校验和字节在 16 字节对齐后的 sha256 之前 1 字节**，不是紧贴段数据末尾。
   对不齐的话 esptool 会报 `Checksum invalid - calculated 0x..`。
2. **段数据末尾到校验和之间的空隙必须填 0**，IDF 就是这么生成镜像的。
3. **改 flash size 字段也要重算 sha256**，因为 sha256 覆盖整个镜像（含镜像头）。
4. 分区表有独立的 **MD5**，写在表尾 `0xEB 0xEB + 14×FF + MD5`。

工具里对应 `espimage.fix_checksum()` / `espimage.fix_hash()` / `PartitionTable.write_to()`，
每次转换都会把改动逐条打印到报告里。

验证过的样例：

```
原   32MB 包  sha256 b19cb1226bc9c8be74f010600503f425...
转换 16MB 包  sha256 46c699f8fb5280ccc7446eb78dca3250...
  bootloader 校验和 0xE5 (valid)   sha256 (valid)
  app        校验和 0x48 (valid)   sha256 (valid)
  分区表 MD5 314e41d0e74f511f...  6 项末尾正好 0x1000000
```

`esptool image-info` 对转换结果判为 `valid`，与 bootloader 用的是同一套校验逻辑。

---

## 自检

第一次用先跑一遍，确认环境齐全：

```bash
double-click 启动.bat  →  烧录页  →  自检
```

或命令行：

```bash
python selfcheck.py
```

会检查 Python / esptool / pyserial / 串口 / 内置镜像往返转换 / 三种布局合法性。

---

## 回归测试

```bash
python tests\test_all.py
```

用真实固件跑 56 项断言，覆盖：

- 镜像解析（段、chip、校验和、sha256、app_desc）
- 分区表解析（MD5、合法性、双 OTA 识别）
- 32MB → 16MB / 32MB 转换，结果哈希与已知值比对
- 裸 OTA 镜像换容量
- 体检能否抓出「分区越界」这类问题
- 篡改一个字节后能否被检出，修复后能否恢复自洽
- 只改 1 字节（flash size）是否也要重算哈希
- auto 布局在 4/8/16/32MB 下都合法，且 16MB 结果与已验证方案字节一致
- 装不下时是否明确报错而非生成越界表

当前状态：**56 通过 / 0 失败**。

---

## 目录结构

```
P4CAN-FwTool/
├── 启动.bat              双击启动 GUI
├── main.py               命令行入口
├── p4fw/
│   ├── espimage.py       镜像解析 / 校验 / 修复
│   ├── partition.py      分区表解析 / 校验 / 生成
│   ├── convert.py        跨容量重打包
│   ├── validate.py       体检（PASS/WARN/FAIL）
│   ├── flasher.py        esptool + 串口封装
│   └── gui.py            Tkinter 界面
└── tests/
    └── test_all.py       回归测试
```

---

## 已知边界

- **Secure Boot 固件**：镜像尾部有 256 字节签名块，任何字节改动都会让签名失效。
  工具会检测 `secure_version` 并给出 WARN，但无法重新签名（那需要私钥）。
- **头里的 flash size 只是元数据**：IDF 不从它推导分区布局，分区全看分区表。
  改成一致是为了消除隐患，不改大概率也能跑。
- **fat 分区**：如果固件真的挂载了 fat，缩小分区会丢失原有文件。
  工具体检时会提示 fat 是否为空（全 0xFF = 未格式化，缩了不丢东西）。
- **串口日志判定是启发式的**：命中特征词能给出结论，都不命中时返回「无法判定」
  并原样输出日志供人工判断。

---

## 出处

由 YG 在 2026-11 针对 P4CAN `v3.29.3-alight-shift-gpio-rebootfix` 固件开发，
目标是把它稳定装进 16MB 板子并具备可重复的验证手段。

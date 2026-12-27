# P4-CAN WiFi 控制台（小程序）

ESP32-P4 车载模块（P4-CAN）的**纯 Wi-Fi** 微信小程序控制端。
功能对齐设备自带的网页版（`http://192.168.4.1`），走同一套 `/api/*` 接口。

- 适配固件：**ESP32P4-CAN-Core v3.29.3**（`FW_VERSION = v3.29.3-nr-wifi9-pollfix`）
- 传输方式：**只有 Wi-Fi**（无蓝牙分支、无激活码/license 分支）
- 小程序版本：v2.0.0

## 从旧工程改了什么

旧工程 `P4CAN-Control-MiniProgram` 是"蓝牙为主 + Wi-Fi 备选"，接口表混进了很多
本固件根本没有的路由（`/api/park/*`、`/api/fsd/*`、`/api/service-mode/*`、
`/api/license/*`、`/api/smartshift` 之外的 park 系列），在真机上表现为
"按钮点了没反应 / 面板全是 —"。

本工程的做法：**直接从固件源码抽接口契约**，再用脚本逐字段校验。

| 项目 | 旧工程 | 本工程 |
|---|---|---|
| 面板数 | 30（含 7 个固件不存在） | 23（全部有对应路由） |
| 字段数 | 550（154 个固件里没有） | 465（全部能在 `*ToJson()` 里找到） |
| 传输 | Wi-Fi + BLE | 仅 Wi-Fi |
| Wi-Fi 自动连接 | 只连"记住过的 SSID" | 已连→记忆→扫描 `P4-CAN-XXXX`→逐密码重试 |
| 接口校验 | 无 | `tools/verify.js` + `tools/verify_write.js` |

## 目录结构

```
app.js / app.json / app.wxss     入口与全局样式（玻璃拟态设计系统）
utils/
  api.js           通信层：wx.request + 缓存 + 演示模式
  wifi.js          设备热点自动连接（本工程重点）
  config.js        固件常量（SSID 规则、默认密码、IP）
  panels.js        23 个面板的字段表（对齐固件字段名）
  mockdata.js      演示数据（由固件字段表生成，覆盖每个真实字段）
  theme.js         主题（ap-autosteer / ap-noa / 5 套固定风格）
pages/
  home/            主屏：AP 状态 + 快捷开关 + R79 + 三路 CAN
  settings/        功能入口 + 内联开关 + 危险操作
  devices/         S3XY 按键管理
  connect/         自动连接 / 手动连接 / 设备地址
  detail/          通用面板渲染器（23 个面板共用）
  ota/             固件升级
components/nav-bar, theme-switch
custom-tab-bar/    液态玻璃底部导航
tools/
  verify.js        路由 + 字段校验（需要固件源码目录）
  verify_write.js  写请求参数校验
  verify_pages.js  全部页面冒烟
  gen_mock.js      从固件源码重新生成 mockdata.js
```

## Wi-Fi 自动连接

这是本工程主要重写的一块。旧的 `ensureDeviceWifi()` 只会拿"用户手动连过一次后
记下的 SSID"去直连，从没连过就直接报 `NO_SAVED_SSID`，所以"一直没实现"。

现在的策略（`utils/wifi.js`）：

1. **已经连着设备热点** → 直接返回（`isDeviceSsid()` 认 `P4-CAN-XXXX` 或已记忆的 SSID）
2. **记忆的 SSID 直连** → 最快路径，命中就结束
3. **扫描周边**（`wx.getWifiList` + `wx.onGetWifiList`），筛出所有 `P4-CAN-XXXX`，
   按信号从强到弱排序，逐个用「记忆密码 → 默认密码 12345678」两轮尝试
4. 每次连接后**轮询确认关联**（最多 10 次 × 1.2 s），不是发完命令就报成功
5. 首次 `connectWifi` 失败时补一次扫描再重试（部分安卓机型要求先出列表）

失败会带回明确错误码，连接页按码给不同提示：

| code | 含义 | 用户动作 |
|---|---|---|
| `IOS_MANUAL` | iOS 微信不开放 connectWifi | 去系统设置连一次，之后自动加入 |
| `AUTH_DENIED` | 拒绝位置权限 | 安卓拿 Wi-Fi 列表需要，不读位置 |
| `LOCATION_OFF` | 系统"位置信息"总开关没开 | 打开系统开关 |
| `NO_DEVICE` | 附近没扫到设备热点 | 确认设备上电 |
| `CONNECT_FAIL` | 密码不对 | 连接页改密码 |
| `CONNECT_TIMEOUT` | 发起了但没确认关联 | 稍候重试 |

启动时 `app.js` 的 `onLaunch` 会自动跑一次；连接页有「自动连接设备热点」按钮可重试。
iOS 不支持程序化连接，这一点无法绕过（微信 `wx.connectWifi` 在 iOS 直接 12001）。

## 接口契约校验

改动面板字段后请跑一遍：

```bash
# 路由 + 字段（需要指向固件源码）
node tools/verify.js ../re-p4can/ESP32P4-CAN-Core-v3.29.3

# 写请求参数（不需要固件源码）
node tools/verify_write.js

# 全部页面冒烟
node tools/verify_pages.js
```

期望输出：

```
== 路由校验：全部通过
OK  nag  60 字段，空 0
...
合计：465 字段，空值 2      # 这 2 个是固件本来就可能为空的错误串
可写字段：84，问题：0
detail panels ok: 23/23
错误：0
```

重新生成演示数据（固件字段变了才需要）：

```bash
node tools/gen_mock.js ../re-p4can/ESP32P4-CAN-Core-v3.29.3
```

## 开发

用微信开发者工具打开本目录即可（`project.config.json` 里 `urlCheck: false` 已关，
方便直连 `http://192.168.4.1` 这种非备案地址）。

无设备时在「连接 → 预览模式」打开演示数据，全部面板可看可点。

## 代码审查后的修正

外部审查过一遍后逐条对照固件源码验证，**确认并修掉的**（未验证的一律没采纳）：

| 问题 | 位置 | 修法 |
|---|---|---|
| `researchcapture` 的 preMs/postMs 单独发送必然 400（固件要求两者同时存在） | panels / detail | 新增 `groupUpdate` 成组发送 |
| `onNumStep` 从 config 取 value（永远 undefined），步进总是从 0 起 | detail | 改读当前渲染值 `renderedValue()` |
| 动作参数 `@can1tx` 取不到 → GPIO 保存发出 `can1tx=&can1rx=…` | detail | 新增 `resolveToken()`：文本框 → 渲染值 → 原始值 |
| `targetId`/`apStateId`/`steeringId` 的 min=0，固件 `val > 0` 会静默丢弃 | panels | min 改 1 |
| `burstMs`/`pauseMs` 上限 5000，固件允许 10000 | panels | max 改 10000 |
| `visualRescueDelayMs` 上限 5000，固件 `MODE_H_VISUAL_RESCUE_MAX_DELAY_MS=2000` | panels | max 改 2000 |
| 非高速 ALC 语义反了：`alcMode` 是 0/2（STOCK/FORCE_ON），不是 1 | home / panels | 判定改 `=== 2`，文案改「强制开启」 |
| 固定主题下 `themeClass` 不清空，`theme-ocean ap-noa` 同时挂 | home | 固定主题时置空 |
| `devices` 请求失败也把 connected 设成 true（离线显示 ONLINE） | devices | 失败置 false，并去掉多余 probe |
| `dataset` 把 id 转成字符串，`'1' === 1` 永远 false | devices | 改 `String()` 比较 |
| `pollScan` 的定时器无法取消，退出页面后仍 setData | devices | 加 `_scanDead` + `_scanTimer` |
| `wx.setNavigationBarColor` 的 frontColor 只认 `#ffffff`/`#000000` | theme | 改十六进制 |
| `<br/>` 在 WXML 的 view 里不生效 | home | 拆成两个 view |
| input 的 `password` 动态绑定在部分基础库失效 | connect / detail | 改 `wx:if` 两个 input |
| `getMenuButtonBoundingClientRect` 取不到时算出 NaN | nav-bar | Number.isFinite 兜底 |
| `detail.load` 无互斥，写请求与轮询互相插队 | detail | 加 `_loading` 锁，写后不再立刻叠读 |
| 小数步进发出 `1.8500000000000001` | detail | 发送前 `toFixed(2)` |
| OTA 页卸载后仍轮询，失败不退避 | ota | `_dead` + 2s/8s 自适应 |
| 同 path 多页面重复轮询压垮单线程 WebServer | api | `jgetDedup` 250 ms 合并 |
| 缓存无上限（微信 storage 单 key 1 MB） | api | 超 200 KB 不缓存，配额满自动清理 |
| `setData` 把整个 raw 塞进 data（可达上百 KB） | detail | raw 只留内存 |
| sitemap 全量 allow（设备控制页无索引价值） | sitemap | 改 disallow |

**没采纳的**：审查里「`euUnlock` 的 `allowManualDriving` 字段名可能不对」——
已核对 `r79ApControlStatsToJson()` 第 5123 行就是 `jw.boolean("allowManualDriving", …)`，
批量写取同名键正确。

## 已知边界

- **iOS 不能自动连 Wi-Fi**：微信未开放该能力，只能引导用户手动连一次。
- **固件 WebServer 单线程**：主屏 1 s 轮询走的是固件专门做的 `/api/snapshot?groups=home-fast`
  迷你快照（约 1.2 KB），全量快照 5 s 一次；不要在这些基础上再叠加 probe。
- **大文件 OTA 建议用网页版**：`wx.uploadFile` 对 >1 MB 的固件容易超时。
- **CSV 下载**（抓包/驱动监控/研究录制）小程序不能落盘，用网页版。

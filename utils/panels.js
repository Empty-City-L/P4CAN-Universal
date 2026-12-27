/**
 * 功能面板配置表 —— 严格对齐固件 ESP32P4-CAN-Core v3.29.3（FW_VERSION v3.29.3-nr-wifi9-pollfix）
 *
 * 每条字段都对照过源码里对应的 *ToJson()（读字段名）与 httpXxxUpdate()
 * （写参数名 / 取值域 / 是否必须成组发送），不是猜的。
 *
 * 约定：
 *  - stats / config：读取端点；两者都有时详情页先 config 再 stats（stats 覆盖）
 *  - update：写入端点；field.update 可覆盖（同面板不同字段写不同端点）
 *  - field.param：写接口的参数名（默认等于 key）
 *  - field.source：显示时从 raw 的另一个字段取值（写仍用 key）
 *  - field.action：{ on, off } 或 { path, params }，走独立端点
 *  - field.group：需要一次性发多个参数（固件强制整组校验）
 *  - type：switch / select / number / readonly / text / action
 *
 * 已剔除（本固件没有这些路由，保留会变成永远失败的按钮）：
 *   /api/park/*、/api/fsd/*、/api/service-mode/*、/api/license/*。
 */

// ── 固件枚举（源码字面量） ───────────────────────────────────
// can_core.h: MODE_A=0, MODE_B=1, MODE_C=3, MODE_H=7
const NAG_MODES = [
  { v: 0, name: 'Mode A', sub: '经典扭矩表', desc: 'AP 期间持续注入经典扭矩表', badge: 'A' },
  { v: 1, name: 'Mode B', sub: '突发/暂停', desc: '注入突发与暂停窗口交替', badge: 'B' },
  { v: 3, name: 'Mode C', sub: '随机游走', desc: '持续随机选择扭矩表', badge: 'C' },
  { v: 7, name: 'Mode H', sub: '人机交互 · 推荐', desc: '每次接收生成反向载体扭矩 + 交互主事件', badge: 'H' },
];

// mode_h_pure.h: H_STOP_HARD_PAUSE=0, H_STOP_STOCK_CARRIER=1
const STOP_BEHAVIOR = [
  { v: 0, t: 'HARD_PAUSE · 硬暂停' },
  { v: 1, t: 'STOCK_CARRIER · 原厂载波' },
];

// vehicle_logic.h: pedalMapName() → 0 CHILL / 1 SPORT / 2 PERFORMANCE
const PEDAL_MODES = [
  { v: 0, t: 'CHILL 舒缓' },
  { v: 1, t: 'SPORT 运动' },
  { v: 2, t: 'PERFORMANCE 性能' },
];

// 0x334 regen raw（apDriveRegenNamePure 取值域）
const REGEN_LEVELS = [
  { v: 20, t: '标准 Standard' },
  { v: 10, t: '减少 Reduced' },
  { v: 1, t: '最小 Minimal' },
];

// continuous_ap_fsm_pure.h: ContApMethod Unset/StalkDouble/ScrollSingle/ScrollDouble
const CONT_AP_METHODS = [
  { v: 0, t: '请选择' },
  { v: 1, t: '拨杆下压两次' },
  { v: 2, t: '滚动单击' },
  { v: 3, t: '滚动双击' },
];

// web_api.h: mapMode 0 原厂 / 1 美国 / 2 韩国
const MAP_REGION = [
  { v: 0, t: '原厂' },
  { v: 1, t: '美国 · 0' },
  { v: 2, t: '韩国 · 7' },
];
// countryMode 0 原厂 / 1 美国 / 2 韩国 / 3 新西兰
const COUNTRY_PRESET = [
  { v: 0, t: '原厂' },
  { v: 1, t: '美国' },
  { v: 2, t: '韩国' },
  { v: 3, t: '新西兰' },
];

const PANELS = {
  // ════════════════════ 驾驶辅助 ════════════════════
  nag: {
    title: 'Nag Killer',
    subtitle: '方向盘扭矩注入，抑制驾驶辅助脱手提醒',
    icon: '◐',
    stats: '/api/nag/stats',
    config: '/api/nag/config',
    update: '/api/nag/update',
    modeUpdate: '/api/nag/mode',
    modeKey: 'm',
    modes: NAG_MODES,
    links: [{ label: '模式 H 调整', sub: '峰值、载波、HO 阈值与视觉救援', panel: 'nagModeH' }],
    groups: [
      { title: '基础设置', items: [
        { key: 'enabled', label: '启用 Nag Killer', type: 'switch', desc: '总开关' },
        { key: 'method', label: 'NAG 方法', type: 'select', options: [
          { v: 0, t: '扭矩表' }, { v: 1, t: 'TSL9 接管信号' }] },
        { key: 'ignoreApState', label: '忽略 AP 状态', type: 'switch', desc: '仅扭矩模式 · 其他安全门控仍生效' },
      ] },
      { title: '扭矩模式 · 自动滚动', items: [
        { key: 'torqueRightScrollEnabled', label: '自动滚动速度设置', type: 'switch', desc: 'AP 期间定期执行，出现新警告时也执行' },
        { key: 'torqueRightScrollIntervalSeconds', label: '间隔 (秒)', type: 'number', min: 1, max: 600 },
        { key: 'torqueRightScrollPattern', label: '波形', type: 'select', options: [
          { v: 0, t: '+1 → 0 → −1 → 0' }, { v: 1, t: '+1 → −1' }] },
        { key: 'pauseAtZeroSpeed', label: '停车时暂停', type: 'switch', desc: '确认车速为 0 km/h 时暂停' },
      ] },
      { title: 'TSL9 设置', items: [
        { key: 'tsl9Sequence', label: 'TSL9 序列', type: 'select', options: [
          { v: 0, t: '原始 4→1' }, { v: 1, t: '扩展 2/3/4→1' }] },
        { key: 'tsl9Window', label: '整个 AP 会话', type: 'select', options: [
          { v: 0, t: '仅警告时' }, { v: 1, t: '全程保持' }] },
        { key: 'tsl9InputMode', label: 'TSL9 输入辅助', type: 'select', options: [
          { v: 0, t: '左音量' }, { v: 1, t: '右车速' }] },
        { key: 'tsl9RightPeriodicEnabled', label: '定期调整右侧速度', type: 'switch' },
        { key: 'tsl9RightPeriodicIntervalSeconds', label: '定期间隔 (秒)', type: 'number', min: 1, max: 600 },
        { key: 'tsl9LegacyRoute', label: '旧版 TSL9 路由', type: 'select', options: [
          { v: 0, t: 'Body 0x39B' }, { v: 1, t: 'Chassis 0x399' }],
          readonlyUnless: 'tsl9LegacyRouteSelectable' },
        { key: 'tsl9EffectiveRoute', label: '实际路由', type: 'readonly' },
      ] },
      { title: '高级参数', collapsed: true, items: [
        { key: 'targetId', label: '目标 CAN ID', type: 'number', min: 1, max: 2047, step: 1, desc: '固件要求 >0' },
        { key: 'hoRatePct', label: 'HO 注入率 (%)', type: 'number', min: 0, max: 100 },
        { key: 'burstMs', label: '突发时长 (ms)', type: 'number', min: 50, max: 10000, step: 50 },
        { key: 'pauseMs', label: '暂停时长 (ms)', type: 'number', min: 50, max: 10000, step: 50 },
        { key: 'apStateId', label: 'AP 状态 ID', type: 'number', min: 1, max: 2047, desc: '固件要求 >0' },
        { key: 'steeringId', label: '转向 ID', type: 'number', min: 1, max: 2047, desc: '固件要求 >0' },
      ] },
      { title: '实时监控 · AP / TX', collapsed: true, items: [
        { key: 'dasStateValid', label: 'AP 状态有效性', type: 'readonly', map: { true: 'VALID', false: 'INVALID' } },
        { key: 'dasState', label: 'DAS 状态', type: 'readonly' },
        { key: 'dasAgeMs', label: 'DAS 数据时效', type: 'readonly', fmt: 'sec1' },
        { key: 'apActive', label: 'AP 激活', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'lastTxAgeMs', label: '上次 TX', type: 'readonly', fmt: 'dash' },
        { key: 'maxTxGapMs', label: '最大 TX 间隔', type: 'readonly', unit: ' ms' },
        { key: 'sessionTxOk', label: '本会话 TX 成功', type: 'readonly' },
        { key: 'txOk', label: 'TX 总成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 总失败', type: 'readonly' },
        { key: 'torque', label: '当前扭矩', type: 'readonly', unit: ' Nm' },
        { key: 'handsOnState', label: 'HO 状态', type: 'readonly' },
        { key: 'lastSkip', label: '上次跳过原因', type: 'readonly', fmt: 'dash' },
        { key: 'lastSkipAgeMs', label: '跳过时效', type: 'readonly', fmt: 'dash' },
      ] },
      { title: '实时监控 · TSL9', collapsed: true, items: [
        { key: 'tsl9Rx', label: 'TSL9 RX', type: 'readonly' },
        { key: 'tsl9Modified', label: '已修改', type: 'readonly' },
        { key: 'tsl9TxOk', label: 'TX 成功', type: 'readonly' },
        { key: 'tsl9TxFail', label: 'TX 失败', type: 'readonly' },
        { key: 'tsl9InputTriggers', label: '输入触发', type: 'readonly' },
        { key: 'tsl9InputSuccess', label: '输入成功', type: 'readonly' },
      ] },
      { title: '实时监控 · 车速与门控', collapsed: true, items: [
        { key: 'vehicleSpeedValid', label: '车速有效', type: 'readonly', map: { true: 'VALID', false: 'INVALID' } },
        { key: 'vehicleSpeedFresh', label: '车速新鲜', type: 'readonly', map: { true: 'FRESH', false: 'STALE' } },
        { key: 'vehicleSpeedKph', label: '车速', type: 'readonly', unit: ' km/h' },
        { key: 'stoppedGate', label: '停止门控', type: 'readonly', map: { true: 'BLOCK', false: 'ALLOW' } },
      ] },
      { title: '实时监控 · 模式 H', collapsed: true, items: [
        { key: 'humanPhase', label: '阶段', type: 'readonly' },
        { key: 'humanMotion', label: '运动状态', type: 'readonly' },
        { key: 'humanEventType', label: '事件', type: 'readonly' },
        { key: 'humanEventCount', label: '事件数', type: 'readonly' },
        { key: 'humanOutputNm', label: '输出', type: 'readonly', unit: ' Nm' },
        { key: 'humanCarrier', label: '反向载波', type: 'readonly', map: { true: '是', false: '否' } },
      ] },
      { title: '实时监控 · 跳过 / 阻止', collapsed: true, items: [
        { key: 'skipStopped', label: '跳过：车辆停止', type: 'readonly' },
        { key: 'skipSpeedStale', label: '跳过：车速过期', type: 'readonly' },
        { key: 'skipApInvalid', label: '跳过：AP 无效', type: 'readonly' },
        { key: 'skipDisabled', label: '跳过：未启用', type: 'readonly' },
        { key: 'skipHandsOn', label: '跳过：HO>1', type: 'readonly' },
        { key: 'blockFreshMask', label: '阻止：数据时效', type: 'readonly' },
        { key: 'blockEpoch', label: '阻止：epoch', type: 'readonly' },
        { key: 'blockMutex', label: '阻止：互斥锁', type: 'readonly' },
        { key: 'blockNativeANotReady', label: '阻止：TWAI 未就绪', type: 'readonly' },
        { key: 'sendError', label: '阻止：发送错误', type: 'readonly' },
        { key: 'lastTxBlock', label: '上次阻止原因', type: 'readonly', fmt: 'dash' },
      ] },
    ],
  },

  nagModeH: {
    title: '模式 H 调整',
    subtitle: '峰值、载波、HO 阈值与视觉救援',
    icon: '◑',
    stats: '/api/nag/h-profile/stats',
    config: '/api/nag/config',
    update: '/api/nag/h-profile/update',
    actions: [{ label: '重置为默认', path: '/api/nag/h-profile/reset', confirm: '恢复模式 H 的默认调参？' }],
    groups: [
      { title: '接管策略', items: [
        { key: 'variantLabel', label: '变体', type: 'readonly' },
        { key: 'stopBehaviorName', label: '停车行为', type: 'readonly' },
        { key: 'stopCarrierTxOk', label: '停止载波 TX', type: 'readonly' },
        { key: 'hoPolicyName', label: 'HO 策略', type: 'readonly' },
        { key: 'negativeBiasPct', label: '负向偏置', type: 'readonly', unit: '%' },
        { key: 'stockDeadbandNm', label: '原厂死区', type: 'readonly', unit: ' Nm' },
        { key: 'carrierMode', label: '载波模式', type: 'readonly' },
      ] },
      { title: '停车行为', items: [
        { key: 'modeHStopBehavior', label: '停止时', type: 'select', options: STOP_BEHAVIOR,
          update: '/api/nag/update', param: 'modeHStopBehavior' },
      ] },
      { title: '峰值阈值 (Nm)', items: [
        { key: 'peakMinNm', label: '主峰值下限', type: 'number', min: 1, max: 3, step: 0.05 },
        { key: 'peakMaxNm', label: '主峰值上限', type: 'number', min: 1, max: 3, step: 0.05 },
      ] },
      { title: '载波与 HO 阈值 (Nm)', items: [
        { key: 'carrierMinNm', label: '载波下限', type: 'number', min: 0.1, max: 0.8, step: 0.05 },
        { key: 'carrierMaxNm', label: '载波上限', type: 'number', min: 0.1, max: 0.8, step: 0.05 },
        { key: 'ho1ThresholdNm', label: 'HO=1 阈值', type: 'number', min: 0.1, max: 3, step: 0.05 },
        { key: 'ho2ThresholdNm', label: 'HO=2 阈值', type: 'number', min: 0.1, max: 3, step: 0.05 },
        { key: 'hoPolicy', label: 'HO 策略码', type: 'number', min: 0, max: 255 },
      ] },
      { title: '视觉救援', items: [
        { key: 'visualRescueEnabled', label: '启用视觉救援', type: 'switch' },
        { key: 'visualRescueDelayMs', label: '救援延迟 (ms)', type: 'number', min: 0, max: 2000, step: 50,
          update: '/api/nag/update', param: 'visualRescueDelayMs' },
        { key: 'visualRescuePending', label: '救援等待中', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'visualRescueCount', label: '救援次数', type: 'readonly' },
        { key: 'carrierSampleNm', label: '载波采样', type: 'readonly', unit: ' Nm' },
        { key: 'carrierApplied', label: '载波已应用', type: 'readonly', map: { true: '是', false: '否' } },
      ] },
    ],
  },

  r79: {
    title: 'R79 · 欧盟解锁',
    subtitle: '绕过欧盟 R79 驾驶员监控限制',
    icon: '◈',
    stats: '/api/r79/stats',
    update: '/api/r79/update',
    warn: 'hw3Enabled 必须单独发送（固件对混发直接 400 mixed-hw3-settings），本页已按此拆分。',
    groups: [
      { title: 'R79 注入', items: [
        { key: 'hw3Enabled', label: 'V12 / V13 HW3', type: 'switch', desc: '旧款 Model 3/Y · 单独成事务' },
        { key: 'hw3Supported', label: 'HW3 支持', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'hw3Active', label: 'HW3 生效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'bit18Mode', label: 'bit18 模式', type: 'select', options: [{ v: 0, t: '原厂' }, { v: 1, t: '强制 0' }] },
        { key: 'mode1TxWaitMode', label: 'MUX2 后重新注入', type: 'select', options: [{ v: 0, t: '不等待' }, { v: 1, t: '等待 MUX2' }] },
        { key: 'mode1ReinjectEnabled', label: '模式 1 重新注入', type: 'switch', param: 'mode1Reinject' },
        { key: 'mode1DelayMs', label: '模式 1 延迟 (ms)', type: 'number', min: 0, max: 5000, step: 10 },
        { key: 'mode2ReinjectEnabled', label: '模式 2 重新注入', type: 'switch', param: 'mode2Reinject' },
        { key: 'mode2DelayMs', label: '模式 2 延迟 (ms)', type: 'number', min: 0, max: 5000, step: 10 },
        { key: 'modeName', label: '传输模式', type: 'readonly' },
        { key: 'fixedPolicy', label: '固定策略', type: 'readonly', map: { true: '是', false: '否' } },
      ] },
      { title: 'R79 原厂值监控', collapsed: true, items: [
        { key: 'bit19', label: 'bit19', type: 'readonly' },
        { key: 'bit47', label: 'bit47', type: 'readonly' },
        { key: 'bit47Valid', label: 'bit47 有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'bit47ModeName', label: 'bit47 模式', type: 'readonly' },
        { key: 'stockBit47', label: '原厂 bit47', type: 'readonly' },
        { key: 'stockTemplateValid', label: '原厂模板有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'bit43Rx0', label: 'bit43 RX0', type: 'readonly' },
        { key: 'bit43Rx1', label: 'bit43 RX1', type: 'readonly' },
        { key: 'bit43Changes', label: 'bit43 变化', type: 'readonly' },
      ] },
      { title: '运行监控', collapsed: true, items: [
        { key: 'runtimeState', label: '运行状态', type: 'readonly' },
        { key: 'apWaitRemainingMs', label: 'AP 等待剩余', type: 'readonly', unit: ' ms' },
        { key: 'apGateReason', label: 'AP 门控原因', type: 'readonly' },
        { key: 'txOk', label: 'TX 成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 失败', type: 'readonly' },
        { key: 'fastTxOk', label: '快速 TX 成功', type: 'readonly' },
        { key: 'fastTxFail', label: '快速 TX 失败', type: 'readonly' },
        { key: 'periodicTxOk', label: '周期 TX 成功', type: 'readonly' },
        { key: 'periodicTxFail', label: '周期 TX 失败', type: 'readonly' },
        { key: 'quietArm', label: '静默布防', type: 'readonly' },
        { key: 'quietFire', label: '静默触发', type: 'readonly' },
        { key: 'quietGuardSkip', label: '静默守卫跳过', type: 'readonly' },
        { key: 'dmsNagEnabled', label: 'DMS Nag', type: 'readonly', map: { true: '已启用', false: '关闭' } },
        { key: 'dmsNagActive', label: 'DMS Nag 生效', type: 'readonly', map: { true: '是', false: '否' } },
      ] },
    ],
  },

  euUnlock: {
    title: 'EU Unlock',
    subtitle: 'R79 AP 控制策略',
    icon: '⊕',
    stats: '/api/r79/ap-control/stats',
    update: '/api/r79/ap-control/update',
    // 固件强制要求四个参数同时存在，缺一个就 400
    batchUpdate: true,
    batchParams: ['enabled', 'mode', 'delaySeconds', 'allowManualDriving'],
    groups: [
      { title: 'AP 控制', items: [
        { key: 'enabled', label: '启用 AP 控制', type: 'switch', desc: 'OFF 保持默认策略' },
        { key: 'allowManualDriving', label: '手动驾驶时允许', type: 'switch' },
        { key: 'mode', label: 'AP 策略', type: 'select', options: [
          { v: 0, t: 'AP 期间阻断' }, { v: 1, t: 'AP 后延迟' }] },
        { key: 'delaySeconds', label: 'AP 延迟 (秒)', type: 'number', min: 2, max: 10 },
      ] },
      { title: '门控监控', collapsed: true, items: [
        { key: 'apActive', label: 'AP 激活', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'gateAllowed', label: '门控', type: 'readonly', map: { true: 'ALLOW', false: 'BLOCK' } },
        { key: 'gateReason', label: '门控原因', type: 'readonly' },
        { key: 'remainingMs', label: '剩余等待', type: 'readonly', unit: ' ms' },
      ] },
    ],
  },

  vision: {
    title: '视觉速度控制',
    subtitle: 'AP 期间请求 bit49=0',
    icon: '◗',
    stats: '/api/vision-control/stats',
    update: '/api/vision-control/update',
    // 固件校验 server.args() 必须恰好等于发出的参数个数，一次只能改一个
    singleParamWrite: true,
    groups: [
      { title: '视觉车速', items: [
        { key: 'requestDisabled', label: '关闭视觉车速控制', type: 'switch', param: 'disabled' },
        { key: 'bus', label: '注入总线', type: 'select', options: [{ v: 0, t: 'Chassis' }, { v: 1, t: 'Body' }] },
      ] },
      { title: '运行监控', collapsed: true, items: [
        { key: 'supported', label: '支持', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'state', label: '请求状态', type: 'readonly' },
        { key: 'rxAgeMs', label: 'RX 时效', type: 'readonly', fmt: 'dash' },
        { key: 'rxCount', label: 'RX 计数', type: 'readonly' },
        { key: 'gateOpen', label: '门控', type: 'readonly', map: { true: 'OPEN', false: 'CLOSED' } },
        { key: 'apActive', label: 'AP 激活', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'txOk', label: 'TX 成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 失败', type: 'readonly' },
        { key: 'stockValid', label: '原厂值有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'stockBit', label: '原厂 bit49', type: 'readonly' },
      ] },
    ],
  },

  isa: {
    title: 'ISA 提示音抑制',
    subtitle: '关闭智能限速辅助报警音',
    icon: '♪',
    stats: '/api/isa-suppression/config',
    update: '/api/isa-suppression/config',
    groups: [
      { title: '', items: [{ key: 'enabled', label: '启用抑制', type: 'switch' }] },
      { title: '状态', collapsed: true, items: [
        { key: 'supported', label: '支持', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'active', label: '生效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'route', label: '路由', type: 'readonly' },
        { key: 'modified', label: '已修改', type: 'readonly' },
        { key: 'txOk', label: 'TX 成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 失败', type: 'readonly' },
      ] },
    ],
  },

  driverMonitor: {
    title: '驾驶员监控',
    subtitle: '关闭车内摄像头驾驶员监控',
    icon: '◉',
    stats: '/api/driver-monitoring/config',
    update: '/api/driver-monitoring/config',
    groups: [
      { title: '', items: [{ key: 'enabled', label: '禁用驾驶员监控', type: 'switch' }] },
      { title: '状态', collapsed: true, items: [
        { key: 'supported', label: '支持', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'active', label: '生效', type: 'readonly', map: { true: '是', false: '否' } },
      ] },
    ],
  },

  continuousAp: {
    title: 'Continuous AP',
    subtitle: '连续驾驶辅助 · 实验性',
    icon: '∞',
    stats: '/api/continuous-ap/config',
    update: '/api/continuous-ap/config',
    // 固件要求 args 恰好 2 个：enabled + method
    batchUpdate: true,
    batchParams: ['enabled', 'method'],
    groups: [
      { title: '重新激活', items: [
        { key: 'enabled', label: '启用', type: 'switch' },
        { key: 'method', label: '重新激活方式', type: 'select', options: CONT_AP_METHODS },
      ] },
      { title: '状态监控', collapsed: true, items: [
        { key: 'supported', label: '支持', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'effectiveEnabled', label: '实际生效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'route', label: '注入路由', type: 'readonly' },
        { key: 'state', label: '状态', type: 'readonly' },
        { key: 'blockedReason', label: '阻止原因', type: 'readonly' },
        { key: 'lastCancelReason', label: '上次取消原因', type: 'readonly' },
        { key: 'signalReadiness', label: '信号就绪', type: 'readonly' },
        { key: 'attempts', label: '尝试次数', type: 'readonly' },
        { key: 'txOk', label: 'TX 成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 失败', type: 'readonly' },
        { key: 'releasePending', label: '释放等待', type: 'readonly', map: { true: '是', false: '否' } },
      ] },
    ],
  },

  // ════════════════════ 车辆功能 ════════════════════
  blink: {
    title: '自动转向灯',
    subtitle: 'NOA 时自动打转向灯',
    icon: '➤',
    stats: '/api/blinkA/stats',
    extraSources: ['/api/features/status'],
    groups: [
      { title: '转向灯', items: [
        { key: 'enabled', label: '启用自动转向灯', type: 'switch', action: { on: '/api/blinkA/enable', off: '/api/blinkA/disable' } },
        { key: 'doorCancel', label: '车门按键取消变道', type: 'switch',
          action: { on: '/api/features/door-cancel?enabled=1', off: '/api/features/door-cancel?enabled=0' } },
        { key: 'txMode', label: '转向灯发送模式', type: 'select', options: [
          { v: 0, t: '发送一次' }, { v: 1, t: '350ms 突发' }], update: '/api/blinkA/tx-mode?mode=' },
        { key: 'delayMs', label: '转向灯延迟 (ms)', type: 'number', min: 50, max: 2000,
          update: '/api/blinkA/delay', param: 'ms' },
        { key: 'noaStabilizationSeconds', label: 'NOA 启动等待 (秒)', type: 'number', min: 1, max: 20,
          update: '/api/blinkA/timing', param: 'noaStabilizationSeconds' },
        { key: 'cancelPauseSeconds', label: '取消等待 (秒)', type: 'number', min: 10, max: 100,
          update: '/api/blinkA/timing', param: 'cancelPauseSeconds' },
      ] },
      { title: '发送状态', collapsed: true, items: [
        { key: 'txActiveSource', label: '当前来源', type: 'readonly', map: { 0: 'NONE', 1: 'AUTO', 2: 'S3XY', 3: 'S3XY AP' } },
        { key: 'txLastDirection', label: '上次方向', type: 'readonly' },
        { key: 'txLastResult', label: '上次结果', type: 'readonly' },
        { key: 'txRequests', label: '请求数', type: 'readonly' },
        { key: 'txBlocked', label: '已阻止', type: 'readonly' },
        { key: 'txOk', label: 'TX 成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 失败', type: 'readonly' },
      ] },
      { title: '门控与 NOA', collapsed: true, items: [
        { key: 'apActive', label: '门控', type: 'readonly', map: { true: 'AP 活跃', false: 'AP 未知' } },
        { key: 'noaSessionStateName', label: 'NOA 会话', type: 'readonly' },
        { key: 'noaStabilized', label: 'NOA 已稳定', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'cancelPaused', label: '取消暂停', type: 'readonly', map: { true: '已暂停', false: '—' } },
        { key: 'cancelPauseRemainingMs', label: '暂存剩余', type: 'readonly', unit: ' ms' },
        { key: 'autoArmed', label: '自动补发', type: 'readonly', map: { true: 'ARMED', false: 'IDLE' } },
        { key: 'autoPending', label: '待发方向', type: 'readonly' },
        { key: 'autoRemainMs', label: '触发倒计时', type: 'readonly', unit: ' ms' },
        { key: 'autoRetryInMs', label: '重试间隔', type: 'readonly', unit: ' ms' },
        { key: 'autoRetryCount', label: '重试次数', type: 'readonly' },
      ] },
      { title: 'ALC 与视觉', collapsed: true, items: [
        { key: 'behaviorType', label: '行为类型', type: 'readonly' },
        { key: 'alcState', label: 'ALC 状态', type: 'readonly' },
        { key: 'alcValid', label: 'ALC 有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'alcDirectionAllowed', label: 'ALC 方向门控', type: 'readonly', map: { true: 'ALLOW', false: 'BLOCK' } },
        { key: 'visualFresh', label: '0x24A 数据', type: 'readonly', map: { true: 'FRESH', false: 'STALE' } },
        { key: 'visualAgeMs', label: '0x24A 时效', type: 'readonly', fmt: 'dash' },
        { key: 'noaAgeMs', label: 'NOA 数据时效', type: 'readonly', fmt: 'dash' },
      ] },
    ],
  },

  tlssc: {
    title: 'TLSSC',
    subtitle: '交通灯 / 停止标志控制',
    icon: '⊘',
    stats: '/api/summon/stats',
    groups: [
      { title: 'TLSSC', items: [
        { key: 'tlssc', label: '启用 TLSSC', type: 'switch',
          action: { on: '/api/summon/tlssc-enable', off: '/api/summon/tlssc-disable' } },
        { key: 'tlsscHighwayGateEnabled', label: '高速公路上阻止', type: 'switch',
          action: { on: '/api/summon/tlssc-highway-gate?enabled=1', off: '/api/summon/tlssc-highway-gate?enabled=0' } },
        { key: 'tlsscBlockInNoa', label: 'NOA 期间暂停', type: 'switch',
          action: { on: '/api/summon/tlssc-noa-block?enabled=1', off: '/api/summon/tlssc-noa-block?enabled=0' } },
      ] },
      { title: '道路环境监控', collapsed: true, items: [
        { key: 'roadContextValid', label: '环境数据有效', type: 'readonly', map: { true: 'VALID', false: 'INVALID' } },
        { key: 'roadContextFresh', label: '环境数据新鲜', type: 'readonly', map: { true: 'FRESH', false: 'STALE' } },
        { key: 'roadContextAgeMs', label: '环境时效', type: 'readonly', fmt: 'dash' },
        { key: 'gpsRoadMatch', label: 'GPS 道路匹配', type: 'readonly' },
        { key: 'roadClass', label: '道路类型', type: 'readonly' },
        { key: 'controlledAccess', label: '封闭道路', type: 'readonly' },
        { key: 'leftOffRamp', label: '左侧出口', type: 'readonly' },
        { key: 'rightOffRamp', label: '右侧出口', type: 'readonly' },
        { key: 'navRouteActive', label: '导航路线', type: 'readonly' },
      ] },
      { title: '高速公路门控', collapsed: true, items: [
        { key: 'tlsscHighwayConfirmed', label: '已确认高速', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'tlsscHighwayBlocked', label: '当前阻断', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'tlsscHighwayBlockedCount', label: '阻断次数', type: 'readonly' },
        { key: 'tlsscHighwayTransitions', label: '状态变化', type: 'readonly' },
        { key: 'tlsscHighwayPositiveCount', label: '正向证据', type: 'readonly' },
        { key: 'tlsscHighwayNegativeCount', label: '反向证据', type: 'readonly' },
      ] },
      { title: '所有权与清除', collapsed: true, items: [
        { key: 'tlsscInjectedActive', label: '注入激活', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'tlsscClearPending', label: '清除等待', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'tlsscClearTxOk', label: '清除 TX 成功', type: 'readonly' },
        { key: 'tlsscClearTxFail', label: '清除 TX 失败', type: 'readonly' },
        { key: 'canStateName', label: 'CAN 状态', type: 'readonly' },
        { key: 'txQueueNow', label: 'TX 队列当前', type: 'readonly' },
        { key: 'txQueueMax', label: 'TX 队列最大', type: 'readonly' },
        { key: 'txOk', label: 'TX 成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 失败', type: 'readonly' },
      ] },
    ],
  },

  alc: {
    title: '自动变道',
    subtitle: 'Auto Lane Change · 实验性',
    icon: '⇄',
    stats: '/api/lab/auto-lane-change/stats',
    update: '/api/lab/auto-lane-change/update',
    groups: [
      { title: '0x293 自动变道', items: [
        { key: 'autoLaneChangeEnabled', label: '启用自动变道', type: 'switch', param: 'enabled' },
        { key: 'autoLaneChangeTargetBus', label: '0x293 目标总线', type: 'select',
          options: [{ v: 1, t: 'CAN A' }, { v: 2, t: 'CAN B' }, { v: 3, t: 'A + B' }], param: 'bus' },
      ] },
      { title: '双总线监控', collapsed: true, items: [
        { key: 'autoLaneChangeGateOpen', label: 'AP 门控', type: 'readonly', map: { true: 'OPEN', false: 'CLOSED' } },
        { key: 'autoLaneChangeStockAValid', label: 'CAN A 原厂值', type: 'readonly', map: { true: 'VALID', false: 'INVALID' } },
        { key: 'autoLaneChangeStockBAgeMs', label: 'CAN B 时效', type: 'readonly', fmt: 'dash' },
        { key: 'autoLaneChangeStockBValid', label: 'CAN B 原厂值', type: 'readonly', map: { true: 'VALID', false: 'INVALID' } },
        { key: 'autoLaneChangeTxAOk', label: 'TX A 成功', type: 'readonly' },
        { key: 'autoLaneChangeTxAFail', label: 'TX A 失败', type: 'readonly' },
        { key: 'autoLaneChangeTxBOk', label: 'TX B 成功', type: 'readonly' },
        { key: 'autoLaneChangeTxBFail', label: 'TX B 失败', type: 'readonly' },
        { key: 'autoLaneChangeBlockedA', label: 'A 因门控阻止', type: 'readonly' },
        { key: 'autoLaneChangeBlockedB', label: 'B 因门控阻止', type: 'readonly' },
        { key: 'autoLaneChangeLastTxValid', label: '上次强制 TX', type: 'readonly', map: { true: '有效', false: '—' } },
        { key: 'autoLaneChangeLastTxAgeMs', label: '上次 TX 时效', type: 'readonly', fmt: 'dash' },
      ] },
    ],
  },

  ulc: {
    title: '变道组合器',
    subtitle: 'ULC · 0x3F8',
    icon: '⇆',
    stats: '/api/ulc/stats',
    update: '/api/ulc/update',
    groups: [
      { title: '变道选项', items: [
        { key: 'confirm', source: 'stalkConfirmEnabled', label: '免确认变道', type: 'switch', desc: '清除 0x3F8 bit1' },
        { key: 'timing', source: 'stalkConfirmTimingMode', label: 'AP 启动前应用', type: 'switch' },
        { key: 'alcOff', source: 'alcMode', label: '强制开启非高速 ALC', type: 'switch', mapFrom: { 2: true },
          desc: '开启 = 0x3F8 ALC 强制 ON（LAB3F8_ALC_FORCE_ON）' },
        { key: 'ulcOff', source: 'ulcOffHighwayMode', label: 'ULC 非高速模式', type: 'select', options: [
          { v: 'stock', t: '原厂' }, { v: 0, t: '关' }, { v: 1, t: '开' }] },
        { key: 'blind', source: 'ulcBlindMode', label: 'ULC 盲点', type: 'select', options: [
          { v: 'stock', t: '原厂' }, { v: 0, t: '标准' }, { v: 1, t: '激进' }, { v: 2, t: 'MAD MAX' }] },
      ] },
      { title: 'TX 监控', collapsed: true, items: [
        { key: 'txOk', label: 'TX 总成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 总失败', type: 'readonly' },
        { key: 'stalkConfirmTxOk', label: '免确认 TX 成功', type: 'readonly' },
        { key: 'stalkConfirmTxFail', label: '免确认 TX 失败', type: 'readonly' },
        { key: 'stalkConfirmTxBOk', label: 'CAN B TX 成功', type: 'readonly' },
        { key: 'stalkConfirmTxBFail', label: 'CAN B TX 失败', type: 'readonly' },
        { key: 'ulcOffHighwayTxOk', label: '非高速 TX 成功', type: 'readonly' },
        { key: 'ulcOffHighwayTxFail', label: '非高速 TX 失败', type: 'readonly' },
        { key: 'gateOpen', label: '门控', type: 'readonly', map: { true: 'OPEN', false: 'CLOSED' } },
        { key: 'gateBlocked', label: '门控阻止', type: 'readonly' },
        { key: 'gateRule', label: '门控规则', type: 'readonly' },
      ] },
      { title: '原厂值监控', collapsed: true, items: [
        { key: 'stockStalkConfirm', label: '原厂免确认', type: 'readonly' },
        { key: 'stockStalkConfirmValid', label: '原厂值有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'stockAlcOffHighway', label: '原厂 ALC', type: 'readonly' },
        { key: 'stockUlcBlindSpot', label: '原厂盲点', type: 'readonly' },
        { key: 'stockUlcOffHighway', label: '原厂非高速', type: 'readonly' },
        { key: 'driverAssistAgeBMs', label: 'CAN B 底盘时效', type: 'readonly', fmt: 'dash' },
        { key: 'driverAssistBit1B', label: 'CAN B bit1', type: 'readonly' },
        { key: 'driverAssistHzB', label: 'CAN B Hz', type: 'readonly' },
        { key: 'driverAssistRawB', label: 'CAN B 原始值', type: 'readonly' },
      ] },
    ],
  },

  pedal: {
    title: '踏板响应',
    subtitle: 'Drive Response · 会话级',
    icon: '⌁',
    stats: '/api/pedalmap/stats',
    groups: [
      { title: '驾驶响应', items: [
        { key: '_mode', label: '响应模式', type: 'select', options: [
          { v: 'stock', t: '原厂' }, { v: 'chill', t: 'CHILL 舒缓' },
          { v: 'sport', t: 'SPORT 运动' }, { v: 'performance', t: 'PERFORMANCE 性能' }],
          action: { path: '/api/pedalmap/set?mode=', valueMode: true } },
      ] },
      { title: 'TX 监控', collapsed: true, items: [
        { key: 'valid', label: '原厂值有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'stockName', label: '原厂响应', type: 'readonly' },
        { key: 'targetName', label: '会话目标', type: 'readonly' },
        { key: 'overrideActive', label: '覆盖生效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'blocked', label: '因门控阻止', type: 'readonly' },
        { key: 'immediateTxOk', label: '立即 TX 成功', type: 'readonly' },
        { key: 'immediateTxFail', label: '立即 TX 失败', type: 'readonly' },
        { key: 'followTxOk', label: '跟随 TX 成功', type: 'readonly' },
        { key: 'followTxFail', label: '跟随 TX 失败', type: 'readonly' },
        { key: 'txOk', label: 'TX 总成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 总失败', type: 'readonly' },
        { key: 'ageMs', label: '0x334 时效', type: 'readonly', fmt: 'dash' },
      ] },
    ],
  },

  apDrive: {
    title: 'AP 加速与动能回收',
    subtitle: 'AP 中使用 Chill 加速',
    icon: '↟',
    stats: '/api/features/status',
    update: '/api/features/ap-drive-profile',
    groups: [
      { title: 'AP 驾驶档案', items: [
        { key: 'apDriveProfile', label: '启用 AP 驾驶档案', type: 'switch' },
        { key: 'apDriveProfileRegenRaw', label: '能量回收', type: 'select', options: REGEN_LEVELS, param: 'regen' },
      ] },
      { title: '状态监控', collapsed: true, items: [
        { key: 'apDriveProfileSupported', label: '支持', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'apDriveProfileRegenName', label: '回收等级', type: 'readonly' },
      ] },
    ],
  },

  preheat: {
    title: '电池预热',
    subtitle: 'Battery Preheating · Beta',
    icon: '♨',
    stats: '/api/preheat/stats',
    update: '/api/preheat/set',
    groups: [
      { title: '预热', items: [
        { key: 'enabled', label: '启用电池预热', type: 'switch' },
        { key: 'targetC', label: '自动关闭温度', type: 'select', options: [
          { v: 20, t: '20°C' }, { v: 25, t: '25°C' }, { v: 30, t: '30°C' }, { v: 35, t: '35°C' },
          { v: 40, t: '40°C' }, { v: 45, t: '45°C' }, { v: 50, t: '50°C' }] },
      ] },
      { title: '运行监控', collapsed: true, items: [
        { key: 'supported', label: '支持', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'targetReached', label: '已达目标', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'heatingActive', label: '加热中', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'blocked', label: '门控', type: 'readonly', map: { true: 'BLOCK', false: 'ALLOW' } },
        { key: 'blockedReason', label: '门控原因', type: 'readonly' },
        { key: 'autoOffReason', label: '自动关闭原因', type: 'readonly' },
        { key: 'lastSkipReason', label: '上次跳过原因', type: 'readonly' },
        { key: 'txOk', label: 'TX 成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 失败', type: 'readonly' },
        { key: 'ptPackAvgC', label: '电池包平均温度', type: 'readonly', unit: ' °C' },
        { key: 'ptMaxPackC', label: '电池包最高温度', type: 'readonly', unit: ' °C' },
        { key: 'ptAmbientC', label: '环境温度', type: 'readonly', unit: ' °C' },
        { key: 'statorHeatKw', label: '定子加热功率', type: 'readonly', unit: ' kW' },
      ] },
    ],
  },

  // ════════════════════ 实验功能 ════════════════════
  smartshift: {
    title: 'SmartShift 自动换挡',
    subtitle: '实验性自动换挡',
    icon: '⇅',
    stats: '/api/smartshift/stats',
    // 固件一次只收 key/value 两个参数
    keyValueUpdate: '/api/smartshift/update',
    groups: [
      { title: '主控', items: [
        { key: 'executionEnabled', label: '自动换挡', type: 'switch', kvKey: 'enabled' },
        { key: 'requireSeatbelt', label: '要求系好安全带', type: 'switch', inConfig: true },
        { key: 'steeringFallback', label: 'D/R 转向确认', type: 'switch', inConfig: true },
        { key: 'parkSteeringFallback', label: '停车挡转向选择', type: 'switch', inConfig: true },
        { key: 'requireSteering', label: 'D/R 障碍物转向确认', type: 'switch', inConfig: true },
      ] },
      { title: '参数', collapsed: true, items: [
        { key: 'protocol', label: '协议', type: 'select', inConfig: true, options: [
          { v: 'AUTO', t: '自动' }, { v: 'V12', t: 'V12 · 0x229' }, { v: 'V13V14', t: 'V13/V14 · 0x678' }] },
        { key: 'speedBus', label: '车速源', type: 'select', inConfig: true, options: [
          { v: 0, t: 'BODY' }, { v: 1, t: 'CHASSIS' }, { v: 2, t: 'PARTY' }] },
        { key: 'maxSpeedKph', label: '最大换挡车速 (km/h)', type: 'number', min: 0, max: 8, inConfig: true },
        { key: 'hardCutSpeedKph', label: '硬切断车速 (km/h)', type: 'number', min: 1, max: 30, inConfig: true },
        { key: 'cooldownMs', label: '冷却 (ms)', type: 'number', min: 0, max: 10000, step: 50, inConfig: true },
        { key: 'obstacleThresholdCm', label: '障碍阈值 (cm)', type: 'number', min: 1, max: 499, inConfig: true },
        { key: 'parkConfirmDeg', label: 'P 档转向角 (°)', type: 'number', min: 1, max: 720, inConfig: true },
        { key: 'driveReverseConfirmDeg', label: 'D/R 转向角 (°)', type: 'number', min: 1, max: 720, inConfig: true },
        { key: 'obstacleConfirmDeg', label: '障碍转向角 (°)', type: 'number', min: 1, max: 720, inConfig: true },
      ] },
      { title: '监控', collapsed: true, items: [
        { key: 'state', label: '执行状态', type: 'readonly' },
        { key: 'reason', label: '门控原因', type: 'readonly' },
        { key: '_protocolNow', label: '当前协议', type: 'readonly', source: 'protocol' },
        { key: 'engine.sends', label: '发送次数', type: 'readonly', path: ['engine', 'sends'] },
        { key: 'engine.confirmations', label: '确认次数', type: 'readonly', path: ['engine', 'confirmations'] },
        { key: 'engine.failures', label: '失败次数', type: 'readonly', path: ['engine', 'failures'] },
        { key: 'templates.v12.ready', label: 'V12 模板', type: 'readonly', path: ['templates', 'v12', 'ready'], map: { true: 'READY', false: '—' } },
        { key: 'templates.v13V14.ready', label: 'V13/V14 模板', type: 'readonly', path: ['templates', 'v13V14', 'ready'], map: { true: 'READY', false: '—' } },
      ] },
    ],
  },

  country: {
    title: '国家 / 地图伪装',
    subtitle: 'Country & Map Region Spoof',
    icon: '◎',
    stats: '/api/country/stats',
    update: '/api/country/update',
    groups: [
      { title: '区域', items: [
        { key: 'countryMode', label: '国家预设', type: 'select', options: COUNTRY_PRESET },
        { key: 'mapMode', label: '地图区域', type: 'select', options: MAP_REGION },
      ] },
      { title: '门控与 TX', collapsed: true, items: [
        { key: 'countrySupported', label: '支持', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'gateAllowed', label: '门控', type: 'readonly', map: { true: 'ALLOW', false: 'BLOCK' } },
        { key: 'countryGateOpen', label: '国家门控', type: 'readonly', map: { true: 'OPEN', false: 'CLOSED' } },
        { key: 'countryActive', label: '国家注入', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'mapActive', label: '地图注入', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'countryTxOk', label: 'TX 成功', type: 'readonly' },
        { key: 'countryTxFail', label: 'TX 失败', type: 'readonly' },
        { key: 'countryBlocked', label: '因门控阻止', type: 'readonly' },
        { key: 'countryLastAgeMs', label: '上次 TX 时效', type: 'readonly', fmt: 'dash' },
        { key: 'countryLastResult', label: '上次结果', type: 'readonly' },
        { key: 'countryLastBus', label: '上次总线', type: 'readonly' },
      ] },
      { title: 'RX 与原厂值', collapsed: true, items: [
        { key: 'countryRx238', label: 'RX 0x238', type: 'readonly' },
        { key: 'countryRx7ffA', label: 'RX 0x7FF A', type: 'readonly' },
        { key: 'countryRx7ffB', label: 'RX 0x7FF B', type: 'readonly' },
        { key: 'r79StockValid', label: '原厂值有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'r79StockBit19', label: '原厂 BIT19', type: 'readonly' },
        { key: 'r79StockBit47', label: '原厂 BIT47', type: 'readonly' },
        { key: 'r79StockAgeMs', label: '原厂值时效', type: 'readonly', fmt: 'dash' },
      ] },
    ],
  },

  research: {
    title: 'CAN 研究录制',
    subtitle: 'Research Capture',
    icon: '⦿',
    stats: '/api/researchcapture/stats',
    // 固件 httpResearchCaptureConfig 强制要求 preMs 与 postMs 同时存在，缺一个就 400
    groupUpdate: '/api/researchcapture/config',
    groupParams: ['preMs', 'postMs'],
    groups: [
      { title: '录制', items: [
        { key: 'captureMode', label: '录制模式', type: 'select', options: [
          { v: 'SNAPSHOT', t: '快照' }, { v: 'RAW_TRANSITION', t: '原始转换' }],
          update: '/api/researchcapture/mode?mode=' },
        { key: 'preMs', label: '前置窗口', type: 'select', options: [
          { v: 2000, t: '2s' }, { v: 5000, t: '5s' }, { v: 10000, t: '10s' }, { v: 15000, t: '15s' }] },
        { key: 'postMs', label: '后置窗口', type: 'select', options: [
          { v: 2000, t: '2s' }, { v: 5000, t: '5s' }, { v: 10000, t: '10s' }] },
        { key: '_captureA', label: '立即抓取 A', type: 'action', actionText: 'A',
          action: { path: '/api/researchcapture/start?slot=A' } },
        { key: '_captureB', label: '立即抓取 B', type: 'action', actionText: 'B',
          action: { path: '/api/researchcapture/start?slot=B' } },
        { key: '_captureC', label: '立即抓取 C', type: 'action', actionText: 'C',
          action: { path: '/api/researchcapture/start?slot=C' } },
        { key: '_captureD', label: '立即抓取 D', type: 'action', actionText: 'D',
          action: { path: '/api/researchcapture/start?slot=D' } },
        { key: '_reset', label: '清空录制数据', type: 'action', actionText: '清空',
          action: { path: '/api/researchcapture/reset' }, confirm: '清空所有研究录制缓存？' },
      ] },
      { title: '状态监控', collapsed: true, items: [
        { key: 'state', label: '状态', type: 'readonly' },
        { key: 'capturing', label: '录制中', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'fullReason', label: '满载原因', type: 'readonly' },
        { key: 'segment', label: '分段', type: 'readonly' },
        { key: 'completedSegments', label: '已完成分段', type: 'readonly' },
        { key: 'requests', label: '请求', type: 'readonly' },
        { key: 'ignored', label: '忽略', type: 'readonly' },
        { key: 'dropped', label: '丢弃', type: 'readonly' },
        { key: 'memoryBytes', label: '内存占用', type: 'readonly', fmt: 'kb' },
        { key: 'rawRingUsagePct', label: 'RAW 环形使用', type: 'readonly', unit: '%' },
        { key: 'autoQualifiedTransitions', label: 'AUTO 符合条件', type: 'readonly' },
        { key: 'autoTriggerCount', label: 'AUTO 触发', type: 'readonly' },
        { key: 'autoOpenCount', label: 'AUTO 开放', type: 'readonly' },
        { key: 'autoBlockedCount', label: 'AUTO 阻止', type: 'readonly' },
        { key: 'virtualLaneWidth', label: '0x239 虚拟车道宽', type: 'readonly' },
        { key: 'laneViewRange', label: '0x239 视野范围', type: 'readonly' },
      ] },
    ],
  },

  // ════════════════════ 系统 ════════════════════
  wireless: {
    title: '无线连接',
    subtitle: 'Wi-Fi 接入点 · 上游中继 · 蓝牙',
    icon: '⌁',
    stats: '/api/wifi/status',
    extraSources: ['/api/wifi/power', '/api/wifi/uplink', '/api/features/status', '/api/s3xy/stats'],
    groups: [
      { title: '设备热点', items: [
        { key: 'ssid', label: 'Wi-Fi 名称 (SSID)', type: 'text', placeholder: 'P4-CAN-XXXX' },
        { key: 'password', label: '新密码', type: 'text', placeholder: '留空保留当前密码', password: true },
        { key: '_wifiApply', label: '应用 Wi-Fi 设置', type: 'action', actionText: '应用',
          desc: '应用后手机会与设备断开，请重新连接新热点',
          action: { path: '/api/wifi/apply', params: { ssid: '@ssid', password: '@password' } } },
        { key: 'ip', label: '设备 IP', type: 'readonly' },
        { key: 'networkState', label: '网络状态', type: 'readonly' },
        { key: 'hostedWifiStarted', label: 'Wi-Fi 已启动', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'passwordIsDefault', label: '默认密码', type: 'readonly', map: { true: '是（建议修改）', false: '已修改' } },
      ] },
      { title: '接入点功率策略', collapsed: true, items: [
        { key: 'on', label: '无线电开启', type: 'switch', update: '/api/wifi/power', param: 'on' },
        { key: 'bootOn', label: '开机启动 AP', type: 'switch', update: '/api/wifi/power', param: 'bootOn' },
        { key: 'sleepEn', label: '空闲休眠', type: 'switch', update: '/api/wifi/power', param: 'sleepEn' },
        { key: 'sleepMin', label: '休眠等待 (分钟)', type: 'number', min: 1, max: 240,
          update: '/api/wifi/power', param: 'sleepMin' },
        { key: 'radio', label: '无线电', type: 'readonly' },
        { key: 'sleepLeftSec', label: '休眠倒计时', type: 'readonly', unit: ' s' },
      ] },
      { title: '上游 Wi-Fi 中继', collapsed: true, items: [
        { key: 'uplink.ssid', label: '中继 SSID', type: 'text', path: ['uplink', 'ssid'], placeholder: '家里 Wi-Fi 名称' },
        { key: 'uplink.password', label: '中继密码', type: 'text', path: ['uplink', 'password'], placeholder: '密码', password: true },
        { key: '_upJoin', label: '连接为客户端', type: 'action', actionText: '连接', guard: 'needsPassword',
          action: { path: '/api/wifi/uplink', params: { ssid: '@uplink.ssid', password: '@uplink.password' } } },
        { key: '_upOff', label: '停止中继', type: 'action', actionText: '停止',
          action: { path: '/api/wifi/uplink?off=1' } },
        { key: 'uplink.enabled', label: '中继状态', type: 'readonly', path: ['uplink', 'enabled'], map: { true: '已开启', false: '关闭' } },
        { key: 'uplink.connected', label: '上游连接', type: 'readonly', path: ['uplink', 'connected'], map: { true: '已连通', false: '未连通' } },
        { key: 'uplink.ip', label: '上游 IP', type: 'readonly', path: ['uplink', 'ip'] },
        { key: 'uplink.rssi', label: '上游信号', type: 'readonly', path: ['uplink', 'rssi'], unit: ' dBm' },
        { key: 'uplink.napt', label: 'NAT 转发', type: 'readonly', path: ['uplink', 'napt'], map: { true: '已开', false: '未开' } },
        { key: 'uplink.error', label: '最近错误', type: 'readonly', path: ['uplink', 'error'] },
      ] },
      { title: '蓝牙', collapsed: true, items: [
        { key: '_btMaster', label: '蓝牙总开关', type: 'switch', source: 's3xy',
          action: { on: '/api/features/s3xy?enabled=1', off: '/api/features/s3xy?enabled=0' } },
        { key: '_btAuto', label: 'S3XY 自动连接', type: 'switch', source: 'autoEnabled',
          action: { on: '/api/s3xy/auto-enable', off: '/api/s3xy/auto-disable' } },
        { key: '_btReset', label: '重置蓝牙数据', type: 'action', actionText: '重置',
          desc: '清除已配对按键与 BLE 信息，设备会重启',
          action: { path: '/api/s3xy/reset-all' }, confirm: '重置全部蓝牙数据并重启设备？' },
      ] },
    ],
  },

  summon: {
    title: '召唤状态',
    subtitle: 'Summon 会话 · 挡位 · 负载削减（只读）',
    icon: '⌘',
    stats: '/api/summon/stats',
    groups: [
      { title: '会话', items: [
        { key: 'summon', label: '召唤中', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'parked', label: '驻车', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'ap', label: 'AP', type: 'readonly', map: { true: '激活', false: '未激活' } },
        { key: 'priorityStateName', label: '优先级状态', type: 'readonly' },
        { key: 'canStateName', label: 'CAN 状态', type: 'readonly' },
        { key: 'transportBusName', label: '传输总线', type: 'readonly' },
      ] },
      { title: '挡位与数据', collapsed: true, items: [
        { key: 'gearSourceName', label: '挡位来源', type: 'readonly' },
        { key: 'gearBusName', label: '挡位总线', type: 'readonly' },
        { key: 'confirmedGearStateName', label: '已确认挡位', type: 'readonly' },
        { key: 'confirmedGearSourceName', label: '确认来源', type: 'readonly' },
        { key: 'confirmedGearTransitions', label: '挡位变化次数', type: 'readonly' },
        { key: 'acaValid', label: 'ACA 有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'acaFresh', label: 'ACA 新鲜', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'acaAgeMs', label: 'ACA 时效', type: 'readonly', fmt: 'dash' },
        { key: 'sprValid', label: 'SPR 有效', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'sprFresh', label: 'SPR 新鲜', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'remoteStartupEvidence', label: '远程启动证据', type: 'readonly' },
      ] },
      { title: '负载削减与队列', collapsed: true, items: [
        { key: 'loadSheddingActive', label: '负载削减', type: 'readonly', map: { true: '进行中', false: '—' } },
        { key: 'activeShed', label: '当前削减', type: 'readonly' },
        { key: 'nonSummonShed', label: '非召唤削减', type: 'readonly' },
        { key: 'parkSoftShed', label: '驻车软削减', type: 'readonly' },
        { key: 'readyShed', label: 'READY 削减', type: 'readonly' },
        { key: 'txQueueNow', label: 'TX 队列当前', type: 'readonly' },
        { key: 'txQueueMax', label: 'TX 队列最大', type: 'readonly' },
        { key: 'txOk', label: 'TX 成功', type: 'readonly' },
        { key: 'txFail', label: 'TX 失败', type: 'readonly' },
      ] },
      { title: 'R79 与 RX', collapsed: true, items: [
        { key: 'r79RetryPending', label: 'R79 重试等待', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'r79RetryIndex', label: '重试序号', type: 'readonly' },
        { key: 'r79RetryTxOk', label: '重试 TX 成功', type: 'readonly' },
        { key: 'r79RetryTxFail', label: '重试 TX 失败', type: 'readonly' },
        { key: 'r79RetryExhausted', label: '重试耗尽', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'rx280', label: 'RX 0x280', type: 'readonly' },
        { key: 'rx390', label: 'RX 0x390', type: 'readonly' },
        { key: 'rx921', label: 'RX 0x921', type: 'readonly' },
        { key: 'rx1016', label: 'RX 0x1016', type: 'readonly' },
      ] },
    ],
  },

  gpio: {
    title: 'CAN GPIO',
    subtitle: '三路 CAN 引脚映射',
    icon: '⚙',
    stats: '/api/system/can-gpio',
    warn: '改引脚必须断电改线；保存后设备会重启，重启前 CAN 通信保持停止。',
    groups: [
      { title: '运行状态', items: [
        { key: 'saved', label: '已保存自定义映射', type: 'readonly', map: { true: '是', false: '否（出厂默认）' } },
        { key: '_gpio1', label: 'CAN1 TX / RX', type: 'readonly' },
        { key: '_gpio2', label: 'CAN2 TX / RX', type: 'readonly' },
        { key: '_gpio3', label: 'CAN3 TX / RX', type: 'readonly' },
      ] },
      { title: '引脚映射（0-54）', items: [
        { key: 'can1tx', label: 'CAN1 TX', type: 'number', min: 0, max: 54, draft: true, pinIndex: 0 },
        { key: 'can1rx', label: 'CAN1 RX', type: 'number', min: 0, max: 54, draft: true, pinIndex: 1 },
        { key: 'can2tx', label: 'CAN2 TX', type: 'number', min: 0, max: 54, draft: true, pinIndex: 2 },
        { key: 'can2rx', label: 'CAN2 RX', type: 'number', min: 0, max: 54, draft: true, pinIndex: 3 },
        { key: 'can3tx', label: 'CAN3 TX', type: 'number', min: 0, max: 54, draft: true, pinIndex: 4 },
        { key: 'can3rx', label: 'CAN3 RX', type: 'number', min: 0, max: 54, draft: true, pinIndex: 5 },
        { key: '_gpioSave', label: '保存并重启', type: 'action', actionText: '保存',
          action: { path: '/api/system/can-gpio', params: {
            can1tx: '@can1tx', can1rx: '@can1rx',
            can2tx: '@can2tx', can2rx: '@can2rx',
            can3tx: '@can3tx', can3rx: '@can3rx' } },
          confirm: '保存 CAN GPIO 映射并重启设备？' },
      ] },
    ],
  },

  diag: {
    title: '系统诊断',
    subtitle: '固件 / 内存 / 网络 / CAN / 恢复（只读）',
    icon: '◫',
    stats: '/api/system/stats',
    actions: [
      { label: '重置运行统计', path: '/api/system/reset-stats',
        confirm: '重置运行计数器并删除已存的 BUS OFF 证据？' },
      { label: '硬重建 CAN', path: '/api/system/reinit-can', confirm: '强制重建 CAN 控制器？' },
    ],
    groups: [
      { title: '固件与运行', items: [
        { key: 'fwVersion', label: '固件版本', type: 'readonly' },
        { key: 'networkState', label: '网络状态', type: 'readonly' },
        { key: 'uptimeS', label: '运行时间', type: 'readonly', fmt: 'uptime' },
      ] },
      { title: '内存与栈', collapsed: true, items: [
        { key: 'freeHeap', label: '空闲 Heap', type: 'readonly', fmt: 'kb' },
        { key: 'minFreeHeap', label: '最低 Heap', type: 'readonly', fmt: 'kb' },
        { key: 'largestHeapBlock', label: '最大块', type: 'readonly', fmt: 'kb' },
        { key: 'stackCanA', label: 'CAN A 栈水位', type: 'readonly' },
        { key: 'stackCanB', label: 'CAN B 栈水位', type: 'readonly' },
        { key: 'stackCanSup', label: 'CAN 监督栈', type: 'readonly' },
        { key: 'stackWeb', label: 'Web 栈', type: 'readonly' },
        { key: 'stackS3xy', label: 'S3XY 栈', type: 'readonly' },
      ] },
      { title: '网络 / C6', collapsed: true, items: [
        { key: 'hostedHostVersion', label: 'Hosted 主机版本', type: 'readonly' },
        { key: 'hostedC6Version', label: 'C6 固件版本', type: 'readonly' },
      ] },
      { title: 'CAN A / B', collapsed: true, items: [
        { key: 'nativeAReady', label: 'CAN A Ready', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'nativeATrafficOnline', label: 'CAN A 在线', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'nativeATrafficAgeMs', label: 'CAN A 时效', type: 'readonly', fmt: 'dash' },
        { key: 'nativeATxOk', label: 'CAN A TX 成功', type: 'readonly' },
        { key: 'nativeATxFail', label: 'CAN A TX 失败', type: 'readonly' },
        { key: 'nativeABusOffCount', label: 'CAN A BusOff', type: 'readonly' },
        { key: 'twaiReady', label: 'CAN B Ready', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'twaiTrafficOnline', label: 'CAN B 在线', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'twaiTrafficAgeMs', label: 'CAN B 时效', type: 'readonly', fmt: 'dash' },
        { key: 'twaiStateName', label: 'CAN B 状态', type: 'readonly' },
        { key: 'twaiBusOffCount', label: 'CAN B BusOff', type: 'readonly' },
        { key: 'twaiTxErrorCounter', label: 'CAN B TX 错误计数', type: 'readonly' },
        { key: 'twaiRxErrorCounter', label: 'CAN B RX 错误计数', type: 'readonly' },
      ] },
      { title: '恢复与 OTA', collapsed: true, items: [
        { key: 'canHardReinit', label: '硬重建次数', type: 'readonly' },
        { key: 'canHardReinitFail', label: '硬重建失败', type: 'readonly' },
        { key: 'canLastHardReason', label: '上次重建原因码', type: 'readonly' },
        { key: 'canLastHardDiagReason', label: '上次诊断原因码', type: 'readonly' },
        { key: 'canLastHardDiagReasonName', label: '上次重建原因', type: 'readonly' },
        { key: 'rtcBootCount', label: '启动次数', type: 'readonly' },
        { key: 'otaInProgress', label: 'OTA 进行中', type: 'readonly', map: { true: '是', false: '否' } },
        { key: 'otaStage', label: 'OTA 阶段', type: 'readonly' },
        { key: 'otaAttempt', label: 'OTA 尝试', type: 'readonly' },
        { key: 'otaBytes', label: 'OTA 已收字节', type: 'readonly' },
        { key: 'otaTotal', label: 'OTA 总字节', type: 'readonly' },
      ] },
    ],
  },

  about: {
    title: '关于',
    subtitle: 'P4-CAN · 设备与固件信息',
    icon: 'ⓘ',
    stats: '/api/system/stats',
    config: '/api/profile/status',
    extraSources: ['/api/features/status'],
    warn: '固件升级、CSV 下载请用手机浏览器打开网页版。',
    groups: [
      { title: '设备', items: [
        { key: 'profileName', label: '车辆档案', type: 'readonly' },
        { key: 'topologyName', label: 'CAN 拓扑', type: 'readonly' },
        { key: 'canA', label: 'CAN A', type: 'readonly' },
        { key: 'canB', label: 'CAN B', type: 'readonly' },
        { key: 'canExtra', label: 'CAN 3', type: 'readonly' },
        { key: 'turnName', label: '转向灯变体', type: 'readonly' },
        { key: 'fwVersion', label: '固件版本', type: 'readonly' },
        { key: 'networkState', label: '网络状态', type: 'readonly' },
        { key: 'uptimeS', label: '运行时间', type: 'readonly', fmt: 'uptime' },
      ] },
      { title: '能力', collapsed: true, items: [
        { key: 'nagSupported', label: 'Nag', type: 'readonly', map: { true: '支持', false: '—' } },
        { key: 'nagTsl9Supported', label: 'TSL9', type: 'readonly', map: { true: '支持', false: '—' } },
        { key: 'advancedEapSupported', label: 'Advanced EAP', type: 'readonly', map: { true: '支持', false: '—' } },
        { key: 'pedalMapSupported', label: 'PedalMap', type: 'readonly', map: { true: '支持', false: '—' } },
        { key: 'preheatSupported', label: 'Preheat', type: 'readonly', map: { true: '支持', false: '—' } },
        { key: 'euUnlockSupported', label: 'EU Unlock', type: 'readonly', map: { true: '支持', false: '—' } },
        { key: 'bodyControlsSupported', label: 'Body 控制', type: 'readonly', map: { true: '支持', false: '—' } },
        { key: 'tlsscRestoreSupported', label: 'TLSSC Restore', type: 'readonly', map: { true: '支持', false: '—' } },
        { key: 'bannedSupported', label: 'Banned Car', type: 'readonly', map: { true: '支持', false: '—' } },
      ] },
    ],
  },
};

// 主屏快捷开关
const QUICK = [
  { key: 'nag', label: 'Nag Killer', icon: '◐', stateOn: '运行中', stateOff: '已关闭', panel: 'nag' },
  { key: 'blink', label: '自动转向灯', icon: '➤', stateOn: 'NOA 就绪', stateOff: '等待 NOA', panel: 'blink' },
  { key: 'tlssc', label: 'TLSSC', icon: '⊘', stateOn: 'AP 受限', stateOff: '已关闭', panel: 'tlssc' },
  { key: 'alc', label: '非高速 ALC', icon: '⇄', stateOn: '强制开启', stateOff: 'OFF · 原厂', panel: 'ulc' },
];

// 设置页分组（顺序即展示顺序）
const SETTINGS_GROUPS = [
  { title: '驾驶辅助', items: [
    { panel: 'nag', name: 'Nag Killer', icon: '◐', desc: '扭矩注入 · 模式 A/B/C/H' },
    { panel: 'nagModeH', name: '模式 H 调整', icon: '◑', desc: '峰值 / 载波 / HO 阈值' },
    { panel: 'r79', name: 'R79 · 欧盟解锁', icon: '◈', desc: 'bit18 / HW3 注入' },
    { panel: 'euUnlock', name: 'EU Unlock', icon: '⊕', desc: 'R79 AP 控制策略' },
    { panel: 'isa', name: 'ISA 提示音抑制', icon: '♪' },
    { panel: 'vision', name: '视觉速度控制', icon: '◗' },
    { panel: 'continuousAp', name: 'Continuous AP', icon: '∞' },
  ] },
  { title: '车辆功能', items: [
    { panel: 'blink', name: '自动转向灯', icon: '➤', desc: 'NOA 自动打灯' },
    { panel: 'tlssc', name: 'TLSSC', icon: '⊘', desc: '交通灯 / 停止标志控制' },
    { panel: 'alc', name: '自动变道', icon: '⇄', desc: '0x293 · 实验性' },
    { panel: 'ulc', name: '变道组合器', icon: '⇆', desc: '0x3F8 · 免确认变道' },
    { panel: 'pedal', name: '踏板响应', icon: '⌁' },
    { panel: 'apDrive', name: 'AP 加速与动能回收', icon: '↟' },
    { panel: 'preheat', name: '电池预热', icon: '♨', desc: 'Beta' },
    { panel: 'driverMonitor', name: '驾驶员监控', icon: '◉', desc: '禁用监控' },
  ] },
  { title: '实验功能', items: [
    { panel: 'smartshift', name: 'SmartShift 自动换挡', icon: '⇅' },
    { panel: 'country', name: '国家 / 地图伪装', icon: '◎' },
    { panel: 'research', name: 'CAN 研究录制', icon: '⦿' },
  ] },
  { title: '系统', items: [
    { panel: 'wireless', name: '无线连接', icon: '⌁', desc: 'Wi-Fi 热点 · 中继 · 蓝牙' },
    { panel: 'summon', name: '召唤状态', icon: '⌘', desc: '会话 / 挡位 / 负载削减' },
    { panel: 'gpio', name: 'CAN GPIO', icon: '⚙', desc: '三路引脚映射' },
    { panel: 'diag', name: '系统诊断', icon: '◫', desc: '内存 / 网络 / CAN / 恢复' },
    { panel: 'about', name: '关于', icon: 'ⓘ', desc: '设备与固件信息' },
  ] },
];

module.exports = { PANELS, QUICK, SETTINGS_GROUPS, NAG_MODES, STOP_BEHAVIOR, PEDAL_MODES, REGEN_LEVELS, CONT_AP_METHODS };

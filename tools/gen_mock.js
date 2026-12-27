/**
 * 从固件源码生成演示数据：node tools/gen_mock.js <固件目录>
 *
 * 读 web_api.h / feifan_api.h / feifan_lighting.h / driver_monitor_capture.h /
 * s3xy_ble.h / vehicle_logic.h / p4_uplink.h，抽出每个 *ToJson() 里
 * JsonWriterArduino 的 (key, 类型) 序列与手写拼串的 "key":，生成 utils/mockdata.js。
 *
 * 固件升级后再跑一次，演示模式就会自动跟上新字段。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FW = process.argv[2];
if (!FW || !fs.existsSync(FW)) {
  console.error('用法: node tools/gen_mock.js <固件源码目录>');
  process.exit(1);
}

const FILES = ['web_api.h', 'feifan_api.h', 'feifan_lighting.h', 'driver_monitor_capture.h',
  's3xy_ble.h', 'vehicle_logic.h', 'p4_uplink.h', 'p4_network.h'];

function extractFns(text) {
  const fns = [];
  const re = /(?:^|\n)(?:static\s+|inline\s+|extern\s+)*(?:void|String|bool|int|unsigned|long|uint8_t|uint16_t|uint32_t|int16_t|int32_t|float|double|const\s+char\s*\*|char\s*\*)\s+(\w+)\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    let i = m.index + m[0].length - 1, depth = 0, ok = false;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === '(') depth++;
      else if (c === ')') { depth--; if (depth === 0) { ok = true; i++; break; } }
    }
    if (!ok) continue;
    let j = i;
    while (j < text.length && /\s/.test(text[j])) j++;
    if (text[j] === ';') { re.lastIndex = j; continue; }
    if (text[j] !== '{') { re.lastIndex = j; continue; }
    let d = 0, inStr = false, inChr = false, esc = false, inLine = false, inBlock = false, k = j;
    for (; k < text.length; k++) {
      const c = text[k], n = text[k + 1];
      if (inLine) { if (c === '\n') inLine = false; continue; }
      if (inBlock) { if (c === '*' && n === '/') { inBlock = false; k++; } continue; }
      if (esc) { esc = false; continue; }
      if (inStr) { if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (inChr) { if (c === '\\') esc = true; else if (c === "'") inChr = false; continue; }
      if (c === '/' && n === '/') { inLine = true; k++; continue; }
      if (c === '/' && n === '*') { inBlock = true; k++; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === "'") { inChr = true; continue; }
      if (c === '{') d++;
      else if (c === '}') { d--; if (d === 0) { k++; break; } }
    }
    fns.push({ name: m[1], body: text.slice(j, k) });
    re.lastIndex = k;
  }
  return fns;
}

const all = {};
for (const f of FILES) {
  const p = path.join(FW, f);
  if (!fs.existsSync(p)) continue;
  for (const fn of extractFns(fs.readFileSync(p, 'utf8'))) {
    if (!all[fn.name]) all[fn.name] = fn;
  }
}

function emitOrder(body) {
  const out = [];
  for (const m of body.matchAll(/jw\.(boolean|u32|i32|fixed|string|raw|beginObject|beginArray)\(\s*"([^"]+)"/g)) {
    out.push({ key: m[2], kind: m[1] });
  }
  return out;
}
function handKeys(body) {
  const s = new Set();
  for (const m of body.matchAll(/\\"([A-Za-z_][A-Za-z0-9_]*)\\":/g)) s.add(m[1]);
  for (const m of body.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)":/g)) s.add(m[1]);
  return [...s];
}
function contractOf(name) {
  const fn = all[name];
  if (!fn) return { ordered: [], hand: [] };
  return { ordered: emitOrder(fn.body), hand: handKeys(fn.body) };
}

const EP = {
  '/api/nag/stats': ['nagStatsToJson'],
  '/api/nag/config': ['nagCfgToJson'],
  '/api/nag/h-profile/stats': ['nagHumanProfileStatsToJson'],
  '/api/blinkA/stats': ['blinkAStatsToJson'],
  '/api/summon/stats': ['summonStatsToJson'],
  '/api/r79/stats': ['r79StatsToJson'],
  '/api/r79/ap-control/stats': ['r79ApControlStatsToJson'],
  '/api/ulc/stats': ['ulcStatsToJson'],
  '/api/lab/auto-lane-change/stats': ['ulcStatsToJson'],
  '/api/vision-control/stats': ['getVisionControlStatsJson'],
  '/api/country/stats': ['countryOverrideStatsToJson'],
  '/api/das/stats': ['dasTelemetryStatsToJson'],
  '/api/driver-monitoring/config': ['driverMonitoringControlJson'],
  '/api/continuous-ap/config': ['continuousApControlJson'],
  '/api/isa-suppression/config': ['isaSuppressionControlJson'],
  '/api/pedalmap/stats': ['pedalMapStatsJson'],
  '/api/preheat/stats': ['preheatStatsJson'],
  '/api/lighting/stats': ['ffLightingConfigJson'],
  '/api/smartshift/stats': ['autoShiftStatsJson'],
  '/api/wifi/status': ['wifiApStatusJson'],
  '/api/wifi/power': ['httpWifiPower'],
  '/api/wifi/uplink': ['p4UpStatusJson'],
  '/api/s3xy/stats': ['s3xyStatsToJson'],
  '/api/system/stats': ['systemStatsToJson'],
  '/api/system/can-gpio': ['httpCanGpio'],
  '/api/features/status': ['v3FeaturePolicyJson', 'writeProfileCapabilityJson'],
  '/api/profile/status': ['vehicleProfileStatusJson', 'writeProfileCapabilityJson'],
  '/api/researchcapture/stats': ['researchCaptureStatsToJson'],
  '/api/lab/driver-window/stats': ['driverWindowLabStatsToJson'],
  '/api/lab/summon-heartbeat/stats': ['summonHeartbeatOverrideStatsToJson'],
  '/api/ota/status': ['otaStatusJson'],
};

const STR = {
  fwVersion: 'v3.29.3-nr-wifi9-pollfix', profileName: 'Model Y',
  topologyName: 'Body + Chassis', canA: 'BODY', canB: 'CHASSIS', canExtra: 'PARTY',
  turnName: 'STALK · 0x249', networkState: 'READY',
  hostedHostVersion: '1.2.0', hostedC6Version: '2.0.0',
  ssid: 'P4-CAN-9A3F', ip: '192.168.4.1', radio: 'on',
  methodName: 'Torque table', tsl9SequenceName: 'Original 4→1',
  tsl9WindowName: 'Warning only', tsl9EffectiveRoute: 'BODY_0x39B',
  modeHStopBehaviorName: 'STOCK_CARRIER', humanVariantCode: 'H', humanVariantLabel: 'Mode H',
  humanPreset: 'HUMAN_INTERACTION_OPPOSITE_CARRIER',
  humanPhase: 'IDLE', humanMotion: 'STEADY', humanEventType: 'NONE',
  noaSessionStateName: 'ACTIVE', txModeName: '350ms burst',
  txLastDirection: 'R', txLastResult: 'OK', txActiveSource: 'AUTO', txLastSource: 'AUTO',
  modeName: 'Reinject after mux2', bit18ModeName: 'Force 0', bit47ModeName: 'Force 1',
  runtimeState: 'ACTIVE', apGateReason: 'AP active', txReason: 'AP active',
  priorityStateName: 'NORMAL', canStateName: 'RUNNING', transportBusName: 'CHASSIS',
  gearSourceName: 'CHASSIS', gearBusName: 'CHASSIS', dasBusName: 'CHASSIS', sprBusName: 'CHASSIS',
  confirmedGearStateName: 'P', confirmedGearSourceName: 'CHASSIS',
  countryModeName: 'Stock', mapModeName: 'Stock',
  countryCanAName: 'BODY', countryCanBName: 'CHASSIS',
  stockName: 'CHILL', targetName: 'STOCK', apDriveProfileRegenName: 'Standard',
  state: 'IDLE', reason: 'Disabled', protocol: 'AUTO', route: 'STALK',
  signalReadiness: 'READY', fullReason: '', captureMode: 'SNAPSHOT', alcName: 'ALC_OFF',
  error: '', stage: 'idle', otaStage: 'idle', lastResult: 'IDLE',
};

function valOf(key, kind, i) {
  if (key === 'ok') return true;
  if (STR[key] !== undefined) return STR[key];
  switch (kind) {
    case 'boolean': return true;
    case 'fixed': return 1.25 + (i % 5) * 0.25;
    case 'string': return key.charAt(0).toUpperCase() + key.slice(1);
    default: return 10 + (i % 90);
  }
}

const mock = {};
for (const [ep, builders] of Object.entries(EP)) {
  const obj = {};
  let i = 0;
  for (const b of builders) {
    const c = contractOf(b);
    for (const { key, kind } of c.ordered) {
      if (kind === 'beginObject' || kind === 'beginArray') continue;
      obj[key] = valOf(key, kind, i++);
    }
    for (const key of c.hand) if (obj[key] === undefined) obj[key] = valOf(key, 'u32', i++);
  }
  mock[ep] = obj;
}

// 固件里手写拼串 / 嵌套结构的端点，按源码形状补齐
mock['/api/wifi/uplink'] = { ok: true, uplink: {
  enabled: true, haveCfg: true, ssid: 'HomeWiFi', connected: true, napt: true,
  ip: '192.168.1.24', rssi: -52, attempts: 3, upSec: 1820, stations: 1, error: '',
} };
mock['/api/system/can-gpio'] = Object.assign(mock['/api/system/can-gpio'] || {}, {
  ok: true, saved: false, defaults: true, pins: [20, 21, 22, 23, 24, 25],
  allowedPins: Array.from({ length: 55 }, (_, k) => k), rebootRequired: false, message: '',
});
mock['/api/smartshift/stats'] = Object.assign(mock['/api/smartshift/stats'] || {}, {
  ok: true, profileSupported: true, executionEnabled: false,
  engine: { sends: 12, confirmations: 12, failures: 0 },
  prearm: { candidate: 'P', source: 'STALK' },
  templates: { v12: { ready: true }, v13V14: { ready: true } },
  config: {
    enabled: false, requireSeatbelt: true, steeringFallback: false,
    parkSteeringFallback: false, requireSteering: true, protocol: 'AUTO', speedBus: 2,
    maxSpeedKph: 3, hardCutSpeedKph: 8, cooldownMs: 800, obstacleThresholdCm: 120,
    parkConfirmDeg: 30, driveReverseConfirmDeg: 25, obstacleConfirmDeg: 20,
  },
});
mock['/api/features/status'] = Object.assign(mock['/api/features/status'] || {}, {
  ok: true, lab: true, doorCancel: false, banned: false, tlsscRestore: false, s3xy: true,
});
if (mock['/api/researchcapture/stats']) mock['/api/researchcapture/stats'].labels = ['A', 'B', 'C', 'D'];
if (mock['/api/s3xy/stats']) {
  mock['/api/s3xy/stats'].devices = [
    { id: 1, name: '左按键', address: 'AA:BB:CC:DD:EE:01', connected: true, autoConnect: true, state: 'READY', rssi: -58, singleLabel: 'NOA 变道', doubleLabel: '', longLabel: '' },
    { id: 2, name: '右按键', address: 'AA:BB:CC:DD:EE:02', connected: true, autoConnect: true, state: 'READY', rssi: -64, singleLabel: 'NOA 变道', doubleLabel: '', longLabel: '' },
  ];
  mock['/api/s3xy/stats'].scanResults = [];
}

const header = `/**
 * 演示数据（离线预览用）—— 由固件源码的 *ToJson() 字段表生成，
 * 覆盖每一个真实字段，保证演示模式下每个面板都能渲染出值。
 *
 * 生成方式：node tools/gen_mock.js <固件源码目录>
 * 手改请同步改回生成脚本，否则下次生成会被覆盖。
 */
`;
const out = header + 'const MOCK = ' + JSON.stringify(mock, null, 2) + ';\n\nmodule.exports = { MOCK };\n';
fs.writeFileSync(path.join(ROOT, 'utils', 'mockdata.js'), out, 'utf8');
console.log('mockdata.js 已生成，端点 ' + Object.keys(mock).length + ' 个');

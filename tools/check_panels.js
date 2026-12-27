#!/usr/bin/env node
/**
 * 面板字段契约校验：panels.js 里的字段 key / source / param
 * 必须在固件源码里作为 JSON 键或 HTTP 参数名出现过，防止字段再次漂移。
 *
 * 用法: node tools/check_panels.js
 * 说明：continuousAP 的 rx*Status 等键由固件 snprintf 动态拼出，列入白名单。
 */
const fs = require('fs');
const path = require('path');

const FW = path.join(__dirname, '..', '..', 'P4CAN-BLE-v3.35.3');
const files = [
  'web_api.h', 'vehicle_logic.h', 's3xy_ble.h', 'preheat_runtime.h',
  'continuous_ap_runtime.h', 'can_research_capture.h', 'driver_monitor_capture.h',
  'p4_network.h', 'can_gpio_runtime.h', 'r79_timing_web.h',
  'automatic_shift/gear_shift_runtime.h', 'automatic_shift/gear_shift_web.h',
];

// 固件里由 snprintf 动态生成的 JSON 键
const DYNAMIC_RE = /^can[123][A-Za-z]+$/;   // p4CanWriteStatus 用 snprintf 拼键
const DYNAMIC = new Set([
  'rxApStatus', 'rxTurnStatus', 'rxBrakeStatus', 'rxGearStatus', 'rxTorqueStatus', 'rxControlStatus',
]);

const jsonKeys = new Set();
const argNames = new Set();
for (const f of files) {
  const p = path.join(FW, f);
  if (!fs.existsSync(p)) continue;
  const text = fs.readFileSync(p, 'utf8');
  for (const m of text.matchAll(/(?:jw|dw|rw|j)\.\w+\("([^"]+)"/g)) jsonKeys.add(m[1]);
  for (const m of text.matchAll(/(?:server\.arg|hasArg)\("([^"]+)"/g)) argNames.add(m[1]);
}

const { PANELS } = require(path.join(__dirname, '..', 'utils', 'panels.js'));
const WRITABLE = new Set(['switch', 'select', 'number', 'text', 'action']);
let problems = 0;
let fields = 0;

for (const [name, cfg] of Object.entries(PANELS)) {
  for (const g of cfg.groups || []) {
    for (const f of g.items || []) {
      fields += 1;
      const key = f.key;
      if (!key) continue;
      const src = f.source || (key.charAt(0) === '_' ? null : key);
      if (src && !DYNAMIC.has(src) && !DYNAMIC_RE.test(src) && !jsonKeys.has(src) && !argNames.has(src)) {
        console.log('  ✗ ' + name + ' : key=' + key + ' source=' + src + ' 在固件中不存在');
        problems += 1;
      }
      if (WRITABLE.has(f.type) && key.charAt(0) !== '_') {
        const param = f.param || (key.charAt(0) === '_' ? key.slice(1) : key);
        const hasWrite = f.update || cfg.update || f.action;
        if (hasWrite && !DYNAMIC.has(param) && !jsonKeys.has(param) && !argNames.has(param)) {
          console.log('  ✗ ' + name + ' : 写参数 ' + param + ' 在固件中不存在');
          problems += 1;
        }
      }
    }
  }
}

console.log('固件 JSON 键: ' + jsonKeys.size + ' / HTTP 参数: ' + argNames.size);
console.log('检查字段数: ' + fields + ' / 问题: ' + problems);
process.exit(problems ? 1 : 0);
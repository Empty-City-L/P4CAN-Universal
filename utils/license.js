/**
 * P4CAN 设备激活（固件 v3.35.3+ /api/license/*）
 * 设备码来自 /api/license/status，激活码由供应商用 gen_license.py 生成。
 */
const api = require('./api.js');

function status() {
  return api.jget('/api/license/status');
}

function activate(code) {
  return api.jpost('/api/license/activate', { code: String(code || '').trim() });
}

function deactivate() {
  return api.jpost('/api/license/deactivate');
}

/** 规范化用户输入：大写、去分隔符、纠正易混字符（激活码为 119 位） */
function normalize(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
    .replace(/U/g, 'V');
}

module.exports = { status, activate, deactivate, normalize };
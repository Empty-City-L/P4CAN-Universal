/**
 * 固件契约（从 ESP32P4-CAN-Core v3.29.3 源码自动抽取，勿手改）
 *   - 路由表：web_api.h / feifan_api.h / feifan_lighting.h / driver_monitor_capture.h
 *   - 字段表：各 stats/*ToJson() 里 JsonWriterArduino 的 key
 *   - 生成脚本：tools/extract_contract.py（见 README）
 */

// 固件版本号（ESP32P4-CAN-Core-v3.29.3.ino: FW_VERSION）
const FW_VERSION = 'v3.29.3-nr-wifi9-pollfix';

// 设备热点：SSID = P4-CAN-<MAC4><MAC5>，密码默认 12345678（wifiApBuildDefaultSsid / wifiApLoadConfig）
const AP_SSID_PREFIX = 'P4-CAN-';
const AP_SSID_REGEX = /^P4-CAN-[0-9A-F]{4}$/i;
const AP_DEFAULT_PASS = '12345678';
const AP_DEFAULT_IP = '192.168.4.1';

/** 判断一个 SSID 是否是设备自身热点（默认命名或用户自定义后被记住的） */
function isDeviceSsid(ssid) {
  return AP_SSID_REGEX.test(String(ssid || ''));
}

module.exports = {
  FW_VERSION,
  AP_SSID_PREFIX,
  AP_SSID_REGEX,
  AP_DEFAULT_PASS,
  AP_DEFAULT_IP,
  isDeviceSsid,
};

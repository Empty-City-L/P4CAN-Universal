const ble = require('./utils/ble');

App({
  globalData: {
    appName: 'P4 智驾台',
    version: 'v1.9.9',
    developer: 'EmptyCity',
  },
  onLaunch() {
    // 首次启动无需强制操作，连接配置在「连接」页管理
  },

  // 退后台：微信不会断开 BLE，连接会一直占着设备唯一的连接槽，
  // 导致设备停止广播、前台再搜索时"一直搜索中"。这里主动断开释放。
  onHide() {
    if (ble.isConnected()) {
      ble.disconnect();
      this._wasConnected = true;
    }
  },

  // 回前台：若刚才是因为退后台断开的，静默自动重连（不弹窗打扰）
  onShow() {
    if (!this._wasConnected) return;
    this._wasConnected = false;
    if (ble.isConnected() || !ble.lastDevice()) return;
    ble.connect(ble.lastDevice().deviceId, ble.lastDevice().name)
      .catch(() => { /* 静默失败：连接页会显示状态，用户可手动重连 */ });
  },
});
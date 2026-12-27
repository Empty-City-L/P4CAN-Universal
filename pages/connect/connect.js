const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');
const ble = require('../../utils/ble.js');
const devWifi = require('../../utils/wifi.js');

Page({
  data: {
    wifiBusy: false,
    wifiSsid: '',
    wifiHint: '',
    wifiPass: '',
    appVersion: '',
    host: api.getHost(),
    demo: api.isDemo(),
    fixedThemeClass: (function () { try { const t = theme.get(); return t === 'auto' ? '' : 'theme-' + t; } catch (e) { return ''; } })(),
    connected: false,
    testing: false,
    statusText: '尚未测试连接',

    // 传输方式
    mode: 'wifi',          // wifi | ble
    bleScanning: false,
    bleDevices: [],
    bleConnected: false,
    bleName: '',
    bleBullet: '',
  },

  onShow() {
    this.applyTheme();
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 3, hidden: false });
    }
    try {
      const info = wx.getAccountInfoSync();
      const ver = (info.miniProgram && info.miniProgram.version) || '';
      const g = getApp() && getApp().globalData;
      // 线上版显示微信版本号；体验版/开发版显示本地标称版本
      this.setData({ appVersion: ver || (g && g.version) || '' });
    } catch (e) {}

    this.rememberWifiSsid();
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 3, hidden: false });
    }
    // 蓝牙意外断开时更新 UI（系统回收 / 距离过远 / 设备重启）
    ble.onDisconnect(() => {
      const wasBle = api.getMode() === 'ble';
      this.setData({
        bleConnected: false,
        bleName: '',
        connected: wasBle ? false : this.data.connected,
        statusText: wasBle ? '蓝牙已断开，请重新连接' : this.data.statusText,
      });
      if (wasBle) wx.showToast({ title: '蓝牙连接已断开', icon: 'none' });
    });
    this.setData({
      host: api.getHost(),
      demo: api.isDemo(),
      mode: api.isDemo() ? 'wifi' : api.getMode(),
      bleConnected: ble.isConnected(),
      bleName: ble.getState().deviceName || '',
      bleBullet: this.data.bleBullet,
    });
    this.applyTheme();
    this.syncBleFromStatus();
    this.doProbe(false);
  },

  onHide() { this.stopBleWatch(); },
  onUnload() { this.stopBleWatch(); },

  applyTheme() {
    const tid = theme.get();
    this.setData({ fixedThemeClass: tid === 'auto' ? '' : 'theme-' + tid });
    theme.applyNav(tid, 'standby');
  },

  onThemeChange() {
    this.applyTheme();
    // 同一页面内切主题时页面不会重新 show，需主动刷新 tab bar 等
    theme.notifyAll();
    wx.showToast({ title: '风格已切换', icon: 'success' });
  },

  onPickerOpen() {
    const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
    if (tb) tb.setData({ hidden: true });
  },

  onPickerClose() {
    const tb = typeof this.getTabBar === 'function' ? this.getTabBar() : null;
    if (tb) tb.setData({ hidden: false });
  },

  onHostInput(e) {
    this.setData({ host: e.detail.value.trim() });
  },

  usePreset(e) {
    this.setData({ host: e.currentTarget.dataset.host });
  },

  saveHost() {
    const host = this.data.host;
    if (!host) {
      wx.showToast({ title: '请输入设备地址', icon: 'none' });
      return;
    }
    api.setHost(host);
    api.setDemo(false);
    api.setMode('wifi');
    this.setData({ demo: false, mode: 'wifi' });
    wx.showToast({ title: '地址已保存', icon: 'success' });
    this.doProbe(true);
  },

  onDemoChange(e) {
    const on = e.detail.value;
    api.setDemo(on);
    if (on) this.setData({ demo: on, mode: 'wifi' });
    else this.setData({ demo: on });
    this.doProbe(true);
  },

  testConnection() {
    this.doProbe(true);
  },

  // 用户手动连过设备热点 → 记住 SSID（自动连接的依据），每次进页面检查一次
  rememberWifiSsid() {
    devWifi.getCurSsid().then((cur) => {
      if (devWifi.isDeviceSsid(cur)) {
        devWifi.rememberSsid(cur);
        this.setData({ wifiSsid: cur });
      }
    });
  },

  onWifiPassInput(e) {
    devWifi.rememberPass(e.detail.value);
    this.setData({ wifiPass: e.detail.value });
  },

  doProbe(showToast) {
    this.setData({ testing: true });
    api.probe().then((res) => {
      const isBle = api.getMode() === 'ble';
      this.setData({
        connected: res.ok,
        testing: false,
        statusText: res.ok
          ? (res.demo ? '正在使用内置演示数据'
            : (isBle ? ('蓝牙已连接 · ' + (this.data.bleName || 'P4-CAN')) : api.baseUrl()))
          : ('连接失败：' + (res.error || '未知错误')),
      });
      if (showToast) {
        wx.showToast({
          title: res.ok ? '连接成功' : '连接失败',
          icon: res.ok ? 'success' : 'none',
        });
      }
      if (res.ok) this.checkLicenseOnce();
    });
  },

  // 连接成功后检查一次激活状态，未激活时引导去激活页
  checkLicenseOnce() {
    if (this._licenseChecked) return;
    this._licenseChecked = true;
    api.jget('/api/license/status').then((st) => {
      if (st && st.required !== false && !st.activated) {
        wx.showModal({
          title: '设备未激活',
          content: '当前为只读模式，请到「设置 → 设备激活」输入激活码。',
          confirmText: '去激活',
          success: (r) => {
            if (r.confirm) wx.navigateTo({ url: '/pages/license/license' });
          },
        });
      }
    }).catch(() => {});
  },

  // ---------- 蓝牙 ----------
  switchToBle() {
    api.setMode('ble');
    api.setDemo(false);
    this.setData({
      mode: 'ble',
      demo: false,
      connected: ble.isConnected(),
      statusText: ble.isConnected() ? ('蓝牙已连接 · ' + (ble.getState().deviceName || 'P4-CAN')) : '尚未连接蓝牙设备',
      bleConnected: ble.isConnected(),
      bleName: ble.getState().deviceName || '',
    });
    if (ble.isConnected()) {
      this.doProbe(true);
    } else {
      this.scanBle();
    }
  },

  switchToWifi() {
    this.stopBleWatch();
    api.setMode('wifi');
    this.setData({ mode: 'wifi', connected: false, wifiBusy: true, statusText: '正在连接设备热点…' });
    devWifi.ensureDeviceWifi().then((r) => {
      this.setData({
        wifiBusy: false,
        wifiSsid: r.ssid,
        wifiHint: '',
        statusText: r.already ? ('已连接热点 ' + r.ssid) : ('已自动连接 ' + r.ssid),
      });
      this.doProbe(true);
    }).catch((err) => {
      this.setData({
        wifiBusy: false,
        wifiHint: err.message || String(err),
        statusText: '热点连接失败，可先手动连接',
      });
      this.doProbe(true);
    });
  },

  syncBleFromStatus() {
    if (api.getMode() === 'ble' && ble.isConnected()) {
      this.setData({ bleConnected: true, bleName: ble.getState().deviceName || 'P4-CAN' });
    }
  },

  scanBle() {
    this.setData({ bleScanning: true, bleDevices: [] });
    this.stopBleWatch();
    this._autoTried = false;

    this._foundHandler = ble.onDeviceFound((list) => {
      this.setData({ bleDevices: list });
      // 附近只有一个匹配模块时，直接自动配对，省去手动点击
      if (!this._autoTried && list.length === 1 && !ble.isConnected() && !this._manualTap) {
        this._autoTried = true;
        this.stopBleScan();
        this.autoConnect(list[0]);
      }
    });

    ble.startScan(true)
      .then(() => {
        // 4 秒内没扫到 → 降级为全扫（个别机型广播不带 service UUID）
        this._degradeTimer = setTimeout(() => {
          if (this.data.bleDevices.length === 0 && this.data.bleScanning) {
            ble.startScan(false).catch(() => {});
          }
        }, 4000);
        this._scanTimer = setTimeout(() => this.stopBleScan(), 15000);
      })
      .catch((e) => {
        this.setData({ bleScanning: false });
        wx.showToast({ title: e.message || '扫描失败', icon: 'none' });
      });
  },

  autoConnect(dev) {
    wx.showLoading({ title: '正在连接…', mask: true });
    ble.connect(dev.deviceId, dev.name)
      .then(() => {
        wx.hideLoading();
        api.setMode('ble');
        this.setData({
          mode: 'ble', bleConnected: true, bleName: dev.name || 'P4-CAN',
          bleScanning: false, connected: true,
          statusText: '蓝牙已连接 · ' + (dev.name || 'P4-CAN'),
        });
        wx.showToast({ title: '已自动连接', icon: 'success' });
        this.doProbe(false);
      })
      .catch((err) => {
        wx.hideLoading();
        this.setData({ bleConnected: false });
        wx.showToast({ title: err.message || '自动连接失败', icon: 'none' });
      });
  },

  stopBleScan() {
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null; }
    if (this._degradeTimer) { clearTimeout(this._degradeTimer); this._degradeTimer = null; }
    ble.stopScan();
    this.setData({ bleScanning: false });
  },

  stopBleWatch() {
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null; }
    if (this._degradeTimer) { clearTimeout(this._degradeTimer); this._degradeTimer = null; }
    if (this._foundHandler) {
      ble.offDeviceFound(this._foundHandler);
      this._foundHandler = null;
    }
    ble.stopScan();
  },

  onBleDeviceTap(e) {
    const { id, name } = e.currentTarget.dataset;
    this._manualTap = true;
    this.stopBleWatch();
    wx.showLoading({ title: '连接中…', mask: true });
    ble.connect(id, name)
      .then(() => {
        wx.hideLoading();
        api.setMode('ble');
        this.setData({ mode: 'ble', bleConnected: true, bleName: name || 'P4-CAN', bleScanning: false });
        wx.showToast({ title: '蓝牙已连接', icon: 'success' });
        this.doProbe(false);
      })
      .catch((err) => {
        wx.hideLoading();
        this.setData({ bleConnected: false });
        wx.showToast({ title: err.message || '连接失败', icon: 'none' });
      });
  },

  disconnectBle() {
    wx.showLoading({ title: '断开中…', mask: true });
    ble.disconnect().then(() => {
      wx.hideLoading();
      this.setData({ bleConnected: false, bleName: '', bleDevices: [] });
      this.doProbe(false);
      wx.showToast({ title: '已断开蓝牙', icon: 'none' });
    });
  },
});
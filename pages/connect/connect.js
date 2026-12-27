const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');
const wifi = require('../../utils/wifi.js');
const devCfg = require('../../utils/config.js');

Page({
  data: {
    host: api.getHost(),
    demo: api.isDemo(),
    appVersion: '',
    connected: false,
    testing: false,
    statusText: '尚未测试连接',

    // 自动连接
    autoBusy: false,
    autoOk: false,
    autoSsid: '',
    autoHint: '',
    autoCode: '',
    isAndroid: true,
    isIOS: false,

    // 手动连接
    manualSsid: '',
    manualPass: '',
    showPass: false,

    fixedThemeClass: '',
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
      this.setData({ appVersion: ver || (g && g.version) || '' });
    } catch (e) {}

    this.setData({
      host: api.getHost(),
      demo: api.isDemo(),
      isAndroid: wifi.isAndroid(),
      isIOS: wifi.isIOS(),
      manualSsid: wifi.savedSsid() || '',
      manualPass: wifi.savedPass(),
    });

    this.syncWifiState();
    this.doProbe(false);
  },

  applyTheme() {
    const tid = theme.get();
    this.setData({ fixedThemeClass: tid === 'auto' ? '' : 'theme-' + tid });
    theme.applyNav(tid, 'standby');
  },

  onThemeChange() {
    this.applyTheme();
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

  // ---------- 自动连接 ----------
  syncWifiState() {
    const st = (getApp() && getApp().globalData && getApp().globalData.wifiState) || {};
    this.setData({
      autoOk: !!st.ok,
      autoSsid: st.ssid || '',
      autoHint: st.error || '',
      autoCode: st.code || '',
    });
  },

  /** 一键自动连接：安卓全自动（授权 -> 扫描 -> 连接 -> 确认关联） */
  autoConnect() {
    if (this.data.autoBusy) return;
    this.setData({ autoBusy: true, autoHint: '', statusText: '正在连接设备热点…' });
    // 允许重试：重置全局状态
    const g = getApp();
    if (g && g.globalData) g.globalData.wifiState.tried = false;

    wifi.ensureDeviceWifi()
      .then((r) => {
        const gd = getApp().globalData.wifiState;
        gd.ok = true; gd.ssid = r.ssid || ''; gd.error = ''; gd.code = '';
        this.setData({
          autoBusy: false,
          autoOk: true,
          autoSsid: r.ssid || '',
          autoHint: '',
          autoCode: '',
          statusText: r.already ? ('已连接热点 ' + r.ssid) : ('已自动连接 ' + r.ssid),
        });
        wx.showToast({ title: r.already ? '已连接设备热点' : '热点连接成功', icon: 'success' });
        this.doProbe(true);
      })
      .catch((err) => {
        const gd = getApp().globalData.wifiState;
        gd.ok = false; gd.error = err.message || String(err); gd.code = err.code || '';
        this.setData({
          autoBusy: false,
          autoOk: false,
          autoHint: err.message || String(err),
          autoCode: err.code || '',
          statusText: '热点连接失败',
        });
        wx.showToast({ title: '连接失败', icon: 'none' });
      });
  },

  /** iOS：微信没有跳「无线局域网」的接口，只能把步骤写清楚让用户自己点 */
  openSystemSetting() {
    wx.showModal({
      title: '手动连接设备热点',
      content: '1. 打开 iPhone「设置」\n2. 进入「无线局域网」\n3. 选择 ' +
        (wifi.savedSsid() || 'P4-CAN-XXXX') + '（默认密码 12345678）\n4. 回到小程序，点「读取当前热点」即可记住',
      showCancel: false,
      confirmText: '知道了',
    });
  },

  // ---------- 手动连接 ----------
  onManualSsid(e) { this.setData({ manualSsid: e.detail.value.trim() }); },
  onManualPass(e) { this.setData({ manualPass: e.detail.value }); },
  toggleShowPass() { this.setData({ showPass: !this.data.showPass }); },

  manualConnect() {
    const ssid = this.data.manualSsid;
    if (!ssid) { wx.showToast({ title: '请输入热点名称', icon: 'none' }); return; }
    if (this.data.autoBusy) return;
    this.setData({ autoBusy: true, autoHint: '' });
    wifi.connectManual(ssid, this.data.manualPass)
      .then((r) => {
        this.setData({
          autoBusy: false, autoOk: true, autoSsid: r.ssid,
          autoHint: '', autoCode: '', statusText: '已连接 ' + r.ssid,
        });
        wx.showToast({ title: '连接成功', icon: 'success' });
        this.doProbe(true);
      })
      .catch((err) => {
        this.setData({
          autoBusy: false, autoOk: false,
          autoHint: err.message || String(err), autoCode: err.code || '',
        });
        wx.showToast({ title: '连接失败', icon: 'none' });
      });
  },

  /** 用当前已连热点回填（用户手动连过之后点这个即可记住 SSID/密码） */
  captureCurrent() {
    wifi.getCurSsid().then((ssid) => {
      if (!ssid) { wx.showToast({ title: '读不到当前 Wi-Fi', icon: 'none' }); return; }
      wifi.rememberSsid(ssid);
      this.setData({ manualSsid: ssid, autoSsid: ssid, statusText: '已记住热点 ' + ssid });
      wx.showToast({ title: '已记住 ' + ssid, icon: 'none' });
      this.doProbe(true);
    });
  },

  // ---------- 设备地址 ----------
  onHostInput(e) { this.setData({ host: e.detail.value.trim() }); },
  usePreset(e) { this.setData({ host: e.currentTarget.dataset.host }); },

  saveHost() {
    const host = this.data.host;
    if (!host) { wx.showToast({ title: '请输入设备地址', icon: 'none' }); return; }
    api.setHost(host);
    api.setDemo(false);
    this.setData({ demo: false });
    wx.showToast({ title: '地址已保存', icon: 'success' });
    this.doProbe(true);
  },

  onDemoChange(e) {
    const on = e.detail.value;
    api.setDemo(on);
    this.setData({ demo: on });
    this.doProbe(true);
  },

  testConnection() { this.doProbe(true); },

  doProbe(showToast) {
    this.setData({ testing: true });
    api.probe().then((res) => {
      const prof = res.status || {};
      this.setData({
        connected: res.ok,
        testing: false,
        statusText: res.ok
          ? (res.demo
            ? '正在使用内置演示数据'
            : (api.baseUrl() + (prof.profileName ? ' · ' + prof.profileName : '')))
          : ('连接失败：' + (res.error || '未知错误')),
      });
      if (showToast) {
        wx.showToast({ title: res.ok ? '连接成功' : '连接失败', icon: res.ok ? 'success' : 'none' });
      }
    });
  },
});

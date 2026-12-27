const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');

const ACTION_PATHS = {
  connect: '/api/s3xy/device/connect',
  disconnect: '/api/s3xy/device/disconnect',
  forget: '/api/s3xy/device/forget',
  handshake: '/api/s3xy/device/handshake',
};

Page({
  data: {
    connected: false,
    demo: false,
    fixedThemeClass: '',
    busy: '',
    scanning: false,
    scanError: '',
    s3: { count: 0, paired: 0, btEnabled: false, autoConnect: false, diagnostics: false },
    devices: [],
    scanResults: [],
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 2, hidden: false });
    }
    this.setData({ demo: api.isDemo() });
    this.applyTheme();
    this.refresh();
    this.stopTimer();
    this.timer = setInterval(() => this.refresh(true), 5000);
  },

  onHide() { this.stopTimer(); },
  onUnload() { this.stopTimer(); },
  stopTimer() { if (this.timer) { clearInterval(this.timer); this.timer = null; } },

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

  mapDevice(d) {
    return {
      id: d.id,
      name: d.name || ('按键 ' + d.id),
      address: d.address || '',
      connected: !!d.connected,
      paused: !!d.paused,
      autoConnect: !!d.autoConnect,
      state: d.state || '',
      rssi: d.rssi,
      err: d.error || '',
      single: d.singleLabel || '',
      double: d.doubleLabel || '',
      long: d.longLabel || '',
    };
  },

  refresh(silent) {
    api.probe().then((p) => {
      if (!p.ok) {
        if (!silent) this.setData({ connected: false });
        return;
      }
      Promise.all([
        api.jgetCached('/api/s3xy/stats', (s3) => this.applyStats(s3)).catch(() => ({})),
        api.jgetCached('/api/features/status', (f) => this.applyFeature(f)).catch(() => ({})),
      ]).then(([s3, f]) => {
        this.applyStats(s3 || {});
        this.applyFeature(f || {});
        this.setData({ connected: true });
      }).catch(() => this.setData({ connected: true }));
    }).catch(() => { if (!silent) this.setData({ connected: false }); });
  },

  applyFeature(f) {
    if (!f || f.s3xy === undefined) return;
    const s3 = Object.assign({}, this.data.s3, { btEnabled: !!f.s3xy });
    this.setData({ s3 });
  },

  applyStats(s3) {
    if (!s3 || typeof s3 !== 'object') return;
    const devices = Array.isArray(s3.devices) ? s3.devices.map((d) => this.mapDevice(d)) : [];
    const scanResults = Array.isArray(s3.scanResults) ? s3.scanResults.map((d) => ({
      address: d.address, name: d.name || d.address, rssi: d.rssi, registered: !!d.registered,
    })) : [];
    this.setData({
      s3: {
        count: s3.connectedCount || 0,
        paired: s3.pairedCount || 0,
        btEnabled: s3.bluetoothEnabled !== undefined ? !!s3.bluetoothEnabled : this.data.s3.btEnabled,
        autoConnect: !!s3.autoEnabled,
        diagnostics: !!s3.diagnosticsEnabled,
      },
      devices,
      scanResults,
      scanError: s3.scanError || '',
      scanning: !!s3.scanning,
    });
    if (this.data.demo) {
      this.setData({ devices: [
        { id: 1, name: '左按键', address: 'AA:BB:CC:DD:EE:01', connected: true, autoConnect: true, state: 'READY', rssi: -58, single: 'NOA 变道', double: '', long: '' },
        { id: 2, name: '右按键', address: 'AA:BB:CC:DD:EE:02', connected: true, autoConnect: true, state: 'READY', rssi: -64, single: 'NOA 变道', double: '', long: '' },
        { id: 3, name: '方向盘键', address: 'AA:BB:CC:DD:EE:03', connected: false, autoConnect: false, state: 'IDLE', rssi: -71, single: '', double: '', long: '' },
      ] });
    }
  },

  /** 蓝牙总开关（也决定 BLE 从机通道是否可用） */
  onFeatureSwitch(e) {
    const on = e.detail.value;
    const s3 = Object.assign({}, this.data.s3, { btEnabled: on });
    this.setData({ s3, busy: 'feature' });
    api.jpost('/api/features/s3xy?enabled=' + (on ? 1 : 0)).then(() => {
      wx.showToast({ title: on ? '蓝牙已开启' : '蓝牙已关闭', icon: 'none' });
      this.setData({ busy: '' });
      setTimeout(() => this.refresh(true), 1200);
    }).catch((err) => {
      this.setData({ busy: '', s3: Object.assign({}, this.data.s3, { btEnabled: !on }) });
      wx.showToast({ title: (err && err.message) || '下发失败', icon: 'none' });
    });
  },

  onAutoSwitch(e) {
    const on = e.detail.value;
    this.setData({ s3: Object.assign({}, this.data.s3, { autoConnect: on }) });
    api.jpost(on ? '/api/s3xy/auto-enable' : '/api/s3xy/auto-disable').then(() => {
      wx.showToast({ title: '已下发', icon: 'success' });
    }).catch(() => wx.showToast({ title: '下发失败', icon: 'none' }));
  },

  onDeviceAction(e) {
    const { id, action } = e.currentTarget.dataset;
    if (action === 'forget') {
      wx.showModal({
        title: '移除设备',
        content: '将移除该按键的保存记录和 BLE 配对信息，确定继续？',
        confirmColor: '#e5534b',
        success: (r) => { if (r.confirm) this.runDeviceAction(id, action); },
      });
      return;
    }
    this.runDeviceAction(id, action);
  },

  runDeviceAction(id, action) {
    const base = ACTION_PATHS[action];
    if (!base) return;
    this.setData({ busy: 'dev' + id });
    api.jpost(base + '?id=' + id).then(() => {
      wx.showToast({ title: '已下发', icon: 'success' });
      this.setData({ busy: '' });
      setTimeout(() => this.refresh(true), 800);
    }).catch((err) => {
      this.setData({ busy: '' });
      wx.showToast({ title: (err && err.message) || '操作失败', icon: 'none' });
    });
  },

  onDeviceAuto(e) {
    const id = e.currentTarget.dataset.id;
    const on = e.detail.value;
    api.jpost('/api/s3xy/device/auto?id=' + id + '&enabled=' + (on ? 1 : 0)).then(() => {
      const devices = this.data.devices.map((d) => (d.id === id ? Object.assign({}, d, { autoConnect: on }) : d));
      this.setData({ devices });
    }).catch(() => wx.showToast({ title: '下发失败', icon: 'none' }));
  },

  addButton() {
    if (!this.data.s3.btEnabled) {
      wx.showToast({ title: '请先打开蓝牙总开关', icon: 'none' });
      return;
    }
    wx.showModal({
      title: '添加 S3XY 按键',
      content: '让按键进入配对模式（按住直到指示灯闪烁），然后开始扫描。',
      confirmText: '开始扫描',
      confirmColor: '#1f7a4d',
      success: (r) => {
        if (!r.confirm) return;
        api.jpost('/api/s3xy/scan').then((resp) => {
          wx.showToast({ title: '扫描已启动', icon: 'none' });
          this.pollScan(0);
        }).catch((err) => wx.showToast({ title: (err && err.message) || '扫描失败', icon: 'none' }));
      },
    });
  },

  pollScan(n) {
    if (n > 10) return;
    setTimeout(() => {
      this.refresh(true);
      if (this.data.scanResults.length === 0 && !this.data.scanError) this.pollScan(n + 1);
      else wx.hideLoading && wx.hideLoading();
    }, 2500);
  },

  onPair(e) {
    const address = e.currentTarget.dataset.address;
    if (!address) return;
    wx.showLoading({ title: '配对中…', mask: true });
    api.jpost('/api/s3xy/pair?address=' + encodeURIComponent(address)).then((resp) => {
      wx.hideLoading();
      wx.showToast({ title: '已加入配对', icon: 'success' });
      setTimeout(() => this.refresh(true), 1500);
    }).catch((err) => {
      wx.hideLoading();
      wx.showToast({ title: (err && err.message) || '配对失败', icon: 'none' });
    });
  },

  openWireless() { wx.navigateTo({ url: '/pages/detail/detail?panel=wireless' }); },
});

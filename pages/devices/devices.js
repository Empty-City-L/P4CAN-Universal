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
    s3: { count: 0, paired: 0, btEnabled: false, autoConnect: false, max: 3 },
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
    this.timer = setInterval(() => this.refresh(true), 4000);
  },

  onHide() { this.stopTimer(); },
  onUnload() { this.stopTimer(); this.stopPollScan(); },
  stopTimer() { if (this.timer) { clearInterval(this.timer); this.timer = null; } },
  stopPollScan() {
    this._scanDead = true;
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null; }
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

  mapDevice(d, i) {
    return {
      id: d.id !== undefined ? d.id : (i + 1),
      name: d.name || ('按键 ' + (d.id !== undefined ? d.id : (i + 1))),
      address: d.address || '',
      connected: !!d.connected,
      paused: !!d.paused,
      autoConnect: !!d.autoConnect,
      state: d.state || '',
      rssi: d.rssi,
      err: d.error || '',
      single: d.singleLabel || d.single || '',
      double: d.doubleLabel || d.double || '',
      long: d.longLabel || d.long || '',
    };
  },

  /** 直接拉 s3xy/stats：请求成败本身就是连接判据，不再额外 probe（固件 WebServer 单线程） */
  refresh(silent) {
    return api.jgetCached('/api/s3xy/stats', (s3) => this.applyStats(s3))
      .then((s3) => { this.applyStats(s3 || {}); this.setData({ connected: true }); })
      .catch(() => { if (!silent) this.setData({ connected: false }); });
  },

  applyStats(s3) {
    if (!s3 || typeof s3 !== 'object') return;
    const devices = Array.isArray(s3.devices) ? s3.devices.map((d, i) => this.mapDevice(d, i)) : [];
    const scanResults = Array.isArray(s3.scanResults) ? s3.scanResults.map((d) => ({
      address: d.address, name: d.name || d.address, rssi: d.rssi, registered: !!d.registered,
    })) : [];
    this.setData({
      s3: {
        count: s3.connectedCount || 0,
        paired: s3.pairedCount || 0,
        btEnabled: s3.bluetoothEnabled !== undefined ? !!s3.bluetoothEnabled : this.data.s3.btEnabled,
        autoConnect: !!s3.autoEnabled,
        max: s3.maxDevices || 3,
      },
      devices,
      scanResults,
      scanError: s3.scanError || '',
      scanning: !!s3.scanning,
    });
  },

  onFeatureSwitch(e) {
    const on = e.detail.value;
    this.setData({ busy: 'feature', 's3.btEnabled': on });
    api.jpost('/api/features/s3xy?enabled=' + (on ? 1 : 0)).then(() => {
      wx.showToast({ title: on ? '蓝牙已开启' : '蓝牙已关闭', icon: 'none' });
      this.setData({ busy: '' });
      setTimeout(() => this.refresh(true), 1200);
    }).catch((err) => {
      this.setData({ busy: '', 's3.btEnabled': !on });
      wx.showToast({ title: err.message || '下发失败', icon: 'none' });
    });
  },

  onAutoSwitch(e) {
    const on = e.detail.value;
    this.setData({ 's3.autoConnect': on });
    api.jpost(on ? '/api/s3xy/auto-enable' : '/api/s3xy/auto-disable')
      .then(() => wx.showToast({ title: '已下发', icon: 'success' }))
      .catch((err) => {
        this.setData({ 's3.autoConnect': !on });
        wx.showToast({ title: err.message || '下发失败', icon: 'none' });
      });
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
      wx.showToast({ title: err.message || '操作失败', icon: 'none' });
    });
  },

  onDeviceAuto(e) {
    const id = e.currentTarget.dataset.id;
    const on = e.detail.value;
    api.jpost('/api/s3xy/device/auto?id=' + id + '&enabled=' + (on ? 1 : 0)).then(() => {
      const devices = this.data.devices.map((d) => (String(d.id) === String(id) ? Object.assign({}, d, { autoConnect: on }) : d));
      this.setData({ devices });
    }).catch((err) => {
      const devices = this.data.devices.map((d) => (String(d.id) === String(id) ? Object.assign({}, d, { autoConnect: !on }) : d));
      this.setData({ devices });
      wx.showToast({ title: err.message || '下发失败', icon: 'none' });
    });
  },

  renameDevice(e) {
    const { id, name } = e.currentTarget.dataset;
    wx.showModal({
      title: '重命名按键',
      editable: true,
      placeholderText: name || 'S3XY Button',
      success: (r) => {
        if (!r.confirm) return;
        const v = String(r.content || '').trim();
        if (!v) return;
        api.jpost('/api/s3xy/device/rename?id=' + id + '&name=' + encodeURIComponent(v))
          .then(() => { wx.showToast({ title: '已重命名', icon: 'success' }); setTimeout(() => this.refresh(true), 600); })
          .catch((err) => wx.showToast({ title: err.message || '失败', icon: 'none' }));
      },
    });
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
      success: (r) => {
        if (!r.confirm) return;
        api.jpost('/api/s3xy/scan')
          .then(() => { wx.showToast({ title: '扫描已启动', icon: 'none' }); this.pollScan(0); })
          .catch((err) => wx.showToast({ title: err.message || '扫描失败', icon: 'none' }));
      },
    });
  },

  pollScan(n) {
    if (n > 10 || this._scanDead) return;
    this._scanTimer = setTimeout(() => {
      if (this._scanDead) return;
      this.refresh(true);
      if (this.data.scanResults.length === 0 && !this.data.scanError) this.pollScan(n + 1);
    }, 2500);
  },

  onPair(e) {
    const address = e.currentTarget.dataset.address;
    if (!address) return;
    wx.showLoading({ title: '配对中…', mask: true });
    api.jpost('/api/s3xy/pair?address=' + encodeURIComponent(address))
      .then(() => {
        wx.hideLoading();
        wx.showToast({ title: '已加入配对', icon: 'success' });
        setTimeout(() => this.refresh(true), 1500);
      })
      .catch((err) => {
        wx.hideLoading();
        wx.showToast({ title: err.message || '配对失败', icon: 'none' });
      });
  },

  rescan() {
    api.jpost('/api/s3xy/scan')
      .then(() => { wx.showToast({ title: '扫描已启动', icon: 'none' }); this.pollScan(0); })
      .catch((err) => wx.showToast({ title: err.message || '扫描失败', icon: 'none' }));
  },

  clearLog() {
    api.jpost('/api/s3xy/clear')
      .then(() => wx.showToast({ title: '日志已清空', icon: 'none' }))
      .catch((err) => wx.showToast({ title: err.message || '失败', icon: 'none' }));
  },

  resetAll() {
    wx.showModal({
      title: '重置全部蓝牙数据',
      content: '清除所有已配对按键、动作映射与 BLE 绑定，设备会重启。确定继续？',
      confirmColor: '#e5534b',
      success: (r) => {
        if (!r.confirm) return;
        api.jpost('/api/s3xy/reset-all')
          .then(() => wx.showToast({ title: '已发送', icon: 'none' }))
          .catch((err) => wx.showToast({ title: err.message || '失败', icon: 'none' }));
      },
    });
  },

  openWireless() { wx.navigateTo({ url: '/pages/detail/detail?panel=wireless' }); },
});

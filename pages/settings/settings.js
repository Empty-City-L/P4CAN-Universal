const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');
const { SETTINGS_GROUPS } = require('../../utils/panels.js');

Page({
  data: {
    connected: false,
    demo: false,
    fixedThemeClass: '',
    profileName: '车辆档案',
    topologyName: '',
    fwVersion: '—',
    setupMode: false,
    itemCount: 0,
    groups: SETTINGS_GROUPS,

    // 设置页内联开关（与网页 Settings 页同款：S3XY / LAB / ISA / DMS / 车门取消）
    features: { s3xy: false, lab: false, doorCancel: false, banned: false, tlsscRestore: false },
    isa: { enabled: false, supported: false, active: false },
    dms: { enabled: false, supported: false, active: false },
    busy: '',
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 1, hidden: false });
    }
    const count = SETTINGS_GROUPS.reduce((s, g) => s + g.items.length, 0);
    this.setData({ demo: api.isDemo(), itemCount: count });
    this.applyTheme();
    this.refresh();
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

  /** 五个并发读请求，请求成败即连接判据（不再额外 probe） */
  refresh() {
    return Promise.all([
        api.jget('/api/profile/status').catch(() => ({})),
        api.jget('/api/system/stats').catch(() => ({})),
        api.jget('/api/features/status').catch(() => ({})),
        api.jget('/api/isa-suppression/config').catch(() => ({})),
        api.jget('/api/driver-monitoring/config').catch(() => ({})),
    ]).then(([profile, sys, feat, isa, dms]) => {
      // 拿不到固件版本说明设备离线（五个请求都失败时都是 {}）
      if (!sys || !sys.fwVersion) { this.setData({ connected: false }); return; }
      this.setData({
        connected: true,
          profileName: profile.profileName || '车辆档案',
          topologyName: profile.topologyName || '',
          setupMode: !!profile.setupMode,
          fwVersion: sys.fwVersion || '—',
          features: {
            s3xy: !!feat.s3xy,
            lab: !!feat.lab,
            doorCancel: !!feat.doorCancel,
            banned: !!feat.banned,
            tlsscRestore: !!feat.tlsscRestore,
            nagSupported: !!feat.nagSupported,
          },
        isa: { enabled: !!isa.enabled, supported: !!isa.supported, active: !!isa.active },
        dms: { enabled: !!dms.enabled, supported: !!dms.supported, active: !!dms.active },
      });
    }).catch(() => { this.setData({ connected: false }); });
  },

  openPanel(e) {
    const panel = e.currentTarget.dataset.panel;
    wx.navigateTo({ url: '/pages/detail/detail?panel=' + panel });
  },

  openOta() { wx.navigateTo({ url: '/pages/ota/ota' }); },

  // ---------- 内联开关 ----------
  postFeature(path, name) {
    this.setData({ busy: name });
    return api.jpost(path)
      .then((feat) => {
        this.setData({
          busy: '',
          features: Object.assign({}, this.data.features, {
            s3xy: !!feat.s3xy, lab: !!feat.lab, doorCancel: !!feat.doorCancel,
            banned: !!feat.banned, tlsscRestore: !!feat.tlsscRestore,
          }),
        });
        wx.showToast({ title: '已下发', icon: 'success' });
      })
      .catch((err) => {
        this.setData({ busy: '' });
        wx.showToast({ title: err.message || '下发失败', icon: 'none' });
        this.refresh();
      });
  },

  onS3xy(e) {
    const on = e.detail.value;
    this.setData({ 'features.s3xy': on });
    this.postFeature('/api/features/s3xy?enabled=' + (on ? 1 : 0), 's3xy');
  },

  onLab(e) {
    const on = e.detail.value;
    this.setData({ 'features.lab': on });
    this.postFeature('/api/features/lab?enabled=' + (on ? 1 : 0), 'lab');
  },

  onDoorCancel(e) {
    const on = e.detail.value;
    this.setData({ 'features.doorCancel': on });
    this.postFeature('/api/features/door-cancel?enabled=' + (on ? 1 : 0), 'door');
  },

  onBanned(e) {
    const on = e.detail.value;
    if (on) {
      wx.showModal({
        title: '启用 Banned Car',
        content: '该选项只用于已被封禁的车辆。启用后主屏会出现恢复入口。确定启用？',
        confirmText: '确定启用',
        confirmColor: '#e5534b',
        success: (r) => {
          if (!r.confirm) { this.setData({ 'features.banned': false }); return; }
          this.setData({ 'features.banned': true });
          this.postFeature('/api/features/banned?enabled=1', 'banned');
        },
      });
      return;
    }
    this.setData({ 'features.banned': false });
    this.postFeature('/api/features/banned?enabled=0', 'banned');
  },

  onTlsscRestore(e) {
    const on = e.detail.value;
    if (on) {
      wx.showModal({
        title: 'TLSSC Restore',
        content: '该覆盖可能导致车辆功能被封禁，仅用于已被封禁车辆。确定启用？',
        confirmText: '我了解',
        confirmColor: '#e5534b',
        success: (r) => {
          if (!r.confirm) { this.setData({ 'features.tlsscRestore': false }); return; }
          this.setData({ 'features.tlsscRestore': true });
          this.postFeature('/api/features/tlssc-restore?enabled=1', 'restore');
        },
      });
      return;
    }
    this.setData({ 'features.tlsscRestore': false });
    this.postFeature('/api/features/tlssc-restore?enabled=0', 'restore');
  },

  onIsa(e) {
    const on = e.detail.value;
    this.setData({ 'isa.enabled': on });
    api.jpost('/api/isa-suppression/config?enabled=' + (on ? 1 : 0))
      .then((d) => {
        this.setData({ isa: { enabled: !!d.enabled, supported: !!d.supported, active: !!d.active } });
        wx.showToast({ title: '已下发', icon: 'success' });
      })
      .catch((err) => {
        this.setData({ 'isa.enabled': !on });
        wx.showToast({ title: err.message || '下发失败', icon: 'none' });
      });
  },

  onDms(e) {
    const on = e.detail.value;
    this.setData({ 'dms.enabled': on });
    api.jpost('/api/driver-monitoring/config?enabled=' + (on ? 1 : 0))
      .then((d) => {
        this.setData({ dms: { enabled: !!d.enabled, supported: !!d.supported, active: !!d.active } });
        wx.showToast({ title: '已下发', icon: 'success' });
      })
      .catch((err) => {
        this.setData({ 'dms.enabled': !on });
        wx.showToast({ title: err.message || '下发失败', icon: 'none' });
      });
  },

  // ---------- 系统操作 ----------
  reboot() {
    wx.showModal({
      title: '重启设备',
      content: '重启 P4-CAN？重启期间 Wi-Fi 会断开约 10 秒。',
      success: (r) => {
        if (!r.confirm) return;
        api.jpost('/api/system/reboot')
          .then(() => wx.showToast({ title: '已发送重启', icon: 'none' }))
          .catch((err) => wx.showToast({ title: err.message || '失败', icon: 'none' }));
      },
    });
  },

  resetSettings() {
    wx.showModal({
      title: '重置功能设置',
      content: '重置全部功能设置，保留车辆档案、Wi-Fi 与 S3XY 蓝牙数据。设备会重启。',
      confirmColor: '#e5534b',
      success: (r) => {
        if (!r.confirm) return;
        api.jpost('/api/system/reset-settings')
          .then(() => wx.showToast({ title: '已发送', icon: 'none' }))
          .catch((err) => wx.showToast({ title: err.message || '失败', icon: 'none' }));
      },
    });
  },

  resetNvsKeepBle() {
    wx.showModal({
      title: '重置 NVS · 保留 S3XY',
      content: '清除车辆档案、Wi-Fi 与设置，保留 S3XY/BLE 数据。设备会重启并回到建档模式。',
      confirmColor: '#e5534b',
      success: (r) => {
        if (!r.confirm) return;
        api.jpost('/api/system/reset-nvs-keep-ble')
          .then(() => wx.showToast({ title: '已发送', icon: 'none' }))
          .catch((err) => wx.showToast({ title: err.message || '失败', icon: 'none' }));
      },
    });
  },

  factoryReset() {
    wx.showModal({
      title: '恢复出厂设置',
      content: '擦除全部 NVS（含 Wi-Fi 凭据与已配对按键），设备会重启并回到建档模式。此操作不可撤销。',
      confirmText: '全部擦除',
      confirmColor: '#e5534b',
      success: (r) => {
        if (!r.confirm) return;
        api.jpost('/api/system/factory-reset')
          .then(() => wx.showToast({ title: '已发送', icon: 'none' }))
          .catch((err) => wx.showToast({ title: err.message || '失败', icon: 'none' }));
      },
    });
  },

  openWebUi() {
    const url = api.baseUrl();
    wx.setClipboardData({
      data: url,
      success: () => wx.showModal({
        title: '网页版地址已复制',
        content: url + '\n\n用手机浏览器打开可获得完整功能（OTA 升级、CSV 下载、CSV 采集等）。',
        showCancel: false,
      }),
    });
  },
});

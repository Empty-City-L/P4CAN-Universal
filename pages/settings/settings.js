const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');
const { SETTINGS_GROUPS } = require('../../utils/panels.js');

Page({
  data: {
    connected: false,
    demo: false,
    fixedThemeClass: '',
    profileName: '车辆档案',
    fwVersion: '—',
    itemCount: 0,
    groups: SETTINGS_GROUPS,
    licenseText: '读取中…',
    licenseWarn: false,
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 1, hidden: false });
    }
    const count = SETTINGS_GROUPS.reduce((s, g) => s + g.items.length, 0);
    this.setData({ demo: api.isDemo(), itemCount: count });
    this.applyTheme();
    api.probe().then((p) => {
      if (!p.ok) {
        this.setData({ connected: false, licenseText: '未连接设备' });
        return;
      }
      Promise.all([
        api.jget('/api/profile/status').catch(() => ({})),
        api.jget('/api/system/stats').catch(() => ({})),
        api.jget('/api/license/status').catch(() => null),
      ]).then(([profile, sys, lic]) => {
        let licenseText = '读取中…';
        let licenseWarn = false;
        if (lic && lic.required !== false) {
          if (lic.activated) {
            licenseText = '已激活 · 控制功能可用';
          } else {
            licenseText = '未激活 · 点击输入激活码';
            licenseWarn = true;
          }
        } else if (lic) {
          licenseText = '无需激活';
        } else {
          licenseText = '当前固件不支持设备激活';
        }
        this.setData({
          connected: true,
          profileName: profile.profileName || '车辆档案',
          fwVersion: sys.fwVersion || '—',
          licenseText,
          licenseWarn,
        });
      });
    });
  },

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

  openPanel(e) {
    const panel = e.currentTarget.dataset.panel;
    wx.navigateTo({ url: '/pages/detail/detail?panel=' + panel });
  },

  openLicense() {
    wx.navigateTo({ url: '/pages/license/license' });
  },
});
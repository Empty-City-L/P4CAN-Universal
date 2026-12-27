const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');
const license = require('../../utils/license.js');

Page({
  data: {
    connected: false,
    demo: false,
    fixedThemeClass: '',
    loading: true,
    busy: false,
    activated: false,
    required: true,
    deviceCode: '—',
    code: '',
    error: '',
    okMsg: '',
  },

  onShow() {
    this.setData({ demo: api.isDemo() });
    this.applyTheme();
    this.refresh();
  },

  applyTheme() {
    const tid = theme.get();
    this.setData({ fixedThemeClass: tid === 'auto' ? '' : 'theme-' + tid });
    theme.applyNav(tid, 'standby');
  },

  onThemeChange() { this.applyTheme(); },

  refresh() {
    this.setData({ loading: true, error: '' });
    license.status().then((st) => {
      this.setData({
        loading: false,
        connected: true,
        activated: !!st.activated,
        required: st.required !== false,
        deviceCode: st.deviceCode || '—',
      });
    }).catch((e) => {
      this.setData({
        loading: false,
        connected: false,
        error: (e && (e.message || e.errMsg)) || '无法读取设备激活状态',
      });
    });
  },

  onInput(e) {
    this.setData({ code: e.detail.value, error: '', okMsg: '' });
  },

  onBlurNormalize() {
    this.setData({ code: license.normalize(this.data.code) });
  },

  onScan() {
    wx.scanCode({
      success: (res) => this.setData({
        code: license.normalize(res.result || ''), error: '', okMsg: '',
      }),
      fail: () => {},
    });
  },

  onPaste() {
    wx.getClipboardData({
      success: (res) => this.setData({
        code: license.normalize(res.data), error: '', okMsg: '',
      }),
    });
  },

  onCopyDevice() {
    if (!this.data.deviceCode || this.data.deviceCode === '—') return;
    wx.setClipboardData({
      data: this.data.deviceCode.replace(/-/g, ''),
      success: () => wx.showToast({ title: '设备码已复制', icon: 'success' }),
    });
  },

  onActivate() {
    const code = license.normalize(this.data.code);
    if (code.length < 100) {
      this.setData({ error: '激活码长度不足，请粘贴或扫描完整激活码' });
      return;
    }
    this.setData({ busy: true, error: '', okMsg: '' });
    license.activate(code).then((st) => {
      this.setData({
        busy: false,
        activated: !!st.activated,
        required: st.required !== false,
        deviceCode: st.deviceCode || this.data.deviceCode,
        okMsg: '激活成功，设备控制已解锁',
      });
      wx.showToast({ title: '激活成功', icon: 'success' });
    }).catch((e) => {
      this.setData({ busy: false, error: this.errText(e) });
    });
  },

  onDeactivate() {
    wx.showModal({
      title: '取消激活',
      content: '取消后设备会回到只读状态，确定继续？',
      confirmColor: '#e5534b',
      success: (r) => {
        if (!r.confirm) return;
        this.setData({ busy: true, error: '', okMsg: '' });
        license.deactivate().then((st) => {
          this.setData({ busy: false, activated: !!st.activated, okMsg: '已取消激活' });
        }).catch((e) => this.setData({ busy: false, error: this.errText(e) }));
      },
    });
  },

  errText(e) {
    const msg = String((e && (e.message || e.errMsg)) || e || '');
    if (/license-required/i.test(msg)) return '设备尚未激活，请先输入激活码';
    if (/invalid-format/i.test(msg)) return '激活码格式不正确，请粘贴完整内容';
    if (/wrong-device/i.test(msg)) return '激活码与当前设备不匹配';
    if (/bad-signature/i.test(msg)) return '激活码签名校验失败';
    if (/unsupported-version/i.test(msg)) return '激活码版本不受支持';
    if (/missing-code/i.test(msg)) return '请输入激活码';
    return msg || '激活失败';
  },
});
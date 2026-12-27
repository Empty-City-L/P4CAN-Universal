const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');

Page({
  data: {
    fixedThemeClass: '',
    connected: false,
    fwVersion: '—',
    status: { inProgress: false, stage: 'idle', attempt: 0, receivedBytes: 0, totalBytes: 0, error: '' },
    chosenName: '',
    chosenSize: '',
    uploading: false,
    progress: 0,
    message: '',
    failed: false,
  },

  onLoad() {
    this.applyTheme();
    this._dead = false;
    this._interval = 2000;
    this.refreshStatus();
    this.schedulePoll();
  },

  onUnload() {
    this._dead = true;
    if (this.poll) { clearTimeout(this.poll); this.poll = null; }
  },

  /** 自适应间隔：正常 2 s，请求失败退避到 8 s（刷写重启期间不要轰炸设备） */
  schedulePoll() {
    if (this._dead) return;
    this.poll = setTimeout(() => {
      if (this._dead) return;
      this.refreshStatus();
      this.schedulePoll();
    }, this._interval);
  },

  applyTheme() {
    const tid = theme.get();
    this.setData({ fixedThemeClass: tid === 'auto' ? '' : 'theme-' + tid });
    theme.applyNav(tid, 'standby');
  },

  onThemeChange() {
    this.applyTheme();
    wx.showToast({ title: '风格已切换', icon: 'success' });
  },

  goBack() { wx.navigateBack(); },

  refreshStatus() {
    if (this._dead) return;
    // 一次只发一个请求：先状态，成功了再补固件版本（固件 WebServer 单线程）
    api.jget('/api/ota/status').then((s) => {
      if (this._dead) return;
      this._interval = 2000;
      if (s && typeof s === 'object') this.setData({ connected: true, status: s });
      return api.jget('/api/system/stats');
    }).then((sys) => {
      if (this._dead || !sys) return;
      if (sys.fwVersion) this.setData({ fwVersion: sys.fwVersion });
    }).catch(() => {
      if (this._dead) return;
      this._interval = 8000;
      this.setData({ connected: false });
    });
  },

  chooseFile() {
    if (this.data.uploading) return;
    wx.chooseMessageFile({
      count: 1,
      type: 'file',
      success: (res) => {
        const f = (res.tempFiles || [])[0];
        if (!f) return;
        const name = f.name || 'firmware.bin';
        if (!/\.bin$/i.test(name)) {
          wx.showToast({ title: '请选择 .bin 固件文件', icon: 'none' });
          return;
        }
        this._tempPath = f.path || f.tempFilePath;
        this.setData({
          chosenName: name,
          chosenSize: (f.size ? (f.size / 1024).toFixed(0) + ' KB' : ''),
          message: '',
          failed: false,
        });
      },
      fail: () => {},
    });
  },

  upload() {
    if (this.data.uploading) return;
    wx.showModal({
      title: '上传并刷写固件',
      content: '刷写期间 CAN 通信会停止，成功后设备自动重启。断线请重连热点。确定继续？',
      confirmColor: '#e5534b',
      success: (r) => { if (r.confirm) this.doUpload(); },
    });
  },

  doUpload() {
    this.setData({ uploading: true, progress: 0, message: '准备上传…', failed: false });
    const task = wx.uploadFile({
      url: api.baseUrl() + '/update',
      filePath: this._tempPath,
      name: 'update',       // 固件 /update 走 HTTPUpload，字段名 update
      timeout: 180000,
      success: (res) => {
        if (this._dead) return;
        let d = null;
        try { d = JSON.parse(res.data); } catch (e) {}
        if (res.statusCode === 200 && d && d.ok === true) {
          this.setData({ uploading: false, progress: 100, message: '刷写成功 · 设备重启中，请稍候重连热点' });
          wx.showToast({ title: '刷写成功', icon: 'success' });
        } else {
          const detail = d && d.error ? (' · ' + d.error + (d.stage ? ' · stage ' + d.stage : '')) : '';
          this.setData({
            uploading: false,
            failed: true,
            message: '刷写失败' + detail + '。若 OTA 已开始，CAN 会保持停止，请先重启设备。',
          });
        }
        this.refreshStatus();
      },
      fail: (err) => {
        if (this._dead) return;
        this.setData({
          uploading: false,
          failed: true,
          message: '上传中断：' + ((err && err.errMsg) || '未知错误') + '（大文件建议用网页版上传）',
        });
        this.refreshStatus();
      },
    });
    if (task && task.onProgressUpdate) {
      task.onProgressUpdate((p) => {
        if (this._dead) return;
        this.setData({ progress: p.progress || 0, message: '上传中 ' + (p.progress || 0) + '%' });
      });
    }
  },
});

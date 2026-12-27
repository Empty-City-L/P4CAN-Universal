const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');
const wifi = require('../../utils/wifi.js');
const { QUICK } = require('../../utils/panels.js');

Page({
  data: {
    connected: false,
    loading: true,
    demo: false,
    themeClass: '',
    fixedThemeClass: (function () { try { const t = theme.get(); return t === 'auto' ? '' : 'theme-' + t; } catch (e) { return ''; } })(),
    ap: { theme: 'standby', word: 'Standby', label: 'Autopilot off', sub: '等待驾驶辅助激活' },
    metrics: { torque: '—', s3xy: '—', blinker: '—', nag: '—' },
    quick: QUICK.map((q) => Object.assign({}, q, { on: false })),
    r79: { state: 'WAITING', reason: '等待 AP 激活', active: false, txOk: 0, txFail: 0, lastAge: '—' },
    cans: [
      { name: 'CAN 1', role: 'BODY', status: '—', live: false, desc: '等待数据' },
      { name: 'CAN 2', role: 'CHASSIS', status: '—', live: false, desc: '等待数据' },
      { name: 'CAN 3', role: 'PARTY', status: '—', live: false, desc: '等待数据' },
    ],
    wifiHint: '',
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 0, hidden: false });
    }
    this.setData({ demo: api.isDemo() });
    this.applyTheme();

    // 开关位置本地化：进页面立即用本地保存的状态渲染
    const savedQuick = this.loadQuickLocal();
    if (savedQuick && this.data.quick && this.data.quick.length) {
      this.setData({
        quick: this.data.quick.map((q) => Object.assign({}, q, { on: !!savedQuick[q.key] })),
      });
    }
    const st = (getApp() && getApp().globalData && getApp().globalData.wifiState) || null;
    if (st && !st.ok && st.error) this.setData({ wifiHint: st.error });

    this.refresh();
    this.stopTimer();
    // Wi-Fi 链路快：fast 轮 1s 轻量，全量 5s（开关位 / CAN / S3XY）
    this.fullCount = 0;
    this.timer = setInterval(() => {
      this.refresh(true);
      this.fullCount += 1;
      if (this.fullCount % 5 === 0) this.refreshFull();
    }, 1000);
  },

  onHide() { this.stopTimer(); },
  onUnload() { this.stopTimer(); },
  stopTimer() { if (this.timer) { clearInterval(this.timer); this.timer = null; } },

  onPullDownRefresh() {
    this.refreshFull().then(() => wx.stopPullDownRefresh());
  },

  applyTheme() {
    const tid = theme.get();
    const apTheme = this.data.ap ? this.data.ap.theme : 'standby';
    this.setData({
      fixedThemeClass: tid === 'auto' ? '' : 'theme-' + tid,
      // 固定主题下清空 AP 主题 class，否则两个 theme 类会同时挂上
      themeClass: tid === 'auto' ? (this.data.themeClass || '') : '',
    });
    theme.applyNav(tid, apTheme);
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

  goConnect() { wx.switchTab({ url: '/pages/connect/connect' }); },
  goPanel(e) { wx.navigateTo({ url: '/pages/detail/detail?panel=' + e.currentTarget.dataset.panel }); },

  // ---------- 数据 ----------
  /** 轻量轮：/api/snapshot?groups=home-fast（固件专为首页高频轮询设计的迷你快照） */
  /**
   * 轻量轮：只拉 /api/snapshot?groups=home-fast（固件为首页高频轮询设计的迷你快照）。
   * 不再额外 probe —— 固件 WebServer 是单线程，1s 轮询下多打一个请求会挤掉别的面板。
   * 本次请求成功与否本身就是连接判据。
   */
  refresh(silent) {
    if (!silent) this.setData({ loading: true });
    return api.jgetCached('/api/snapshot?groups=home-fast', (snap) => {
      if (snap && snap.fast) this.applyFast(snap.fast);
    }).then(() => {
      this.setData({ connected: true, loading: false, wifiHint: '' });
      if (!this._fullPulled) { this._fullPulled = true; this.refreshFull(); }
    }).catch(() => this.setData({ connected: false, loading: false }));
  },

  /** 全量轮：/api/snapshot（默认 home 组：nag,blink,summon,s3xy,cantraffic,r79,lab3f8） */
  refreshFull() {
    return api.jgetCached('/api/snapshot', (snap) => {
      if (!snap) return;
      // 写操作后 1.5 s 内的快照可能早于写入结果，丢弃避免开关位置回弹
      const wroteAt = this._lastWriteAt || 0;
      if (wroteAt && Date.now() - wroteAt < 1500) return;
      this.applyData(snap);
    }).catch(() => {});
  },

  /** home-fast 分组：{ nag, blink, summon, cantraffic, r79 } */
  applyFast(hf) {
    const blink = hf.blink || {};
    const nag = hf.nag || {};
    const r79 = hf.r79 || {};
    const cur = this.data.metrics || {};

    const blinkerText = blink.displayState === 2 ? '右' : (blink.displayState === 4 ? '左' : '—');
    const torque = (nag.torque !== undefined && nag.torque !== null)
      ? Number(nag.torque).toFixed(2) : (cur.torque || '—');

    const base = (this.data.quick && this.data.quick.length)
      ? this.data.quick
      : QUICK.map((q) => Object.assign({}, q, { on: false }));
    const quick = base.map((q) => {
      let on = q.on;
      if (q.key === 'blink' && blink.enabled !== undefined) on = !!blink.enabled;
      else if (q.key === 'nag' && nag.nagEnabled !== undefined) on = !!nag.nagEnabled;
      return Object.assign({}, q, { on });
    });

    let patch = {
      connected: true,
      metrics: Object.assign({}, cur, { torque, blinker: blinkerText }),
      quick,
    };

    // DAS 状态驱动主题
    if (blink.dasStateValid && blink.dasState !== undefined) {
      const ap = api.apPresentation(blink.dasState);
      const apPrev = this.data.ap;
      if (!apPrev || apPrev.theme !== ap.theme) {
        patch.ap = ap;
        if (theme.get() === 'auto') {
          patch.themeClass = ap.theme === 'standby' ? '' : 'ap-' + ap.theme;
          theme.applyNav('auto', ap.theme);
        }
      }
      patch.apPresentationTheme = ap.theme;
    }
    if (hf.cantraffic) patch.cans = this.buildCans(hf.cantraffic);
    if (r79 && r79.txState) {
      patch.r79 = Object.assign({}, this.data.r79, {
        state: r79.txEnabled ? 'ACTIVE' : String(r79.txState || 'WAITING'),
        reason: r79.txReason || r79.apGateReason || this.data.r79.reason,
        active: !!r79.txEnabled,
        txOk: api.fmtNum(r79.txOk),
        txFail: r79.txFail || 0,
        lastAge: r79.lastTxValid ? (r79.lastTxAgeMs + ' ms') : '—',
      });
    }
    this.setData(patch);
    this.saveQuickLocal(quick);
  },

  /** 全量 snapshot：{ nag, blink, summon, s3xy, cantraffic, r79, lab3f8, ... } */
  applyData(snap) {
    const nag = snap.nag || {};
    const blink = snap.blink || {};
    const summon = snap.summon || {};
    const s3 = snap.s3xy || {};
    const r79 = snap.r79 || {};
    const lab3f8 = snap.lab3f8 || {};

    const ds = (blink.dasStateValid !== undefined)
      ? (blink.dasStateValid ? blink.dasState : undefined)
      : undefined;
    const ap = (ds !== undefined) ? api.apPresentation(ds) : (this.data.ap || api.apPresentation(0));

    const curMap = {};
    (this.data.quick || []).forEach((q) => { curMap[q.key] = !!q.on; });
    const quick = QUICK.map((q) => {
      let on = curMap[q.key] || false;
      if (q.key === 'nag' && nag.enabled !== undefined) on = !!nag.enabled;
      else if (q.key === 'blink' && blink.enabled !== undefined) on = !!blink.enabled;
      else if (q.key === 'tlssc' && summon.tlssc !== undefined) on = !!summon.tlssc;
      else if (q.key === 'alc' && lab3f8.alcMode !== undefined) on = Number(lab3f8.alcMode) === 2;
      return Object.assign({}, q, { on });
    });

    const blinkerText = blink.displayState !== undefined
      ? (blink.displayState === 2 ? '右' : (blink.displayState === 4 ? '左' : '—'))
      : ((this.data.metrics || {}).blinker || '—');
    const torque = nag.torque !== undefined ? Number(nag.torque).toFixed(2) : '—';

    this.setData({
      connected: true,
      loading: false,
      demo: api.isDemo(),
      themeClass: theme.get() === 'auto' ? (ap.theme === 'standby' ? '' : 'ap-' + ap.theme) : '',
      ap,
      metrics: {
        torque,
        s3xy: s3.bluetoothEnabled === false ? 'BT OFF' : ((s3.connectedCount || 0) + '/' + (s3.pairedCount || 0)),
        blinker: blinkerText,
        nag: nag.enabled ? (Number(nag.mode) === 7 ? 'MODE H' : 'MODE ' + (nag.mode || 'A')) : 'OFF',
      },
      quick,
      r79: {
        state: r79.txEnabled ? 'ACTIVE' : String(r79.txState || 'WAITING'),
        reason: r79.txReason || r79.apGateReason || '等待 AP 激活',
        active: !!r79.txEnabled,
        txOk: api.fmtNum(r79.txOk),
        txFail: r79.txFail || 0,
        lastAge: r79.lastTxValid ? (r79.lastTxAgeMs + ' ms') : '—',
      },
      cans: this.buildCans(snap.cantraffic || {}),
    });
    if (theme.get() === 'auto') theme.applyNav('auto', ap.theme);
    this.saveQuickLocal(quick);
  },

  /**
   * 三路总线状态：固件 /api/snapshot 的 cantraffic 组只给 A/B 两路流量时间戳；
   * CAN3（PARTY）没有独立流量字段，用 profile/status 的角色名兜底。
   */
  buildCans(src) {
    const roles = this.data.cans.map((c) => c.role);
    const mk = (n, seen, online, age) => {
      const name = 'CAN ' + n;
      const role = roles[n - 1] || '—';
      if (!seen) return { name, role, live: false, status: 'OFF', desc: '未就绪' };
      return {
        name,
        role,
        live: !!online,
        status: online ? 'LIVE' : 'IDLE',
        desc: online ? ('RX · ' + (age !== undefined ? age + ' ms' : '—')) : '无流量',
      };
    };
    return [
      mk(1, src.nativeATrafficSeen, src.nativeATrafficOnline, src.nativeATrafficAgeMs),
      mk(2, src.twaiTrafficSeen, src.twaiTrafficOnline, src.twaiTrafficAgeMs),
      { name: 'CAN 3', role: roles[2] || 'PARTY', live: false, status: '—', desc: '仅网页端可见' },
    ];
  },

  /** 开关位置本地存取（UI 状态不等网络回读，回读只做校正） */
  saveQuickLocal(quickArr) {
    try {
      const map = {};
      (quickArr || []).forEach((q) => { map[q.key] = !!q.on; });
      wx.setStorageSync('ui:quicks', map);
    } catch (e) {}
  },
  loadQuickLocal() {
    try { return wx.getStorageSync('ui:quicks') || null; } catch (e) { return null; }
  },

  // ---------- 快捷开关 ----------
  onQuickTap(e) {
    const key = e.currentTarget.dataset.key;
    const item = this.data.quick.find((q) => q.key === key);
    if (!item) return;
    const next = !item.on;

    const quick = this.data.quick.map((q) => (q.key === key ? Object.assign({}, q, { on: next }) : q));
    this.setData({ quick });
    this.saveQuickLocal(quick);

    const path = endpointFor(key, next);
    if (!path) return;
    this._lastWriteAt = Date.now();
    api.jpost(path).then((resp) => {
      wx.showToast({ title: next ? '已开启' : '已关闭', icon: 'success' });
      // 写后回读：固件写接口的响应就是设备真值 JSON
      if (resp && typeof resp === 'object') {
        const q2 = (this.data.quick || []).map((q) => {
          let on = q.on;
          if (q.key === 'nag' && resp.enabled !== undefined) on = !!resp.enabled;
          else if (q.key === 'blink' && resp.enabled !== undefined) on = !!resp.enabled;
          else if (q.key === 'tlssc' && resp.tlssc !== undefined) on = !!resp.tlssc;
          else if (q.key === 'alc' && resp.alcMode !== undefined) on = Number(resp.alcMode) === 2;
          return Object.assign({}, q, { on });
        });
        this.setData({ quick: q2 });
        this.saveQuickLocal(q2);
      }
    }).catch((err) => {
      const rollback = this.data.quick.map((q) => (q.key === key ? Object.assign({}, q, { on: !next }) : q));
      this.setData({ quick: rollback });
      this.saveQuickLocal(rollback);
      wx.showToast({ title: err.message || '下发失败', icon: 'none' });
    });
  },
});

function endpointFor(key, on) {
  const map = {
    nag: on ? '/api/nag/update?enabled=1' : '/api/nag/update?enabled=0',
    blink: on ? '/api/blinkA/enable' : '/api/blinkA/disable',
    tlssc: on ? '/api/summon/tlssc-enable' : '/api/summon/tlssc-disable',
    alc: '/api/ulc/update?alcOff=' + (on ? 1 : 0),
  };
  return map[key];
}

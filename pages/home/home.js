const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');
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
    r79: { state: 'WAITING', reason: '等待 AP 激活', active: false, txOk: 0, txFail: 0 },
    cans: [
      { name: 'CAN 1', role: '—', status: '—', live: false, desc: '等待数据' },
      { name: 'CAN 2', role: '—', status: '—', live: false, desc: '等待数据' },
      { name: 'CAN 3', role: '—', status: '—', live: false, desc: '等待数据' },
    ],
  },

  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 0, hidden: false });
    }
    this.setData({ demo: api.isDemo() });
    this.applyTheme();
    // 开关位置本地化：进页面立即用本地保存的状态渲染（不依赖蓝牙回读）
    const savedQuick = this.loadQuickLocal();
    if (savedQuick && this.data.quick && this.data.quick.length) {
      this.setData({
        quick: this.data.quick.map((q) => Object.assign({}, q, { on: !!savedQuick[q.key] })),
      });
    }
    this.refresh();
    // 蓝牙通道吞吐有限（20B/10ms 分片）：fast 轮 15s 轻量实时，full 轮每 4 轮（60s）拉一次全量
    if (api.getMode() === 'ble') {
      this.fullCount = 0;
      this.timer = setInterval(() => {
        this.refresh(true);
        this.fullCount += 1;
        if (this.fullCount % 4 === 0) this.refreshFull();
      }, 15000);
      return;
    }
    this.timer = setInterval(() => this.refresh(true), 1000);
  },

  // 应用当前 UI 主题（容器配色 + 导航栏）
  applyTheme() {
    const tid = theme.get();
    const apTheme = this.data.ap ? this.data.ap.theme : 'standby';
    if (tid === 'auto') {
      this.setData({ fixedThemeClass: '' });
    } else {
      this.setData({ fixedThemeClass: 'theme-' + tid });
    }
    theme.applyNav(tid, apTheme);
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

  onHide() { if (this.timer) clearInterval(this.timer); },
  onUnload() { if (this.timer) clearInterval(this.timer); },

  onPullDownRefresh() { this.refreshFull().then(() => wx.stopPullDownRefresh()); },

  goConnect() { wx.switchTab({ url: '/pages/connect/connect' }); },

  refresh(silent) {
    if (!silent) this.setData({ loading: true });
    return api.probe().then((p) => {
      if (!p.ok) { this.setData({ connected: false, loading: false }); return; }
      const isBle = api.getMode() === 'ble';
      if (isBle) {
        // 本地化秒开 + 双轮拉取：
        //  fast 轮（15s）：固件 home-fast 迷你快照 ~1.2KB，扭矩/转向灯/DAS 实时值
        //  full 轮（进页面 + 每 4 轮）：snapshot 全量 6.5KB，刷新开关位/r79/s3xy
        return api.jgetCached('/api/home-fast', (hf) => {
          if (hf) this.applyFast(hf);
        }).then(() => {
          this.setData({ connected: true, loading: false });
          if (!this._fullPulled) { this._fullPulled = true; this.refreshFull(); }
        }).catch(() => this.setData({ connected: false, loading: false }));
      }
      const reqs = [api.jget('/api/profile/status'), api.jget('/api/nag/stats'),
                    api.jget('/api/features/status'), api.jget('/api/r79/stats'),
                    api.jget('/api/s3xy/stats'), api.jget('/api/blinkA/stats')];
      return Promise.all(reqs.map((r) => r.catch(() => ({})))).then((all) => {
        const [profile, nag, features, r79, s3, blink] = all;
        this.applyData(profile, nag, features, r79, s3, blink);
      });
    }).catch(() => this.setData({ connected: false, loading: false }));
  },

  /** 开关位置本地存取（UI 状态不过蓝牙，蓝牙只做低频校正） */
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

  /** 全量轮：刷新开关位/r79/s3xy/主题（蓝牙下 60 秒一次，进页面即拉） */
  refreshFull() {
    const token = this._roundToken || 0;
    return api.jgetCached('/api/snapshot', (snap) => {
      if (!snap) return;
      if (token !== (this._roundToken || 0)) return;  // 期间发生过写入 → 过期作废
      this.applyData(
        snap.profile || {}, snap.nag || {}, snap.features || {},
        snap.r79 || {}, snap.s3xy || {}, snap.blinkA || {}
      );
      // TLSSC 开关的真实状态在 summon/stats（features/status 没有该字段）
      const summon = snap.summon || {};
      if (summon.tlssc !== undefined) {
        const quick = (this.data.quick || []).map((q) => (
          q.key === 'tlssc' ? Object.assign({}, q, { on: !!summon.tlssc }) : q
        ));
        this.setData({ quick });
        this.saveQuickLocal(quick);
      }
    }).catch(() => {});
  },

  /** 轻量实时轮：home-fast 分组结构（nag/blink/summon/cantraffic/r79），只更新高频项 */
  applyFast(hf) {
    const blink = hf.blink || {};
    const nag = hf.nag || {};
    const r79 = hf.r79 || {};
    const blinkerText = blink.displayState === 2 ? '右' : (blink.displayState === 4 ? '左' : '—');
    const cur = this.data.metrics || {};
    const torque = nag.torque !== undefined && nag.torque !== null
      ? Number(nag.torque).toFixed(1) : (cur.torque || '—');
    // fast 轮也能校正转向灯开关位与 r79 发送统计（均来自同一响应）
    const base = (this.data.quick && this.data.quick.length)
      ? this.data.quick
      : QUICK.map((q) => Object.assign({}, q, { on: false }));
    const summon = hf.summon || {};
    const s3xy = hf.s3xy || {};
    const r79h = hf.r79 || {};
    const quick = base.map((q) => {
      let on = q.on;
      if (q.key === 'blink' && blink.enabled !== undefined) on = !!blink.enabled;
      else if (q.key === 'nag' && nag.nagEnabled !== undefined) on = !!nag.nagEnabled;
      else if (q.key === 'tlssc' && summon.tlssc !== undefined) on = !!summon.tlssc;
      return Object.assign({}, q, { on });
    });
    // AP 主题跟随 DAS 状态（auto 模式下首页不再永远是 standby 深色）
    if (blink.dasStateValid && blink.dasState !== undefined) {
      const ap = api.apPresentation(blink.dasState);
      const themeClass = ap.theme === 'standby' ? '' : 'ap-' + ap.theme;
      const apPrev = this.data.ap;
      if (!apPrev || apPrev.theme !== ap.theme) {
        this.setData({ ap, themeClass, apPresentationTheme: ap.theme });
        if (theme.get() === 'auto') theme.applyNav('auto', ap.theme);
      }
    }
    if (hf.cantraffic) this.applyCans(hf.cantraffic);
    this.setData({
      connected: true,
      metrics: Object.assign({}, cur, { torque, blinker: blinkerText },
        s3xy.bluetoothEnabled !== undefined
          ? { s3xy: s3xy.bluetoothEnabled === false ? 'BT OFF' : (s3xy.connectedCount || 0) + '/' + (s3xy.pairedCount || 0) }
          : {}),
      quick,
      r79: Object.assign({}, this.data.r79, {
        txOk: r79h.txOk !== undefined ? r79h.txOk : (this.data.r79 || {}).txOk,
        txFail: r79h.txFail !== undefined ? r79h.txFail : (this.data.r79 || {}).txFail,
      }),
    });
    this.saveQuickLocal(this.data.quick);
  },

  /** CAN 三路真实状态（固件键 can1..can3：Name/State/Ready/TrafficOnline/TrafficAgeMs/RxCount） */
  applyCans(src) {
    if (!src || typeof src !== 'object' || src.can1Name === undefined) return;
    const label = { 0: 'OFF', 1: 'INIT', 2: 'RUNNING', 3: 'BUS-OFF' };
    const cans = [1, 2, 3].map((n) => {
      const name = 'CAN ' + n;
      const role = src['can' + n + 'Name'] || '—';
      const ready = !!src['can' + n + 'Ready'];
      const online = !!src['can' + n + 'TrafficOnline'];
      const age = src['can' + n + 'TrafficAgeMs'];
      const rx = src['can' + n + 'RxCount'];
      const state = src['can' + n + 'State'];
      return {
        name,
        role,
        live: online,
        status: online ? 'LIVE' : (ready ? (label[state] || 'IDLE') : 'OFF'),
        desc: online
          ? ('RX ' + (rx || 0) + ' · ' + (age !== undefined ? age + ' ms' : '—'))
          : (ready ? '无流量' : '未就绪'),
      };
    });
    this.setData({ cans });
  },

  /** 把 6 组原始数据渲染成页面状态（蓝牙缓存秒开与 Wi-Fi 轮询共用） */
  applyData(profile, nag, features, r79, s3, blink) {
    {
        const ds = (blink.dasStateValid !== undefined)
          ? (blink.dasStateValid ? blink.dasState : undefined)
          : (profile.ds !== undefined ? profile.ds : profile.apState);
        const ap = (ds !== undefined) ? api.apPresentation(ds) : (this.data.ap || api.apPresentation(0));
        const themeClass = ap.theme === 'standby' ? '' : 'ap-' + ap.theme;

        // 合并保留：数据源里不存在该字段（如 tlssc/alc 不在 features/status）时
        // 保留当前/本地值，绝不被强制写成 off —— 否则开关会"自己灭掉"。
        const curMap = {};
        (this.data.quick || []).forEach((q) => { curMap[q.key] = !!q.on; });
        const quick = QUICK.map((q) => {
          let on = curMap[q.key] || false;
          if (q.key === 'nag' && nag.enabled !== undefined) on = !!nag.enabled;
          else if (q.key === 'blink' && blink.enabled !== undefined) on = !!blink.enabled;
          else if (q.key === 'tlssc' && features.tlssc !== undefined) on = !!features.tlssc;
          else if (q.key === 'alc') {
            if (blink.alcOff !== undefined) on = !!blink.alcOff;
            else if (features.alcEnabled !== undefined) on = !!features.alcEnabled;
          }
          return Object.assign({}, q, { on });
        });

        const blinkerText = blink.displayState !== undefined
          ? (blink.displayState === 2 ? '右' : (blink.displayState === 4 ? '左' : '—'))
          : ((this.data.metrics || {}).blinker || '—');
        const torque = nag.tsl9Mode ? 'HO ' + (nag.handsOn || 0) : (nag.torque !== undefined ? Number(nag.torque).toFixed(1) : '—');

        this.applyCans(profile || {});
        this.setData({
          connected: true,
          loading: false,
          demo: api.isDemo(),
          themeClass,
          ap,
          metrics: {
            torque,
            s3xy: s3.bluetoothEnabled === false ? 'BT OFF' : (s3.connectedCount || 0) + '/' + (s3.pairedCount || 0),
            blinker: blinkerText,
            nag: nag.enabled ? (nag.mode === 7 ? 'MODE H' : 'MODE ' + (nag.mode || 'A')) : 'OFF',
          },
          quick,
          r79: {
            state: r79.active ? 'ACTIVE' : ((features.euUnlock || features.euUnlockSupported) ? 'ARMED' : 'WAITING'),
            reason: r79.active ? 'R79 注入进行中' : (features.euUnlock ? 'EU Unlock 已就绪' : '等待 AP 激活'),
            active: !!r79.active,
            txOk: api.fmtNum(r79.txOk),
            txFail: r79.txFail || 0,
          },
        });
        // auto 主题下导航栏跟随 AP 状态变色；固定主题保持主题色
        if (theme.get() === 'auto') {
          theme.applyNav('auto', ap.theme);
        }
        // 设备校正后的开关位置写回本地（下次秒开即设备真实状态）
        this.saveQuickLocal(this.data.quick);
    }
  },

  bgFor(theme) {
    return theme === 'noa' ? '#11201a' : (theme === 'autosteer' ? '#121a2c' : '#1d1d21');
  },

  onQuickTap(e) {
    const key = e.currentTarget.dataset.key;
    const item = this.data.quick.find((q) => q.key === key);
    if (!item) return;
    const next = !item.on;

    // 乐观更新 + 本地持久化（回页面/重开小程序都保持）
    const quick = this.data.quick.map((q) => (q.key === key ? Object.assign({}, q, { on: next }) : q));
    this.setData({ quick });
    this.saveQuickLocal(quick);

    if (!endpointFor(key, next)) {
      wx.showToast({ title: (next ? '已开启' : '已关闭') + '（演示）', icon: 'none' });
      return;
    }
    this._roundToken = (this._roundToken || 0) + 1;  // 使进行中的旧快照作废
    api.jpost(endpointFor(key, next)).then((resp) => {
      wx.showToast({ title: next ? '已开启' : '已关闭', icon: 'success' });
      // 写后回读：固件写接口的响应就是设备真值 JSON，直接校正开关
      const m = /^\d{3} (\{[\s\S]*\})$/.exec(String(resp || ''));
      if (m) {
        try {
          const j = JSON.parse(m[1]);
          const quick = (this.data.quick || []).map((q) => {
            let on = q.on;
            if (q.key === 'nag' && j.enabled !== undefined) on = !!j.enabled;
            else if (q.key === 'blink' && j.enabled !== undefined) on = !!j.enabled;
            else if (q.key === 'tlssc' && j.tlssc !== undefined) on = !!j.tlssc;
            else if (q.key === 'alc' && j.alcOff !== undefined) on = !!j.alcOff;
            return Object.assign({}, q, { on });
          });
          this.setData({ quick });
          this.saveQuickLocal(quick);
        } catch (e) { /* 响应非 JSON 时保留乐观值 */ }
      }
    }).catch((err) => {
      const rollback = this.data.quick.map((q) => (q.key === key ? Object.assign({}, q, { on: !next }) : q));
      this.setData({ quick: rollback });
      const needWifi = err && err.code === 'BLE_UNSUPPORTED';
      wx.showToast({ title: needWifi ? '该功能需 Wi-Fi 连接设备' : '下发失败', icon: 'none' });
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
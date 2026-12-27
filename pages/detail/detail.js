const api = require('../../utils/api.js');
const ble = require('../../utils/ble.js');
const theme = require('../../utils/theme.js');
const { PANELS } = require('../../utils/panels.js');

Page({
  data: {
    panel: '',
    config: {},
    renderGroups: [],
    links: [],
    currentMode: -1,
    raw: {},
    fixedThemeClass: '',
    textValues: {},
    holdKey: '',
  },

  onLoad(query) {
    const panel = query.panel || 'nag';
    const config = PANELS[panel] || PANELS.nag;
    if (config.modes) {
      config.modes = config.modes.map((m) => Object.assign({}, m, {
        badge: m.name.replace('Mode ', '').trim() || m.name,
      }));
    }
    wx.setNavigationBarTitle({ title: config.title });
    const tid = theme.get();
    this.setData({ panel, config, fixedThemeClass: tid === 'auto' ? '' : 'theme-' + tid, links: config.links || [] });
    theme.applyNav(tid, 'standby');
    this._raws = { stats: {}, config: {} };
    this.textValues = {};
    this.load();
    this.startKeepalive();
  },

  onHide() { this.stopKeepalive(); this.releaseHold(); },
  onUnload() { this.stopKeepalive(); this.releaseHold(); },

  onThemeChange() {
    const tid = theme.get();
    this.setData({ fixedThemeClass: tid === 'auto' ? '' : 'theme-' + tid });
    wx.showToast({ title: '风格已切换', icon: 'success' });
  },

  goBack() { wx.navigateBack(); },

  onLinkTap(e) {
    const panel = e.currentTarget.dataset.panel;
    if (panel) wx.navigateTo({ url: '/pages/detail/detail?panel=' + panel });
  },

  /** BLE 停留保活：45s 空闲会被固件踢下线 */
  startKeepalive() {
    this.stopKeepalive();
    if (api.getMode() !== 'ble') return;
    this.keepalive = setInterval(() => { try { ble.ping().catch(() => {}); } catch (e) {} }, 20000);
  },
  stopKeepalive() {
    if (this.keepalive) { clearInterval(this.keepalive); this.keepalive = null; }
  },

  // ---------- 读取：stats + config 双源合并 ----------
  merged() {
    return Object.assign({}, this._raws.config || {}, this._raws.stats || {});
  },

  load() {
    const cfg = this.data.config;
    const jobs = [];
    if (cfg.stats) jobs.push({ path: cfg.stats, kind: 'stats' });
    if (cfg.config && cfg.config !== cfg.stats) jobs.push({ path: cfg.config, kind: 'config' });
    if (!jobs.length) { this.render({}); return; }
    // 串行拉取：原子锁虽已保证 BLE 链路不串页，串行还能让两个数据源互不阻塞
    (async () => {
      for (const { path, kind } of jobs) {
        try {
          await api.jgetCached(path, (data) => {
            this._raws[kind] = data || {};
            this.render(this.merged());
          });
        } catch (e) { /* 单源失败不阻塞另一源 */ }
      }
    })();
  },

  /** 写后回读：固件写接口的响应即设备最新状态（对象或 "200 {...}" 文本） */
  applyStatsResponse(resp) {
    let data = resp;
    if (typeof resp === 'string') {
      const m = /^\d{3} (\{[\s\S]*\})$/.exec(resp.trim());
      if (!m) return false;
      try { data = JSON.parse(m[1]); } catch (e) { return false; }
    }
    if (!data || typeof data !== 'object') return false;
    this._raws.stats = Object.assign({}, this._raws.stats, data);
    this.render(this.merged());
    return true;
  },

  postAndSync(path, params) {
    return api.jpost(path, params).then((resp) => {
      this.applyStatsResponse(resp);
      // 响应可能只含部分字段（如 h-profile 返回的键与 config 不同），后台再拉一次
      this.load();
      return resp;
    });
  },

  // ---------- 渲染 ----------
  render(raw) {
    const cfg = this.data.config;
    this.raw = raw || {};
    const groups = (cfg.groups || []).map((g, gi) => ({
      idx: gi,
      title: g.title,
      collapsed: !!g.collapsed,
      items: (g.items || []).map((f) => this.mapField(f, this.raw)),
    }));
    // 文本框初值
    const textValues = Object.assign({}, this.textValues || {});
    groups.forEach((g) => g.items.forEach((f) => {
      if (f.type === 'text' && textValues[f.key] === undefined) {
        const v = this.raw[f.source || f.key];
        textValues[f.key] = v === undefined || v === null ? '' : String(v);
      }
    }));
    this.textValues = textValues;
    this.setData({ renderGroups: groups, raw: this.raw, textValues });
    if (cfg.modes) {
      let m = raw.mode;
      if (m === undefined) m = raw.nagMode;
      this.setData({ currentMode: Number(m) });
    }
  },

  mapField(f, raw) {
    const out = Object.assign({}, f);
    const key = f.key;
    let val;

    if (key.charAt(0) === '_') {
      val = this.derivedValue(key, raw, f);
    } else {
      const src = f.source || key;
      if (raw[src] !== undefined) val = raw[src];
      else if (raw.config && raw.config[src] !== undefined) val = raw.config[src];
      else val = undefined;
    }

    if (f.type === 'select' && f.options) {
      const labels = f.options.map((o) => o.t);
      let idx = f.options.findIndex((o) => String(o.v) === String(val));
      if (idx < 0) idx = 0;
      out.optionLabels = labels;
      out.optionIndex = idx;
      out.optionText = labels[idx];
    }

    if (f.type === 'number') {
      val = val === undefined || val === null ? (f.min !== undefined ? f.min : 0) : Number(val);
    }
    if (f.type === 'text') {
      val = this.textValues && this.textValues[key] !== undefined ? this.textValues[key] : (val === undefined || val === null ? '' : String(val));
      out.password = !!f.password;
      out.placeholder = f.placeholder || '';
    }
    if (f.type === 'readonly') {
      if (f.fmt === 'dash') {
        if (val === undefined || val === null || Number(val) >= 999999) val = '—';
        else val = val + (f.unit || '');
      } else if (f.fmt === 'sec1') {
        val = (val === undefined || val === null || Number(val) >= 999999) ? '—' : (Number(val) / 1000).toFixed(1) + ' s';
      } else if (f.fmt === 'ms') {
        val = (val === undefined || val === null) ? '—' : val + ' ms';
      } else if (f.fmt === 'pct') {
        val = (val === undefined || val === null) ? '—' : val + '%';
      } else if (f.fmt === 'kb') {
        val = (val === undefined || val === null) ? '—' : (Number(val) / 1024).toFixed(0) + ' KB';
      } else if (f.fmt === 'uptime') {
        if (val === undefined || val === null) { val = '—'; }
        else {
          const sec = Number(val);
          const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
          val = h ? (h + 'h ' + m + 'm') : (m ? (m + 'm ' + (sec % 60) + 's') : (sec + 's'));
        }
      } else if (val === undefined) {
        val = '—';
      }
      if (f.map !== undefined && f.map[String(val)] !== undefined) val = f.map[String(val)];
    }
    if (f.type === 'switch') {
      // 无 action 且无 update 的开关仅展示（例如只读状态被误配置成 switch）
      val = !!val;
    }

    out.value = val;
    return out;
  },

  /** CAN GPIO 引脚行格式化：{tx,rx} 数组的第 i 路 → "TX20 / RX21" */
  fmtGpioRow(arr, i) {
    if (!arr || !arr[i]) return '—';
    const row = arr[i];
    if (row.tx === undefined || row.rx === undefined) return '—';
    return 'TX' + row.tx + ' / RX' + row.rx;
  },

  derivedValue(key, raw, cfg) {
    switch (key) {
      case '_gpioValid': return !!raw.valid;
      case '_gpioReboot': return !!raw.rebootRequired;
      case '_gpioStopped': return !!raw.canStopped;
      case '_gpio1': return this.fmtGpioRow(raw.active, 0);
      case '_gpio2': return this.fmtGpioRow(raw.active, 1);
      case '_gpio3': return this.fmtGpioRow(raw.active, 2);
      case '_gpioDef1': return this.fmtGpioRow(raw.defaults, 0);
      case '_gpioDef2': return this.fmtGpioRow(raw.defaults, 1);
      case '_gpioDef3': return this.fmtGpioRow(raw.defaults, 2);
      case '_gpioHint': return '引脚修改需在网页端（192.168.4.1）操作，改动后需重启生效';
      case '_mode': {
        const m = raw.mode !== undefined ? raw.mode : raw.sessionMode;
        if (m !== undefined) return m;
        // 固件 pedalmap/stats 不回 mode，用会话目标名反推
        const n = String(raw.targetName || '').toLowerCase();
        if (n.indexOf('chill') >= 0) return 'chill';
        if (n.indexOf('sport') >= 0) return 'sport';
        if (n.indexOf('performance') >= 0) return 'performance';
        return 'stock';
      }
      case '_protocol': return raw.protocol || 'AUTO';
      case '_fsdField': return !!(Number(raw.values || 0) & 2);
      case '_exec': return raw.executionEnabled !== undefined ? !!raw.executionEnabled : !!(raw.config && raw.config.enabled);
      case '_btMaster': return raw.s3xy !== undefined ? !!raw.s3xy : !!(this.raw && this.raw.bluetoothEnabled);
      case '_btAuto': return !!(this.raw && (this.raw.autoEnabled || this.raw.autoConnect));
      default: return undefined;
    }
  },

  findField(key) {
    for (const g of this.data.config.groups) {
      const f = g.items.find((x) => x.key === key);
      if (f) return f;
    }
    return null;
  },

  // ---------- 写入 ----------
  postUpdate(params) {
    const cfg = this.data.config;
    if (!cfg.update) return Promise.resolve('');
    let path = cfg.update;
    const qs = Object.keys(params).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k])).join('&');
    if (path.indexOf('?') >= 0) path += '&' + qs;
    else path += '?' + qs;
    return this.postAndSync(path);
  },

  onToggleGroup(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const g = this.data.renderGroups[idx];
    if (!g) return;
    this.setData({ ['renderGroups[' + idx + '].collapsed']: !g.collapsed });
  },

  onTextInput(e) {
    const key = e.currentTarget.dataset.key;
    const val = e.detail.value;
    this.textValues = Object.assign({}, this.textValues, { [key]: val });
    this.setData({ textValues: this.textValues });
  },

  onSwitch(e) {
    const key = e.currentTarget.dataset.key;
    const on = e.detail.value;
    const field = this.findField(key);
    if (!field) return;

    // action 端点（enable/disable 或 带参数的 POST）
    if (field.action) {
      const act = field.action;
      const path = on ? act.on : act.off;
      this.postAndSync(path || act.path).then(() => {
        wx.showToast({ title: '已下发', icon: 'success' });
        this.load();
      }).catch((err) => {
        wx.showToast({ title: this.errText(err), icon: 'none' });
        this.render(this.merged());
      });
      return;
    }

    const { key: realKey, value: realVal } = this.deriveWrite(key, on, field);
    const path = field.update || this.data.config.update;
    const param = field.param || realKey;
    const p = (path && path.indexOf('?') >= 0)
      ? this.postAndSync(path + encodeURIComponent(realVal))
      : this.postUpdate({ [param]: realVal });
    p.then(() => {
      wx.showToast({ title: '已下发', icon: 'success' });
      this.load();
    }).catch((err) => {
      wx.showToast({ title: this.errText(err), icon: 'none' });
      this.render(this.merged());
    });
  },

  deriveWrite(key, on, field) {
    const v = on ? 1 : 0;
    if (key === '_fsdField') {
      const cur = Number(this.raw.values || 0);
      return { key: 'values', value: on ? (cur | 2) : (cur & ~2) };
    }
    if (key === '_exec') return { key: 'enabled', value: v };
    return { key: key.charAt(0) === '_' ? key.slice(1) : key, value: v };
  },

  onSelect(e) {
    const key = e.currentTarget.dataset.key;
    const idx = Number(e.detail.value);
    const field = this.findField(key);
    if (!field || !field.options) return;
    const chosen = field.options[idx];
    const cfg = this.data.config;
    const realKey = key.charAt(0) === '_' ? key.slice(1) : key;

    if (key === '_fsdField') {
      const cur = Number(this.raw.values || 0);
      const values = chosen.v ? (cur | 2) : (cur & ~2);
      this.postUpdate({ values }).then(() => this.reloadField(key, chosen.v)).catch(() => {});
      return;
    }

    const update = field.update || cfg.update;
    if (!update) { this.reloadField(key, chosen.v); return; }

    let p;
    if (update.indexOf('?') >= 0) {
      p = this.postAndSync(update + encodeURIComponent(chosen.v));
    } else {
      p = this.postAndSync(update, { [field.param || realKey]: chosen.v });
    }
    p.then(() => {
      wx.showToast({ title: '已下发', icon: 'success' });
      this.reloadField(key, chosen.v);
      this.load();
    }).catch((err) => {
      wx.showToast({ title: this.errText(err), icon: 'none' });
      this.load();
    });
  },

  onNumStep(e) {
    const { key, delta } = e.currentTarget.dataset;
    const field = this.findField(key);
    if (!field) return;
    const step = Number(field.step) || 1;
    const cur = Number(field.value) || 0;
    let next = cur + Number(delta) * step;
    next = Math.round(next * 1000) / 1000;
    this.setValueAndPost(key, next);
  },

  onNumInput(e) {
    const key = e.currentTarget.dataset.key;
    const field = this.findField(key);
    let val = Number(e.detail.value);
    if (isNaN(val)) return;
    if (field && field.min !== undefined) val = Math.max(field.min, val);
    if (field && field.max !== undefined) val = Math.min(field.max, val);
    this.setValueAndPost(key, val);
  },

  setValueAndPost(key, val) {
    const realKey = key.charAt(0) === '_' ? key.slice(1) : key;
    const groups = this.data.renderGroups.map((g) => ({
      title: g.title,
      collapsed: g.collapsed,
      items: g.items.map((f) => (f.key === key ? Object.assign({}, f, { value: val }) : f)),
    }));
    this.setData({ renderGroups: groups });

    const field = this.findField(key);
    const update = (field && field.update) || this.data.config.update;
    if (!update) { this.postUpdate({ [realKey]: val }).catch(() => {}); return; }
    let p;
    if (update.indexOf('?') >= 0) {
      p = this.postAndSync(update + encodeURIComponent(val));
    } else {
      p = this.postAndSync(update, { [field.param || realKey]: val });
    }
    p.catch((err) => wx.showToast({ title: this.errText(err), icon: 'none' }));
  },

  reloadField(key, val) {
    const groups = this.data.renderGroups.map((g) => {
      const items = g.items.map((f) => {
        if (f.key !== key) return f;
        const out = Object.assign({}, f, { value: val });
        if (f.type === 'select' && f.options) {
          const idx = f.options.findIndex((o) => String(o.v) === String(val));
          if (idx >= 0) { out.optionIndex = idx; out.optionText = f.options[idx].t; }
        }
        return out;
      });
      return { title: g.title, collapsed: g.collapsed, items };
    });
    this.setData({ renderGroups: groups });
  },

  onModeTap(e) {
    const v = Number(e.currentTarget.dataset.v);
    const cfg = this.data.config;
    if (!cfg.modeUpdate) return;
    this.setData({ currentMode: v });
    this.postAndSync(cfg.modeUpdate + '?' + (cfg.modeKey || 'm') + '=' + v).then(() => {
      wx.showToast({ title: '模式已切换', icon: 'success' });
      this.load();
    }).catch((err) => wx.showToast({ title: this.errText(err), icon: 'none' }));
  },

  /** 动作按钮（支持 action.params，@key 从文本输入 / 当前数据取值） */
  onAction(e) {
    const key = e.currentTarget.dataset.key;
    const field = this.findField(key);
    if (!field || !field.action) return;
    const act = field.action;
    const path = typeof act === 'string' ? act : act.path;
    if (!path) return;
    wx.showModal({
      title: '确认操作',
      content: '确定执行「' + field.label + '」？',
      confirmColor: '#1f7a4d',
      success: (r) => {
        if (!r.confirm) return;
        const params = {};
        if (act.params) {
          Object.keys(act.params).forEach((k) => {
            const v = act.params[k];
            if (typeof v === 'string' && v.charAt(0) === '@') {
              const src = v.slice(1);
              params[k] = (this.textValues && this.textValues[src] !== undefined)
                ? this.textValues[src]
                : (this.raw[src] !== undefined ? this.raw[src] : '');
            } else {
              params[k] = v;
            }
          });
        }
        const p = Object.keys(params).length ? api.jpost(path, params) : api.jpost(path);
        p.then((resp) => {
          this.applyStatsResponse(resp);
          wx.showToast({ title: '已执行', icon: 'success' });
          this.load();
        }).catch((err) => wx.showToast({ title: this.errText(err), icon: 'none' }));
      },
    });
  },

  // ---------- 按住遥控（Smart Summon 死开关） ----------
  // 按住期间每 250ms 续发一次 hold；固件的 700ms 窗口一旦过期就自动下发
  // ABORT，所以松手、断连、切后台都会让车停下。
  onHoldStart(e) {
    const key = e.currentTarget.dataset.key;
    const field = this.findField(key);
    if (!field || !field.dir) return;
    this.releaseHold(true);
    this._holdKey = key;
    this.setData({ holdKey: key });
    const post = () => {
      if (!this._holdKey) return;
      api.jpost('/api/park/summon?action=hold&dir=' + encodeURIComponent(field.dir))
        .then((resp) => { this.applyStatsResponse(resp); })
        .catch((err) => {
          wx.showToast({ title: this.errText(err), icon: 'none' });
          this.releaseHold();
        });
    };
    post();
    this._holdTimer = setInterval(post, 250);
    if (wx.vibrateShort) { try { wx.vibrateShort({ type: 'light' }); } catch (e) {} }
  },

  onHoldEnd() {
    this.releaseHold();
  },

  /** quiet=true 时只清本地状态，不发 release（重按换方向用） */
  releaseHold(quiet) {
    const had = !!this._holdKey;
    if (this._holdTimer) { clearInterval(this._holdTimer); this._holdTimer = null; }
    this._holdKey = null;
    if (this.data.holdKey) this.setData({ holdKey: '' });
    if (!had || quiet) return;
    api.jpost('/api/park/summon?action=release')
      .then((resp) => { this.applyStatsResponse(resp); })
      .catch(() => {});
  },

  errText(err) {
    const m = (err && (err.message || err.errMsg)) || '';
    if (/BLE_UNSUPPORTED|unsupported/i.test(String(err && err.code) + m)) return '该功能需 Wi-Fi 连接';
    return m ? ('失败：' + m).slice(0, 28) : '下发失败';
  },
});
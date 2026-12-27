const api = require('../../utils/api.js');
const theme = require('../../utils/theme.js');
const { PANELS } = require('../../utils/panels.js');

/** 按 a.b.c 取嵌套字段（smartshift 的 config/engine/templates 用得到） */
function pickPath(obj, path) {
  if (!obj) return undefined;
  let cur = obj;
  for (let i = 0; i < path.length; i++) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[path[i]];
  }
  return cur;
}

Page({
  data: {
    panel: '',
    config: {},
    renderGroups: [],
    links: [],
    actions: [],
    currentMode: -1,
    currentModeValid: false,
    fixedThemeClass: '',
    textValues: {},
    loading: true,
    lastError: '',
  },

  onLoad(query) {
    const panel = query.panel || 'nag';
    const config = PANELS[panel] || PANELS.nag;
    wx.setNavigationBarTitle({ title: config.title });
    const tid = theme.get();
    this.setData({
      panel,
      config,
      fixedThemeClass: tid === 'auto' ? '' : 'theme-' + tid,
      links: config.links || [],
      actions: config.actions || [],
    });
    theme.applyNav(tid, 'standby');
    this._raws = { stats: {}, config: {}, extra: {}, writeResp: {} };
    this._overrides = {};
    this.textValues = {};
    this.load();
    this.startPoll();
  },

  onHide() { this.stopPoll(); },
  onUnload() { this.stopPoll(); },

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

  // ---------- 轮询 ----------
  startPoll() {
    this.stopPoll();
    this.poll = setInterval(() => this.load(true), 2500);
  },
  stopPoll() {
    if (this.poll) { clearInterval(this.poll); this.poll = null; }
  },

  // ---------- 读取 ----------
  merged() {
    // 优先级：config < stats < extra(多源合并) < 写回响应
    // extra 由 loadExtras 生成，已包含 stats 的全部字段，所以它最后覆盖；
    // writeResp 记录写接口回读到的真值，优先级最高。
    return Object.assign({}, this._raws.config || {}, this._raws.stats || {},
      this._raws.extra || {}, this._raws.writeResp || {});
  },

  load(silent) {
    // 互斥：固件 WebServer 单线程，上一轮没跑完就不要再叠一轮
    if (this._loading) return Promise.resolve();
    this._loading = true;
    const cfg = this.data.config;
    const jobs = [];
    if (cfg.stats) jobs.push({ path: cfg.stats, kind: 'stats' });
    if (cfg.config && cfg.config !== cfg.stats) jobs.push({ path: cfg.config, kind: 'config' });
    if (!jobs.length) { this._loading = false; this.setData({ loading: false }); this.render({}); return; }
    if (!silent) this.setData({ loading: true });

    const chain = jobs.reduce((p, job) => p.then(() => api.jgetDedup(job.path)
      .then((data) => { this._raws[job.kind] = data || {}; })
      .catch(() => { /* 单源失败不阻塞另一源 */ })), Promise.resolve());

    return chain
      .then(() => this.loadExtras(cfg.extraSources || []))
      .then(() => {
        this._loading = false;
        this.setData({ loading: false, lastError: '' });
        this.render(this.merged());
      })
      .catch((e) => {
        this._loading = false;
        this.setData({ loading: false, lastError: (e && e.message) || '' });
      });
  },

  /**
   * 额外只读源。
   * 合并策略：以 stats 为底，按顺序覆盖（后面的源优先）；
   * uplink 子对象单独挂在 merged.uplink 下，供 path: ['uplink','x'] 取用。
   */
  loadExtras(paths) {
    const cfg = this.data.config;
    if (!paths || !paths.length) { this._raws.extra = {}; return Promise.resolve(); }
    const extra = {};
    const chain = paths.reduce((p, path) => p.then(() => api.jgetDedup(path)
      .then((d) => { extra[path] = d || {}; })
      .catch(() => {})), Promise.resolve());
    return chain.then(() => {
      const merged = Object.assign({}, this._raws.stats || {});
      if (extra['/api/wifi/uplink'] && extra['/api/wifi/uplink'].uplink) {
        merged.uplink = Object.assign({}, extra['/api/wifi/uplink'].uplink);
        merged.uplink.enabled = !!merged.uplink.enabled;
      }
      Object.keys(extra).forEach((path) => {
        if (path === '/api/wifi/uplink') return;
        const src = extra[path];
        Object.keys(src).forEach((k) => {
          if (src[k] !== undefined && k !== 'uplink') merged[k] = src[k];
        });
      });
      if (extra['/api/s3xy/stats']) {
        const s3 = extra['/api/s3xy/stats'];
        merged.pairedCount = s3.pairedCount;
        merged.connectedCount = s3.connectedCount;
        merged.autoEnabled = !!s3.autoEnabled;
      }
      this._raws.extra = merged;
      // model_ 前缀：extraSources 面板读到的是合并后的对象（detail.render 用 merged()）
      this._mergedExtras = merged;
    });
  },

  // ---------- 渲染 ----------
  render(raw) {
    this.pruneOverrides();
    const cfg = this.data.config;
    this.raw = raw || {};
    const groups = (cfg.groups || []).map((g, gi) => ({
      idx: gi,
      title: g.title,
      collapsed: !!g.collapsed,
      items: (g.items || []).map((f) => this.mapField(f, this.raw)),
    }));
    // 文本框初值（一旦用户改过就保留用户输入）
    const textValues = Object.assign({}, this.textValues || {});
    groups.forEach((g) => g.items.forEach((f) => {
      if (f.type === 'text' && textValues[f.key] === undefined) {
        const v = this.readValue(f, this.raw);
        textValues[f.key] = v === undefined || v === null ? '' : String(v);
      }
    }));
    this.textValues = textValues;
    // raw 只留在 this.raw（内存），不放进 data：smartshift/wireless 这类面板
    // 的 merged 对象可到上百 KB，塞进 setData 会明显卡顿。
    this.setData({ renderGroups: groups, textValues });

    if (cfg.modes) {
      let m = raw.mode;
      if (m === undefined) m = raw.nagMode;
      const n = Number(m);
      this.setData({ currentMode: isNaN(n) ? -1 : n, currentModeValid: !isNaN(n) });
    }
  },

  /** 取字段原始值（支持 path / source / config 子对象） */
  readValue(f, raw) {
    if (f.type === 'readonly' || f.type === 'text') {
      if (f.path) { const v = pickPath(raw, f.path); if (v !== undefined) return v; }
    }
    if (f.path) { const v = pickPath(raw, f.path); if (v !== undefined) return v; }
    if (f.inConfig) { const v = pickPath(raw, ['config', f.key]); if (v !== undefined) return v; }
    const src = f.source || f.key;
    if (raw[src] !== undefined) return raw[src];
    if (raw.config && raw.config[src] !== undefined) return raw.config[src];
    if (f.fallbackSource && raw[f.fallbackSource] && raw[f.fallbackSource][f.key] !== undefined) {
      return raw[f.fallbackSource][f.key];
    }
    return undefined;
  },

  mapField(f, raw) {
    const out = Object.assign({}, f);
    let val = this.readValue(f, raw);

    // 乐观覆盖：刚写下去的字段在回读到达前保持用户设置的值
    const ov = this._overrides && this._overrides[f.key];
    if (ov && ov.value !== undefined && ov.value !== null) {
      const real = this.readValue(f, raw);
      if (String(real) === String(ov.value)) delete this._overrides[f.key];
      else val = ov.value;
    }

    // 派生字段（_gpio1 / _mode 之类）：只有真算出值时才覆盖原始值
    if (String(f.key).charAt(0) === '_') {
      const dv = this.derivedValue(f.key, raw);
      if (dv !== undefined) val = dv;
    }

    if (f.type === 'select' && f.options) {
      const labels = f.options.map((o) => o.t);
      let idx = f.options.findIndex((o) => String(o.v) === String(val));
      if (idx < 0) idx = 0;
      out.optionLabels = labels;
      out.optionIndex = idx;
      out.optionText = labels[idx];
      out.options = f.options;
    }

    if (f.type === 'number') {
      if (f.pinIndex !== undefined && Array.isArray(raw.pins)) {
        const pv = raw.pins[f.pinIndex];
        if (pv !== undefined && pv !== null) val = pv;
      }
      val = val === undefined || val === null ? (f.min !== undefined ? f.min : 0) : Number(val);
      if (isNaN(val)) val = f.min !== undefined ? f.min : 0;
    }
    if (f.type === 'text') {
      val = this.textValues && this.textValues[f.key] !== undefined
        ? this.textValues[f.key]
        : (val === undefined || val === null ? '' : String(val));
      out.password = !!f.password;
      out.placeholder = f.placeholder || '';
    }
    if (f.type === 'switch') {
      if (f.mapFrom) {
        val = f.mapFrom[String(val)] !== undefined ? f.mapFrom[String(val)] : !!val;
      } else if (f.map && f.map[String(val)] !== undefined) {
        out.switchLabel = f.map[String(val)];
      }
      val = !!val;
    }
    if (f.type === 'readonly') {
      if (f.map !== undefined) {
        const mapped = f.map[String(val)];
        val = mapped !== undefined ? mapped : (val === undefined ? '—' : val);
      }
      if (f.fmt === 'dash') {
        if (val === undefined || val === null || Number(val) >= 999999) val = '—';
        else val = String(val) + (f.unit || '');
      } else if (f.fmt === 'sec1') {
        val = (val === undefined || val === null || Number(val) >= 999999)
          ? '—' : (Number(val) / 1000).toFixed(1) + ' s';
      } else if (f.fmt === 'ms') {
        val = (val === undefined || val === null) ? '—' : val + ' ms';
      } else if (f.fmt === 'pct') {
        val = (val === undefined || val === null) ? '—' : val + '%';
      } else if (f.fmt === 'kb') {
        val = (val === undefined || val === null) ? '—' : (Number(val) / 1024).toFixed(0) + ' KB';
      } else if (f.fmt === 'uptime') {
        if (val === undefined || val === null) { val = '—'; }
        else val = api.fmtUptime(val);
      } else if (val === undefined || val === null || val === '') {
        val = '—';
      } else if (typeof val === 'boolean') {
        val = val ? '是' : '否';
      }
    }

    out.value = val;
    return out;
  },

  derivedValue(key, raw) {
    const gpioRow = (arr, i) => {
      if (!Array.isArray(arr)) return '—';
      const base = i * 2;
      if (arr[base] === undefined || arr[base + 1] === undefined) return '—';
      return 'TX' + arr[base] + ' / RX' + arr[base + 1];
    };
    switch (key) {
      case '_gpio1': return gpioRow(raw.pins, 0);
      case '_gpio2': return gpioRow(raw.pins, 1);
      case '_gpio3': return gpioRow(raw.pins, 2);
      case '_mode': {
        // 固件 pedalmap/stats 不回 mode，用会话目标名反推（targetName 值域见 pedalMapName）
        const t = String(raw.targetName || '').toUpperCase();
        if (t.indexOf('PERFORMANCE') >= 0) return 'performance';
        if (t.indexOf('SPORT') >= 0) return 'sport';
        if (t.indexOf('CHILL') >= 0) return 'chill';
        return 'stock';
      }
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

  // ---------- 写入 ----------
  /** 固件写接口的响应就是设备真值 JSON，直接回填 */
  applyResponse(resp) {
    if (!resp || typeof resp !== 'object') return false;
    this._raws.writeResp = Object.assign({}, this._raws.writeResp || {}, resp);
    if (resp.uplink) {
      this._raws.writeResp.uplink = Object.assign({}, (this._raws.writeResp.uplink || {}), resp.uplink);
    }
    this.render(this.merged());
    return true;
  },

  postAndSync(path, params) {
    return api.jpost(path, params).then((resp) => {
      this.applyResponse(resp);
      // 响应已是设备真值；不再立刻叠加一次读请求（固件单线程），
      // 交给下一轮轮询补齐其余字段。
      return resp;
    });
  },

  /**
   * 数值参数格式化：步进是浮点累加，直接发会出 1.8500000000000001，
   * 固件 parseUnsignedCentiPure 只认规整的十进制串。
   */
  fmtNumArg(v, field) {
    if (typeof v !== 'number' || !isFinite(v)) return v;
    if (!field || field.step === undefined) return v;
    return Number(v.toFixed(2));
  },

  /** 构造一次写入：按配置决定是批量、单参数、key/value 还是普通 update */
  buildWrite(field, realKey, value) {
    const cfg = this.data.config;
    const update = (field && field.update) || cfg.update;

    if (cfg.keyValueUpdate) {
      const kvKey = (field && field.kvKey) || realKey;
      return { path: cfg.keyValueUpdate + '?key=' + encodeURIComponent(kvKey) + '&value=' + encodeURIComponent(value) };
    }
    // groupUpdate：固件要求整组同时存在（如 researchcapture 的 preMs+postMs）
    if (cfg.groupUpdate) {
      const params = {};
      const raw = this.merged();
      (cfg.groupParams || []).forEach((k) => {
        params[k] = k === realKey ? value : this.writeScalar(cfg, k, raw);
      });
      return { path: cfg.groupUpdate, params };
    }
    if (!update) return null;

    // 端点自带 ? 参数名（如 /api/blinkA/tx-mode?mode= ）→ 值直接拼在后面
    if (update.indexOf('?') >= 0 && update.charAt(update.length - 1) === '=') {
      return { path: update + encodeURIComponent(this.fmtNumArg(value, field)) };
    }
    if (cfg.batchUpdate) {
      const params = {};
      const cur = this.normalizedRaw();
      (cfg.batchParams || []).forEach((k) => {
        params[k] = k === realKey ? value : this.writeScalar(cfg, k, cur);
      });
      return { path: update, params };
    }
    return { path: update, params: { [(field && field.param) || realKey]: this.fmtNumArg(value, field) } };
  },

  /** 批量写入时把其它参数从当前值取出来（布尔转 0/1） */
  normalizedRaw() {
    const raw = this.merged();
    const cfg = this.data.config;
    const out = Object.assign({}, raw);
    if (cfg.title === 'EU Unlock') {
      out.enabled = raw.enabled ? 1 : 0;
      out.allowManualDriving = raw.allowManualDriving ? 1 : 0;
    }
    return out;
  },

  writeScalar(cfg, key, raw) {
    const f = this.findField(key);
    let v;
    if (f && f.inConfig) v = pickPath(raw, ['config', key]);
    if (v === undefined) v = raw[key];
    if (v === undefined) v = this.renderedValue(key);   // 兜底：用户当前看到的值
    if (f && f.type === 'switch') return v ? 1 : 0;
    if (f && f.type === 'select') {
      const opts = f.options || [];
      const hit = opts.find((o) => String(o.v) === String(v));
      if (hit) return hit.v;
      // 当前值不在选项里（固件回了个中间态/未知值）→ 用第一个合法值，别把非法值原样发回去
      return opts.length ? opts[0].v : 0;
    }
    return v === undefined || v === null ? 0 : v;
  },

  onSwitch(e) {
    const key = e.currentTarget.dataset.key;
    const on = e.detail.value;
    const field = this.findField(key);
    if (!field) return;

    // 独立端点（enable/disable 或带参数的 POST）
    if (field.action) {
      const act = field.action;
      const path = act.valueMode ? (act.path + (on ? 1 : 0)) : (on ? act.on : act.off);
      if (!path) return;
      this.postAndSync(path).then(() => {
        wx.showToast({ title: '已下发', icon: 'success' });
      }).catch((err) => {
        wx.showToast({ title: this.errText(err), icon: 'none' });
        this.load(true);
      });
      return;
    }

    const realKey = key.charAt(0) === '_' ? key.slice(1) : key;
    const value = on ? 1 : 0;
    const w = this.buildWrite(field, realKey, value);
    if (!w) return;
    this.postAndSync(w.path, w.params).then(() => {
      wx.showToast({ title: '已下发', icon: 'success' });
    }).catch((err) => {
      wx.showToast({ title: this.errText(err), icon: 'none' });
      this.load(true);
    });
  },

  onSelect(e) {
    const key = e.currentTarget.dataset.key;
    const idx = Number(e.detail.value);
    const field = this.findField(key);
    if (!field || !field.options) return;
    const chosen = field.options[idx];
    if (!chosen) return;

    if (field.action) {
      const act = field.action;
      const path = act.valueMode ? (act.path + encodeURIComponent(chosen.v)) : act.path;
      this.postAndSync(path).then(() => {
        wx.showToast({ title: '已下发', icon: 'success' });
        this.reloadField(key, chosen.v);
        this.load(true);
      }).catch((err) => {
        wx.showToast({ title: this.errText(err), icon: 'none' });
        this.load(true);
      });
      return;
    }

    const realKey = key.charAt(0) === '_' ? key.slice(1) : key;
    const w = this.buildWrite(field, realKey, chosen.v);
    if (!w) { this.reloadField(key, chosen.v); return; }
    this.postAndSync(w.path, w.params).then(() => {
      wx.showToast({ title: '已下发', icon: 'success' });
      this.reloadField(key, chosen.v);
    }).catch((err) => {
      wx.showToast({ title: this.errText(err), icon: 'none' });
      this.load(true);
    });
  },

  /** 丢弃超过 6 秒的乐观覆盖（设备拒绝写入时不会永久显示假值） */
  pruneOverrides() {
    const now = Date.now();
    const ov = this._overrides || {};
    Object.keys(ov).forEach((k) => { if (now - ov[k].at > 6000) delete ov[k]; });
  },

  /** 当前渲染出来的值（findField 只有配置定义，没有 value） */
  renderedValue(key) {
    for (const g of this.data.renderGroups || []) {
      const f = (g.items || []).find((x) => x.key === key);
      if (f) return f.value;
    }
    return undefined;
  },

  onNumStep(e) {
    const { key, delta } = e.currentTarget.dataset;
    const field = this.findField(key);
    if (!field) return;
    const step = Number(field.step) || 1;
    const cur = Number(this.renderedValue(key));
    const base = isNaN(cur) ? (field.min !== undefined ? field.min : 0) : cur;
    let next = base + Number(delta) * step;
    next = Math.round(next * 1000) / 1000;
    if (field.min !== undefined) next = Math.max(field.min, next);
    if (field.max !== undefined) next = Math.min(field.max, next);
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
    this._overrides = this._overrides || {};
    this._overrides[key] = { value: val, at: Date.now() };
    const groups = this.data.renderGroups.map((g) => Object.assign({}, g, {
      items: g.items.map((f) => (f.key === key ? Object.assign({}, f, { value: val }) : f)),
    }));
    this.setData({ renderGroups: groups });

    const field = this.findField(key);
    const realKey = key.charAt(0) === '_' ? key.slice(1) : key;
    const w = this.buildWrite(field, realKey, val);
    if (!w) return;
    this.postAndSync(w.path, w.params).catch((err) => {
      wx.showToast({ title: this.errText(err), icon: 'none' });
    });
  },

  reloadField(key, val) {
    const groups = this.data.renderGroups.map((g) => Object.assign({}, g, {
      items: g.items.map((f) => {
        if (f.key !== key) return f;
        const out = Object.assign({}, f, { value: val });
        if (f.type === 'select' && f.options) {
          const idx = f.options.findIndex((o) => String(o.v) === String(val));
          if (idx >= 0) { out.optionIndex = idx; out.optionText = f.options[idx].t; }
        }
        return out;
      }),
    }));
    this.setData({ renderGroups: groups });
  },

  // ---------- 模式（Nag A/B/C/H） ----------
  onModeTap(e) {
    const v = Number(e.currentTarget.dataset.v);
    const cfg = this.data.config;
    if (!cfg.modeUpdate) return;
    this.setData({ currentMode: v });
    this.postAndSync(cfg.modeUpdate + '?' + (cfg.modeKey || 'm') + '=' + v).then(() => {
      wx.showToast({ title: '模式已切换', icon: 'success' });
    }).catch((err) => wx.showToast({ title: this.errText(err), icon: 'none' }));
  },

  // ---------- 动作按钮 ----------
  onAction(e) {
    const key = e.currentTarget.dataset.key;
    const field = this.findField(key);
    if (!field || !field.action) return;
    const act = field.action;
    const path = typeof act === 'string' ? act : act.path;
    if (!path) return;

    // 中继连接：固件对空密码只在 ssid 与已存的一致时才复用旧密码，否则直接 400
    if (path === '/api/wifi/uplink' && act.params && act.params.password === '@uplink.password') {
      const pw = this.resolveToken('uplink.password');
      if (!pw) {
        wx.showToast({ title: '请填写中继密码', icon: 'none' });
        return;
      }
    }

    const run = () => {
      const params = {};
      if (act.params) {
        Object.keys(act.params).forEach((k) => {
          const v = act.params[k];
          if (typeof v === 'string' && v.charAt(0) === '@') {
            params[k] = this.resolveToken(v.slice(1));
          } else {
            params[k] = v;
          }
        });
      }
      const p = Object.keys(params).length ? api.jpost(path, params) : api.jpost(path);
      p.then((resp) => {
        this.applyResponse(resp);
        wx.showToast({ title: '已执行', icon: 'success' });
        this.load(true);
      }).catch((err) => wx.showToast({ title: this.errText(err), icon: 'none' }));
    };

    if (field.confirm) {
      wx.showModal({
        title: '确认操作',
        content: field.confirm,
        confirmColor: '#e5534b',
        success: (r) => { if (r.confirm) run(); },
      });
      return;
    }
    run();
  },

  /**
   * 解析动作参数里的 @token。
   * 顺序：用户正在编辑的文本框 → 当前渲染出来的字段值（数字/下拉也在这里）→ 原始 JSON。
   * 只查 textValues 会让 @can1tx 这类数字字段变成空串（GPIO 保存就踩过）。
   */
  resolveToken(src) {
    if (this.textValues && this.textValues[src] !== undefined && this.textValues[src] !== '') {
      return this.textValues[src];
    }
    for (const g of this.data.renderGroups || []) {
      const f = (g.items || []).find((x) => x.key === src);
      if (f && f.value !== undefined && f.value !== '—') return f.value;
    }
    if (this.raw && this.raw[src] !== undefined) return this.raw[src];
    const nested = pickPath(this.raw, src.split('.'));
    return nested !== undefined ? nested : '';
  },

  /** 面板级动作（诊断页的重置统计 / 硬重建） */
  onPanelAction(e) {
    const idx = Number(e.currentTarget.dataset.idx);
    const act = (this.data.actions || [])[idx];
    if (!act || !act.path) return;
    const run = () => api.jpost(act.path).then((resp) => {
      this.applyResponse(resp);
      wx.showToast({ title: '已执行', icon: 'success' });
      this.load(true);
    }).catch((err) => wx.showToast({ title: this.errText(err), icon: 'none' }));
    if (act.confirm) {
      wx.showModal({
        title: '确认操作',
        content: act.confirm,
        confirmColor: '#e5534b',
        success: (r) => { if (r.confirm) run(); },
      });
    } else run();
  },

  errText(err) {
    const m = (err && (err.message || err.errMsg)) || '';
    if (err && err.status === 409) return m ? ('不支持：' + m).slice(0, 30) : '当前车型不支持';
    if (err && err.status === 403) return '需要先打开 LAB 菜单';
    return m ? ('失败：' + m).slice(0, 30) : '下发失败';
  },
});

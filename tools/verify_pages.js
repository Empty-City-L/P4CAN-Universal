/**
 * 全部页面冒烟：node tools/verify_pages.js
 * 把 home / settings / devices / connect / ota / detail 依次 onShow/onLoad，
 * 触发所有 1 秒内的定时器，捕获任何抛错。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');

let storage = { 'p4can_demo': true };
const errs = [];

global.wx = {
  getStorageSync: (k) => storage[k],
  setStorageSync: (k, v) => { storage[k] = v; },
  removeStorageSync: (k) => { delete storage[k]; },
  getStorageInfoSync: () => ({ keys: Object.keys(storage) }),
  getSystemInfoSync: () => ({ platform: 'devtools', statusBarHeight: 20, windowWidth: 375 }),
  getWindowInfo: () => ({ statusBarHeight: 20, windowWidth: 375 }),
  getMenuButtonBoundingClientRect: () => ({ left: 280, right: 360, top: 24, bottom: 56 }),
  getAccountInfoSync: () => ({ miniProgram: { version: 'dev' } }),
  request: (o) => {
    const url = String(o.url || '');
    const clean = url.replace(/^http:\/\/[^/]+/, '');
    const p = clean.split('?')[0];
    const q = clean.split('?')[1] || '';
    const params = {};
    q.split('&').filter(Boolean).forEach((kv) => { const [k, v] = kv.split('='); params[k] = v; });
    const data = mockFor(p, o.method || 'GET', params);
    setTimeout(() => {
      if (data === undefined) o.fail && o.fail({ errMsg: 'request:fail' });
      else o.success && o.success({ statusCode: 200, data });
    }, 0);
  },
  setNavigationBarColor: () => {}, setNavigationBarTitle: () => {},
  showToast: () => {}, showModal: () => {}, showLoading: () => {}, hideLoading: () => {},
  navigateBack: () => {}, navigateTo: () => {}, switchTab: () => {},
  stopPullDownRefresh: () => {}, vibrateShort: () => {},
  chooseMessageFile: () => {}, uploadFile: () => ({ onProgressUpdate: () => {} }),
  startWifi: (o) => o && o.success && o.success(),
  getConnectedWifi: (o) => o && o.success && o.success({ wifi: { SSID: 'P4-CAN-9A3F' } }),
  connectWifi: (o) => o && o.success && o.success(),
  getWifiList: (o) => o && o.success && o.success(),
  onGetWifiList: () => {}, offGetWifiList: () => {},
  getSetting: (o) => o && o.success && o.success({ authSetting: {} }),
  authorize: (o) => o && o.success && o.success(),
  getSystemSetting: () => ({ locationEnabled: true }),
  openSystemBluetoothSetting: () => {},
  setClipboardData: (o) => o && o.success && o.success(),
};
global.getApp = () => ({ globalData: { wifiState: {}, version: 'dev' } });

let pageDefs = [];
global.Page = (d) => { pageDefs.push(d); };
global.Component = () => {};

const apiSrc = fs.readFileSync(path.join(ROOT, 'utils', 'api.js'), 'utf8');
const mockSrc = fs.readFileSync(path.join(ROOT, 'utils', 'mockdata.js'), 'utf8');
const ns = { exports: {} };
new Function('module', 'exports', mockSrc)(ns, ns.exports);
const internals = new Function('wx', 'require', 'module', 'exports',
  apiSrc.slice(0, apiSrc.indexOf('module.exports')) + '\nreturn { mockResolve, UNKNOWN };')(
  global.wx, (p) => (p === './mockdata.js' ? ns.exports : require(path.join(ROOT, 'utils', p))),
  { exports: {} }, {});
function mockFor(clean, method, params) {
  const r = internals.mockResolve(clean, method, params);
  return r === internals.UNKNOWN ? undefined : r;
}

function makeInstance(def) {
  const inst = Object.assign({}, def);
  inst.data = JSON.parse(JSON.stringify(def.data || {}));
  inst.setData = function (patch, cb) {
    Object.keys(patch).forEach((k) => {
      const m = k.match(/^([A-Za-z0-9_]+)\[(\d+)\]\.([A-Za-z0-9_]+)$/);
      if (m) { this.data[m[1]][Number(m[2])][m[3]] = patch[k]; return; }
      if (k.indexOf('.') < 0) { this.data[k] = patch[k]; return; }
      const parts = k.split('.');
      let cur = this.data;
      for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]];
      cur[parts[parts.length - 1]] = patch[k];
    });
    if (cb) cb();
  };
  inst.getTabBar = () => null;
  return inst;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const cases = [
  { file: 'pages/home/home.js', load: null, label: 'home' },
  { file: 'pages/settings/settings.js', load: null, label: 'settings' },
  { file: 'pages/devices/devices.js', load: null, label: 'devices' },
  { file: 'pages/connect/connect.js', load: null, label: 'connect' },
  { file: 'pages/ota/ota.js', load: { }, label: 'ota' },
];

(async () => {
  // 1) 四个 tab 页 + ota
  for (const c of cases) {
    pageDefs = [];
    const p = path.join(ROOT, c.file);
    delete require.cache[p];
    try { require(p); } catch (e) { errs.push(c.label + ' require: ' + e.message); continue; }
    if (!pageDefs.length) { errs.push(c.label + ' 未注册 Page'); continue; }
    const inst = makeInstance(pageDefs[0]);
    try {
      if (inst.onLoad && c.load) inst.onLoad(c.load);
      if (inst.onShow) inst.onShow();
    } catch (e) { errs.push(c.label + ' onShow: ' + e.message + '\n' + (e.stack || '').split('\n')[1]); }
    await wait(400);
    try { if (inst.onHide) inst.onHide(); } catch (e) { errs.push(c.label + ' onHide: ' + e.message); }

    // 关键交互冒烟
    try {
      if (c.label === 'home' && inst.onQuickTap) inst.onQuickTap({ currentTarget: { dataset: { key: 'nag' } } });
      if (c.label === 'settings' && inst.onS3xy) inst.onS3xy({ detail: { value: true } });
      if (c.label === 'devices' && inst.onAutoSwitch) inst.onAutoSwitch({ detail: { value: true } });
      if (c.label === 'connect' && inst.autoConnect) inst.autoConnect();
    } catch (e) { errs.push(c.label + ' 交互: ' + e.message); }
    await wait(300);
    console.log('done ' + c.label);
  }

  // 2) detail 页全面板
  pageDefs = [];
  const dp = path.join(ROOT, 'pages/detail/detail.js');
  delete require.cache[dp];
  require(dp);
  const panelsSrc = fs.readFileSync(path.join(ROOT, 'utils', 'panels.js'), 'utf8');
  const { PANELS } = new Function('module', 'exports', 'require',
    panelsSrc + '\nreturn module.exports;')({ exports: {} }, { exports: {} }, () => ({}));
  let ok = 0;
  for (const name of Object.keys(PANELS)) {
    const inst = makeInstance(pageDefs[0]);
    try {
      inst.onLoad({ panel: name });
      for (let i = 0; i < 120 && inst.data.loading; i++) await wait(10);
      await wait(30);
      if (inst.stopPoll) inst.stopPoll();
      if (inst.onHide) inst.onHide();
      ok += 1;
    } catch (e) {
      errs.push('detail/' + name + ': ' + e.message + '\n' + (e.stack || '').split('\n')[1]);
    }
  }
  console.log('detail panels ok: ' + ok + '/' + Object.keys(PANELS).length);

  console.log('\n错误：' + errs.length);
  if (errs.length) console.log(errs.join('\n'));
  process.exit(errs.length ? 1 : 0);
})();

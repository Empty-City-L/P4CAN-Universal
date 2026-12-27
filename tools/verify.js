/**
 * 面板离线回归：node tools/verify.js [固件源码目录]
 *
 * 1) 逐个面板加载 pages/detail/detail.js，跑 load() → render()，
 *    检查每个字段是否取到了值（取不到会渲染成 '—'，说明字段名和固件对不上）
 * 2) 若有固件源码目录，额外校验每个接口路径确实存在于 web_api.h 的 server.on()
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FW = process.argv[2] || process.env.P4CAN_FW_DIR || '';

let storage = {};
const requests = [];

global.wx = {
  getStorageSync: (k) => storage[k],
  setStorageSync: (k, v) => { storage[k] = v; },
  removeStorageSync: (k) => { delete storage[k]; },
  getStorageInfoSync: () => ({ keys: Object.keys(storage) }),
  getSystemInfoSync: () => ({ platform: 'devtools', statusBarHeight: 20, windowWidth: 375 }),
  getWindowInfo: () => ({ statusBarHeight: 20, windowWidth: 375 }),
  getMenuButtonBoundingClientRect: () => ({ left: 280, right: 360, top: 24, bottom: 56 }),
  request: (o) => {
    const url = String(o.url || '');
    const clean = url.replace(/^http:\/\/[^/]+/, '').split('?')[0];
    requests.push({ url: clean, method: o.method || 'GET' });
    const data = mockFor(clean, o.method || 'GET');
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
  startWifi: () => {}, getConnectedWifi: () => {}, connectWifi: () => {},
  getWifiList: () => {}, onGetWifiList: () => {}, offGetWifiList: () => {},
  getSetting: () => {}, authorize: () => {},
};

global.getApp = () => ({ globalData: { wifiState: {} } });
let pageDef = null;
global.Page = (def) => { pageDef = def; };
global.Component = () => {};

// ---- 演示数据 ----
storage['p4can_demo'] = true;
const apiSrc = fs.readFileSync(path.join(ROOT, 'utils', 'api.js'), 'utf8');
const mockSrc = fs.readFileSync(path.join(ROOT, 'utils', 'mockdata.js'), 'utf8');
const mockNS = { exports: {} };
new Function('module', 'exports', mockSrc)(mockNS, mockNS.exports);
const internals = new Function('wx', 'require', 'module', 'exports',
  apiSrc.slice(0, apiSrc.indexOf('module.exports')) +
  '\nreturn { mockResolve, MOCK, UNKNOWN };')(
  global.wx,
  (p) => (p === './mockdata.js' ? mockNS.exports : require(path.join(ROOT, 'utils', p))),
  { exports: {} }, {});
function mockFor(clean, method) {
  const r = internals.mockResolve(clean, method, null);
  return r === internals.UNKNOWN ? undefined : r;
}

const panelsSrc = fs.readFileSync(path.join(ROOT, 'utils', 'panels.js'), 'utf8');
const { PANELS, SETTINGS_GROUPS } = new Function('module', 'exports', 'require',
  panelsSrc + '\nreturn module.exports;')({ exports: {} }, { exports: {} }, () => ({}));

// ---- 实例化 detail 页 ----
function makeInstance(def) {
  const inst = Object.assign(Object.create(null), def);
  inst.data = JSON.parse(JSON.stringify(def.data || {}));
  inst.setData = function (patch) {
    Object.keys(patch).forEach((k) => {
      const m = k.match(/^([A-Za-z0-9_]+)\[(\d+)\]\.([A-Za-z0-9_]+)$/);
      if (m) { this.data[m[1]][Number(m[2])][m[3]] = patch[k]; return; }
      if (k.indexOf('.') < 0) { this.data[k] = patch[k]; return; }
      const parts = k.split('.');
      let cur = this.data;
      for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]];
      cur[parts[parts.length - 1]] = patch[k];
    });
  };
  inst.getTabBar = () => null;
  inst.data.config = {};
  return inst;
}

const detailPath = path.join(ROOT, 'pages', 'detail', 'detail.js');
delete require.cache[detailPath];
require(detailPath);
if (!pageDef) { console.error('detail.js 未注册 Page'); process.exit(1); }
const def = pageDef;

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function checkPanel(name) {
  const inst = makeInstance(def);
  inst.onLoad({ panel: name });
  // load() 是链式 Promise（stats → config → extraSources），等它跑完
  for (let i = 0; i < 120 && inst.data.loading; i++) await wait(10);
  for (let i = 0; i < 40 && !(inst.data.renderGroups || []).length; i++) await wait(10);
  await wait(60);
  if (inst.stopPoll) inst.stopPoll();

  const groups = inst.data.renderGroups || [];
  const bad = [];
  let total = 0, blank = 0;
  for (const g of groups) {
    for (const f of g.items) {
      // 文本框（密码/SSID 输入）与动作按钮本来就可能为空，不计入
      if (f.type === 'action' || f.type === 'text') continue;
      total += 1;
      const v = f.value;
      const isBlank = v === '—' || v === '' || v === undefined || v === null;
      if (isBlank) {
        // 只读/开关/下拉取不到 = 字段名可能写错；数字取不到会用 min 兜底
        blank += 1;
        bad.push(g.title + ' / ' + f.key + ' (' + f.type + ')');
      }
    }
  }
  return { name, total, blank, bad };
}

(async () => {
  // 1) 路由校验
  let routeProblems = [];
  if (FW && fs.existsSync(FW)) {
    const set = new Set();
    for (const f of ['web_api.h', 'feifan_api.h', 'feifan_lighting.h', 'driver_monitor_capture.h']) {
      const p = path.join(FW, f);
      if (!fs.existsSync(p)) continue;
      const t = fs.readFileSync(p, 'utf8');
      for (const m of t.matchAll(/server\.on\(\s*"([^"]+)"\s*,\s*(HTTP_GET|HTTP_POST)/g)) {
        set.add(m[1] + ' ' + (m[2] === 'HTTP_GET' ? 'GET' : 'POST'));
      }
    }
    const check = (ep, where) => {
      if (!ep) return;
      const clean = ep.split('?')[0];
      if (!set.has(clean + ' GET') && !set.has(clean + ' POST')) {
        routeProblems.push(where + ' → ' + clean);
      }
    };
    for (const [name, cfg] of Object.entries(PANELS)) {
      check(cfg.stats, name + '.stats');
      check(cfg.config, name + '.config');
      check(cfg.update, name + '.update');
      check(cfg.modeUpdate, name + '.modeUpdate');
      check(cfg.keyValueUpdate, name + '.kv');
      for (const g of cfg.groups || []) for (const f of g.items || []) {
        check(f.update, name + '.' + f.key + '.update');
        if (f.action) {
          check(f.action.path, name + '.' + f.key + '.action');
          check(f.action.on, name + '.' + f.key + '.on');
          check(f.action.off, name + '.' + f.key + '.off');
        }
      }
      for (const a of cfg.actions || []) check(a.path, name + '.panelAction');
    }
    console.log('== 路由校验：' + (routeProblems.length ? ('失败 ' + routeProblems.length) : '全部通过'));
    if (routeProblems.length) console.log(routeProblems.map((x) => '   ' + x).join('\n'));
  } else {
    console.log('== 路由校验：跳过（未提供固件源码目录）');
  }

  // 2) 面板渲染
  console.log('\n== 面板渲染（演示数据）');
  let sumTotal = 0, sumBlank = 0;
  const report = [];
  for (const name of Object.keys(PANELS)) {
    const r = await checkPanel(name);
    sumTotal += r.total;
    sumBlank += r.blank;
    report.push(r);
    const flag = r.blank === 0 ? 'OK ' : (r.blank <= 3 ? '…  ' : 'BAD');
    console.log(flag.padEnd(4) + name.padEnd(16) + r.total + ' 字段，空 ' + r.blank);
    if (r.blank) console.log('     ' + r.bad.slice(0, 12).join('\n     '));
  }
  console.log('\n合计：' + sumTotal + ' 字段，空值 ' + sumBlank);
  const bad = report.filter((r) => r.blank > 0);
  if (bad.length) {
    console.log('\n注意：空值可能是固件该车型/该状态本来就没数据（例如 dasState=0 时无值），');
    console.log('      也可能是字段名不匹配。下面按面板列出供人工复核：');
    for (const r of bad) console.log('  ' + r.name + ' → ' + r.bad.join(', '));
  }
})().catch((e) => { console.error(e); process.exit(1); });

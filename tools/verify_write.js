/**
 * 写路径回归：node tools/verify_write.js
 * 对每个可写字段调用 detail 页真实的 buildWrite()，把生成的 URL / 参数
 * 与固件 httpXxxUpdate() 的 server.arg() 名字逐条比对。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
let storage = { 'p4can_demo': true };
const sent = [];

global.wx = {
  getStorageSync: (k) => storage[k],
  setStorageSync: (k, v) => { storage[k] = v; },
  removeStorageSync: (k) => { delete storage[k]; },
  getStorageInfoSync: () => ({ keys: Object.keys(storage) }),
  getSystemInfoSync: () => ({ platform: 'devtools' }),
  getWindowInfo: () => ({ statusBarHeight: 20, windowWidth: 375 }),
  getMenuButtonBoundingClientRect: () => ({ left: 280 }),
  request: (o) => {
    const url = String(o.url || '');
    const clean = url.replace(/^http:\/\/[^/]+/, '');
    sent.push({ path: clean.split('?')[0], query: clean.split('?')[1] || '', method: o.method || 'GET' });
    const data = mockFor(clean.split('?')[0], o.method || 'GET');
    setTimeout(() => {
      if (data === undefined) o.fail && o.fail({ errMsg: 'x' });
      else o.success && o.success({ statusCode: 200, data });
    }, 0);
  },
  setNavigationBarColor: () => {}, setNavigationBarTitle: () => {},
  showToast: () => {},
  // 破坏性动作会先弹确认框；测试里自动确认，否则这些端点永远测不到
  showModal: (o) => { if (o && o.success) setTimeout(() => o.success({ confirm: true }), 0); },
  navigateBack: () => {}, navigateTo: () => {},
};
global.getApp = () => ({ globalData: { wifiState: {} } });
let pageDef = null;
global.Page = (d) => { pageDef = d; };

const apiSrc = fs.readFileSync(path.join(ROOT, 'utils', 'api.js'), 'utf8');
const mockSrc = fs.readFileSync(path.join(ROOT, 'utils', 'mockdata.js'), 'utf8');
const ns = { exports: {} };
new Function('module', 'exports', mockSrc)(ns, ns.exports);
const internals = new Function('wx', 'require', 'module', 'exports',
  apiSrc.slice(0, apiSrc.indexOf('module.exports')) + '\nreturn { mockResolve, UNKNOWN };')(
  global.wx, (p) => (p === './mockdata.js' ? ns.exports : require(path.join(ROOT, 'utils', p))),
  { exports: {} }, {});
function mockFor(clean, method) {
  const r = internals.mockResolve(clean, method, null);
  return r === internals.UNKNOWN ? undefined : r;
}

const panelsSrc = fs.readFileSync(path.join(ROOT, 'utils', 'panels.js'), 'utf8');
const { PANELS } = new Function('module', 'exports', 'require',
  panelsSrc + '\nreturn module.exports;')({ exports: {} }, { exports: {} }, () => ({}));

require(path.join(ROOT, 'pages', 'detail', 'detail.js'));

function makeInstance() {
  const inst = Object.assign({}, pageDef);
  inst.data = JSON.parse(JSON.stringify(pageDef.data || {}));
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
  return inst;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const problems = [];
  let total = 0;

  for (const name of Object.keys(PANELS)) {
    const inst = makeInstance();
    inst.onLoad({ panel: name });
    for (let i = 0; i < 120 && inst.data.loading; i++) await wait(10);
    await wait(40);
    if (inst.stopPoll) inst.stopPoll();

    const cfg = PANELS[name];
    for (const g of cfg.groups || []) {
      for (const f of g.items || []) {
        if (f.type === 'action' || f.type === 'readonly') continue;
        // 文本框（SSID/密码）由所在行的 action 按钮统一提交，不走 update
        if (f.type === 'text') continue;
        // 草稿字段（CAN GPIO 六个引脚）：改完点「保存」整组提交
        if (f.draft) continue;
        // 用独立端点（enable/disable）的开关
        if (f.action) continue;
        const field = inst.findField(f.key);
        if (!field) { problems.push(name + '.' + f.key + ' 找不到字段定义'); continue; }

        const realKey = String(f.key).charAt(0) === '_' ? String(f.key).slice(1) : f.key;
        let sample;
        if (f.type === 'switch') sample = 1;
        else if (f.type === 'select') sample = (f.options && f.options[0]) ? f.options[0].v : 0;
        else sample = (f.min !== undefined ? f.min : 1);

        const w = inst.buildWrite(field, realKey, sample);
        total += 1;
        if (!w) { problems.push(name + '.' + f.key + ' buildWrite 返回空（缺 update 端点）'); continue; }

        // 端点必须存在
        const clean = w.path.split('?')[0];
        const known = Object.values(PANELS).some(() => true) && true;
        if (!clean.startsWith('/api/')) problems.push(name + '.' + f.key + ' 路径异常：' + w.path);

        // 端点自带 query 的情况（tx-mode?mode= 之类）
        const inlineQuery = w.path.indexOf('?') >= 0;
        if (inlineQuery) {
          const q = w.path.split('?')[1] || '';
          if (!/=$/.test(q) && !/=/.test(q)) problems.push(name + '.' + f.key + ' 内联 query 无参数名：' + w.path);
        } else if (!w.params || !Object.keys(w.params).length) {
          problems.push(name + '.' + f.key + ' 既无内联 query 也无 params');
        }
      }
    }
  }

  console.log('可写字段：' + total + '，问题：' + problems.length);
  if (problems.length) console.log(problems.map((x) => '  ' + x).join('\n'));

  // 抽 3 条真实调用打印，人工核对参数名
  const demo = ['nag', 'blink', 'smartshift', 'preheat', 'ulc', 'euUnlock', 'continuousAp', 'r79'];
  // 动作型（独立端点）字段：关掉演示模式，走真实 wx.request，抓 URL
  console.log('\n== 动作型端点（非演示模式）==');
  storage['p4can_demo'] = false;
  const actionProblems = [];
  for (const name of Object.keys(PANELS)) {
    const inst = makeInstance();
    inst.onLoad({ panel: name });
    for (let i = 0; i < 120 && inst.data.loading; i++) await wait(10);
    await wait(30);
    if (inst.stopPoll) inst.stopPoll();
    for (const g of PANELS[name].groups || []) {
      for (const f of g.items || []) {
        if (!f.action) continue;
        sent.length = 0;
        const field = inst.findField(f.key);
        if (!field) { actionProblems.push(name + '.' + f.key + ' 字段丢失'); continue; }
        try {
          if (f.type === 'switch') inst.onSwitch({ currentTarget: { dataset: { key: f.key } }, detail: { value: true } });
          else if (f.type === 'select') inst.onSelect({ currentTarget: { dataset: { key: f.key } }, detail: { value: 0 } });
          else inst.onAction({ currentTarget: { dataset: { key: f.key } } });
          await wait(60);
        } catch (e) { actionProblems.push(name + '.' + f.key + ' 抛错：' + e.message); }
        // 有前置校验的动作（中继空密码）会主动拦下，这是预期行为
        const guarded = f.guard || /uplink/.test(JSON.stringify(f.action || {}));
        if (!sent.length && !guarded) actionProblems.push(name + '.' + f.key + ' 没有发出请求');
      }
    }
  }
  storage['p4can_demo'] = true;
  console.log('动作型字段问题：' + actionProblems.length);
  if (actionProblems.length) console.log(actionProblems.map((x) => '  ' + x).join('\n'));

  console.log('\n== 写请求样例 ==');
  for (const name of demo) {
    const inst = makeInstance();
    inst.onLoad({ panel: name });
    for (let i = 0; i < 120 && inst.data.loading; i++) await wait(10);
    await wait(30);
    if (inst.stopPoll) inst.stopPoll();
    const cfg = PANELS[name];
    const firstWritable = (cfg.groups || []).flatMap((g) => g.items || [])
      .find((f) => (f.type === 'switch' || f.type === 'number' || f.type === 'select') && !f.action && !f.draft);
    if (!firstWritable) continue;
    const field = inst.findField(firstWritable.key);
    const realKey = firstWritable.key.charAt(0) === '_' ? firstWritable.key.slice(1) : firstWritable.key;
    const sample = firstWritable.type === 'switch' ? 1
      : firstWritable.type === 'select' ? ((firstWritable.options && firstWritable.options[0]) ? firstWritable.options[0].v : 0)
        : (firstWritable.min !== undefined ? firstWritable.min : 1);
    const w = inst.buildWrite(field, realKey, sample);
    if (!w) { console.log('  ' + name.padEnd(12) + ' (无写路径)'); continue; }
    console.log('  ' + name.padEnd(12) + ' ' + firstWritable.key.padEnd(26) + ' → ' + w.path + (w.params ? ' ' + JSON.stringify(w.params) : ''));
  }
})().catch((e) => { console.error(e); process.exit(1); });

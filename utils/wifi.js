/**
 * 设备热点自动连接（P4-CAN-XXXX）
 *
 * 设计目标：进小程序自动连上设备，用户不需要手动去系统设置里切 Wi-Fi。
 *
 * 能力边界（微信 6.5.6+ 基础库）：
 *   - Android：wx.startWifi / wx.getWifiList / wx.connectWifi 可用 → 全自动
 *   - iOS   ：微信不开放 connectWifi（errCode 12001 不支持）→ 只能引导用户
 *             到系统设置连一次；连过之后 iOS 会自动加入，这里只负责识别与提示
 *
 * 自动连接策略（按优先级）：
 *   1) 已经连着设备热点 → 直接返回
 *   2) 记忆的 SSID + 记忆的密码直接连
 *   3) 扫描周边热点，挑出 P4-CAN-XXXX（按 RSSI 从强到弱），用记忆密码 / 默认密码连
 *   4) 都失败 → 抛出可读错误，页面提示手动处理
 *
 * 密码：默认 12345678（固件 wifiApLoadConfig）。用户在网页 / 本小程序改过的话
 * 会在第一次连成功后写入本地，后续自动复用。
 */
const devCfg = require('./config.js');

const SSID_KEY = 'wifi:apSsid';
const PASS_KEY = 'wifi:apPass';
const LAST_OK_KEY = 'wifi:lastOkAt';

function savedSsid() { try { return wx.getStorageSync(SSID_KEY) || ''; } catch (e) { return ''; } }
function rememberSsid(s) { try { if (s) wx.setStorageSync(SSID_KEY, s); } catch (e) {} }
function savedPass() { try { return wx.getStorageSync(PASS_KEY) || devCfg.AP_DEFAULT_PASS; } catch (e) { return devCfg.AP_DEFAULT_PASS; } }
function rememberPass(p) { try { if (p) wx.setStorageSync(PASS_KEY, p); } catch (e) {} }
function markOk() { try { wx.setStorageSync(LAST_OK_KEY, Date.now()); } catch (e) {} }
function lastOkAt() { try { return wx.getStorageSync(LAST_OK_KEY) || 0; } catch (e) { return 0; } }

/** 设备热点判定：默认命名 P4-CAN-XXXX，或用户改过名字但被记住的那个 */
function isDeviceSsid(ssid) {
  const s = String(ssid || '');
  if (devCfg.isDeviceSsid(s)) return true;
  const saved = savedSsid();
  return !!saved && s === saved;
}

function platform() {
  try { return wx.getSystemInfoSync().platform || 'devtools'; } catch (e) { return 'devtools'; }
}
function isAndroid() { return platform() === 'android'; }
function isIOS() { return platform() === 'ios'; }

// ---------- 基础封装 ----------
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function call(fn, opts) {
  return new Promise((resolve, reject) => {
    fn(Object.assign({}, opts, { success: resolve, fail: reject }));
  });
}

function startWifi() {
  return call(wx.startWifi, {}).catch((e) => {
    // 12001 = 当前环境不支持（iOS / 开发者工具）；交给上层判断平台
    const code = e && e.errCode;
    const err = new Error('Wi-Fi 初始化失败：' + ((e && e.errMsg) || ''));
    err.code = code === 12001 ? 'NOT_SUPPORTED' : 'WIFI_INIT_FAIL';
    throw err;
  });
}

function getConnectedWifi() {
  return call(wx.getConnectedWifi, {}).then((r) => r.wifi || {}).catch(() => ({}));
}

function getCurSsid() {
  return getConnectedWifi().then((w) => w.SSID || '');
}

/**
 * Android 要求：拿 Wi-Fi 列表/连接指定热点属于"位置"能力。
 * 这里只做系统前置条件检查，不读取任何位置数据。
 */
function authLocation() {
  return new Promise((resolve) => {
    wx.getSetting({
      success: (s) => {
        const st = s.authSetting || {};
        if (st['scope.userLocation']) { resolve(true); return; }
        if (st['scope.userLocation'] === false) { resolve(false); return; }
        wx.authorize({
          scope: 'scope.userLocation',
          success: () => resolve(true),
          fail: () => resolve(false),
        });
      },
      fail: () => resolve(false),
    });
  });
}

/** 系统级"位置信息"总开关（光授权没用，安卓还要求系统开关打开） */
function systemLocationOn() {
  try {
    const st = wx.getSystemSetting && wx.getSystemSetting();
    if (st && st.locationEnabled === false) return false;
  } catch (e) { /* 老基础库没这接口 */ }
  return true;
}

/**
 * 扫描周边热点。Android 可用；iOS 返回空数组（系统不给列表）。
 * getWifiList 是事件式：wx.onGetWifiList 回调里拿全量列表。
 */
function scanWifiList(timeoutMs) {
  return new Promise((resolve) => {
    if (!isAndroid()) { resolve([]); return; }
    // 安卓要求先 startWifi（已在 ensureDeviceWifi 里做过），这里只补 getWifiList + 监听

    let done = false;
    const finish = (list) => {
      if (done) return;
      done = true;
      try { wx.offGetWifiList && wx.offGetWifiList(handler); } catch (e) {}
      resolve(list || []);
    };
    const handler = (res) => {
      const list = (res && res.wifiList) || [];
      // 有些机型分多次推送，等到有明显结果再收，最多等 timeoutMs
      if (list.length) setTimeout(() => finish(list), 300);
    };
    try { wx.onGetWifiList(handler); } catch (e) {}
    call(wx.getWifiList, {}).catch(() => {});
    setTimeout(() => finish([]), timeoutMs || 4000);
  });
}

function connectWifi(ssid, password) {
  return call(wx.connectWifi, { SSID: ssid, password: password })
    .catch((e) => {
      const msg = String((e && e.errMsg) || '');
      const code = e && e.errCode;
      let friendly = msg || ('错误码 ' + code);
      if (/password|auth|12004|12005/i.test(msg + code)) friendly = '热点密码不正确';
      if (/timeout|12003/i.test(msg + code)) friendly = '连接超时';
      const err = new Error('连接 ' + ssid + ' 失败：' + friendly);
      err.code = 'CONNECT_FAIL';
      err.raw = e;
      throw err;
    });
}

/** 轮询确认真的连上了（系统切换热点通常要 2~10 秒） */
function waitUntilConnected(ssid, tries, intervalMs) {
  const max = tries || 10;
  const gap = intervalMs || 1200;
  return new Promise((resolve, reject) => {
    let n = 0;
    const poll = () => {
      n += 1;
      getConnectedWifi().then((w) => {
        const cur = w.SSID || '';
        if (cur === ssid || isDeviceSsid(cur)) { resolve(cur || ssid); return; }
        if (n >= max) {
          const err = new Error('已发起连接但未确认关联，请稍候重试');
          err.code = 'CONNECT_TIMEOUT';
          reject(err);
          return;
        }
        setTimeout(poll, gap);
      }).catch(() => {
        if (n >= max) {
          const err = new Error('无法读取当前 Wi-Fi 状态');
          err.code = 'CONNECT_TIMEOUT';
          reject(err);
        } else setTimeout(poll, gap);
      });
    };
    setTimeout(poll, gap);
  });
}

// ---------- 主流程 ----------
/**
 * 确保手机连着设备热点。
 * resolve({ ok, ssid, already, auto }) 或 reject(Error)，err.code：
 *   IOS_MANUAL      iOS 无法程序化连接，需要用户去系统设置
 *   AUTH_DENIED     用户拒绝了位置权限（安卓拿 Wi-Fi 列表/连接所需）
 *   LOCATION_OFF    系统"位置信息"总开关没开
 *   NO_DEVICE       扫描不到任何 P4-CAN-XXXX 热点
 *   CONNECT_FAIL / CONNECT_TIMEOUT
 */
function ensureDeviceWifi(opts) {
  const options = opts || {};
  const allowScan = options.scan !== false;

  return startWifi().catch(() => null).then(() => getConnectedWifi()).then((cur) => {
    const curSsid = cur.SSID || '';
    if (isDeviceSsid(curSsid)) {
      rememberSsid(curSsid);
      markOk();
      return { ok: true, ssid: curSsid, already: true };
    }

    // iOS：微信不给连，只能提示
    if (isIOS()) {
      const target = savedSsid() || (devCfg.AP_SSID_PREFIX + 'XXXX');
      const err = new Error('iOS 请到「设置 → 无线局域网」连接 ' + target + '（连过一次后会自动加入）');
      err.code = 'IOS_MANUAL';
      err.ssid = target;
      throw err;
    }

    if (!isAndroid()) {
      // 开发者工具等环境：直接尝试 connectWifi
      return tryConnect(savedSsid() || '', savedPass());
    }

    return authLocation().then((granted) => {
      if (!granted) {
        const err = new Error('安卓连接 Wi-Fi 需要位置权限（系统要求，不读取位置）');
        err.code = 'AUTH_DENIED';
        throw err;
      }
      if (!systemLocationOn()) {
        const err = new Error('请先打开手机的「位置信息」总开关，再点自动连接');
        err.code = 'LOCATION_OFF';
        throw err;
      }

      // 1) 记忆的 SSID 先直连（最快）
      const remembered = savedSsid();
      const firstAttempt = remembered
        ? tryConnect(remembered, savedPass()).catch(() => null)
        : Promise.resolve(null);

      return firstAttempt.then((ok) => {
        if (ok) return ok;
        if (!allowScan) {
          const err = new Error('还没有连接过设备热点');
          err.code = 'NO_DEVICE';
          throw err;
        }
        // 2) 扫描，挑设备热点
        return scanWifiList(4500).then((list) => {
          const cands = (list || [])
            .filter((w) => devCfg.isDeviceSsid(w.SSID))
            .sort((a, b) => ((b.signalStrength || 0) - (a.signalStrength || 0))
              || ((b.signalLevel || 0) - (a.signalLevel || 0)));
          if (!cands.length) {
            const err = new Error('附近没有扫到 P4-CAN-XXXX 热点，请确认设备已上电并在广播');
            err.code = 'NO_DEVICE';
            throw err;
          }
          // 依次尝试（密码可能被用户改过）
          const queue = cands.slice();
          const next = () => {
            const w = queue.shift();
            if (!w) {
              const err = new Error('扫到设备热点但密码不对，请在下方改密码后重试');
              err.code = 'CONNECT_FAIL';
              throw err;
            }
            return tryConnect(w.SSID, savedPass())
              .catch(() => {
                if (savedPass() !== devCfg.AP_DEFAULT_PASS) {
                  return tryConnect(w.SSID, devCfg.AP_DEFAULT_PASS).catch(() => next());
                }
                return next();
              });
          };
          return next();
        });
      });
    });
  });
}

/**
 * 连一个 SSID 并确认关联成功。
 * 安卓部分机型在 connectWifi 前必须先触发一次扫描，否则直接报 12010/12011；
 * 这里在首次失败时补一次 getWifiList 再重试（幂等，Wi-Fi 列表本来也要拿）。
 */
function tryConnect(ssid, password) {
  if (!ssid) return Promise.reject(new Error('缺少热点名'));
  return connectWifi(ssid, password)
    .catch((firstErr) => {
      if (!isAndroid()) throw firstErr;
      return scanWifiList(3000)
        .then(() => wait(600))
        .then(() => connectWifi(ssid, password));
    })
    .then(() => waitUntilConnected(ssid))
    .then((cur) => {
      rememberSsid(ssid);
      rememberPass(password);
      markOk();
      return { ok: true, ssid: cur || ssid, already: false, auto: true };
    });
}

/** 手动指定 SSID/密码连接（连接页用） */
function connectManual(ssid, password) {
  return startWifi()
    .then(() => tryConnect(ssid, password || savedPass()));
}

module.exports = {
  ensureDeviceWifi,
  connectManual,
  tryConnect,
  isDeviceSsid,
  getCurSsid,
  getConnectedWifi,
  scanWifiList,
  savedSsid, rememberSsid, savedPass, rememberPass, lastOkAt, markOk,
  isAndroid, isIOS, platform,
  DEFAULT_PASS: devCfg.AP_DEFAULT_PASS,
  DEFAULT_IP: devCfg.AP_DEFAULT_IP,
};

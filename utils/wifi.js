/**
 * 设备热点（P4-CAN-XXXX）自动连接
 * - Android：wx.connectWifi 可直接连（需位置权限授权一次）
 * - iOS：微信不开放此能力，引导用户到系统设置手动连一次（记住后只管用数据）
 * - SSID 在用户手动连过一次后自动记住；热点密码默认 12345678，可在连接页改
 *
 * 隐私说明（重要，勿删）：
 *   本小程序不采集、不记录、不上传用户的地理位置，全工程没有调用 wx.getLocation /
 *   chooseLocation / onLocationChange / getFuzzyLocation / startLocationUpdate 等任何
 *   位置接口。scope.userLocation 在这里只有一个用途：安卓系统把「读取当前 Wi-Fi 名称」
 *   和「连接指定 Wi-Fi」归类为位置能力，微信据此要求该授权。
 *   触发时机：只有用户在「连接」页主动点「切换到 Wi-Fi」时才会请求，
 *   启动、浏览任何页面都不会请求。
 */
const SSID_KEY = 'wifi:apSsid';
const PASS_KEY = 'wifi:apPass';
const DEFAULT_PASS = '12345678';

function savedSsid() { try { return wx.getStorageSync(SSID_KEY) || ''; } catch (e) { return ''; } }
function rememberSsid(s) { try { if (s) wx.setStorageSync(SSID_KEY, s); } catch (e) {} }
function savedPass() { try { return wx.getStorageSync(PASS_KEY) || DEFAULT_PASS; } catch (e) { return DEFAULT_PASS; } }
function rememberPass(p) { try { if (p) wx.setStorageSync(PASS_KEY, p); } catch (e) {} }

function isDeviceSsid(s) { return /^P4-CAN-/.test(s || ''); }

function getCurSsid() {
  return new Promise((resolve) => {
    wx.getConnectedWifi({
      success: (r) => resolve((r.wifi && r.wifi.SSID) || ''),
      fail: () => resolve(''),
    });
  });
}

// 仅作为安卓 Wi-Fi 接口的系统前置条件请求，不读取任何位置数据。
function authLocation() {
  return new Promise((resolve) => {
    wx.authorize({ scope: 'scope.userLocation', success: () => resolve(true), fail: () => resolve(false) });
  });
}

function connectWifi(SSID, password) {
  return new Promise((resolve, reject) => {
    wx.startWifi({
      success: () => {
        wx.connectWifi({
          SSID, password,
          success: () => resolve(true),
          fail: (e) => reject(new Error('连接失败：' + (e.errMsg || ''))),
        });
      },
      fail: (e) => reject(new Error('Wi-Fi 初始化失败：' + (e.errMsg || ''))),
    });
  });
}

/**
 * 确保手机连着设备热点。
 * resolve({ ok:true, ssid }) 或 reject(Error)，err.code：
 *   NO_SAVED_SSID  从未连过设备热点（没有记住的 SSID）
 *   IOS_MANUAL     iOS 需手动到系统设置连接
 *   AUTH_DENIED    用户拒绝位置权限（Android 获取 Wi-Fi 状态需要）
 *   CONNECT_FAIL / WIFI_INIT_FAIL / CONNECT_TIMEOUT
 */
function ensureDeviceWifi() {
  return new Promise((resolve, reject) => {
    const platform = wx.getSystemInfoSync().platform;
    getCurSsid().then((cur) => {
      if (isDeviceSsid(cur)) {
        rememberSsid(cur);
        resolve({ ok: true, ssid: cur, already: true });
        return;
      }
      const ssid = savedSsid();
      if (!ssid) {
        const err = new Error('还没有连接过设备热点');
        err.code = 'NO_SAVED_SSID';
        reject(err);
        return;
      }
      if (platform !== 'android') {
        const err = new Error('iOS 请到系统设置连接 ' + ssid);
        err.code = 'IOS_MANUAL';
        reject(err);
        return;
      }
      authLocation().then((granted) => {
        if (!granted) {
          const err = new Error('安卓连接 Wi-Fi 需要位置权限（微信/系统要求，不读取位置）');
          err.code = 'AUTH_DENIED';
          reject(err);
          return;
        }
        // Android 连 Wi-Fi 还要求系统的「位置信息」总开关打开（光授权没用）
        try {
          const st = wx.getSystemSetting && wx.getSystemSetting();
          if (st && st.locationEnabled === false) {
            const err = new Error('请先打开手机的「位置信息」开关（系统级要求），再点自动连接');
            err.code = 'LOCATION_OFF';
            reject(err);
            return;
          }
        } catch (e) { /* 老基础库没有该接口，忽略继续 */ }
        connectWifi(ssid, savedPass())
          .then(() => {
            // 轮询确认关联（系统切换热点可能要几秒，固定 3 秒经常误报）
            let tries = 0;
            const poll = () => {
              tries += 1;
              getCurSsid().then((now) => {
                if (isDeviceSsid(now)) { resolve({ ok: true, ssid: now }); return; }
                if (tries < 8) { setTimeout(poll, 1500); return; }
                const err = new Error('已发起连接但未确认关联，请稍候重试');
                err.code = 'CONNECT_TIMEOUT';
                reject(err);
              });
            };
            setTimeout(poll, 1500);
          })
          .catch((firstErr) => {
            // 部分安卓机型 connectWifi 前必须触发一次扫描，否则直接失败：
            // 扫描到目标热点后重试一次连接。
            wx.getWifiList({
              success: () => {
                setTimeout(() => {
                  connectWifi(ssid, savedPass())
                    .then(() => {
                      let tries = 0;
                      const poll = () => {
                        tries += 1;
                        getCurSsid().then((now) => {
                          if (isDeviceSsid(now)) { resolve({ ok: true, ssid: now }); return; }
                          if (tries < 8) { setTimeout(poll, 1500); return; }
                          const err = new Error('已发起连接但未确认关联，请稍候重试');
                          err.code = 'CONNECT_TIMEOUT';
                          reject(err);
                        });
                      };
                      setTimeout(poll, 1500);
                    })
                    .catch((e2) => {
                      const msg = String((e2 && e2.message) || e2);
                      let friendly = /password|auth/i.test(msg) ? '热点密码不对，请在上方改成设备热点密码' : msg;
                      const err = new Error(friendly);
                      err.code = 'CONNECT_FAIL';
                      reject(err);
                    });
                }, 1200);
              },
              fail: () => {
                const msg = String((firstErr && firstErr.message) || firstErr);
                let friendly = /password|auth/i.test(msg) ? '热点密码不对，请在上方改成设备热点密码' : msg;
                const err = new Error(friendly);
                err.code = 'CONNECT_FAIL';
                reject(err);
              },
            });
          });
      });
    });
  });
}

module.exports = {
  ensureDeviceWifi, isDeviceSsid, getCurSsid,
  savedSsid, rememberSsid, savedPass, rememberPass,
  DEFAULT_PASS,
};

/**
 * P4CAN BLE 通信层
 * 对应固件 v3.35.3 的 BLE GATT 控制通道
 *
 * 协议：
 *   Service  50633420-0001-4C41-9F2E-503443414E00
 *   写特征    50633420-0002-4C41-9F2E-503443414E00  (WRITE)
 *   通知特征  50633420-0003-4C41-9F2E-503443414E00  (NOTIFY)
 *   命令以 "\n" 结尾，响应为一行文本：OK ... / ERR ...
 *
 * 支持命令：PING | STATUS | NAG 0/1 | PREHEAT 0/1 | TLSSC 0/1
 */

const SERVICE_UUID = '50633420-0001-4C41-9F2E-503443414E00';
const REQ_UUID = '50633420-0002-4C41-9F2E-503443414E00';
const RSP_UUID = '50633420-0003-4C41-9F2E-503443414E00';

const DEVICE_KEY = 'p4can_ble_device';
const NAME_KEY = 'p4can_ble_name';

const CMD_TIMEOUT = 6000;

const state = {
  adapterReady: false,
  scanning: false,
  connected: false,
  deviceId: '',
  deviceName: '',
  serviceId: '',
  writeCharId: '',
  notifyCharId: '',
  lastError: '',
};

// 命令串行队列：一次只发一条，避免响应错配
// 原子操作锁：BLE 链路上任意时刻只允许一个操作（一条命令，或一条完整的
// "首页 + 全部分页"拉取）在执行。固件只有一个全局分页缓存，两个分页请求
// 交错时后发请求会覆盖缓存，先发请求的 PAGE 拿到错的数据或 410 no-page
// （实测：GET wifi/status 插进 PAGE 5600 中间 → 两次 410）。因此：
//  - 单条命令 → runAtomic(() => rawSend(cmd))
//  - 多页拉取 → runAtomic(整条链)（api.js 的 bleFetch）
let opChain = Promise.resolve();
function runAtomic(fn) {
  const p = opChain.then(fn, fn);
  opChain = p.then(() => {}, () => {});
  return p;
}
let pending = null; // { resolve, reject, timer }
let notifyBound = false;

function logErr(e) {
  state.lastError = (e && (e.errMsg || e.message)) || String(e);
  console.warn('[BLE]', state.lastError);
}

// ---------- 适配器 ----------
function openAdapter() {
  return new Promise((resolve, reject) => {
    if (state.adapterReady) return resolve();
    wx.openBluetoothAdapter({
      mode: 'central',
      success: () => { state.adapterReady = true; resolve(); },
      fail: (e) => {
        logErr(e);
        const msg = /not available|10001/i.test(e.errCode + '') || /10001/.test(e.errMsg || '')
          ? '请先打开手机蓝牙'
          : (e.errMsg || '蓝牙初始化失败');
        reject(new Error(msg));
      },
    });
  });
}

function closeAdapter() {
  if (!state.adapterReady) return;
  wx.closeBluetoothAdapter({ complete: () => { state.adapterReady = false; } });
}

// ---------- 扫描 ----------
function startScan(useServiceFilter) {
  return openAdapter().then(() => new Promise((resolve, reject) => {
    state.scanning = true;
    const opts = {
      allowDuplicatesKey: false,
      success: () => resolve(),
      fail: (e) => { state.scanning = false; logErr(e); reject(new Error(e.errMsg || '扫描失败')); },
    };
    // 默认按 P4CAN 服务 UUID 过滤，只看到本模块，列表更干净。
    // 个别机型/系统在广播未携带 service UUID 时会漏扫，调用方可降级为全扫。
    if (useServiceFilter !== false) opts.services = [SERVICE_UUID];
    wx.startBluetoothDevicesDiscovery(opts);
  }));
}

function stopScan() {
  return new Promise((resolve) => {
    if (!state.scanning) return resolve();
    wx.stopBluetoothDevicesDiscovery({
      complete: () => { state.scanning = false; resolve(); },
    });
  });
}

/**
 * 监听发现结果。onFound(list) 只返回 P4CAN 模块（按服务 UUID 或名字匹配），
 * 避免列表里混入一堆无关蓝牙设备。
 */
function onDeviceFound(onFound) {
  const norm = (d) => ({
    deviceId: d.deviceId,
    name: d.name || d.localName || 'P4-CAN',
    RSSI: d.RSSI,
  });
  const match = (d) => {
    const name = (d.name || d.localName || '').toUpperCase();
    const uuids = (d.advertisServiceUUIDs || []).map((u) => u.toUpperCase());
    return uuids.indexOf(SERVICE_UUID) >= 0 || /P4-CAN|P4CAN/.test(name);
  };
  const handler = (res) => {
    const matched = (res.devices || []).filter(match).map(norm);
    // 去重
    const uniq = matched.reduce((acc, cur) => {
      if (!acc.some((x) => x.deviceId === cur.deviceId)) acc.push(cur);
      return acc;
    }, []);
    if (uniq.length) onFound(uniq);
  };
  wx.onBluetoothDeviceFound(handler);
  return handler;
}

function offDeviceFound(handler) {
  if (handler && wx.offBluetoothDeviceFound) wx.offBluetoothDeviceFound(handler);
}

// ---------- 连接 ----------
// 响应分片累积：固件按 MTU 切分长响应，最后一个分片带 "\n"。
// 用原始字节累积（不能用字符串累积）：UTF-8 多字节字符可能被分片切开，
// 按片解码会损坏中文；全量收完再统一解码。
let rxBytes = [];

function bytesToUtf8(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 1024) {
    s += String.fromCharCode.apply(null, bytes.slice(i, i + 1024));
  }
  try { return decodeURIComponent(escape(s)); } catch (e) { return s; }
}

// 关键：wx.onBLECharacteristicValueChange 是全局监听器，重复注册会叠加
// （iPad 实测 21 个监听器），每个都会往接收缓冲追加同一份数据导致响应
// 错乱、命令超时。所以 handler 只定义一次、只注册一次。
let notifyListenerRegistered = false;
const bleNotifyHandler = (res) => {
  const arr = new Uint8Array(res.value);
  for (let i = 0; i < arr.length; i++) rxBytes.push(arr[i]);
  // 完整响应以 \n (0x0A) 结尾
  if (arr.length === 0 || rxBytes[rxBytes.length - 1] !== 10) {
    if (rxBytes.length > 16384) rxBytes = [];
    return;
  }
  const totalBytes = rxBytes.length;
  const complete = bytesToUtf8(rxBytes).trim();
  rxBytes = [];
  if (!complete) return;   // 连接时的空推送
  if (pending) {
    const p = pending;
    pending = null;
    clearTimeout(p.timer);
    // bytes = 本次响应的原始字节数（供 PAGE 分页按字节偏移续拉）
    p.resolve({ text: complete, bytes: totalBytes });
  }
};

function bindNotify() {
  if (notifyBound) return Promise.resolve();

  const serviceId = state.serviceId || SERVICE_UUID;
  const characteristicId = state.notifyCharId || RSP_UUID;

  // 微信 Android 端的已知问题：特征发现后立刻订阅 CCCD 可能失败，
  // 先 read 一次该特征能强制 GATT 缓存就绪（特征本身支持 read）。
  const warmUp = () => new Promise((resolve) => {
    wx.readBLECharacteristicValue({
      deviceId: state.deviceId,
      serviceId,
      characteristicId,
      complete: () => resolve(),
    });
  });

  const attempt = (left) => new Promise((resolve, reject) => {
    wx.notifyBLECharacteristicValueChange({
      state: true,
      deviceId: state.deviceId,
      serviceId,
      characteristicId,
      success: () => {
        notifyBound = true;
        // 监听器只注册一次（见上方说明），且要在订阅生效前就位
        if (!notifyListenerRegistered) {
          notifyListenerRegistered = true;
          wx.onBLECharacteristicValueChange(bleNotifyHandler);
        }
        resolve();
      },
      fail: (e) => {
        logErr(e);
        // Android 上 CCCD 写入偶发失败（GATT 尚未就绪），退避后重试
        if (left > 0) {
          setTimeout(() => attempt(left - 1).then(resolve, reject), 400);
          return;
        }
        reject(new Error('订阅通知失败：' + (e.errMsg || '') + ' [' + (e.errCode || '?') + ']'));
      },
    });
  });

  // 连接后立刻订阅在部分机型上会失败：先读一次特征唤醒 GATT 缓存，再稍等片刻
  return warmUp()
    .then(() => new Promise((r) => setTimeout(r, 250)))
    .then(() => attempt(2));
}

function ab2str(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  try { return decodeURIComponent(escape(out)); } catch (e) { return out; }
}

function str2ab(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i);
  return out.buffer;
}

// 连接状态监听：系统/设备侧断开时通知上层，便于自动重连
let connWatcherBound = false;
const listeners = { disconnect: null };

function bindConnWatcher() {
  if (connWatcherBound) return;
  connWatcherBound = true;
  wx.onBLEConnectionStateChange((res) => {
    if (res.deviceId === state.deviceId && !res.connected) {
      state.connected = false;
      notifyBound = false;
      rxBytes = [];
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('连接已断开'));
        pending = null;
      }
      if (typeof listeners.disconnect === 'function') {
        listeners.disconnect({ deviceId: res.deviceId, name: state.deviceName });
      }
    }
  });
}

function onDisconnect(fn) { listeners.disconnect = fn; }

/** 把微信原始蓝牙错误码翻译成人能看懂的提示。 */
function friendlyConnError(raw) {
  const msg = String(raw || '');
  if (/already/i.test(msg)) return '连接已存在，正在重置…';
  if (/10001/.test(msg)) return '手机蓝牙未开启，请先打开蓝牙';
  if (/10006/.test(msg)) return '连接超时，请靠近设备后重试';
  if (/10003/.test(msg)) return '连接失败，请先在手机蓝牙设置里「取消配对」本设备后重试';
  if (/10012/.test(msg)) return '连接超时，请靠近设备后重试';
  return '连接失败：' + msg;
}

/**
 * 建立连接。微信偶尔会残留上一次的 BLE 连接状态，直接连会返回
 * "createBLEConnection:fail:already"。此时先 closeBLEConnection 清掉残留，
 * 再重试一次，用户不需要手动去设置里折腾。
 */
function createConn(deviceId, retried) {
  return new Promise((resolve, reject) => {
    wx.createBLEConnection({
      deviceId,
      timeout: 12000,
      success: () => resolve(),
      fail: (e) => {
        logErr(e);
        const msg = e.errMsg || '';
        const stale = /already/i.test(msg);
        if (!retried && stale) {
          // 残留连接：强制关闭后重试
          wx.closeBLEConnection({
            deviceId,
            complete: () => {
              setTimeout(() => {
                createConn(deviceId, true).then(resolve, reject);
              }, 500);
            },
          });
          return;
        }
        // 重试一次后仍然 already → 连接被系统或其他 App 占着
        reject(new Error(
          retried && stale
            ? '连接被占用：请到手机「设置 → 蓝牙」里取消配对 P4-CAN，再回来重试'
            : friendlyConnError(msg)
        ));
      },
    });
  });
}

function connect(deviceId, deviceName) {
  return openAdapter()
    .then(() => stopScan())
    .then(() => createConn(deviceId, false))
    .then(() => {
      // 关键：订阅/写入/读取都用 state.deviceId，必须在发现服务之前就赋值，
      // 否则首次连接时它是空字符串，订阅必然失败（10002/10005）。
      state.deviceId = deviceId;
    })
    .then(() => new Promise((resolve, reject) => {
      // 部分机型需要稍等才能取服务
      setTimeout(() => {
        wx.getBLEDeviceServices({
          deviceId,
          success: (res) => {
            const svc = (res.services || []).find((s) => s.uuid.toUpperCase() === SERVICE_UUID);
            if (!svc) return reject(new Error('设备未提供 P4CAN 蓝牙服务'));
            wx.getBLEDeviceCharacteristics({
              deviceId,
              serviceId: svc.uuid,
              success: (r2) => {
                const chars = r2.characteristics || [];
                const req = chars.find((c) => c.uuid.toUpperCase() === REQ_UUID);
                const rsp = chars.find((c) => c.uuid.toUpperCase() === RSP_UUID);
                if (!req || !rsp) return reject(new Error('蓝牙特征缺失'));
                // 保存设备实际返回的 UUID：微信要求订阅/写入使用发现结果里的原样值
                state.serviceId = svc.uuid;
                state.writeCharId = req.uuid;
                state.notifyCharId = rsp.uuid;
                resolve();
              },
              fail: (e) => reject(new Error('读取特征失败：' + (e.errMsg || ''))),
            });
          },
          fail: (e) => reject(new Error('读取服务失败：' + (e.errMsg || ''))),
        });
      }, 350);
    }))
    .then(() => bindNotify())
    .then(() => {
      // 刻意不调用 wx.setBLEMTU：ESP-Hosted(C6) 在 MTU 协商时会让 BLE 栈崩溃，
      // 连带 Wi-Fi AP 一起死机（实测）。固定用默认 MTU(23) + 固件分页协议，
      // 功能完全正确，只是大响应的分页会慢一点。
    })
    .then(() => {
      state.connected = true;
      state.deviceId = deviceId;
      state.deviceName = deviceName || 'P4-CAN';
      rxBytes = [];
      bindConnWatcher();
      try {
        wx.setStorageSync(DEVICE_KEY, deviceId);
        wx.setStorageSync(NAME_KEY, state.deviceName);
      } catch (e) { /* ignore */ }
      return { deviceId, name: state.deviceName };
    })
    .catch((err) => {
      state.connected = false;
      // 关键：任何一步失败都要释放连接。设备只有一个连接槽，
      // 泄漏的连接会让它停止广播，表现为"设备从此再也扫不到"。
      try {
        wx.closeBLEConnection({
          deviceId,
          complete: () => {
            // 稍等设备侧 onDisconnect 触发并重启广播
            setTimeout(() => {}, 50);
          },
        });
      } catch (e) { /* ignore */ }
      throw err;
    });
}

function disconnect() {
  const id = state.deviceId;
  state.connected = false;
  notifyBound = false;
  // 清掉按设备缓存的 UUID，换设备/重连时重新发现
  state.serviceId = '';
  state.writeCharId = '';
  state.notifyCharId = '';
  if (pending) { clearTimeout(pending.timer); pending.reject(new Error('已断开')); pending = null; }
  if (!id) return Promise.resolve();
  return new Promise((resolve) => {
    wx.closeBLEConnection({ deviceId: id, complete: () => resolve() });
  });
}

// ---------- 命令 ----------
// 命令写入按 MTU-3 = 20 字节分片（Android 默认 MTU 23 下单写超过 20 字节会
// 直接失败，iOS 虽能自动长写但行为不一致）。固件按 "\n" 重组整条命令。
const WRITE_CHUNK = 20;

function writeChunked(full) {
  const chunks = [];
  for (let i = 0; i < full.length; i += WRITE_CHUNK) {
    chunks.push(full.slice(i, i + WRITE_CHUNK));
  }
  return chunks.reduce((p, c) => p.then(() => new Promise((resolve, reject) => {
    wx.writeBLECharacteristicValue({
      deviceId: state.deviceId,
      serviceId: state.serviceId || SERVICE_UUID,
      characteristicId: state.writeCharId || REQ_UUID,
      value: str2ab(c),
      success: () => setTimeout(resolve, 30),
      fail: (e) => { logErr(e); reject(new Error('写入失败：' + (e.errMsg || ''))); },
    });
  })), Promise.resolve());
}

function rawSend(cmd) {
  return new Promise((resolve, reject) => {
    if (!state.connected) return reject(new Error('蓝牙未连接'));
    rxBytes = [];    // 每次新命令前清空接收缓存
    pending = {
      resolve,
      reject,
      timer: setTimeout(() => {
        pending = null;
        reject(new Error('命令超时'));
      }, CMD_TIMEOUT),
    };
    // 分片写入（固件按 \n 重组整条命令）；Android 默认 MTU 下单写 >20B 必挂
    writeChunked(cmd + '\n').catch((e) => {
      if (pending) { clearTimeout(pending.timer); pending = null; }
      reject(e);
    });
  });
}

/** 执行一条命令（原子锁内），返回 { text, bytes } */
function send(cmd) {
  return runAtomic(() => rawSend(cmd));
}

/** 旧接口：只取文本 */
function sendText(cmd) { return send(cmd).then((r) => r.text); }

// ---------- 高层接口 ----------
function ping() { return sendText('PING'); }

function status() {
  return sendText('STATUS').then(parseStatus);
}

function parseStatus(text) {
  // 形如：OK {"fw":"v3.35.3","nag":1,"preheat":0,"ble":1}
  if (!text || text.indexOf('OK ') !== 0) throw new Error(text || '无效响应');
  const json = text.slice(3).trim();
  try { return JSON.parse(json); } catch (e) { throw new Error('解析失败：' + json); }
}

function setNag(on) { return sendText('NAG ' + (on ? '1' : '0')); }
function setPreheat(on) { return sendText('PREHEAT ' + (on ? '1' : '0')); }
function setTlssc(on) { return sendText('TLSSC ' + (on ? '1' : '0')); }

function isConnected() { return state.connected; }
function getState() { return Object.assign({}, state); }
function lastDevice() {
  try {
    return { deviceId: wx.getStorageSync(DEVICE_KEY) || '', name: wx.getStorageSync(NAME_KEY) || '' };
  } catch (e) { return { deviceId: '', name: '' }; }
}

module.exports = {
  SERVICE_UUID, REQ_UUID, RSP_UUID,
  openAdapter, closeAdapter,
  startScan, stopScan, onDeviceFound, offDeviceFound,
  connect, disconnect, onDisconnect,
  send, rawSend, runAtomic, ping, status, setNag, setPreheat, setTlssc,
  isConnected, getState, lastDevice,
};

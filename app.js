const wifi = require('./utils/wifi.js');
const api = require('./utils/api.js');

App({
  globalData: {
    appName: 'P4 智驾台',
    version: 'v2.0.0',
    developer: 'EmptyCity',
    // 自动连接结果，供各页面读取（避免重复触发）
    wifiState: { tried: false, ok: false, ssid: '', error: '', code: '' },
  },

  onLaunch() {
    // autoConnect 内部已吞掉所有失败并写进 globalData.wifiState，
    // 这里再挂一个 catch 兜住同步抛错，避免 unhandled rejection。
    this.autoConnect().catch(() => {});
  },

  /**
   * 启动即尝试连上设备热点（安卓可全自动；iOS 给引导）
   * 失败不阻塞界面：连接页会显示原因，用户可以手动处理。
   */
  autoConnect() {
    const st = this.globalData.wifiState;
    if (st.tried) return Promise.resolve(st);
    st.tried = true;
    return wifi.ensureDeviceWifi()
      .then((r) => {
        st.ok = true;
        st.ssid = r.ssid || '';
        st.error = '';
        st.code = '';
        // 连上后再探一次设备，失败也没关系（页面自己会重试）
        return api.probe();
      })
      .catch((e) => {
        st.ok = false;
        st.error = (e && e.message) || '自动连接失败';
        st.code = (e && e.code) || '';
        return st;
      });
  },
});

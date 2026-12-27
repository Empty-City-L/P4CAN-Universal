Component({
  properties: {
    title: { type: String, value: 'P4CAN' },
    showBack: { type: Boolean, value: false },
    showLive: { type: Boolean, value: false },
    liveState: { type: String, value: '' },
    // true: 导航行悬浮，不占高度（tab 页用，让内容顶到状态栏下方）
    // false: 导航行正常占据高度（详情页用，避免返回按钮压住标题）
    float: { type: Boolean, value: true },
  },
  data: {
    statusBarHeight: 39,
    navHeight: 36,
    capsuleRight: 100,
  },
  lifetimes: {
    attached() {
      let statusBarHeight = 39;
      let capsuleRight = 100;
      try {
        const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
        statusBarHeight = info.statusBarHeight || 39;
        const menu = wx.getMenuButtonBoundingClientRect();
        const w = Number(info.windowWidth);
        const left = Number(menu && menu.left);
        // 主题按钮紧贴胶囊左侧（留呼吸间隙）；任一侧取不到就退回默认 100
        if (Number.isFinite(w) && Number.isFinite(left) && left > 0 && left < w) {
          capsuleRight = Math.max(76, (w - left) + 2);
        }
      } catch (e) {}
      // 仅容纳右上角主题按钮（68rpx）即可，去掉标题后无需 44px 行高
      this.setData({
        statusBarHeight,
        capsuleRight,
        navHeight: 36,
      });
    },
  },
  methods: {
    onBack() {
      wx.navigateBack();
    },
    onThemeChange(e) {
      this.triggerEvent('themechange', e.detail);
    },
    onPickerOpen() {
      this.triggerEvent('pickeropen');
    },
    onPickerClose() {
      this.triggerEvent('pickerclose');
    },
  },
});

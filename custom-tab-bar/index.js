const theme = require('../utils/theme.js');

Component({
  data: {
    selected: 0,
    hidden: false,
    themeId: 'auto',
    light: false,
    list: [
      { pagePath: '/pages/home/home', text: '主屏', icon: '◉' },
      { pagePath: '/pages/settings/settings', text: '设置', icon: '⚙' },
      { pagePath: '/pages/devices/devices', text: '设备', icon: '⌘' },
      { pagePath: '/pages/connect/connect', text: '连接', icon: '◎' },
    ],
  },

  lifetimes: {
    attached() { this.syncTheme(); },
  },

  pageLifetimes: {
    show() { this.syncTheme(); },
  },

  methods: {
    syncTheme() {
      const id = theme.get();
      const light = id === 'moonlight';
      if (id !== this.data.themeId || light !== this.data.light) {
        this.setData({ themeId: id, light });
      }
    },

    onTap(e) {
      const { path, index } = e.currentTarget.dataset;
      if (index === this.data.selected) return;
      wx.switchTab({ url: path });
    },
  },
});

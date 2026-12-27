const theme = require('../../utils/theme.js');

Component({
  data: {
    themes: theme.THEMES,
    themeId: 'auto',
    current: theme.THEMES[0],
    visible: false,
  },
  lifetimes: {
    attached() {
      const id = theme.get();
      this.setData({ themeId: id, current: theme.find(id) });
    },
  },
  methods: {
    open() {
      this.setData({ visible: true });
      this.triggerEvent('open');
    },
    close() {
      this.setData({ visible: false });
      this.triggerEvent('close');
    },
    pick(e) {
      const id = e.currentTarget.dataset.id;
      theme.set(id);
      this.setData({ themeId: id, current: theme.find(id) });
      // 关闭弹层（会触发 close 事件，让页面恢复 Dock）
      this.close();
      // 通知宿主页面更新容器配色与导航栏
      this.triggerEvent('change', { themeId: id });
    },
  },
});

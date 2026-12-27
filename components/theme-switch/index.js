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
      // 先通知宿主换色，再关弹层：反序会让页面在 close 里先刷新一次旧主题
      this.triggerEvent('change', { themeId: id });
      this.close();
    },
  },
});

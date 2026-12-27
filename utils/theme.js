/**
 * UI 风格主题系统
 * - 主题偏好保存在本地 wx.Storage
 * - auto：跟随 AP 驾驶状态变色（灰/蓝/绿）
 * - 其余为固定风格：graphite / ocean / aurora / moonlight
 */

const KEY = 'p4can_ui_theme';

const THEMES = [
  {
    id: 'auto', name: '自动', sub: '跟随驾驶状态变色',
    c1: '#4b4b55', c2: '#86adff', c3: '#5ee39a',
    navBg: '#1d1d21', navFront: '#ffffff',
  },
  {
    id: 'graphite', name: '石墨', sub: '深灰 · 沉稳克制',
    c1: '#2b2b31', c2: '#6b7280', c3: '#b6bcc7',
    navBg: '#1a1a1e', navFront: '#ffffff',
  },
  {
    id: 'ocean', name: '深海', sub: '靛蓝 · 科技冷调',
    c1: '#1e3a8a', c2: '#3b82f6', c3: '#93c5fd',
    navBg: '#121a2c', navFront: '#ffffff',
  },
  {
    id: 'aurora', name: '极光', sub: '翠绿 · 通透轻盈',
    c1: '#065f46', c2: '#10b981', c3: '#6ee7b7',
    navBg: '#0d1f18', navFront: '#ffffff',
  },
  {
    id: 'moonlight', name: '月光', sub: '浅色 · 明亮柔和',
    c1: '#dbe2ef', c2: '#93c5fd', c3: '#ffffff',
    navBg: '#eef0f5', navFront: '#000000',
  },
];

function get() {
  try {
    const id = wx.getStorageSync(KEY);
    return THEMES.some((t) => t.id === id) ? id : 'auto';
  } catch (e) {
    return 'auto';
  }
}

function set(id) {
  wx.setStorageSync(KEY, id);
}

function find(id) {
  return THEMES.find((t) => t.id === id) || THEMES[0];
}

/**
 * 计算应用到 .app 容器的 class
 * auto 主题：使用 AP 状态 class（ap-autosteer / ap-noa）
 * 固定主题：使用 theme-<id>
 */
function appClass(themeId, apTheme) {
  if (themeId === 'auto') {
    return apTheme === 'autosteer' || apTheme === 'noa' ? 'ap-' + apTheme : '';
  }
  return 'theme-' + themeId;
}

/**
 * 计算导航栏配色
 * auto + AP 状态 → 跟随 AP 变色；固定主题 → 用主题色
 */
function nav(themeId, apTheme) {
  if (themeId === 'auto') {
    const map = {
      autosteer: { backgroundColor: '#121a2c', frontColor: '#ffffff' },
      noa: { backgroundColor: '#11201a', frontColor: '#ffffff' },
      standby: { backgroundColor: '#1d1d21', frontColor: '#ffffff' },
    };
    return map[apTheme] || map.standby;
  }
  const t = find(themeId);
  return { backgroundColor: t.navBg, frontColor: t.navFront };
}

function applyNav(themeId, apTheme) {
  const cfg = nav(themeId, apTheme);
  wx.setNavigationBarColor({ frontColor: cfg.frontColor, backgroundColor: cfg.backgroundColor });
}

/**
 * 主题切换后立即刷新所有已存在页面与自定义 tab bar。
 * 仅靠 pageLifetimes.show 同步不够：在同一个页面里切主题时页面不会重新 show，
 * 底部导航就会停留在旧配色上。
 */
function notifyAll() {
  try {
    const pages = getCurrentPages() || [];
    pages.forEach((p) => {
      try {
        if (typeof p.applyTheme === 'function') p.applyTheme();
        if (typeof p.getTabBar === 'function') {
          const tb = p.getTabBar();
          if (tb && typeof tb.syncTheme === 'function') tb.syncTheme();
        }
      } catch (e) { /* 单页失败不影响其他页 */ }
    });
  } catch (e) { /* ignore */ }
}

module.exports = { KEY, THEMES, get, set, find, appClass, nav, applyNav, notifyAll };

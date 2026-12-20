/* 今天吃什么 · 单页应用（零依赖，所有文本以 textContent 写入，无 innerHTML） */
(function () {
  'use strict';

  var DEMO = { username: 'demo', password: 'Demo@12345' };
  var QUICK_PLACES = [
    { label: '成都春熙路', lat: 30.657, lon: 104.081 },
    { label: '北京国贸', lat: 39.9087, lon: 116.4587 },
    { label: '上海人民广场', lat: 31.2304, lon: 121.4737 },
    { label: '广州天河', lat: 23.1322, lon: 113.3238 },
    { label: '深圳南山', lat: 22.5397, lon: 113.9366 },
  ];
  var CATEGORIES = [
    { key: 'chinese', label: '中餐' },
    { key: 'hotpot_bbq', label: '火锅烧烤' },
    { key: 'noodles', label: '面食粉面' },
    { key: 'fastfood', label: '快餐简餐' },
    { key: 'cafe', label: '咖啡甜品' },
    { key: 'other', label: '其他' },
  ];
  var CAT_COLOR = {
    chinese: '#e2552b',
    hotpot_bbq: '#b83a2e',
    noodles: '#d98a2b',
    fastfood: '#f0a63a',
    cafe: '#7a3f56',
    other: '#7f8c8a',
  };
  var CAT_BADGE = {
    chinese: 'linear-gradient(145deg, #ef6a3d, #cf451d)',
    hotpot_bbq: 'linear-gradient(145deg, #d0574a, #9e2f22)',
    noodles: 'linear-gradient(145deg, #e9a23f, #c87a1c)',
    fastfood: 'linear-gradient(145deg, #f2b450, #d98a2b)',
    cafe: 'linear-gradient(145deg, #9a5a6f, #7a3f56)',
    other: 'linear-gradient(145deg, #8fa39d, #647873)',
  };

  var state = {
    booted: false,
    user: null,
    view: 'nearby',
    lists: [],
    activeListId: null,
    listItems: [],
    listMeta: null,
    listQuery: '',
    listFilter: 'all',
    importOpen: false,
    importResult: null,
    importBusy: false,
    mode: 'nearby',
    category: '',
    pickListId: null,
    center: null,
    centerLabel: '',
    nearby: null,
    nearbyLoading: false,
    nearbyError: '',
    cacheNotice: '',
    drawing: false,
    currentPick: null,
    pickSource: '',
    excluded: {},
    history: [],
    stats: null,
    geoStatus: '',
    historyLoading: false,
  };

  /* ------------------------------ 基础工具 ------------------------------ */

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }

  function h(tag, props) {
    var el = document.createElement(tag);
    var key;
    var children = Array.prototype.slice.call(arguments, 2);
    if (props) {
      for (key in props) {
        if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
        var val = props[key];
        if (val === null || val === undefined || val === false) continue;
        if (key === 'class') el.className = val;
        else if (key === 'text') el.textContent = val;
        else if (key === 'style') el.setAttribute('style', val);
        else if (key.indexOf('on') === 0 && typeof val === 'function') el.addEventListener(key.slice(2), val);
        else if (key === 'disabled' || key === 'checked' || key === 'selected' || key === 'required' || key === 'readOnly') el[key] = Boolean(val);
        else el.setAttribute(key, String(val));
      }
    }
    appendChildren(el, children);
    return el;
  }

  function appendChildren(el, children) {
    for (var i = 0; i < children.length; i += 1) {
      var child = children[i];
      if (child === null || child === undefined || child === false) continue;
      if (Array.isArray(child)) appendChildren(el, child);
      else if (typeof child === 'string' || typeof child === 'number') el.appendChild(document.createTextNode(String(child)));
      else el.appendChild(child);
    }
  }

  function icon(name, extraClass) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon' + (extraClass ? ' ' + extraClass : ''));
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name);
    svg.appendChild(use);
    return svg;
  }

  function catLabel(key) {
    for (var i = 0; i < CATEGORIES.length; i += 1) {
      if (CATEGORIES[i].key === key) return CATEGORIES[i].label;
    }
    return '其他';
  }

  function fmtDist(m) {
    if (m === null || m === undefined) return '距离未知';
    if (m >= 1000) return (Math.round(m / 100) / 10).toFixed(1) + ' km';
    return Math.round(m) + ' m';
  }

  function fmtTime(iso) {
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }

  function fmtDate(iso) {
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return { day: '', time: '' };
    return { day: (d.getMonth() + 1) + '/' + d.getDate(), time: String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') };
  }

  function catColor(key) {
    return CAT_COLOR[key] || CAT_COLOR.other;
  }

  function catBadgeBg(key) {
    return CAT_BADGE[key] || CAT_BADGE.other;
  }

  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
    return el;
  }

  function toast(message, type) {
    var root = $('#toast-root');
    if (!root) return;
    var el = h('div', { class: 'toast' + (type ? ' ' + type : ''), role: 'status', text: message });
    root.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3200);
  }

  /* ------------------------------ 接口封装 ------------------------------ */

  function api(path, options) {
    var opts = options || {};
    var init = { method: opts.method || 'GET', credentials: 'same-origin', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(path, init).then(function (res) {
      if (res.status === 204) return { ok: true, status: 204, data: null };
      return res.json().catch(function () { return null; }).then(function (data) {
        if (res.status === 401 && state.user) {
          state.user = null;
          renderAuth();
        }
        if (!res.ok) {
          var err = new Error((data && data.error && data.error.message) || ('请求失败（HTTP ' + res.status + '）'));
          err.status = res.status;
          err.code = data && data.error && data.error.code;
          err.details = data && data.error && data.error.details;
          throw err;
        }
        return { ok: true, status: res.status, data: data };
      });
    });
  }

  /* ------------------------------ 启动 ------------------------------ */

  function boot() {
    api('/api/auth/me').then(function (res) {
      state.user = res.data.user;
      return loadInitialData().then(function () { return refreshStats(); });
    }).then(function () {
      state.booted = true;
      renderApp();
    }).catch(function () {
      state.user = null;
      renderAuth();
    });
  }

  function loadInitialData() {
    return api('/api/lists').then(function (res) {
      state.lists = res.data.lists || [];
      if (!state.pickListId) {
        var def = state.lists.filter(function (l) { return l.isDefault; })[0] || state.lists[0];
        state.pickListId = def ? def.id : null;
      }
      if (!state.activeListId) {
        var first = state.lists.filter(function (l) { return l.isDefault; })[0] || state.lists[0];
        state.activeListId = first ? first.id : null;
      }
      if (state.activeListId) return loadListItems(state.activeListId);
      state.listItems = [];
      state.listMeta = null;
      return null;
    });
  }

  function loadListItems(listId) {
    if (!listId) return Promise.resolve();
    return api('/api/lists/' + listId + '/items').then(function (res) {
      state.listItems = res.data.items || [];
      state.listMeta = res.data.list || null;
    }).catch(function (err) {
      toast(err.message, 'error');
    });
  }

  /* ------------------------------ 登录 / 注册页 ------------------------------ */

  function renderAuth() {
    var app = $('#app');
    clear(app);
    var authTab = { mode: 'login' };
    var formError = h('p', { class: 'form-error', role: 'alert', hidden: 'hidden' });
    var usernameInput = h('input', { class: 'input', id: 'auth-username', name: 'username', type: 'text', autocomplete: 'username', placeholder: '2–20 位中文、字母、数字或下划线', required: 'required', maxlength: '20' });
    var passwordInput = h('input', { class: 'input', id: 'auth-password', name: 'password', type: 'password', autocomplete: 'current-password', placeholder: '8–72 位，含字母和数字', required: 'required', maxlength: '72' });
    var nicknameInput = h('input', { class: 'input', id: 'auth-nickname', name: 'nickname', type: 'text', autocomplete: 'nickname', placeholder: '怎么称呼你（选填，≤ 20 字）', maxlength: '20' });
    var submitBtn = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, '登录');
    var titleEl = h('h2', { class: 'auth-title', text: '欢迎回来' });
    var subEl = h('p', { class: 'auth-sub', text: '登录后继续你的美食清单与抽取记录。' });
    var tabLogin = h('button', { class: 'auth-tab active', type: 'button', text: '登录' });
    var tabRegister = h('button', { class: 'auth-tab', type: 'button', text: '注册' });
    var nicknameField = h('div', { class: 'field', hidden: 'hidden' },
      h('label', { for: 'auth-nickname', text: '昵称（选填）' }),
      nicknameInput,
      h('span', { class: 'field-hint', text: '不填则默认使用用户名。' }),
    );

    function showError(msg) {
      if (!msg) { formError.hidden = true; formError.textContent = ''; return; }
      formError.textContent = msg;
      formError.hidden = false;
    }

    function setMode(mode) {
      authTab.mode = mode;
      var isLogin = mode === 'login';
      tabLogin.classList.toggle('active', isLogin);
      tabRegister.classList.toggle('active', !isLogin);
      titleEl.textContent = isLogin ? '欢迎回来' : '注册新账号';
      subEl.textContent = isLogin ? '登录后继续你的美食清单与抽取记录。' : '注册后自动登录，并为你创建一份默认清单「我的常吃清单」。';
      submitBtn.textContent = isLogin ? '登录' : '注册并进入';
      passwordInput.setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password');
      nicknameField.hidden = isLogin;
      showError('');
    }

    tabLogin.addEventListener('click', function () { setMode('login'); });
    tabRegister.addEventListener('click', function () { setMode('register'); });

    var form = h('form', { class: 'form-grid', novalidate: 'novalidate' },
      formError,
      h('div', { class: 'field' },
        h('label', { for: 'auth-username', text: '用户名' }),
        usernameInput,
      ),
      h('div', { class: 'field' },
        h('label', { for: 'auth-password', text: '密码' }),
        passwordInput,
        h('span', { class: 'field-hint', text: '密码仅以加盐哈希保存，不会明文存储。' }),
      ),
      nicknameField,
      submitBtn,
    );

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      showError('');
      var username = usernameInput.value.trim();
      var password = passwordInput.value;
      if (!username || !password) {
        showError('请输入用户名和密码。');
        return;
      }
      var url = authTab.mode === 'login' ? '/api/auth/login' : '/api/auth/register';
      var body = { username: username, password: password };
      if (authTab.mode === 'register' && nicknameInput.value.trim()) body.nickname = nicknameInput.value.trim();
      submitBtn.disabled = true;
      api(url, { method: 'POST', body: body }).then(function (res) {
        state.user = res.data.user;
        state.pickListId = res.data.defaultListId || null;
        state.activeListId = res.data.defaultListId || null;
        state.view = 'nearby';
        state.nearby = null;
        state.currentPick = null;
        return loadInitialData().then(function () { return refreshStats(); });
      }).then(function () {
        renderApp();
        if (state.center) loadNearby(false);
      }).catch(function (err) {
        showError(err.message);
        submitBtn.disabled = false;
      });
    });

    function demoLogin() {
      submitBtn.disabled = true;
      showError('');
      api('/api/auth/login', { method: 'POST', body: DEMO }).then(function (res) {
        state.user = res.data.user;
        state.view = 'nearby';
        state.nearby = null;
        state.currentPick = null;
        return loadInitialData().then(function () { return refreshStats(); });
      }).then(function () {
        renderApp();
        if (!state.center) useQuickPlace(QUICK_PLACES[0]);
      }).catch(function (err) {
        showError(err.message);
        submitBtn.disabled = false;
      });
    }

    var page = h('div', { class: 'auth-page' },
      h('div', { class: 'auth-grid' },
        h('section', { class: 'auth-hero' },
          h('a', { class: 'brand-row', href: '/', 'aria-label': '今天吃什么 首页' },
            h('span', { class: 'brand-mark' }, icon('bowl')),
            h('span', {},
              h('span', { class: 'brand-name', text: '今天吃什么' }),
              h('span', { class: 'brand-tag', text: 'TODAY EAT · 5KM 美食抽签' }),
            ),
          ),
          h('div', { class: 'hero-copy' },
            h('h1', {}, '今天吃什么，', h('br'), '让雷达替你 ', h('em', {}, '抽一个')),
            h('p', { class: 'hero-lead', text: '打开定位，自动搜索附近 5 公里的真实餐饮店铺，按口味筛选后只抽一个——把「随便吃点」的选择困难，交给一次公平的随机。' }),
          ),
          h('div', { class: 'hero-visual', 'aria-hidden': 'true' },
            h('div', { class: 'plate' },
              h('div', { class: 'plate-core' }, icon('spark')),
              h('span', { class: 'food-dot d1', text: '面' }),
              h('span', { class: 'food-dot d2', text: '茶' }),
              h('span', { class: 'food-dot d3', text: '锅' }),
              h('span', { class: 'food-dot d4', text: '饭' }),
            ),
            h('span', { class: 'float-chip chip-1', text: '5km 内 · 真实 POI' }),
            h('span', { class: 'float-chip chip-2', text: '只抽一个' }),
            h('span', { class: 'float-chip chip-3', text: '也能导入自己的清单' }),
          ),
          h('ul', { class: 'hero-points' },
            h('li', {},
              h('span', { class: 'point-icon' }, icon('pin')),
              h('span', {}, h('b', { text: '定位即搜索' }), h('small', { text: '自动获取当前位置，实时检索周边 5km 餐饮' })),
            ),
            h('li', {},
              h('span', { class: 'point-icon' }, icon('list')),
              h('span', {}, h('b', { text: '自己的清单也参与抽签' }), h('small', { text: '粘贴多行文本或上传 CSV，批量导入常吃美食' })),
            ),
            h('li', {},
              h('span', { class: 'point-icon' }, icon('shield')),
              h('span', {}, h('b', { text: '账号之间互不可见' }), h('small', { text: '清单、条目与抽取记录均按账号隔离' })),
            ),
          ),
        ),
        h('section', { class: 'auth-panel' },
          h('div', { class: 'auth-card' },
            h('div', { class: 'auth-tabs', role: 'tablist' }, tabLogin, tabRegister),
            titleEl,
            subEl,
            form,
            h('div', { class: 'auth-divider', text: '或者，先用演示账号看看' }),
            h('button', { class: 'btn btn-demo', type: 'button', onclick: demoLogin },
              icon('spark', 'icon-sm'), '一键体验演示账号 ', h('span', { class: 'demo-cred', text: 'demo / Demo@12345' })),
            h('p', { class: 'auth-foot', text: '演示账号由种子数据创建，内含 1 份默认清单与 8 条示例美食。' }),
          ),
        ),
      ),
      h('p', { class: 'auth-footer', text: '今天吃什么 · 校园实训项目｜数据来源：OpenStreetMap Photon（实时）｜本页面不包含任何密钥' }),
    );
    app.appendChild(page);
    usernameInput.focus();
  }

  /* ------------------------------ 应用外壳 ------------------------------ */

  function renderApp() {
    var app = $('#app');
    clear(app);
    var user = state.user || { nickname: '我', username: '' };
    var nickname = user.nickname || user.username || '我';
    var avatarChar = nickname.slice(0, 1).toUpperCase();

    var navItems = [
      { key: 'nearby', label: '附近抽签', icon: 'target' },
      { key: 'lists', label: '我的清单', icon: 'list', count: state.stats ? state.stats.items : null },
      { key: 'history', label: '抽取记录', icon: 'clock' },
    ];

    var nav = h('nav', { class: 'main-nav', 'aria-label': '主导航' },
      navItems.map(function (item) {
        return h('button', {
          class: 'nav-tab' + (state.view === item.key ? ' active' : ''),
          type: 'button',
          'aria-current': state.view === item.key ? 'page' : null,
          onclick: function () { switchView(item.key); },
        }, icon(item.icon, 'icon-sm'), item.label, item.count !== null && item.count !== undefined ? h('span', { class: 'nav-count', text: String(item.count) }) : null);
      }),
    );

    function logout() {
      api('/api/auth/logout', { method: 'POST' }).then(function () {
        state.user = null;
        state.lists = [];
        state.listItems = [];
        state.nearby = null;
        state.currentPick = null;
        state.history = [];
        state.stats = null;
        state.excluded = {};
        renderAuth();
      }).catch(function (err) { toast(err.message, 'error'); });
    }

    var topbar = h('header', { class: 'topbar' },
      h('div', { class: 'topbar-inner' },
        h('a', { class: 'brand-row brand-small', href: '/', onclick: function (ev) { ev.preventDefault(); switchView('nearby'); } },
          h('span', { class: 'brand-mark' }, icon('bowl')),
          h('span', { class: 'brand-name', text: '今天吃什么' }),
        ),
        nav,
        h('div', { class: 'user-area' },
          h('span', { class: 'user-chip' },
            h('span', { class: 'avatar', text: avatarChar }),
            h('span', { class: 'user-name', text: nickname }),
          ),
          h('button', { class: 'icon-btn', type: 'button', title: '退出登录', 'aria-label': '退出登录', onclick: logout }, icon('logout')),
        ),
      ),
    );

    var view = h('main', { class: 'shell', id: 'main-content' });
    if (state.view === 'nearby') renderNearbyView(view);
    else if (state.view === 'lists') renderListsView(view);
    else renderHistoryView(view);

    var footer = h('footer', { class: 'site-footer' },
      h('span', { text: '今天吃什么 · 附近美食来自 OpenStreetMap Photon 实时检索，数据仅供参考' }),
      h('span', { text: '演示账号 demo / Demo@12345' }),
    );

    app.appendChild(h('div', { class: 'app-page' }, topbar, view, footer));
  }

  function switchView(key) {
    if (state.view === key) return;
    state.view = key;
    renderApp();
    if (key === 'lists') {
      ensureLists().then(function () {
        if (state.activeListId) return loadListItems(state.activeListId).then(function () { if (state.view === 'lists') renderApp(); });
        return null;
      });
    }
    if (key === 'history') {
      loadHistory().then(function () { if (state.view === 'history') renderApp(); });
    }
    if (key === 'nearby') {
      if (state.center && !state.nearby && !state.nearbyLoading) loadNearby(false);
    }
    window.scrollTo(0, 0);
  }

  function ensureLists() {
    return api('/api/lists').then(function (res) {
      state.lists = res.data.lists || [];
      if (!state.activeListId || !state.lists.some(function (l) { return l.id === state.activeListId; })) {
        var first = state.lists.filter(function (l) { return l.isDefault; })[0] || state.lists[0];
        state.activeListId = first ? first.id : null;
      }
      if (!state.pickListId || !state.lists.some(function (l) { return l.id === state.pickListId; })) {
        state.pickListId = state.activeListId;
      }
      return api('/api/stats').then(function (s) { state.stats = s.data; }).catch(function () {});
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  function refreshStats() {
    return api('/api/stats').then(function (res) { state.stats = res.data; }).catch(function () {});
  }

  /* ------------------------------ 附近抽签视图 ------------------------------ */

  function renderNearbyView(root) {
    var items = state.nearby ? state.nearby.items : [];
    var filtered = items.filter(function (it) { return !state.category || it.category === state.category; });
    var stats = state.stats || {};

    var hero = h('section', { class: 'hero-banner' },
      h('div', {},
        h('p', { class: 'eyebrow', text: 'TODAY EAT · 5KM 美食雷达' }),
        h('h1', { class: 'page-title' }, '今天吃什么？', h('em', {}, '抽一个'), '就知道'),
        h('p', { class: 'page-sub', text: '允许定位或输入地标后，系统会实时搜索附近 5 公里内的餐饮店铺；选好口味，点一下按钮，只抽一个。' }),
      ),
      h('div', { class: 'hero-stats' },
        h('div', { class: 'stat-pill' }, h('b', { text: String(state.nearby ? state.nearby.count : 0) }), h('span', { text: '附近候选' })),
        h('div', { class: 'stat-pill' }, h('b', { text: String(stats.picks || 0) }), h('span', { text: '累计抽取' })),
        h('div', { class: 'stat-pill' }, h('b', { text: String(stats.accepted || 0) }), h('span', { text: '已采纳' })),
      ),
    );

    var locText = state.centerLabel || (state.center ? '已选位置' : '还没有定位');
    var locSub = state.center
      ? ('中心点 ' + state.center.lat.toFixed(4) + ', ' + state.center.lon.toFixed(4) + ' · 半径 5 km' + (state.nearby ? ' · ' + (state.nearby.source || '附近搜索') + ' · ' + (state.nearby.cached ? '缓存结果' : '实时检索') : ''))
      : '点击右侧按钮获取当前位置，或在下方搜索地标。定位仅用于本次搜索，不会保存到服务器日志。';

    var locBtn = h('button', { class: 'btn btn-primary btn-loc', type: 'button', onclick: locateMe },
      icon('target', 'icon-sm'), state.geoStatus === 'loading' ? '正在定位…' : '使用我的定位');

    var locBar = h('section', { class: 'loc-bar', 'aria-live': 'polite' },
      h('div', { class: 'loc-main' },
        h('span', { class: 'loc-icon' }, icon('pin')),
        h('div', { style: 'min-width:0' },
          h('b', { text: locText }),
          h('small', { text: locSub }),
        ),
      ),
      locBtn,
    );

    var searchInput = h('input', { type: 'search', name: 'place', placeholder: '输入地标，如 成都春熙路、北京国贸…', 'aria-label': '搜索地标', maxlength: '40', value: state.centerLabel && state.centerLabel.indexOf('定位') < 0 ? state.centerLabel.replace(/ · .*$/, '') : '' });
    var searchForm = h('form', { class: 'search-form', onsubmit: function (ev) {
      ev.preventDefault();
      var q = searchInput.value.trim();
      if (q.length < 2) { toast('请输入至少 2 个字的地标名称', 'error'); return; }
      geoSearch(q);
    } }, icon('search', 'icon-sm'), searchInput, h('button', { class: 'btn btn-secondary', type: 'submit' }, '定位到'));

    var quickRow = h('div', { class: 'quick-places' },
      h('span', { text: '快速切换：' }),
      QUICK_PLACES.map(function (p) {
        return h('button', { class: 'quick-btn', type: 'button', text: p.label, onclick: function () { useQuickPlace(p); } });
      }),
    );

    var locTools = h('div', { class: 'loc-tools' }, searchForm, quickRow);

    var radarCard = buildRadarCard(filtered);
    var decisionCard = buildDecisionCard();
    var candidatesCard = buildCandidatesCard(filtered);

    root.appendChild(h('div', { class: 'view' }, hero, locBar, locTools,
      h('div', { class: 'nearby-grid' }, radarCard, decisionCard),
      candidatesCard,
    ));
  }

  function buildRadarCard(filtered) {
    var wrap = h('div', { class: 'radar-wrap' });
    var canvas = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    canvas.setAttribute('class', 'radar-canvas');
    canvas.setAttribute('viewBox', '0 0 400 400');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', '附近美食候选雷达分布图');
    drawRadar(canvas, filtered);
    var pick = state.currentPick;
    wrap.appendChild(canvas);
    wrap.appendChild(h('div', { class: 'radar-sweep', 'aria-hidden': 'true' }));
    wrap.appendChild(h('div', { class: 'radar-center' },
      icon('target'),
      h('b', { text: pick ? pick.name : (state.nearby ? '扫描完成' : '等待定位') }),
      h('small', { text: state.drawing ? '抽取中' : (pick ? '抽中啦' : '5 KM 雷达') }),
    ));

    var cats = CATEGORIES.filter(function (c) {
      return filtered.some(function (it) { return it.category === c.key; });
    });
    var legend = h('div', { class: 'radar-legend' },
      cats.map(function (c) {
        return h('span', { class: 'legend-item' }, h('i', { class: 'legend-dot', style: 'background:' + catColor(c.key) }), c.label);
      }),
    );

    var noteText = state.nearbyLoading
      ? '正在检索附近 5 公里内的餐饮店铺…'
      : (state.nearbyError ? state.nearbyError : (state.nearby ? (state.nearby.notice || ('已找到 ' + state.nearby.totalCount + ' 家，当前筛选后 ' + filtered.length + ' 家，全部在 5 公里以内。')) : '定位后，这里会出现附近美食的方位与距离分布。'));

    return h('section', { class: 'card radar-card' },
      h('div', { class: 'card-head' },
        h('div', {},
          h('p', { class: 'eyebrow', text: 'RADAR · 方位与距离' }),
          h('h2', { text: '附近 5km 美食雷达' }),
        ),
        state.nearby ? h('span', { class: 'badge badge-soft' }, icon('shield', 'icon-sm'), state.nearby.cached ? '缓存' : '实时') : null,
      ),
      wrap,
      legend,
      h('p', { class: 'radar-note', 'aria-live': 'polite', text: noteText }),
    );
  }

  function drawRadar(svg, items) {
    var NS = 'http://www.w3.org/2000/svg';
    var cx = 200;
    var cy = 200;
    var maxR = 168;

    function add(tag, attrs) {
      var el = document.createElementNS(NS, tag);
      var k;
      for (k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k)) el.setAttribute(k, String(attrs[k]));
      }
      svg.appendChild(el);
      return el;
    }

    add('circle', { cx: cx, cy: cy, r: maxR, fill: '#fffaf1', stroke: '#ead7bd', 'stroke-width': 1.2 });
    [0.25, 0.5, 0.75, 1].forEach(function (ratio, idx) {
      add('circle', { cx: cx, cy: cy, r: Math.round(maxR * ratio * 10) / 10, fill: 'none', stroke: '#e3cfb2', 'stroke-width': idx === 3 ? 1.4 : 1, 'stroke-dasharray': idx === 3 ? 'none' : '3 5' });
    });
    add('line', { x1: cx - maxR, y1: cy, x2: cx + maxR, y2: cy, stroke: '#eadcc6', 'stroke-width': 1 });
    add('line', { x1: cx, y1: cy - maxR, x2: cx, y2: cy + maxR, stroke: '#eadcc6', 'stroke-width': 1 });
    var labels = [['1km', 0.25], ['2km', 0.5], ['3km', 0.75], ['5km', 1]];
    labels.forEach(function (pair) {
      var t = add('text', { x: cx + 5, y: cy - maxR * pair[1] + 12, fill: '#a38d78', 'font-size': 10, 'font-weight': 600 });
      t.textContent = pair[0];
    });
    ['N', 'E', 'S', 'W'].forEach(function (dir, i) {
      var pos = [[cx, cy - maxR - 6], [cx + maxR + 8, cy + 4], [cx, cy + maxR + 14], [cx - maxR - 10, cy + 4]][i];
      var lab = add('text', { x: pos[0], y: pos[1], fill: '#b6a18b', 'font-size': 11, 'font-weight': 700, 'text-anchor': 'middle' });
      lab.textContent = dir;
    });

    var center = state.nearby && state.nearby.center ? state.nearby.center : state.center;
    if (!center || !items.length) return;
    items.forEach(function (it) {
      var lat = it.lat;
      var lon = it.lon;
      if (typeof lat !== 'number' || typeof lon !== 'number') return;
      var d = Math.min(5000, Number(it.distanceM) || 0);
      var r = (d / 5000) * maxR;
      var dLat = lat - center.lat;
      var dLon = (lon - center.lon) * Math.cos(center.lat * Math.PI / 180);
      var bearing = Math.atan2(dLon, dLat);
      var x = cx + r * Math.sin(bearing);
      var y = cy - r * Math.cos(bearing);
      var isPicked = state.currentPick && String(state.currentPick.externalId) === String(it.id);
      if (isPicked) {
        add('circle', { cx: x, cy: y, r: 15, fill: 'rgba(226,85,43,0.16)', stroke: '#e2552b', 'stroke-width': 1.4 });
      }
      add('circle', {
        cx: x, cy: y, r: isPicked ? 7.5 : 5,
        fill: catColor(it.category),
        stroke: '#fffdf8',
        'stroke-width': isPicked ? 2.4 : 1.6,
        opacity: isPicked ? 1 : 0.88,
      });
      if (isPicked) {
        var label = add('text', { x: x + 12, y: y - 10, fill: '#8f2f12', 'font-size': 11, 'font-weight': 700 });
        label.textContent = it.name.slice(0, 10);
      }
    });
  }

  function buildDecisionCard() {
    var pick = state.currentPick;
    var nearby = state.nearby;

    var modeSwitch = h('div', { class: 'mode-switch', role: 'tablist', 'aria-label': '抽取池'},
      h('button', { class: 'mode-btn' + (state.mode === 'nearby' ? ' active' : ''), type: 'button', onclick: function () { changeMode('nearby'); } }, icon('pin', 'icon-sm'), '附近 5 km'),
      h('button', { class: 'mode-btn' + (state.mode === 'list' ? ' active' : ''), type: 'button', onclick: function () { changeMode('list'); } }, icon('list', 'icon-sm'), '我的清单'),
    );

    var chips = [h('button', { class: 'chip' + (state.category === '' ? ' active' : ''), type: 'button', text: '全部', onclick: function () { changeCategory(''); } })]
      .concat(CATEGORIES.map(function (c) {
        return h('button', { class: 'chip' + (state.category === c.key ? ' active' : ''), type: 'button', text: c.label, onclick: function () { changeCategory(c.key); } });
      }));
    var chipRow = h('div', { class: 'chip-row' }, chips);

    var picksCount = state.stats ? state.stats.picks : 0;
    var head = h('div', { class: 'card-head' },
      h('div', {},
        h('p', { class: 'eyebrow', text: 'DECISION · 只抽一个' }),
        h('h2', { text: '让命运替你决定' }),
      ),
      h('span', { class: 'badge badge-count' }, icon('dice', 'icon-sm'), '已抽 ' + picksCount + ' 次'),
    );

    var noticeEl = null;
    if (state.cacheNotice) {
      noticeEl = h('div', { class: 'notice warn' }, icon('clock', 'icon-sm'), h('span', { text: state.cacheNotice }));
    } else if (state.mode === 'nearby' && nearby && nearby.count === 0 && !state.nearbyLoading) {
      var srcName = nearby.source || '公开地图数据源';
      noticeEl = h('div', { class: 'notice warn' },
        icon('pin', 'icon-sm'),
        h('span', { class: 'notice-text', text: srcName + ' 在当前位置 5 公里内暂未收录餐饮（不代表附近没有餐馆）。可重新搜索，或导入自己的美食清单。' }),
        h('button', { class: 'btn btn-sm notice-action', type: 'button', disabled: state.nearbyLoading, onclick: function () { loadNearby(true); } }, icon('refresh', 'icon-sm'), '重新搜索'),
      );
    } else if (state.mode === 'list' && state.listItems.filter(function (i) { return !i.isBlocked; }).length === 0) {
      noticeEl = h('div', { class: 'notice info' }, icon('list', 'icon-sm'), h('span', { text: '当前清单还没有可抽取的美食，去「我的清单」添加或导入几条吧。' }));
    }

    var stageChildren = [];
    if (state.drawing) {
      stageChildren = [h('div', { class: 'slot-drawing' },
        h('span', { class: 'slot-label', text: '正在为你抽取' }),
        h('div', { class: 'slot-machine' }, h('strong', { id: 'slot-name', text: '……' })),
        h('div', { class: 'slot-progress' }, h('i')),
        h('p', { class: 'slot-foot', text: '正在候选池里公平滚动，稍等一下下' }),
      )];
    } else if (pick && !pick.error) {
      var accepted = Boolean(pick.accepted);
      var meta = h('div', { class: 'result-meta' },
        h('span', {}, icon('pin', 'icon-sm'), fmtDist(pick.distanceM)),
        h('span', {}, icon('list', 'icon-sm'), pick.categoryLabel || catLabel(pick.category)),
        pick.address ? h('span', { class: 'addr', text: pick.address }) : null,
      );
      var actions;
      if (accepted) {
        actions = h('div', { class: 'accepted-pill', role: 'status' }, icon('check', 'icon-sm'), '已采纳，今天就去吃这家！');
      } else {
        actions = [
          h('div', { class: 'result-actions' },
            h('button', { class: 'btn btn-primary', type: 'button', onclick: acceptPick }, icon('check', 'icon-sm'), '就吃这个'),
            h('button', { class: 'btn btn-secondary', type: 'button', onclick: function () { drawOne(); } }, icon('dice', 'icon-sm'), '再抽一次'),
          ),
          h('div', { class: 'result-actions secondary' },
            h('button', { class: 'btn btn-sm', type: 'button', onclick: savePickToList }, icon('plus', 'icon-sm'), '收进清单'),
            h('button', { class: 'btn btn-sm', type: 'button', onclick: excludePick }, icon('ban', 'icon-sm'), '不想吃，排除它'),
          ),
        ];
      }
      stageChildren = [h('div', { class: 'slot-result', 'aria-live': 'polite' },
        h('div', { class: 'result-top' },
          h('span', { class: 'result-kicker', text: pick.mode === 'list' ? '清单抽签结果' : '附近抽签结果' }),
          h('span', { class: 'badge badge-cat', text: pick.categoryLabel || catLabel(pick.category) }),
        ),
        h('h3', { class: 'result-name', text: pick.name }),
        meta,
        h('p', { class: 'result-source', text: '来源：' + (pick.source === 'list' ? '我的清单' : (state.pickSource || (state.nearby && state.nearby.source) || '附近搜索')) + ' · 候选 ' + (state.lastCandidateCount || '—') + ' 个中随机 1 个' + (pick.mode === 'list' ? '' : ' · 距离按直线计算') }),
        actions,
      )];
    } else if (pick && pick.error) {
      stageChildren = [h('div', { class: 'slot-error', role: 'alert' },
        h('span', { class: 'err-icon' }, icon('ban', 'icon-lg')),
        h('p', { text: pick.error }),
      )];
    } else {
      var hintText = state.mode === 'list'
        ? ['从 ', h('b', { text: listName(state.pickListId) }), ' 里抽一个，已屏蔽的项会自动跳过。']
        : [h('b', { text: '点击下方按钮' }), '，在附近 5 公里内' + (state.category ? '「' + catLabel(state.category) + '」' : '所有') + '美食里公平抽一个。'];
      stageChildren = [h('div', { class: 'slot-idle' },
        h('div', { class: 'dice-orb' }, icon('dice')),
        h('p', { class: 'slot-hint' }, hintText),
        h('p', { class: 'slot-foot', text: '等概率随机 · 由服务端 crypto.randomInt 生成，前端无法干预结果' }),
      )];
    }

    var stage = h('div', { class: 'draw-stage' }, stageChildren);

    var drawDisabled = state.drawing || state.nearbyLoading || (state.mode === 'nearby' && !state.center);
    var drawBtnLabel = state.drawing ? '正在抽取…' : (state.mode === 'list' ? '从清单里抽一个' : '抽一个附近美食');
    var drawBtn = h('button', { class: 'btn btn-primary btn-xl btn-block', type: 'button', disabled: drawDisabled, onclick: function () { drawOne(); } },
      icon('dice'), drawBtnLabel);

    var footHint = state.mode === 'nearby' && !state.center
      ? h('p', { class: 'hint', style: 'text-align:center;margin-top:8px', text: '先点击上方「使用我的定位」或搜索一个地标，才能抽取附近美食。' })
      : null;

    var body = [head, modeSwitch, chipRow];
    if (state.mode === 'list') {
      var select = h('select', { class: 'input', 'aria-label': '选择要抽取的清单', style: 'margin-bottom:10px', onchange: function (ev) { state.pickListId = Number(ev.target.value); state.currentPick = null; renderApp(); } },
        state.lists.map(function (l) {
          return h('option', { value: String(l.id), selected: l.id === state.pickListId }, l.name + '（' + l.itemCount + ' 项）');
        }),
      );
      body.push(select);
    }
    if (noticeEl) body.push(noticeEl);
    body.push(stage, h('div', { style: 'margin-top:12px' }, drawBtn, footHint));

    return h('section', { class: 'card decision-card' }, body);
  }

  function listName(listId) {
    var found = state.lists.filter(function (l) { return l.id === listId; })[0];
    return found ? found.name : '我的清单';
  }

  function changeMode(mode) {
    if (state.mode === mode) return;
    state.mode = mode;
    state.currentPick = null;
    renderApp();
  }

  function changeCategory(key) {
    state.category = key;
    state.currentPick = null;
    renderApp();
  }

  function buildCandidatesCard(filtered) {
    var head = h('div', { class: 'candidates-head' },
      h('div', { class: 'candidates-title' },
        h('h2', { text: '附近候选美食' }),
        h('span', { text: state.nearby ? ('共 ' + filtered.length + ' 家 · 全部 ≤ 5km' + (state.category ? ' · 已筛选「' + catLabel(state.category) + '」' : '')) : '定位后展示' }),
      ),
      h('div', { class: 'candidates-tools' },
        h('button', { class: 'btn btn-ghost btn-sm', type: 'button', disabled: !state.center || state.nearbyLoading, onclick: function () { loadNearby(true); } }, icon('refresh', 'icon-sm'), '刷新数据'),
      ),
    );

    var grid = h('div', { class: 'cand-grid' });
    if (state.nearbyLoading || state.nearbyError || !state.nearby) {
      for (var i = 0; i < 6; i += 1) grid.appendChild(h('div', { class: 'skeleton-card' }));
    } else if (!filtered.length) {
      grid.appendChild(h('div', { class: 'empty-state', style: 'grid-column:1/-1' },
        h('span', { class: 'empty-icon' }, icon('search', 'icon-lg')),
        h('h3', { text: '这个分类下暂时没有结果' }),
        h('p', { text: '换个分类，或点击「刷新数据」重新检索；也可以把常吃的店导入「我的清单」来抽。' }),
      ));
    } else {
      filtered.forEach(function (it) { grid.appendChild(buildCandCard(it)); });
    }

    return h('section', { class: 'card candidates' }, head, grid);
  }

  function buildCandCard(it) {
    var isExcluded = Boolean(state.excluded['n:' + it.id]);
    var isPicked = state.currentPick && String(state.currentPick.externalId) === String(it.id);
    return h('article', { class: 'cand-card' + (isExcluded ? ' is-excluded' : ''), style: isExcluded ? 'opacity:.55' : (isPicked ? 'border-color:#e2552b;box-shadow:0 8px 22px -14px rgba(196,63,25,.7)' : null) },
      h('div', { class: 'cand-top' },
        h('span', { class: 'badge badge-cat', text: it.categoryLabel || catLabel(it.category) }),
        h('span', { class: 'cand-dist', text: fmtDist(it.distanceM) }),
      ),
      h('h3', { class: 'cand-name', text: it.name }),
      h('p', { class: 'cand-addr', text: it.address || '地址未收录' }),
      h('div', { class: 'cand-actions' },
        h('button', { class: 'mini-btn' + (isExcluded ? ' done' : ''), type: 'button', onclick: function () {
          if (state.excluded['n:' + it.id]) delete state.excluded['n:' + it.id]; else state.excluded['n:' + it.id] = true;
          renderApp();
        } }, icon(isExcluded ? 'refresh' : 'ban', 'icon-sm'), isExcluded ? '已排除，点此恢复' : '不想吃'),
        h('button', { class: 'mini-btn', type: 'button', onclick: function () { saveCandidateToList(it); } }, icon('plus', 'icon-sm'), '收进清单'),
      ),
    );
  }

  function saveCandidateToList(it) {
    var target = state.lists.filter(function (l) { return l.isDefault; })[0] || state.lists[0];
    if (!target) { toast('还没有可用的清单', 'error'); return; }
    api('/api/lists/' + target.id + '/items', {
      method: 'POST',
      body: { name: it.name, category: it.category, distanceM: it.distanceM, note: it.address ? String(it.address).slice(0, 120) : '', externalId: it.id },
    }).then(function (res) {
      toast(res.data.duplicate ? '「' + it.name + '」已经在清单里了' : '已收进「' + target.name + '」', 'success');
      return ensureLists().then(refreshStats);
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  function savePickToList() {
    var pick = state.currentPick;
    if (!pick) return;
    var target = state.lists.filter(function (l) { return l.isDefault; })[0] || state.lists[0];
    if (!target) { toast('还没有可用的清单', 'error'); return; }
    api('/api/lists/' + target.id + '/items', {
      method: 'POST',
      body: { name: pick.name, category: pick.category, distanceM: pick.distanceM, note: String(pick.address || '').slice(0, 120), externalId: pick.externalId || undefined },
    }).then(function (res) {
      toast(res.data.duplicate ? '「' + pick.name + '」已经在清单里了' : '已收进「' + target.name + '」', 'success');
      return ensureLists().then(refreshStats);
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  function excludePick() {
    var pick = state.currentPick;
    if (!pick) return;
    if (pick.mode === 'list' && pick.itemId) {
      state.excluded['l:' + pick.itemId] = true;
    } else if (pick.externalId) {
      state.excluded['n:' + pick.externalId] = true;
    }
    state.currentPick = null;
    renderApp();
    toast('已排除「' + pick.name + '」，再抽一次不会出现它', 'success');
  }

  function acceptPick() {
    var pick = state.currentPick;
    if (!pick || !pick.historyId) return;
    api('/api/history/' + pick.historyId + '/accept', { method: 'POST' }).then(function () {
      state.currentPick = Object.assign({}, pick, { accepted: true });
      renderApp();
      toast('已记录采纳，祝用餐愉快', 'success');
      return refreshStats();
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  function collectExcludeIds() {
    var out = [];
    var k;
    for (k in state.excluded) {
      if (!Object.prototype.hasOwnProperty.call(state.excluded, k) || !state.excluded[k]) continue;
      out.push(k.slice(2));
    }
    return out.slice(0, 50);
  }

  function drawOne() {
    if (state.drawing) return;
    if (state.mode === 'nearby' && !state.center) { toast('请先定位或选择一个地标', 'error'); return; }
    if (state.mode === 'list' && !state.pickListId) { toast('请先选择要抽取的清单', 'error'); return; }
    if (state.mode === 'list' && (state.pickListId === state.activeListId && state.listItems.length === 0)) {
      return loadListItems(state.pickListId).then(function () { if (state.listItems.length) drawOne(); });
    }

    var body = { mode: state.mode, category: state.category || undefined, excludeIds: collectExcludeIds() };
    var pool = [];
    if (state.mode === 'nearby') {
      body.lat = state.center.lat;
      body.lon = state.center.lon;
      body.excludeIds = collectExcludeIds().filter(function (x) { return state.excluded['n:' + x]; });
      pool = (state.nearby ? state.nearby.items : []).filter(function (it) {
        return (!state.category || it.category === state.category) && !state.excluded['n:' + it.id];
      }).map(function (it) { return it.name; });
    } else {
      body.listId = state.pickListId;
      var excludedItemIds = Object.keys(state.excluded).filter(function (k) { return k.indexOf('l:') === 0 && state.excluded[k]; }).map(function (k) { return Number(k.slice(2)); });
      body.excludeIds = excludedItemIds;
      if (state.pickListId === state.activeListId) {
        pool = state.listItems.filter(function (it) {
          return !it.isBlocked && (!state.category || it.category === state.category) && excludedItemIds.indexOf(it.id) < 0;
        }).map(function (it) { return it.name; });
      }
    }

    state.drawing = true;
    state.currentPick = null;
    renderApp();
    var ticker = null;
    var slot = $('#slot-name');
    if (pool.length && slot) {
      var last = '';
      ticker = setInterval(function () {
        var node = $('#slot-name');
        if (!node) { clearInterval(ticker); return; }
        var pickName = pool[Math.floor(Math.random() * pool.length)];
        if (pool.length > 1 && pickName === last) return;
        last = pickName;
        node.textContent = pickName;
      }, 75);
    } else if (slot) {
      slot.textContent = '抽取中…';
    }

    var minDelay = new Promise(function (resolve) { setTimeout(resolve, 1500); });
    var request = api('/api/pick', { method: 'POST', body: body });
    Promise.all([minDelay, request]).then(function (results) {
      if (ticker) clearInterval(ticker);
      state.drawing = false;
      var data = results[1].data;
      state.currentPick = Object.assign({}, data.pick, { accepted: false });
      state.lastCandidateCount = data.candidateCount;
      state.pickSource = data.source || '';
      state.cacheNotice = data.notice || '';
      renderApp();
      refreshStats();
      if (state.view === 'nearby' && state.mode === 'nearby') {
        var cand = document.querySelector('.candidates');
        if (cand && cand.scrollIntoView) {
          // 保持视口不动，结果卡片已在眼前
        }
      }
    }).catch(function (err) {
      if (ticker) clearInterval(ticker);
      state.drawing = false;
      state.currentPick = { error: err.message || '抽取失败，请稍后重试' };
      state.pickSource = '';
      state.cacheNotice = '';
      renderApp();
    });
  }

  /* ------------------------------ 定位与附近搜索 ------------------------------ */

  function locateMe() {
    if (!navigator.geolocation) {
      toast('当前浏览器不支持定位，请使用下方地标搜索', 'error');
      return;
    }
    state.geoStatus = 'loading';
    renderApp();
    navigator.geolocation.getCurrentPosition(function (pos) {
      state.geoStatus = 'ok';
      state.center = { lat: Math.round(pos.coords.latitude * 1e6) / 1e6, lon: Math.round(pos.coords.longitude * 1e6) / 1e6 };
      state.centerLabel = '我的当前位置';
      saveCenter();
      loadNearby(false);
    }, function (err) {
      state.geoStatus = 'fail';
      var msg = '定位失败：';
      if (err && err.code === 1) msg += '未授权定位，请在浏览器地址栏允许定位后再试';
      else if (err && err.code === 3) msg += '定位超时';
      else msg += '暂时无法获取位置';
      toast(msg + '，也可以搜索地标或点下方常用地点', 'error');
      renderApp();
    }, { enableHighAccuracy: false, timeout: 9000, maximumAge: 300000 });
  }

  function useQuickPlace(place) {
    state.center = { lat: place.lat, lon: place.lon };
    state.centerLabel = place.label;
    state.nearbyError = '';
    saveCenter();
    loadNearby(false);
  }

  function geoSearch(q) {
    state.geoStatus = 'loading';
    renderApp();
    api('/api/geo/search?q=' + encodeURIComponent(q)).then(function (res) {
      state.geoStatus = 'ok';
      state.center = { lat: res.data.place.lat, lon: res.data.place.lon };
      state.centerLabel = res.data.place.label;
      state.nearbyError = '';
      saveCenter();
      loadNearby(false);
    }).catch(function (err) {
      state.geoStatus = 'fail';
      toast(err.message, 'error');
      renderApp();
    });
  }

  function saveCenter() {
    try {
      if (state.center) {
        localStorage.setItem('today-eat.center', JSON.stringify({ center: state.center, label: state.centerLabel }));
      }
    } catch (e) { /* ignore */ }
  }

  function restoreCenter() {
    try {
      var raw = localStorage.getItem('today-eat.center');
      if (!raw) return;
      var data = JSON.parse(raw);
      if (data && data.center && Number.isFinite(data.center.lat) && Number.isFinite(data.center.lon)) {
        state.center = data.center;
        state.centerLabel = data.label || '上次定位';
      }
    } catch (e) { /* ignore */ }
  }

  function loadNearby(refresh) {
    if (!state.center) return;
    state.nearbyLoading = true;
    state.nearbyError = '';
    state.cacheNotice = '';
    state.pickSource = '';
    if (state.view === 'nearby') renderApp();
    var url = '/api/nearby?lat=' + encodeURIComponent(state.center.lat) + '&lon=' + encodeURIComponent(state.center.lon) + (refresh ? '&refresh=1' : '');
    api(url).then(function (res) {
      state.nearby = res.data;
      state.nearbyLoading = false;
      state.nearbyError = '';
      state.cacheNotice = res.data.notice || '';
      if (state.currentPick && state.currentPick.error) state.currentPick = null;
      if (state.view === 'nearby') renderApp();
    }).catch(function (err) {
      state.nearbyLoading = false;
      state.nearbyError = err.message || '附近美食暂时无法获取';
      state.nearby = null;
      if (state.view === 'nearby') renderApp();
      toast(state.nearbyError, 'error');
    });
  }

  /* ------------------------------ 我的清单视图 ------------------------------ */

  function renderListsView(root) {
    if (!state.lists.length) {
      root.appendChild(h('div', { class: 'view' }, buildListsHead(), h('div', { class: 'card empty-state' },
        h('span', { class: 'empty-icon' }, icon('list', 'icon-lg')),
        h('h3', { text: '还没有清单' }),
        h('p', { text: '创建一份清单，把常吃的店记下来，抽取时也能参与。' }),
      )));
      return;
    }

    var tabs = h('div', { class: 'list-tabs' },
      state.lists.map(function (l) {
        return h('button', { class: 'list-pill' + (l.id === state.activeListId ? ' active' : ''), type: 'button', onclick: function () { selectList(l.id); } },
          icon('list', 'icon-sm'), l.name,
          h('span', { class: 'count', text: String(l.itemCount) }),
        );
      }),
    );

    var newListInput = h('input', { class: 'input', type: 'text', placeholder: '新清单名称', maxlength: '24', 'aria-label': '新清单名称' });
    var newListForm = h('form', { class: 'new-list-form', onsubmit: function (ev) {
      ev.preventDefault();
      var name = newListInput.value.trim();
      if (!name) { toast('请输入清单名称', 'error'); return; }
      api('/api/lists', { method: 'POST', body: { name: name } }).then(function (res) {
        newListInput.value = '';
        state.lists.push(res.data.list);
        state.activeListId = res.data.list.id;
        state.listItems = [];
        state.listMeta = res.data.list;
        toast('已创建清单「' + res.data.list.name + '」', 'success');
        renderApp();
      }).catch(function (err) { toast(err.message, 'error'); });
    } }, newListInput, h('button', { class: 'btn btn-secondary btn-sm', type: 'submit' }, icon('plus', 'icon-sm'), '新建清单'));

    var main = buildListMain();
    var side = h('aside', { class: 'list-side' },
      h('div', { class: 'card side-card tip-card' },
        icon('spark'),
        h('h3', { text: '导入格式小贴士' }),
        h('ul', { class: 'tip-list' },
          h('li', { text: '每行一条：名称, 分类, 距离(米), 备注。' }),
          h('li', { text: '分类可写 中餐 / 火锅烧烤 / 面食粉面 / 快餐简餐 / 咖啡甜品 / 其他；不写按「其他」。' }),
          h('li', { text: '以 # 开头的行会被忽略，可作为注释。' }),
          h('li', { text: '从 CSV 导出的文件可直接再导入；同名条目会自动跳过。' }),
        ),
      ),
      buildDistCard(),
    );

    root.appendChild(h('div', { class: 'view' },
      buildListsHead(),
      tabs,
      newListForm,
      h('div', { class: 'lists-grid' }, main, side),
    ));
  }

  function buildListsHead() {
    return h('section', { class: 'page-head' },
      h('div', {},
        h('p', { class: 'eyebrow', text: 'MY LISTS · 自定义美食清单' }),
        h('h1', { class: 'page-title' }, '我的美食', h('em', {}, '清单')),
        h('p', { class: 'page-sub', text: '把常吃的店记在这里：可以单条添加，也可以粘贴多行文本或上传 CSV 批量导入。抽取时会自动跳过被屏蔽的条目。' }),
      ),
    );
  }

  function selectList(listId) {
    state.activeListId = listId;
    state.listQuery = '';
    state.listFilter = 'all';
    loadListItems(listId).then(function () {
      if (state.view === 'lists') renderApp();
    });
  }

  function buildListMain() {
    var list = state.listMeta || state.lists.filter(function (l) { return l.id === state.activeListId; })[0] || { name: '清单', itemCount: state.listItems.length, blockedCount: 0, isDefault: false };
    var items = visibleListItems();

    var exportLink = h('a', { class: 'btn btn-ghost btn-sm', href: '/api/lists/' + state.activeListId + '/export.csv', download: '', title: '导出为 CSV' }, icon('download', 'icon-sm'), '导出 CSV');
    var deleteListBtn = list.isDefault ? null : h('button', { class: 'btn btn-danger-ghost btn-sm', type: 'button', onclick: function () { deleteList(list); } }, icon('trash', 'icon-sm'), '删除清单');
    var importToggle = h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: function () { state.importOpen = !state.importOpen; renderApp(); } }, icon('upload', 'icon-sm'), state.importOpen ? '收起导入面板' : '批量导入');

    var head = h('div', { class: 'card-head' },
      h('div', {},
        h('h2', { text: list.name }),
        h('small', { text: '共 ' + (list.itemCount || 0) + ' 项' + (list.blockedCount ? ' · 已屏蔽 ' + list.blockedCount + ' 项（不参与抽取）' : ' · 当前 ' + items.length + ' 项可见') }),
      ),
      h('div', { class: 'head-actions' }, importToggle, exportLink, deleteListBtn),
    );

    var parts = [head];
    if (state.importOpen) parts.push(buildImportPanel());

    var catSelect = h('select', { class: 'input', 'aria-label': '分类', name: 'category' },
      h('option', { value: 'other', text: '其他' }),
      CATEGORIES.map(function (c) { return h('option', { value: c.key, text: c.label }); }),
    );
    var nameInput = h('input', { class: 'input', type: 'text', name: 'name', placeholder: '美食名称（必填，≤ 60 字）', maxlength: '60', required: 'required', 'aria-label': '美食名称' });
    var distInput = h('input', { class: 'input', type: 'number', name: 'distanceM', placeholder: '距离(米)', min: '0', max: '100000', 'aria-label': '距离（米）' });
    var noteInput = h('input', { class: 'input', type: 'text', name: 'note', placeholder: '备注（选填，≤ 120 字）', maxlength: '120', 'aria-label': '备注' });
    var addForm = h('form', { class: 'add-item-form', onsubmit: function (ev) {
      ev.preventDefault();
      var name = nameInput.value.trim();
      if (!name) { toast('请输入美食名称', 'error'); nameInput.focus(); return; }
      var payload = { name: name, category: catSelect.value, note: noteInput.value.trim() };
      if (distInput.value !== '') payload.distanceM = Number(distInput.value);
      api('/api/lists/' + state.activeListId + '/items', { method: 'POST', body: payload }).then(function (res) {
        nameInput.value = '';
        distInput.value = '';
        noteInput.value = '';
        toast(res.data.duplicate ? '「' + name + '」已在清单里' : '已添加「' + name + '」', res.data.duplicate ? '' : 'success');
        return reloadActiveList();
      }).catch(function (err) { toast(err.message, 'error'); });
    } }, nameInput, catSelect, distInput, noteInput, h('button', { class: 'btn btn-primary', type: 'submit' }, icon('plus', 'icon-sm'), '添加'));
    parts.push(addForm);

    var searchInput = h('input', { type: 'search', placeholder: '搜索清单里的美食…', 'aria-label': '搜索清单', value: state.listQuery, maxlength: '40', oninput: function (ev) {
      state.listQuery = ev.target.value;
      refreshFoodList();
    } });
    var filters = [['all', '全部'], ['favorite', '收藏'], ['blocked', '已屏蔽']].map(function (pair) {
      return h('button', { class: 'chip small' + (state.listFilter === pair[0] ? ' active' : ''), type: 'button', text: pair[1], onclick: function () {
        state.listFilter = pair[0];
        renderApp();
      } });
    });
    var toolbar = h('div', { class: 'list-toolbar' },
      h('label', { class: 'search-inline' }, icon('search', 'icon-sm'), searchInput),
      h('div', { class: 'chip-row tight' }, filters),
    );
    parts.push(toolbar);
    var foodList = buildFoodList(items);
    foodList.id = 'food-list';
    parts.push(foodList);

    return h('section', { class: 'card list-main' }, parts);
  }

  function visibleListItems() {
    var q = state.listQuery.trim().toLowerCase();
    return state.listItems.filter(function (it) {
      if (state.listFilter === 'favorite' && !it.isFavorite) return false;
      if (state.listFilter === 'blocked' && !it.isBlocked) return false;
      if (q && it.name.toLowerCase().indexOf(q) < 0 && String(it.note || '').toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
  }

  function refreshFoodList() {
    var listEl = document.getElementById('food-list');
    if (!listEl) return;
    var fresh = buildFoodList(visibleListItems());
    clear(listEl);
    while (fresh.firstChild) listEl.appendChild(fresh.firstChild);
  }

  function buildFoodList(items) {
    var wrap = h('div', { class: 'food-list' });
    if (!items.length) {
      var filtered = state.listQuery.trim() || state.listFilter !== 'all';
      wrap.appendChild(h('div', { class: 'empty-state' },
        h('span', { class: 'empty-icon' }, icon(filtered ? 'search' : 'bowl', 'icon-lg')),
        h('h3', { text: filtered ? '没有符合条件的美食' : '这份清单还是空的' }),
        h('p', { text: filtered ? '换个关键词或筛选条件试试。' : '在上面添加一条，或者展开「批量导入」粘贴多行文本 / 上传 CSV。' }),
      ));
      return wrap;
    }
    items.forEach(function (it) { wrap.appendChild(buildFoodItem(it)); });
    return wrap;
  }

  function buildFoodItem(it) {
    return h('article', { class: 'food-item' + (it.isBlocked ? ' is-blocked' : '') },
      h('span', { class: 'food-badge', style: 'background:' + catBadgeBg(it.category), text: it.name.slice(0, 1), 'aria-hidden': 'true' }),
      h('div', { class: 'food-info' },
        h('div', { class: 'food-title' },
          h('h4', { text: it.name }),
          h('span', { class: 'badge badge-cat', text: it.categoryLabel || catLabel(it.category) }),
          it.source === 'nearby' ? h('span', { class: 'badge badge-source', text: '来自附近搜索' }) : null,
          it.isFavorite ? h('span', { class: 'badge badge-count' }, icon('star', 'icon-sm'), '收藏') : null,
          it.isBlocked ? h('span', { class: 'badge badge-muted', text: '已屏蔽 · 不参与抽取' }) : null,
        ),
        it.note ? h('p', { class: 'food-note', text: it.note }) : null,
        h('div', { class: 'food-meta', text: fmtDist(it.distanceM) + (it.externalId ? ' · 来自附近检索' : ' · 手动添加') }),
      ),
      h('div', { class: 'food-actions' },
        h('button', { class: 'icon-btn' + (it.isFavorite ? ' active' : ''), type: 'button', title: it.isFavorite ? '取消收藏' : '收藏', 'aria-label': it.isFavorite ? '取消收藏' : '收藏', 'aria-pressed': it.isFavorite ? 'true' : 'false', onclick: function () { patchItem(it, { isFavorite: !it.isFavorite }); } }, icon('star')),
        h('button', { class: 'icon-btn' + (it.isBlocked ? ' warn-active' : ''), type: 'button', title: it.isBlocked ? '取消屏蔽' : '屏蔽（抽取时跳过）', 'aria-label': it.isBlocked ? '取消屏蔽' : '屏蔽', 'aria-pressed': it.isBlocked ? 'true' : 'false', onclick: function () { patchItem(it, { isBlocked: !it.isBlocked }); } }, icon('ban')),
        h('button', { class: 'icon-btn danger', type: 'button', title: '删除', 'aria-label': '删除 ' + it.name, onclick: function () { removeItem(it); } }, icon('trash')),
      ),
    );
  }

  function patchItem(it, patch) {
    api('/api/items/' + it.id, { method: 'PATCH', body: patch }).then(function (res) {
      var idx = state.listItems.findIndex(function (x) { return x.id === it.id; });
      if (idx >= 0) state.listItems[idx] = res.data.item;
      toast(patch.isBlocked === true ? '已屏蔽「' + it.name + '」，抽取时会跳过' : (patch.isBlocked === false ? '已恢复「' + it.name + '」' : (patch.isFavorite ? '已收藏' : '已取消收藏')), 'success');
      return reloadActiveList(true);
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  function removeItem(it) {
    api('/api/items/' + it.id, { method: 'DELETE' }).then(function () {
      state.listItems = state.listItems.filter(function (x) { return x.id !== it.id; });
      toast('已删除「' + it.name + '」', 'success');
      return reloadActiveList(true);
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  function deleteList(list) {
    api('/api/lists/' + list.id, { method: 'DELETE' }).then(function () {
      state.lists = state.lists.filter(function (l) { return l.id !== list.id; });
      var def = state.lists.filter(function (l) { return l.isDefault; })[0] || state.lists[0];
      state.activeListId = def ? def.id : null;
      toast('已删除清单「' + list.name + '」', 'success');
      return reloadActiveList(true);
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  function reloadActiveList(skipFullRerender) {
    return loadListItems(state.activeListId).then(function () {
      return Promise.all([ensureLists(), refreshStats()]);
    }).then(function () {
      if (state.view === 'lists' && !skipFullRerender) renderApp();
      else if (state.view === 'lists') {
        // 列表局部刷新：保留输入焦点，仅更新可见列表与头部数量
        renderApp();
      }
    });
  }

  function buildImportPanel() {
    var textarea = h('textarea', { class: 'textarea', id: 'import-text', placeholder: '每行一条：名称, 分类, 距离(米), 备注\n例如：\n兰州拉面, 面食粉面, 300, 加蛋加肉\n蜀大侠火锅, 火锅烧烤, 1200, 春熙路店\n瑞幸咖啡, 咖啡甜品, 180, 生椰拿铁', 'aria-label': '导入手工文本', spellcheck: 'false' });
    var fileInput = h('input', { type: 'file', id: 'import-file', accept: '.csv,.txt,text/csv,text/plain', hidden: 'hidden', onchange: function (ev) {
      var file = ev.target.files && ev.target.files[0];
      if (!file) return;
      if (file.size > 512 * 1024) { toast('文件太大，请控制在 512KB 以内', 'error'); ev.target.value = ''; return; }
      var reader = new FileReader();
      reader.onload = function () {
        textarea.value = String(reader.result || '');
        toast('已读取文件 ' + file.name + '，点击「开始导入」生效', 'success');
      };
      reader.onerror = function () { toast('文件读取失败，请重试', 'error'); };
      reader.readAsText(file, 'utf-8');
      ev.target.value = '';
    } });
    var submitBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'button', disabled: state.importBusy, onclick: function () {
      var text = textarea.value;
      if (!text.trim()) { toast('请先粘贴内容或选择 CSV 文件', 'error'); return; }
      state.importBusy = true;
      renderApp();
      api('/api/lists/' + state.activeListId + '/import', { method: 'POST', body: { text: text } }).then(function (res) {
        state.importBusy = false;
        state.importResult = res.data;
        toast('导入完成：新增 ' + res.data.imported + ' 条，跳过 ' + res.data.skipped + ' 条', 'success');
        return reloadActiveList(true);
      }).catch(function (err) {
        state.importBusy = false;
        state.importResult = { error: err.message };
        renderApp();
        toast(err.message, 'error');
      });
    } }, state.importBusy ? '导入中…' : '开始导入');

    var actions = h('div', { class: 'import-actions' },
      submitBtn,
      h('label', { class: 'btn btn-secondary btn-sm file-btn', for: 'import-file' }, icon('upload', 'icon-sm'), '选择 CSV / TXT 文件'),
      fileInput,
      h('span', { class: 'hint', text: '一次最多 200 行、20000 字符；单清单上限 300 项。' }),
    );

    var resultEl = null;
    if (state.importResult && state.importResult.error) {
      resultEl = h('div', { class: 'import-result warn', role: 'status', text: '导入失败：' + state.importResult.error });
    } else if (state.importResult) {
      var r = state.importResult;
      resultEl = h('div', { class: 'import-result ' + (r.errorCount ? 'warn' : 'ok'), role: 'status' },
        h('div', { text: '本次共导入 ' + r.imported + ' 条，跳过重复 ' + r.skipped + ' 条' + (r.errorCount ? '，' + r.errorCount + ' 行有问题：' : '，格式全部正确。') + '清单现在共 ' + r.totalItems + ' 项。' }),
        r.errors && r.errors.length ? h('ul', { class: 'import-errors' }, r.errors.map(function (e) { return h('li', { text: '第 ' + e.line + ' 行：' + e.reason }); })) : null,
      );
    }

    return h('div', { class: 'import-panel open' },
      h('button', { class: 'import-toggle', type: 'button', onclick: function () { state.importOpen = false; renderApp(); } },
        h('span', {}, icon('upload', 'icon-sm'), '批量导入自定义美食（粘贴多行文本 / 上传 CSV）'),
        h('span', { class: 'chev', 'aria-hidden': 'true', text: '▾' }),
      ),
      h('div', { class: 'import-body' },
        textarea,
        actions,
        resultEl,
      ),
    );
  }

  function buildDistCard() {
    var counts = {};
    state.listItems.forEach(function (it) {
      if (it.isBlocked) return;
      counts[it.category] = (counts[it.category] || 0) + 1;
    });
    var total = Object.keys(counts).reduce(function (sum, k) { return sum + counts[k]; }, 0);
    var rows = CATEGORIES.map(function (c) {
      var n = counts[c.key] || 0;
      var pct = total ? Math.round((n / total) * 100) : 0;
      return h('div', { class: 'dist-row' },
        h('div', { class: 'dist-top' }, h('span', { text: c.label }), h('span', { text: n + ' 项 · ' + pct + '%' })),
        h('div', { class: 'dist-bar' }, h('i', { style: 'width:' + (total ? Math.max(3, pct) : 0) + '%;background:' + catColor(c.key) })),
      );
    });
    return h('div', { class: 'card side-card' },
      h('h3', { text: '清单分类分布' }),
      total ? rows : h('p', { class: 'hint', text: '添加或导入美食后，这里会显示各分类的占比。' }),
    );
  }

  /* ------------------------------ 抽取记录视图 ------------------------------ */

  function loadHistory() {
    state.historyLoading = true;
    return api('/api/history').then(function (res) {
      state.history = res.data.items || [];
      state.historyLoading = false;
    }).catch(function (err) {
      state.historyLoading = false;
      toast(err.message, 'error');
    });
  }

  function renderHistoryView(root) {
    var stats = state.stats || { picks: 0, accepted: 0, items: 0, lists: 0, topCategory: null };
    var items = state.history;

    var head = h('section', { class: 'page-head' },
      h('div', {},
        h('p', { class: 'eyebrow', text: 'HISTORY · 抽取与采纳记录' }),
        h('h1', { class: 'page-title' }, '抽取', h('em', {}, '记录')),
        h('p', { class: 'page-sub', text: '最近 50 次抽取结果，包括附近的店和自己清单里的美食。点「就吃这个」即可标记采纳。' }),
      ),
      h('button', { class: 'btn btn-danger-ghost', type: 'button', disabled: !items.length, onclick: clearHistory }, icon('trash', 'icon-sm'), '清空记录'),
    );

    var topLabel = stats.topCategory ? stats.topCategory.label + ' ' + stats.topCategory.count + ' 次' : '暂无';
    var statsGrid = h('div', { class: 'stats-grid' },
      h('div', { class: 'stat-card accent' }, h('small', { text: '累计抽取' }), h('b', { text: String(stats.picks || 0), 'data-testid': 'stat-picks' })),
      h('div', { class: 'stat-card' }, h('small', { text: '已采纳（就吃这个）' }), h('b', { text: String(stats.accepted || 0) })),
      h('div', { class: 'stat-card' }, h('small', { text: '清单美食条目' }), h('b', { text: String(stats.items || 0), 'data-testid': 'stat-items' })),
      h('div', { class: 'stat-card' }, h('small', { text: '最常抽到的分类' }), h('b', { style: 'font-size:19px', text: topLabel })),
    );

    var card;
    if (state.historyLoading && !items.length) {
      card = h('div', { class: 'card history-card' },
        h('div', { class: 'skeleton-card', style: 'margin:8px 0' }), h('div', { class: 'skeleton-card', style: 'margin:8px 0' }),
      );
    } else if (!items.length) {
      card = h('div', { class: 'card empty-state' },
        h('span', { class: 'empty-icon' }, icon('clock', 'icon-lg')),
        h('h3', { text: '还没有抽取记录' }),
        h('p', { text: '去「附近抽签」抽一次，结果会自动记录在这里。' }),
        h('div', { class: 'empty-actions' }, h('button', { class: 'btn btn-primary', type: 'button', onclick: function () { switchView('nearby'); } }, icon('dice', 'icon-sm'), '去抽一个')),
      );
    } else {
      card = h('div', { class: 'card history-card' },
        items.map(function (row) {
          var dt = fmtDate(row.createdAt);
          return h('article', { class: 'history-row' },
            h('div', { class: 'history-date' }, h('b', { text: dt.day }), h('small', { text: dt.time })),
            h('div', { class: 'history-main' },
              h('h4', {},
                row.name,
                h('span', { class: 'badge badge-cat', text: row.categoryLabel || catLabel(row.category) }),
                h('span', { class: 'badge badge-soft', text: row.mode === 'list' ? '我的清单' : (row.source === 'list' ? '清单' : '附近') }),
                row.accepted ? h('span', { class: 'badge badge-accepted' }, icon('check', 'icon-sm'), '已采纳') : null,
              ),
              h('p', { text: fmtDist(row.distanceM) + (row.address ? ' · ' + row.address : '') }),
            ),
            h('div', { class: 'history-side' },
              row.accepted
                ? h('span', { class: 'accepted-pill' }, icon('check', 'icon-sm'), '已采纳')
                : h('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: function () { acceptHistory(row); } }, icon('check', 'icon-sm'), '就吃这个'),
            ),
          );
        }),
      );
    }

    root.appendChild(h('div', { class: 'view' }, head, statsGrid, card));
  }

  function acceptHistory(row) {
    api('/api/history/' + row.id + '/accept', { method: 'POST' }).then(function () {
      row.accepted = true;
      toast('已标记采纳「' + row.name + '」', 'success');
      return Promise.all([loadHistory(), refreshStats()]);
    }).then(function () {
      if (state.view === 'history') renderApp();
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  function clearHistory() {
    api('/api/history', { method: 'DELETE' }).then(function (res) {
      state.history = [];
      toast('已清空 ' + (res.data.deleted || 0) + ' 条抽取记录', 'success');
      return refreshStats();
    }).then(function () {
      if (state.view === 'history') renderApp();
    }).catch(function (err) { toast(err.message, 'error'); });
  }

  /* ------------------------------ 启动入口 ------------------------------ */

  restoreCenter();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

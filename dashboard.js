/* ============================================================================
   All-in-One AI Tools — Personal dashboard
   Works with local device accounts and Firebase cloud accounts.
   ============================================================================ */
(function () {
  'use strict';

  const SESSION_KEY = 'saitools_session';
  const USERS_KEY = 'saitools_users';
  const DATA_PREFIX = 'saitools_dashboard_v1_';
  const SESSION_TTL_REMEMBER = 7 * 24 * 60 * 60 * 1000;
  const SESSION_TTL_SESSION = 8 * 60 * 60 * 1000;

  const CATEGORY_META = {
    writing: { label: 'Writing', icon: 'fas fa-pen-nib' },
    code: { label: 'Coding', icon: 'fas fa-code' },
    math: { label: 'Math', icon: 'fas fa-square-root-variable' },
    document: { label: 'Documents', icon: 'fas fa-file-lines' },
    study: { label: 'Study', icon: 'fas fa-graduation-cap' },
    visual: { label: 'Visual', icon: 'fas fa-palette' },
    pdf: { label: 'PDF Tools', icon: 'fas fa-file-pdf' }
  };

  const CATEGORY_ORDER = ['writing', 'code', 'math', 'document', 'study', 'visual', 'pdf'];

  const state = {
    catalog: [],
    toolMap: new Map(),
    user: null,
    cloudProfile: null,
    localRecord: null,
    accountId: '',
    cloud: false,
    uid: null,
    data: defaultData(),
    query: '',
    filter: 'all',
    view: 'overview',
    booted: false
  };

  let els = {};
  let toastTimer = null;

  /* ---------- Small helpers ---------- */
  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function safeParse(json, fallback) {
    try {
      const parsed = JSON.parse(json);
      return parsed == null ? fallback : parsed;
    } catch (e) {
      return fallback;
    }
  }

  function readStorage(store, key) {
    try { return store.getItem(key); } catch (e) { return null; }
  }

  function writeStorage(store, key, value) {
    try { store.setItem(key, value); return true; } catch (e) { return false; }
  }

  function removeStorage(store, key) {
    try { store.removeItem(key); } catch (e) { /* ignore */ }
  }

  function randomToken(length) {
    const bytes = new Uint8Array(length || 32);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  function isValidName(name) {
    if (typeof name !== 'string') return false;
    if (name.length < 2 || name.length > 60) return false;
    try {
      return /^[\p{L}][\p{L}\p{M} .'\-]{1,59}$/u.test(name);
    } catch (e) {
      return /^[A-Za-z][A-Za-z .'\-]{1,59}$/.test(name);
    }
  }

  function defaultData() {
    return {
      favorites: [],
      recent: [],
      usage: {},
      prefs: { compact: false, newTab: true, reduceMotion: false },
      clearedAt: 0,
      updatedAt: ''
    };
  }

  function normalizeData(raw) {
    const data = defaultData();
    if (!raw || typeof raw !== 'object') return data;

    if (Array.isArray(raw.favorites)) {
      const seen = new Set();
      raw.favorites.forEach(function (url) {
        if (typeof url !== 'string' || !url || seen.has(url)) return;
        seen.add(url);
        data.favorites.push(url);
      });
    }

    if (Array.isArray(raw.recent)) {
      const seen = new Set();
      raw.recent.forEach(function (item) {
        if (!item || typeof item !== 'object' || typeof item.url !== 'string' || !item.url) return;
        if (seen.has(item.url)) return;
        seen.add(item.url);
        data.recent.push({
          url: item.url,
          name: typeof item.name === 'string' ? item.name.slice(0, 140) : '',
          at: Number(item.at) || 0
        });
      });
      data.recent.sort(function (a, b) { return b.at - a.at; });
      data.recent = data.recent.slice(0, 40);
    }

    if (raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage)) {
      Object.keys(raw.usage).forEach(function (url) {
        if (typeof url !== 'string' || !url) return;
        const count = Number(raw.usage[url]);
        if (isFinite(count) && count > 0) data.usage[url] = Math.floor(count);
      });
    }

    if (raw.prefs && typeof raw.prefs === 'object') {
      if (typeof raw.prefs.compact === 'boolean') data.prefs.compact = raw.prefs.compact;
      if (typeof raw.prefs.newTab === 'boolean') data.prefs.newTab = raw.prefs.newTab;
      if (typeof raw.prefs.reduceMotion === 'boolean') data.prefs.reduceMotion = raw.prefs.reduceMotion;
    }

    const cleared = typeof raw.clearedAt === 'string' ? Date.parse(raw.clearedAt) : Number(raw.clearedAt);
    if (isFinite(cleared) && cleared > 0) data.clearedAt = cleared;

    if (typeof raw.updatedAt === 'string') data.updatedAt = raw.updatedAt;
    return data;
  }

  function normalizeCatalog(list) {
    const out = [];
    const seen = new Set();
    (Array.isArray(list) ? list : []).forEach(function (tool) {
      if (!tool || !tool.name || !tool.link) return;
      const link = String(tool.link).trim();
      if (!link || seen.has(link)) return;
      seen.add(link);
      out.push({
        name: String(tool.name).trim(),
        link: link,
        desc: String(tool.desc || '').trim(),
        icon: String(tool.icon || 'fas fa-wrench').trim(),
        gradient: String(tool.gradient || 'background:linear-gradient(135deg,#6a00ff,#00fff0)').trim(),
        cat: CATEGORY_META[tool.cat] ? tool.cat : 'study'
      });
    });
    return out;
  }

  function catLabel(cat) {
    return (CATEGORY_META[cat] && CATEGORY_META[cat].label) || 'Study';
  }

  function catIcon(cat) {
    return (CATEGORY_META[cat] && CATEGORY_META[cat].icon) || 'fas fa-graduation-cap';
  }

  function toolByUrl(url) {
    return state.toolMap.get(url) || null;
  }

  function greetingText() {
    const hour = new Date().getHours();
    if (hour >= 5 && hour < 12) return 'Good morning';
    if (hour >= 12 && hour < 17) return 'Good afternoon';
    if (hour >= 17 && hour < 21) return 'Good evening';
    return 'Good night';
  }

  function displayName() {
    const value = (state.user && (state.user.name || state.user.userId)) || 'Student';
    return String(value).trim().slice(0, 60) || 'Student';
  }

  function firstName() {
    return displayName().split(/\s+/)[0] || 'Student';
  }

  function avatarLetter() {
    return displayName().charAt(0).toUpperCase() || 'S';
  }

  function accountIdFor(user) {
    const value = String((user && (user.userId || user.email)) || 'student').trim().toLowerCase();
    return value.replace(/\s+/g, '_') || 'student';
  }

  function dataKey() {
    return DATA_PREFIX + state.accountId;
  }

  function timeAgo(timestamp) {
    const diff = Date.now() - (Number(timestamp) || 0);
    if (!isFinite(diff) || diff < 0) return 'just now';
    if (diff < 60 * 1000) return 'just now';
    const minutes = Math.floor(diff / 60000);
    if (minutes < 60) return minutes + 'm ago';
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + 'h ago';
    const days = Math.floor(hours / 24);
    if (days < 7) return days + 'd ago';
    const date = new Date(Number(timestamp));
    if (isNaN(date.getTime())) return 'recently';
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function formatDate(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (isNaN(date.getTime())) return '—';
    return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function uniqueUsedUrls() {
    return Object.keys(state.data.usage).filter(function (url) {
      return Number(state.data.usage[url]) > 0;
    });
  }

  function totalLaunches() {
    return Object.keys(state.data.usage).reduce(function (total, url) {
      return total + (Number(state.data.usage[url]) || 0);
    }, 0);
  }

  function recentMap() {
    const map = new Map();
    state.data.recent.forEach(function (item) {
      if (item && item.url && !map.has(item.url)) map.set(item.url, item);
    });
    return map;
  }

  function recentItemFor(url) {
    const map = recentMap();
    return map.get(url) || null;
  }

  /* ---------- Session ---------- */
  function readSession() {
    const stores = [sessionStorage, localStorage];
    for (let i = 0; i < stores.length; i++) {
      const raw = readStorage(stores[i], SESSION_KEY);
      if (!raw) continue;
      const session = safeParse(raw, null);
      if (!session || !session.user || !session.token || !session.expiresAt) continue;
      if (Date.now() > Number(session.expiresAt)) {
        removeStorage(stores[i], SESSION_KEY);
        continue;
      }
      return session;
    }
    return null;
  }

  function writeSession(user, remember) {
    const session = {
      user: user,
      token: randomToken(32),
      issuedAt: Date.now(),
      expiresAt: Date.now() + (remember ? SESSION_TTL_REMEMBER : SESSION_TTL_SESSION)
    };
    const store = remember ? localStorage : sessionStorage;
    writeStorage(store, SESSION_KEY, JSON.stringify(session));
  }

  function updateSessionUser(patch) {
    [localStorage, sessionStorage].forEach(function (store) {
      const raw = readStorage(store, SESSION_KEY);
      if (!raw) return;
      const session = safeParse(raw, null);
      if (!session || !session.user) return;
      session.user = Object.assign({}, session.user, patch);
      writeStorage(store, SESSION_KEY, JSON.stringify(session));
    });
  }

  function clearSession() {
    removeStorage(sessionStorage, SESSION_KEY);
    removeStorage(localStorage, SESSION_KEY);
    removeStorage(localStorage, 'saitools_current_user');
  }

  function findLocalRecord(user) {
    if (!user) return null;
    const users = safeParse(readStorage(localStorage, USERS_KEY), {}) || {};
    const direct = users[accountIdFor(user)];
    if (direct) return direct;
    if (user.email) {
      const email = String(user.email).toLowerCase();
      const key = Object.keys(users).find(function (k) {
        return String((users[k] && users[k].email) || '').toLowerCase() === email;
      });
      if (key) return users[key];
    }
    if (user.userId) {
      const userId = String(user.userId).toLowerCase();
      const key = Object.keys(users).find(function (k) {
        return String((users[k] && users[k].userId) || '').toLowerCase() === userId;
      });
      if (key) return users[key];
    }
    return null;
  }

  function updateLocalRecordName(name) {
    const users = safeParse(readStorage(localStorage, USERS_KEY), {}) || {};
    const accounts = [state.accountId];
    if (state.user && state.user.email) accounts.push(String(state.user.email).toLowerCase());
    let changed = false;
    Object.keys(users).forEach(function (key) {
      const record = users[key];
      if (!record) return;
      const email = String(record.email || '').toLowerCase();
      const userId = String(record.userId || '').toLowerCase();
      if (accounts.indexOf(key) > -1 || (email && email === accounts[1]) || (userId && userId === accounts[0])) {
        record.name = name;
        changed = true;
      }
    });
    if (changed) writeStorage(localStorage, USERS_KEY, JSON.stringify(users));
  }

  /* ---------- Local data + shared cloud sync adapter ---------- */
  function loadLocalData() {
    const raw = readStorage(localStorage, dataKey());
    return normalizeData(safeParse(raw, null));
  }

  function saveLocalData() {
    writeStorage(localStorage, dataKey(), JSON.stringify(state.data));
  }

  function syncModule() {
    return window.SaitoolsSync || null;
  }

  function saveData(options) {
    const opts = options || {};
    const sync = syncModule();
    if (sync) {
      sync.commit({ immediate: opts.cloudDelay === 0 });
      state.data = sync.getData();
    } else {
      state.data.updatedAt = new Date().toISOString();
      saveLocalData();
    }
    updateStats();
  }

  function startSession(user, options) {
    const opts = options || {};
    const sync = syncModule();
    state.user = user;
    state.accountId = accountIdFor(user);
    state.localRecord = findLocalRecord(user);
    state.data = sync ? sync.attachUser(user) : loadLocalData();
    // Keep the live object shared with the sync module so in-place edits persist.
    state.data.prefs = normalizeData(state.data).prefs;
    state.booted = true;

    if (sync) {
      state.cloud = sync.isCloud();
      state.uid = sync.getUid();
      state.cloudProfile = sync.getProfile();
    }

    applyPrefs();
    showApp();
    renderAll();

    if (!opts.skipCloud) initCloudSync();

    const startView = (location.hash || '').replace('#', '');
    const allowed = ['overview', 'tools', 'favorites', 'recent', 'account'];
    navigate(allowed.indexOf(startView) > -1 ? startView : 'overview', undefined, { skipHash: true });
  }

  function initCloudSync() {
    const sync = syncModule();
    if (!sync) {
      setSync('device');
      return;
    }

    sync.subscribe(function () {
      state.user = sync.getUser() || state.user;
      state.data = sync.getData();
      state.cloud = sync.isCloud();
      state.uid = sync.getUid();
      state.cloudProfile = sync.getProfile();
      state.localRecord = findLocalRecord(state.user) || state.localRecord;
      applyPrefs();
      renderAll();
    });

    sync.onStatus(function (status) {
      state.cloud = sync.isCloud();
      state.uid = sync.getUid();
      setSync(status);
      if (state.view === 'account') renderAccount();
    });

    setSync(sync.getStatus());
  }

  async function restoreCloudSession() {
    const sync = syncModule();
    if (!sync) return;
    try {
      const result = await sync.getCloudProfile();
      if (!result || !result.profile) return;
      const profile = result.profile;
      writeSession({
        userId: profile.userId,
        name: profile.name,
        email: profile.email,
        provider: profile.provider,
        createdAt: profile.createdAt
      }, true);
      location.reload();
    } catch (err) {
      /* Stay on the sign-in gate. */
    }
  }

  function setSync(mode) {
    const modes = {
      synced: { text: 'Synced to cloud', account: 'Cloud sync on' },
      cloud: { text: 'Synced to cloud', account: 'Cloud sync on' },
      connecting: { text: 'Connecting to cloud…', account: 'Syncing…' },
      saving: { text: 'Saving to cloud…', account: 'Syncing…' },
      offline: { text: 'Cloud offline — saved locally', account: 'Device only (cloud offline)' },
      device: { text: 'Saved on this device', account: 'This device' }
    };
    const info = modes[mode] || modes.device;
    if (els.syncBadge) {
      els.syncBadge.dataset.sync = mode;
      if (els.syncText) els.syncText.textContent = info.text;
    }
    if (els.accountSync) els.accountSync.textContent = info.account;
    if (els.refreshCloudBtn) {
      els.refreshCloudBtn.hidden = !(mode === 'offline' && state.cloud);
    }
  }

  /* ---------- Rendering ---------- */
  function applyPrefs() {
    document.body.classList.toggle('compact', !!state.data.prefs.compact);
    document.body.classList.toggle('reduce-motion', !!state.data.prefs.reduceMotion);
    if (els.prefCompact) els.prefCompact.checked = !!state.data.prefs.compact;
    if (els.prefNewTab) els.prefNewTab.checked = state.data.prefs.newTab !== false;
    if (els.prefReduceMotion) els.prefReduceMotion.checked = !!state.data.prefs.reduceMotion;
  }

  function updateUserChrome() {
    const letter = avatarLetter();
    const name = displayName();
    const id = state.user && state.user.userId ? '@' + state.user.userId : '@student';
    ['chipAvatar', 'sideAvatar', 'accountAvatar'].forEach(function (key) {
      if (els[key]) els[key].textContent = letter;
    });
    if (els.chipName) els.chipName.textContent = name;
    if (els.sideName) els.sideName.textContent = name;
    if (els.sideId) els.sideId.textContent = id;
    if (els.accountName) els.accountName.textContent = name;
    if (els.accountId) els.accountId.textContent = id;
    if (els.accountEmail) els.accountEmail.textContent = (state.user && state.user.email) || '—';
    if (els.accountAvatar) els.accountAvatar.textContent = letter;
  }

  function updateStats() {
    const favCount = state.data.favorites.length;
    const used = uniqueUsedUrls();
    const launches = totalLaunches();
    const cats = {};
    used.forEach(function (url) {
      const tool = toolByUrl(url);
      if (tool) cats[tool.cat] = true;
    });
    const catCount = Object.keys(cats).length;

    if (els.statFavorites) els.statFavorites.textContent = favCount;
    if (els.statUsed) els.statUsed.textContent = used.length;
    if (els.statLaunches) els.statLaunches.textContent = launches;
    if (els.statCategories) els.statCategories.textContent = catCount;
    if (els.navToolCount) els.navToolCount.textContent = state.catalog.length;
    if (els.navFavCount) els.navFavCount.textContent = favCount;
    if (els.dataFavCount) els.dataFavCount.textContent = favCount;
    if (els.dataRecentCount) els.dataRecentCount.textContent = state.data.recent.length;
    if (els.dataLaunchCount) els.dataLaunchCount.textContent = launches;
  }

  function renderAll() {
    updateUserChrome();
    updateStats();
    applyPrefs();
    renderOverview();
    renderTools();
    renderAccount();
  }

  function emptyCallout(icon, title, text, buttonText, goto) {
    return '<div class="empty-callout">' +
      '<i class="' + escapeHtml(icon) + '" aria-hidden="true"></i>' +
      '<strong>' + escapeHtml(title) + '</strong>' +
      '<span>' + escapeHtml(text) + '</span>' +
      (buttonText ? '<br><button class="btn btn-sm" type="button" data-goto="' + escapeHtml(goto) + '">' +
        escapeHtml(buttonText) + ' <i class="fas fa-arrow-right" aria-hidden="true"></i></button>' : '') +
      '</div>';
  }

  function miniToolCard(tool) {
    return '<button class="mini-card" type="button" data-launch="' + escapeHtml(tool.link) + '">' +
      '<span class="mini-icon" style="' + escapeHtml(tool.gradient) + '"><i class="' +
      escapeHtml(tool.icon) + '" aria-hidden="true"></i></span>' +
      '<span class="mini-info"><strong>' + escapeHtml(tool.name) + '</strong><small>' +
      escapeHtml(catLabel(tool.cat)) + '</small></span>' +
      '<i class="fas fa-arrow-up-right-from-square mini-go" aria-hidden="true"></i>' +
      '</button>';
  }

  function recentRow(item) {
    const tool = toolByUrl(item.url);
    const name = (tool && tool.name) || item.name || 'Tool';
    const cat = tool ? catLabel(tool.cat) : 'Recent';
    const icon = tool ? tool.icon : 'fas fa-wrench';
    const gradient = tool ? tool.gradient : 'background:linear-gradient(135deg,#6a00ff,#00fff0)';
    return '<button class="recent-row" type="button" data-launch="' + escapeHtml(item.url) + '">' +
      '<span class="mini-icon" style="' + escapeHtml(gradient) + '"><i class="' + escapeHtml(icon) +
      '" aria-hidden="true"></i></span>' +
      '<span class="recent-meta"><strong>' + escapeHtml(name) + '</strong><small>' + escapeHtml(cat) +
      '</small></span>' +
      '<span class="recent-time">' + escapeHtml(timeAgo(item.at)) + '</span>' +
      '<i class="fas fa-arrow-up-right-from-square mini-go" aria-hidden="true"></i>' +
      '</button>';
  }

  function renderOverview() {
    if (!els.overviewRecent || !els.overviewFavorites || !els.overviewRecommended) return;

    const name = firstName();
    if (els.greetTitle) {
      els.greetTitle.innerHTML = escapeHtml(greetingText()) + ', <span>' + escapeHtml(name) + '</span>';
    }

    const favCount = state.data.favorites.length;
    const launches = totalLaunches();
    if (els.greetSub) {
      const bits = [];
      bits.push(favCount + ' favorite' + (favCount === 1 ? '' : 's'));
      bits.push(launches + ' launch' + (launches === 1 ? '' : 'es') + ' so far');
      els.greetSub.textContent = bits.join(' · ') +
        '. Pick up where you left off, or explore something new below.';
    }

    // Recent activity
    const recentItems = state.data.recent.slice(0, 4);
    if (!recentItems.length) {
      els.overviewRecent.innerHTML = emptyCallout(
        'fas fa-clock-rotate-left',
        'Nothing here yet',
        'Open any tool and it will appear here so you can jump back in quickly.',
        'Browse all tools',
        'tools'
      );
    } else {
      els.overviewRecent.innerHTML = '<div class="recent-list">' +
        recentItems.map(recentRow).join('') + '</div>';
    }

    // Favorites preview
    const favorites = state.data.favorites.map(toolByUrl).filter(Boolean).slice(0, 4);
    if (!favorites.length) {
      els.overviewFavorites.innerHTML = emptyCallout(
        'fas fa-star',
        'No favorites yet',
        'Tap the star on a tool card to pin it here for one-click access.',
        'Find favorites',
        'tools'
      );
    } else {
      els.overviewFavorites.innerHTML = '<div class="mini-grid">' +
        favorites.map(miniToolCard).join('') + '</div>';
    }

    // Recommendations
    const recommendations = recommendTools(4);
    els.overviewRecommended.innerHTML = recommendations.map(miniToolCard).join('') ||
      '<div class="empty-callout">Your library is empty.</div>';

    // Category tiles
    if (els.categoryGrid) {
      const counts = {};
      state.catalog.forEach(function (tool) {
        counts[tool.cat] = (counts[tool.cat] || 0) + 1;
      });
      els.categoryGrid.innerHTML = CATEGORY_ORDER.map(function (cat) {
        const count = counts[cat] || 0;
        return '<button class="category-tile" type="button" data-catjump="' + escapeHtml(cat) + '">' +
          '<i class="' + escapeHtml(catIcon(cat)) + '" aria-hidden="true"></i>' +
          '<strong>' + escapeHtml(catLabel(cat)) + '</strong>' +
          '<small>' + count + ' tool' + (count === 1 ? '' : 's') + '</small>' +
          '</button>';
      }).join('');
    }
  }

  function recommendTools(limit) {
    const used = state.data.usage;
    const catWeight = {};
    Object.keys(used).forEach(function (url) {
      const tool = toolByUrl(url);
      if (tool) catWeight[tool.cat] = (catWeight[tool.cat] || 0) + 1;
    });

    let pool = state.catalog.filter(function (tool) { return !(Number(used[tool.link]) > 0); });
    if (!pool.length) pool = state.catalog.slice();

    pool = pool.slice().sort(function (a, b) {
      return (catWeight[b.cat] || 0) - (catWeight[a.cat] || 0);
    });

    if (pool.length > limit) {
      const offset = new Date().getDate() % pool.length;
      pool = pool.slice(offset).concat(pool.slice(0, offset));
    }
    return pool.slice(0, limit);
  }

  function toolCard(tool) {
    const fav = state.data.favorites.indexOf(tool.link) > -1;
    return '<article class="tool-card" data-launch="' + escapeHtml(tool.link) + '">' +
      '<div class="tool-top">' +
      '<div class="tool-icon" style="' + escapeHtml(tool.gradient) + '"><i class="' + escapeHtml(tool.icon) +
      '" aria-hidden="true"></i></div>' +
      '<button class="fav-btn' + (fav ? ' is-fav' : '') + '" type="button" data-fav="' + escapeHtml(tool.link) +
      '" aria-pressed="' + (fav ? 'true' : 'false') + '" title="' +
      (fav ? 'Remove from favorites' : 'Add to favorites') + '" aria-label="' +
      (fav ? 'Remove ' : 'Add ') + escapeHtml(tool.name) + (fav ? ' from favorites' : ' to favorites') + '">' +
      '<i class="' + (fav ? 'fas' : 'far') + ' fa-star" aria-hidden="true"></i></button>' +
      '</div>' +
      '<h3>' + escapeHtml(tool.name) + '</h3>' +
      '<p>' + escapeHtml(tool.desc) + '</p>' +
      '<div class="tool-card-footer">' +
      '<span class="cat-pill">' + escapeHtml(catLabel(tool.cat)) + '</span>' +
      '<button class="open-btn" type="button" data-launch="' + escapeHtml(tool.link) + '">Open <i class="fas fa-arrow-up-right-from-square" aria-hidden="true"></i></button>' +
      '</div>' +
      '</article>';
  }

  function filteredCatalog() {
    let list = state.catalog.slice();
    const filter = state.filter;
    const recents = recentMap();

    if (filter === 'favorites') {
      list = list.filter(function (tool) { return state.data.favorites.indexOf(tool.link) > -1; });
    } else if (filter === 'recent') {
      list = list.filter(function (tool) { return recents.has(tool.link); });
      list.sort(function (a, b) {
        return (recents.get(b.link).at || 0) - (recents.get(a.link).at || 0);
      });
    } else if (CATEGORY_META[filter]) {
      list = list.filter(function (tool) { return tool.cat === filter; });
    }

    const query = state.query.trim().toLowerCase();
    if (query) {
      list = list.filter(function (tool) {
        const haystack = (tool.name + ' ' + tool.desc + ' ' + tool.cat + ' ' + catLabel(tool.cat)).toLowerCase();
        return haystack.indexOf(query) > -1;
      });
    }
    return list;
  }

  function renderFilterRow() {
    if (!els.filterRow) return;
    const recentCount = Object.keys(state.data.usage).filter(function (url) {
      return recentItemFor(url) && Number(state.data.usage[url]) > 0;
    }).length;
    const counts = {};
    state.catalog.forEach(function (tool) {
      counts[tool.cat] = (counts[tool.cat] || 0) + 1;
    });

    const chips = [
      { key: 'all', label: 'All tools', count: state.catalog.length },
      { key: 'favorites', label: 'Favorites', count: state.data.favorites.length },
      { key: 'recent', label: 'Recent', count: recentCount }
    ].concat(CATEGORY_ORDER.map(function (cat) {
      return { key: cat, label: catLabel(cat), count: counts[cat] || 0 };
    }));

    els.filterRow.innerHTML = chips.map(function (chip) {
      return '<button class="filter-chip' + (state.filter === chip.key ? ' active' : '') +
        '" type="button" data-filter="' + escapeHtml(chip.key) + '" aria-pressed="' +
        (state.filter === chip.key ? 'true' : 'false') + '">' + escapeHtml(chip.label) +
        ' <span class="chip-count">' + chip.count + '</span></button>';
    }).join('');
  }

  function toolsHeading() {
    if (state.filter === 'favorites') {
      return { eyebrow: 'Saved', title: 'Your favorites', sub: 'Every tool you starred, ready to launch.' };
    }
    if (state.filter === 'recent') {
      return { eyebrow: 'History', title: 'Recently used', sub: 'Pick up exactly where you stopped.' };
    }
    if (CATEGORY_META[state.filter]) {
      const label = catLabel(state.filter);
      return { eyebrow: 'Category', title: label + ' tools', sub: 'Tools that fit this part of your workflow.' };
    }
    return { eyebrow: 'Library', title: 'All tools', sub: 'Every AI tool in the All-in-One collection.' };
  }

  function renderTools() {
    if (!els.toolGrid) return;

    const heading = toolsHeading();
    if (els.toolsEyebrow) els.toolsEyebrow.textContent = heading.eyebrow;
    if (els.toolsTitle) els.toolsTitle.textContent = heading.title;
    if (els.toolsSubtitle) els.toolsSubtitle.textContent = heading.sub;

    const list = filteredCatalog();
    if (els.toolsCount) {
      els.toolsCount.textContent = list.length + ' tool' + (list.length === 1 ? '' : 's');
    }

    renderFilterRow();

    if (!list.length) {
      els.toolGrid.innerHTML = '';
      if (els.toolsEmpty) {
        els.toolsEmpty.hidden = false;
        let title = 'No tools found';
        let text = 'Try a different search or category.';
        let buttonText = 'Show all tools';
        let goto = 'tools';
        if (state.query.trim()) {
          title = 'No match for “' + state.query.trim() + '”';
          text = 'Try a shorter keyword such as “pdf”, “writing”, “math” or “resume”.';
        } else if (state.filter === 'favorites') {
          title = 'No favorites yet';
          text = 'Tap the star on any tool card to save it here.';
          buttonText = 'Browse tools';
        } else if (state.filter === 'recent') {
          title = 'No recent tools';
          text = 'Open a tool once and it will show up in your history.';
          buttonText = 'Browse tools';
        }
        els.toolsEmpty.innerHTML = '<i class="fas fa-magnifying-glass" aria-hidden="true"></i>' +
          '<strong>' + escapeHtml(title) + '</strong><span>' + escapeHtml(text) + '</span><br>' +
          '<button class="btn btn-sm" type="button" data-goto="' + escapeHtml(goto) + '">' +
          escapeHtml(buttonText) + ' <i class="fas fa-arrow-right" aria-hidden="true"></i></button>';
      }
      return;
    }

    if (els.toolsEmpty) els.toolsEmpty.hidden = true;
    els.toolGrid.innerHTML = list.map(toolCard).join('');
  }

  function renderAccount() {
    if (!state.user) return;
    updateUserChrome();

    const provider = state.cloud
      ? (state.user.provider === 'google' ? 'Google account' : 'Email & password (cloud)')
      : (state.user.provider === 'google' ? 'Google account' : 'Local device account');

    if (els.accountProvider) els.accountProvider.textContent = provider;
    if (els.accountCreated) {
      els.accountCreated.textContent = formatDate((state.localRecord && state.localRecord.createdAt) ||
        (state.cloudProfile && state.cloudProfile.createdAt) || state.user.createdAt);
    }
    if (els.accountModeBadge) {
      els.accountModeBadge.textContent = state.cloud ? 'Cloud account' : 'Local account';
    }
    if (els.displayName && document.activeElement !== els.displayName) {
      els.displayName.value = displayName();
    }
    if (els.accountEmail) els.accountEmail.textContent = state.user.email || '—';
    if (els.accountId) {
      els.accountId.textContent = state.user.userId ? '@' + state.user.userId : '@student';
    }
    if (els.accountAvatar) els.accountAvatar.textContent = avatarLetter();
    if (els.accountName) els.accountName.textContent = displayName();
    if (els.sideName) els.sideName.textContent = displayName();
    if (els.chipName) els.chipName.textContent = displayName();
  }

  /* ---------- Navigation ---------- */
  function navigate(view, filter, options) {
    const opts = options || {};
    const map = {
      overview: 'view-overview',
      tools: 'view-tools',
      favorites: 'view-tools',
      recent: 'view-tools',
      account: 'view-account'
    };
    if (!map[view]) view = 'overview';
    state.view = view;

    if (filter !== undefined) {
      state.filter = filter;
    } else if (view === 'favorites') {
      state.filter = 'favorites';
    } else if (view === 'recent') {
      state.filter = 'recent';
    } else if (view === 'tools') {
      state.filter = 'all';
    }

    Object.keys(map).forEach(function (key) {
      const el = $(map[key]);
      if (el) el.hidden = true;
    });
    const target = $(map[view]);
    if (target) target.hidden = false;

    document.querySelectorAll('.side-nav button').forEach(function (button) {
      const active = button.dataset.view === view;
      button.classList.toggle('active', active);
      if (active) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });

    if (view === 'overview') renderOverview();
    if (view === 'account') renderAccount();
    if (view === 'tools' || view === 'favorites' || view === 'recent') renderTools();

    if (!opts.skipHash && location.hash !== '#' + view) {
      try { history.replaceState(null, '', '#' + view); } catch (e) { location.hash = view; }
    }
    window.scrollTo({ top: 0, behavior: state.data.prefs.reduceMotion ? 'auto' : 'smooth' });
  }

  function setQuery(value) {
    state.query = String(value || '');
    if (els.topSearch && els.topSearch.value !== state.query) els.topSearch.value = state.query;
    if (els.toolSearch && els.toolSearch.value !== state.query) els.toolSearch.value = state.query;
    if (els.topSearchWrap) els.topSearchWrap.classList.toggle('has-value', !!state.query);
    if (els.toolSearchWrap) els.toolSearchWrap.classList.toggle('has-value', !!state.query);
  }

  function handleSearchInput(value) {
    setQuery(value);
    if (state.view !== 'tools' && state.view !== 'favorites' && state.view !== 'recent') {
      navigate('tools', undefined, { skipHash: false });
    } else {
      renderTools();
    }
  }

  function launchTool(url) {
    if (!url) return;
    const tool = toolByUrl(url);
    const sync = syncModule();
    const sameTab = state.data.prefs.newTab === false;

    if (sync) {
      sync.recordUsage(url, tool ? tool.name : '');
      if (sameTab) sync.commit({ immediate: true });
      state.data = sync.getData();
    } else {
      const now = Date.now();
      const previous = state.data.recent.find(function (item) { return item.url === url; });
      state.data.recent = [{
        url: url,
        name: tool ? tool.name : (previous && previous.name) || '',
        at: now
      }].concat(state.data.recent.filter(function (item) { return item.url !== url; })).slice(0, 40);
      state.data.usage[url] = (Number(state.data.usage[url]) || 0) + 1;
      saveData({ cloudDelay: sameTab ? 0 : 700 });
    }

    renderOverview();
    renderTools();
    renderAccount();

    if (sameTab) {
      window.location.href = url;
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  }

  function toggleFavorite(url) {
    if (!url) return;
    const sync = syncModule();
    if (sync) {
      const added = sync.toggleFavorite(url);
      state.data = sync.getData();
      toast(added ? 'Added to favorites.' : 'Removed from favorites.');
    } else {
      const index = state.data.favorites.indexOf(url);
      if (index > -1) {
        state.data.favorites.splice(index, 1);
        toast('Removed from favorites.');
      } else {
        state.data.favorites.push(url);
        toast('Added to favorites.');
      }
      saveData();
    }
    renderAll();
  }

  function saveName(event) {
    event.preventDefault();
    const input = els.displayName;
    const name = String(input && input.value || '').trim().replace(/\s+/g, ' ');
    if (!isValidName(name)) {
      toast('Use 2–60 characters: letters, spaces, hyphens, apostrophes or dots.', true);
      if (input) input.focus();
      return;
    }

    const button = els.saveNameBtn;
    if (button) {
      button.disabled = true;
      button.innerHTML = '<i class="fas fa-circle-notch fa-spin" aria-hidden="true"></i>Saving…';
    }

    const finish = function (cloudError) {
      state.user = Object.assign({}, state.user, { name: name });
      updateSessionUser({ name: name });
      updateLocalRecordName(name);
      state.localRecord = findLocalRecord(state.user);
      const sync = syncModule();
      if (sync) {
        try {
          sync.attachUser(state.user);
          state.cloud = sync.isCloud();
          state.uid = sync.getUid();
        } catch (e) { /* ignore */ }
      }
      renderAll();
      if (button) {
        button.disabled = false;
        button.innerHTML = '<i class="fas fa-check" aria-hidden="true"></i>Save name';
      }
      if (cloudError) toast('Name saved on this device. Cloud update failed.', true);
      else toast('Display name updated.');
    };

    if (state.cloud && state.uid && window.firebase) {
      (async function () {
        try {
          const auth = window.firebase.auth();
          if (auth.currentUser) await auth.currentUser.updateProfile({ displayName: name });
          await window.firebase.firestore().collection('users').doc(state.uid).set({ name: name }, { merge: true });
          finish(false);
        } catch (err) {
          finish(true);
        }
      })();
    } else {
      finish(false);
    }
  }

  function exportData() {
    const payload = {
      exportedAt: new Date().toISOString(),
      app: 'All-in-One AI Tools',
      account: {
        userId: state.user && state.user.userId,
        name: displayName(),
        email: state.user && state.user.email,
        provider: state.user && state.user.provider,
        mode: state.cloud ? 'cloud' : 'local'
      },
      dashboard: state.data
    };
    try {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'all-in-one-ai-tools-dashboard.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1200);
      toast('Dashboard data exported.');
    } catch (err) {
      toast('Export failed in this browser.', true);
    }
  }

  function clearActivity() {
    if (!window.confirm('Clear your recent tools and launch counts? Your favorites and preferences stay.')) return;
    const sync = syncModule();
    if (sync) {
      sync.clearActivity();
      state.data = sync.getData();
    } else {
      state.data.recent = [];
      state.data.usage = {};
      saveData({ cloudDelay: 0 });
    }
    renderAll();
    toast('Recent activity cleared.');
  }

  function resetDashboard() {
    if (!window.confirm('Reset favorites, activity and preferences for this account? This cannot be undone.')) return;
    const sync = syncModule();
    if (sync) {
      sync.resetData();
      state.data = sync.getData();
    } else {
      state.data = defaultData();
      saveData({ cloudDelay: 0 });
    }
    applyPrefs();
    renderAll();
    toast('Dashboard reset to a fresh start.');
  }

  async function refreshCloud() {
    const sync = syncModule();
    if (!sync || !sync.isCloud()) {
      toast('Cloud sync is not available for this account.', true);
      return;
    }
    setSync('connecting');
    try {
      await sync.pull();
      state.data = sync.getData();
      state.cloud = sync.isCloud();
      state.uid = sync.getUid();
      state.cloudProfile = sync.getProfile();
      applyPrefs();
      renderAll();
      toast('Synced with the cloud.');
    } catch (err) {
      setSync('offline');
      toast('Could not reach the cloud. Your data is safe on this device.', true);
    }
  }

  function logout() {
    if (window.SaitoolsSync) {
      try { window.SaitoolsSync.detachUser({ signOut: true }); } catch (e) { /* ignore */ }
    }
    clearSession();
    if (!window.SaitoolsSync && state.cloud && window.firebase && window.firebase.auth) {
      try { window.firebase.auth().signOut().catch(function () { /* ignore */ }); } catch (e) { /* ignore */ }
    }
    window.location.href = 'index.html';
  }

  function toast(message, isError) {
    if (!els.toast || !els.toastText) return;
    els.toastText.textContent = message;
    els.toast.classList.toggle('error', !!isError);
    const icon = els.toast.querySelector('i');
    if (icon) icon.className = isError ? 'fas fa-circle-exclamation' : 'fas fa-circle-check';
    els.toast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.classList.remove('show'); }, 2800);
  }

  /* ---------- Shell ---------- */
  function cacheElements() {
    els = {
      gate: $('gate'),
      app: $('app'),
      sidebar: $('sidebar'),
      userChip: $('userChip'),
      chipAvatar: $('chipAvatar'),
      chipName: $('chipName'),
      logoutBtn: $('logoutBtn'),
      topSearchWrap: $('topSearchWrap'),
      topSearch: $('topSearch'),
      topSearchClear: $('topSearchClear'),
      toolSearchWrap: $('toolSearchWrap'),
      toolSearch: $('toolSearch'),
      toolSearchClear: $('toolSearchClear'),
      filterRow: $('filterRow'),
      toolGrid: $('toolGrid'),
      toolsEmpty: $('toolsEmpty'),
      toolsEyebrow: $('toolsEyebrow'),
      toolsTitle: $('toolsTitle'),
      toolsSubtitle: $('toolsSubtitle'),
      toolsCount: $('toolsCount'),
      greetTitle: $('greetTitle'),
      greetSub: $('greetSub'),
      statFavorites: $('statFavorites'),
      statUsed: $('statUsed'),
      statLaunches: $('statLaunches'),
      statCategories: $('statCategories'),
      navToolCount: $('navToolCount'),
      navFavCount: $('navFavCount'),
      overviewRecent: $('overviewRecent'),
      overviewFavorites: $('overviewFavorites'),
      overviewRecommended: $('overviewRecommended'),
      categoryGrid: $('categoryGrid'),
      sideAvatar: $('sideAvatar'),
      sideName: $('sideName'),
      sideId: $('sideId'),
      syncBadge: $('syncBadge'),
      syncText: $('syncText'),
      accountAvatar: $('accountAvatar'),
      accountName: $('accountName'),
      accountId: $('accountId'),
      accountEmail: $('accountEmail'),
      accountProvider: $('accountProvider'),
      accountCreated: $('accountCreated'),
      accountSync: $('accountSync'),
      accountModeBadge: $('accountModeBadge'),
      displayName: $('displayName'),
      saveNameBtn: $('saveNameBtn'),
      nameForm: $('nameForm'),
      prefCompact: $('prefCompact'),
      prefNewTab: $('prefNewTab'),
      prefReduceMotion: $('prefReduceMotion'),
      dataFavCount: $('dataFavCount'),
      dataRecentCount: $('dataRecentCount'),
      dataLaunchCount: $('dataLaunchCount'),
      exportDataBtn: $('exportDataBtn'),
      refreshCloudBtn: $('refreshCloudBtn'),
      clearActivityBtn: $('clearActivityBtn'),
      resetDataBtn: $('resetDataBtn'),
      accountLogoutBtn: $('accountLogoutBtn'),
      toast: $('toast'),
      toastText: $('toastText'),
      footerYear: $('footerYear')
    };
  }

  function showGate() {
    if (els.gate) els.gate.hidden = false;
    if (els.app) els.app.hidden = true;
    if (els.sidebar) els.sidebar.hidden = true;
    if (els.userChip) els.userChip.hidden = true;
    if (els.logoutBtn) els.logoutBtn.hidden = true;
    if (els.topSearchWrap) els.topSearchWrap.hidden = true;
  }

  function showApp() {
    if (els.gate) els.gate.hidden = true;
    if (els.app) els.app.hidden = false;
    if (els.sidebar) els.sidebar.hidden = false;
    if (els.userChip) els.userChip.hidden = false;
    if (els.logoutBtn) els.logoutBtn.hidden = false;
    if (els.topSearchWrap) els.topSearchWrap.hidden = false;
  }

  /* ---------- Events ---------- */
  function bindEvents() {
    document.addEventListener('click', function (event) {
      const fav = event.target.closest('[data-fav]');
      if (fav) {
        event.preventDefault();
        event.stopPropagation();
        toggleFavorite(fav.dataset.fav);
        return;
      }

      const launch = event.target.closest('[data-launch]');
      if (launch) {
        event.preventDefault();
        launchTool(launch.dataset.launch);
        return;
      }

      const goto = event.target.closest('[data-goto]');
      if (goto) {
        event.preventDefault();
        const view = goto.dataset.goto;
        const filter = goto.dataset.filter;
        navigate(view, filter !== undefined ? filter : undefined);
        return;
      }

      const catJump = event.target.closest('[data-catjump]');
      if (catJump) {
        event.preventDefault();
        setQuery('');
        navigate('tools', catJump.dataset.catjump);
        return;
      }

      const filter = event.target.closest('[data-filter]');
      if (filter) {
        event.preventDefault();
        const key = filter.dataset.filter;
        if (key === 'favorites') navigate('favorites');
        else if (key === 'recent') navigate('recent');
        else navigate('tools', key);
        return;
      }

      const view = event.target.closest('[data-view]');
      if (view) {
        event.preventDefault();
        navigate(view.dataset.view);
      }
    });

    if (els.topSearch) {
      els.topSearch.addEventListener('input', function () { handleSearchInput(els.topSearch.value); });
    }
    if (els.toolSearch) {
      els.toolSearch.addEventListener('input', function () { handleSearchInput(els.toolSearch.value); });
    }
    if (els.topSearchClear) {
      els.topSearchClear.addEventListener('click', function () {
        setQuery('');
        handleSearchInput('');
        els.topSearch.focus();
      });
    }
    if (els.toolSearchClear) {
      els.toolSearchClear.addEventListener('click', function () {
        setQuery('');
        handleSearchInput('');
        els.toolSearch.focus();
      });
    }

    if (els.nameForm) els.nameForm.addEventListener('submit', saveName);

    function savePref(key, value) {
      const sync = syncModule();
      if (sync) {
        const patch = {};
        patch[key] = value;
        sync.setPreferences(patch);
        state.data = sync.getData();
      } else {
        state.data.prefs[key] = value;
        saveData();
      }
    }

    if (els.prefCompact) {
      els.prefCompact.addEventListener('change', function () {
        savePref('compact', els.prefCompact.checked);
        applyPrefs();
        toast(els.prefCompact.checked ? 'Compact cards on.' : 'Compact cards off.');
      });
    }
    if (els.prefNewTab) {
      els.prefNewTab.addEventListener('change', function () {
        savePref('newTab', els.prefNewTab.checked);
        toast(els.prefNewTab.checked ? 'Tools open in a new tab.' : 'Tools open in this tab.');
      });
    }
    if (els.prefReduceMotion) {
      els.prefReduceMotion.addEventListener('change', function () {
        savePref('reduceMotion', els.prefReduceMotion.checked);
        applyPrefs();
        toast(els.prefReduceMotion.checked ? 'Reduced motion on.' : 'Reduced motion off.');
      });
    }

    if (els.exportDataBtn) els.exportDataBtn.addEventListener('click', exportData);
    if (els.refreshCloudBtn) els.refreshCloudBtn.addEventListener('click', refreshCloud);
    if (els.clearActivityBtn) els.clearActivityBtn.addEventListener('click', clearActivity);
    if (els.resetDataBtn) els.resetDataBtn.addEventListener('click', resetDashboard);
    if (els.accountLogoutBtn) els.accountLogoutBtn.addEventListener('click', logout);
    if (els.logoutBtn) els.logoutBtn.addEventListener('click', logout);

    window.addEventListener('hashchange', function () {
      const view = (location.hash || '').replace('#', '');
      if (['overview', 'tools', 'favorites', 'recent', 'account'].indexOf(view) > -1 && view !== state.view) {
        navigate(view, undefined, { skipHash: true });
      }
    });

    window.addEventListener('storage', function (event) {
      if (!event.key) return;
      // Cross-tab data updates are handled by cloud-sync.js; this page only
      // needs to react when the session disappears in another tab.
      if (event.key === SESSION_KEY && !event.newValue && !readSession()) {
        window.location.href = 'index.html';
      }
    });
  }

  /* ---------- Boot ---------- */
  function boot() {
    cacheElements();
    state.catalog = normalizeCatalog(window.DASHBOARD_TOOLS_FALLBACK || []);
    state.catalog.forEach(function (tool) { state.toolMap.set(tool.link, tool); });
    if (els.footerYear) els.footerYear.textContent = new Date().getFullYear();
    bindEvents();

    const session = readSession();
    if (!session) {
      showGate();
      restoreCloudSession();
      return;
    }

    startSession(session.user, { skipCloud: false });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

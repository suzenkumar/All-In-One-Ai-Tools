/* ============================================================================
   All-in-One AI Tools — automatic cloud synchronization
   ----------------------------------------------------------------------------
   One shared data layer for the whole site. It keeps favorites, recent tools,
   usage counts and preferences in localStorage for instant/offline use and,
   for signed-in Firebase accounts, mirrors them to:

       users/{uid}.dashboard

   Features
   - Automatic Firebase restore + Firestore realtime listener (onSnapshot).
   - Debounced writes; merges changes instead of overwriting newer data.
   - Cross-tab sync through the `storage` event.
   - Works for local device accounts too (they simply stay on the device).
   - Never throws into the page: sync problems only change a status string.

   Public API (window.SaitoolsSync)
   ---------------------------------
   attachUser(user)        -> data            start tracking an account
   detachUser([opts])      -> void            stop tracking (opts.signOut)
   init()                  -> data            attach the saved session, if any
   getUser() / getUid()    -> object|null / string|null
   getProfile()            -> object|null     latest Firestore profile
   isCloud()               -> boolean
   getStatus()             -> 'device' | 'connecting' | 'saving' | 'synced' | 'offline'
   isCloudConfigured()     -> boolean
   getData()               -> object          live data (treat as read-only)
   commit([opts])          -> object          save mutated data (opts.immediate)
   recordUsage(url, name)  -> void
   toggleFavorite(url)     -> boolean         new favorite state
   isFavorite(url)         -> boolean
   setPreferences(patch)   -> void
   clearActivity()         -> void
   resetData()             -> void
   pull()                  -> Promise<data>   force a cloud refresh
   getCloudProfile()       -> Promise<{uid, profile}|null>
   subscribe(fn)           -> unsubscribe     data/user changes
   onStatus(fn)            -> unsubscribe     cloud status changes
   ============================================================================ */
(function (window, document) {
  'use strict';

  var DATA_PREFIX = 'saitools_dashboard_v1_';
  var SESSION_KEY = 'saitools_session';
  var USERS_KEY = 'saitools_users';
  var SDK_BASE = 'https://www.gstatic.com/firebasejs/10.12.2/';
  var MAX_RECENT = 40;
  var PUSH_DELAY = 700;

  var store = {
    ready: false,
    user: null,
    accountId: '',
    data: defaultData(),
    uid: null,
    cloud: false,
    profile: null,
    status: 'device',
    firebase: null,
    auth: null,
    db: null,
    authUnsub: null,
    snapshotUnsub: null,
    initPromise: null,
    connectPromise: null,
    saveTimer: null,
    retryTimer: null,
    pushing: false
  };

  var changeListeners = [];
  var statusListeners = [];

  /* ---------- Small helpers ---------- */
  function safeParse(json, fallback) {
    try {
      var parsed = JSON.parse(json);
      return parsed == null ? fallback : parsed;
    } catch (e) {
      return fallback;
    }
  }

  function readStorage(target, key) {
    try { return target.getItem(key); } catch (e) { return null; }
  }

  function writeStorage(target, key, value) {
    try { target.setItem(key, value); return true; } catch (e) { return false; }
  }

  function removeStorage(target, key) {
    try { target.removeItem(key); } catch (e) { /* ignore */ }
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
    var data = defaultData();
    if (!raw || typeof raw !== 'object') return data;

    if (Array.isArray(raw.favorites)) {
      var favSeen = {};
      raw.favorites.forEach(function (url) {
        if (typeof url !== 'string' || !url || favSeen[url]) return;
        favSeen[url] = true;
        data.favorites.push(url);
      });
    }

    if (Array.isArray(raw.recent)) {
      var recentSeen = {};
      raw.recent.forEach(function (item) {
        if (!item || typeof item !== 'object' || typeof item.url !== 'string' || !item.url) return;
        if (recentSeen[item.url]) return;
        recentSeen[item.url] = true;
        data.recent.push({
          url: item.url,
          name: typeof item.name === 'string' ? item.name.slice(0, 140) : '',
          at: Number(item.at) || 0
        });
      });
      data.recent.sort(function (a, b) { return b.at - a.at; });
      data.recent = data.recent.slice(0, MAX_RECENT);
    }

    if (raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage)) {
      Object.keys(raw.usage).forEach(function (url) {
        if (typeof url !== 'string' || !url) return;
        var count = Number(raw.usage[url]);
        if (isFinite(count) && count > 0) data.usage[url] = Math.floor(count);
      });
    }

    if (raw.prefs && typeof raw.prefs === 'object') {
      if (typeof raw.prefs.compact === 'boolean') data.prefs.compact = raw.prefs.compact;
      if (typeof raw.prefs.newTab === 'boolean') data.prefs.newTab = raw.prefs.newTab;
      if (typeof raw.prefs.reduceMotion === 'boolean') data.prefs.reduceMotion = raw.prefs.reduceMotion;
    }

    var cleared = typeof raw.clearedAt === 'string' ? Date.parse(raw.clearedAt) : Number(raw.clearedAt);
    if (isFinite(cleared) && cleared > 0) data.clearedAt = cleared;

    if (typeof raw.updatedAt === 'string') data.updatedAt = raw.updatedAt;
    return data;
  }

  function contentSignature(raw) {
    var data = normalizeData(raw);
    var usageKeys = Object.keys(data.usage).sort();
    return JSON.stringify({
      favorites: data.favorites,
      recent: data.recent.map(function (item) { return [item.url, item.name, item.at]; }),
      usage: usageKeys.map(function (key) { return [key, data.usage[key]]; }),
      prefs: [data.prefs.compact, data.prefs.newTab, data.prefs.reduceMotion],
      clearedAt: data.clearedAt
    });
  }

  function sameContent(a, b) {
    return contentSignature(a) === contentSignature(b);
  }

  function accountIdFor(user) {
    var value = String((user && (user.userId || user.email)) || 'student').trim().toLowerCase();
    return value.replace(/\s+/g, '_') || 'student';
  }

  function dataKey(accountId) {
    return DATA_PREFIX + accountId;
  }

  function sanitizeUser(user) {
    if (!user || typeof user !== 'object') return null;
    return {
      userId: user.userId || '',
      name: user.name || '',
      email: user.email || '',
      provider: user.provider || '',
      createdAt: user.createdAt || ''
    };
  }

  function profileFields(profile) {
    var out = {};
    if (!profile || typeof profile !== 'object') return out;
    if (profile.userId) out.userId = String(profile.userId);
    if (profile.name) out.name = String(profile.name);
    if (profile.email) out.email = String(profile.email);
    if (profile.provider) out.provider = String(profile.provider);
    if (profile.createdAt) out.createdAt = String(profile.createdAt);
    return out;
  }

  function readSession() {
    var stores = [sessionStorage, localStorage];
    for (var i = 0; i < stores.length; i++) {
      var raw = readStorage(stores[i], SESSION_KEY);
      if (!raw) continue;
      var session = safeParse(raw, null);
      if (!session || !session.user || !session.token || !session.expiresAt) continue;
      if (Date.now() > Number(session.expiresAt)) {
        removeStorage(stores[i], SESSION_KEY);
        continue;
      }
      return session;
    }
    return null;
  }

  function loadData(accountId) {
    return normalizeData(safeParse(readStorage(localStorage, dataKey(accountId)), null));
  }

  function saveData() {
    writeStorage(localStorage, dataKey(store.accountId), JSON.stringify(store.data));
  }

  /* ---------- Events ---------- */
  function emitChange(source) {
    var payload = { source: source, data: store.data, user: store.user, cloud: store.cloud };
    changeListeners.slice().forEach(function (listener) {
      try { listener(payload); } catch (e) { /* never break the page */ }
    });
  }

  function setStatus(next) {
    if (store.status === next) return;
    store.status = next;
    statusListeners.slice().forEach(function (listener) {
      try { listener(next, store.cloud); } catch (e) { /* ignore */ }
    });
  }

  /* ---------- Firebase ---------- */
  function isCloudConfigured() {
    var cfg = window.FIREBASE_CONFIG || {};
    return !!(cfg.apiKey && cfg.authDomain && cfg.projectId && cfg.appId);
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[data-cloud-sdk="' + src + '"]');
      if (existing) {
        if (existing.dataset.loaded === '1') { resolve(); return; }
        existing.addEventListener('load', function () { resolve(); });
        existing.addEventListener('error', function () { reject(new Error('Could not load ' + src)); });
        return;
      }
      var script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.dataset.cloudSdk = src;
      script.crossOrigin = 'anonymous';
      script.onload = function () {
        script.dataset.loaded = '1';
        resolve();
      };
      script.onerror = function () { reject(new Error('Could not load ' + src)); };
      document.head.appendChild(script);
    });
  }

  function ensureFirebase() {
    if (store.initPromise) return store.initPromise;
    if (!isCloudConfigured()) return Promise.reject(new Error('cloud-not-configured'));

    store.initPromise = (async function () {
      if (!window.firebase) await loadScript(SDK_BASE + 'firebase-app-compat.js');
      if (!window.firebase || !window.firebase.auth) {
        await loadScript(SDK_BASE + 'firebase-auth-compat.js');
      }
      if (!window.firebase || !window.firebase.firestore) {
        await loadScript(SDK_BASE + 'firebase-firestore-compat.js');
      }
      if (!window.firebase) throw new Error('firebase-unavailable');
      if (!window.firebase.apps.length) window.firebase.initializeApp(window.FIREBASE_CONFIG);
      store.firebase = window.firebase;
      store.auth = window.firebase.auth();
      store.db = window.firebase.firestore();
      return { auth: store.auth, db: store.db };
    })();

    store.initPromise.catch(function () {
      store.initPromise = null;
    });
    return store.initPromise;
  }

  function waitForAuth(auth) {
    return new Promise(function (resolve) {
      var settled = false;
      function finish(user) {
        if (settled) return;
        settled = true;
        try { unsubscribe(); } catch (e) { /* ignore */ }
        resolve(user || null);
      }
      var unsubscribe = auth.onAuthStateChanged(finish);
      setTimeout(function () { finish(auth.currentUser || null); }, 6000);
    });
  }

  async function getCloudProfile() {
    if (!isCloudConfigured()) return null;
    try {
      var cloud = await ensureFirebase();
      var fbUser = await waitForAuth(cloud.auth);
      if (!fbUser) return null;
      var snap = await cloud.db.collection('users').doc(fbUser.uid).get();
      if (!snap.exists) return null;
      return { uid: fbUser.uid, profile: snap.data() || {} };
    } catch (e) {
      return null;
    }
  }

  /* ---------- Profile / session refresh ---------- */
  function absorbProfile(profile) {
    var fields = profileFields(profile);
    if (!Object.keys(fields).length) return false;
    var changed = false;

    [localStorage, sessionStorage].forEach(function (target) {
      var raw = readStorage(target, SESSION_KEY);
      if (!raw) return;
      var session = safeParse(raw, null);
      if (!session || !session.user) return;
      var before = JSON.stringify(session.user);
      session.user = Object.assign({}, session.user, fields);
      if (JSON.stringify(session.user) !== before) {
        writeStorage(target, SESSION_KEY, JSON.stringify(session));
        changed = true;
      }
    });

    if (store.user) {
      var beforeUser = JSON.stringify(store.user);
      store.user = Object.assign({}, store.user, fields);
      if (JSON.stringify(store.user) !== beforeUser) changed = true;
    }
    if (store.profile) store.profile = Object.assign({}, store.profile, profile);
    else store.profile = profile;
    return changed;
  }

  function adoptUser(user) {
    var session = readSession();
    return sanitizeUser(user) || (session && sanitizeUser(session.user)) || store.user;
  }

  /* ---------- Remote reconciliation ---------- */
  function mergeForSync(localRaw, remoteRaw) {
    var local = normalizeData(localRaw);
    var remote = normalizeData(remoteRaw);
    var localTime = Date.parse(local.updatedAt) || 0;
    var remoteTime = Date.parse(remote.updatedAt) || 0;
    var remoteNewer = remoteTime > localTime;
    var base = remoteNewer ? remote : local;
    var other = remoteNewer ? local : remote;
    var result = defaultData();

    // Favorites and preferences follow the newest document so removals stick.
    result.favorites = base.favorites.slice();
    result.prefs = Object.assign({}, base.prefs);

    // A clear/reset marks a cut-off: older activity is intentionally gone.
    result.clearedAt = Math.max(local.clearedAt, remote.clearedAt);
    var cutoff = result.clearedAt;

    // Recent history is additive: keep the newest touch for every tool.
    var seen = {};
    base.recent.concat(other.recent).forEach(function (item) {
      if (cutoff && item.at <= cutoff) return;
      var existing = seen[item.url];
      if (!existing || item.at > existing.at) seen[item.url] = item;
    });
    result.recent = Object.keys(seen).map(function (url) { return seen[url]; })
      .sort(function (a, b) { return b.at - a.at; })
      .slice(0, MAX_RECENT);

    // Usage counts are per tool; the highest count wins. When the other side
    // predates the newest clear, its counters are ignored so the clear sticks.
    var includeOtherUsage = !cutoff || remoteTime > cutoff;
    var usageSources = includeOtherUsage ? [base.usage, other.usage] : [base.usage];
    usageSources.forEach(function (source) {
      Object.keys(source).forEach(function (url) {
        if (!url) return;
        result.usage[url] = Math.max(Number(result.usage[url]) || 0, Number(source[url]) || 0);
      });
    });

    result.updatedAt = base.updatedAt || other.updatedAt || '';
    return result;
  }

  function applyRemote(remoteRaw, source) {
    if (!store.ready) return;
    var remote = normalizeData(remoteRaw);
    var merged = mergeForSync(store.data, remote);
    var extra = !sameContent(merged, remote);

    if (extra) merged.updatedAt = new Date().toISOString();
    var changed = !sameContent(merged, store.data) || merged.updatedAt !== store.data.updatedAt;

    store.data = merged;
    if (changed) {
      saveData();
      emitChange(source || 'remote');
    }
    if (extra) queuePush(400);
    else setStatus('synced');
  }

  function applyRemoteFromTab(incomingRaw) {
    if (!store.ready) return;
    var incoming = normalizeData(incomingRaw);
    var localTime = Date.parse(store.data.updatedAt) || 0;
    var incomingTime = Date.parse(incoming.updatedAt) || 0;
    if (incomingTime < localTime) return; // this tab already has the newer data
    var merged = mergeForSync(store.data, incoming);
    merged.updatedAt = incoming.updatedAt || store.data.updatedAt;
    if (!sameContent(merged, store.data)) {
      store.data = merged;
      saveData();
      emitChange('tab');
    }
  }

  /* ---------- Cloud connection ---------- */
  function detachSnapshot() {
    if (store.snapshotUnsub) {
      try { store.snapshotUnsub(); } catch (e) { /* ignore */ }
      store.snapshotUnsub = null;
    }
  }

  function detachCloud() {
    detachSnapshot();
    if (store.saveTimer) {
      clearTimeout(store.saveTimer);
      store.saveTimer = null;
    }
    if (store.retryTimer) {
      clearTimeout(store.retryTimer);
      store.retryTimer = null;
    }
    store.pushing = false;
  }

  function teardownAll() {
    detachCloud();
    if (store.authUnsub) {
      try { store.authUnsub(); } catch (e) { /* ignore */ }
      store.authUnsub = null;
    }
  }

  async function handleAuthUser(fbUser) {
    if (!store.user) return;
    var account = store.accountId;

    if (!fbUser) {
      store.cloud = false;
      store.uid = null;
      store.profile = null;
      detachSnapshot();
      if (store.ready) setStatus('device');
      return;
    }
    if (!store.db) return;

    var ref = store.db.collection('users').doc(fbUser.uid);
    var snap;
    try {
      snap = await ref.get();
    } catch (e) {
      if (store.accountId === account) {
        setStatus('offline');
        scheduleReconnect();
      }
      return;
    }
    if (store.accountId !== account) return;

    if (!snap.exists) {
      store.cloud = false;
      store.uid = null;
      store.profile = null;
      detachSnapshot();
      setStatus('device');
      return;
    }

    var profile = snap.data() || {};
    var sessionUserId = String(store.user.userId || '').toLowerCase();
    var sessionEmail = String(store.user.email || '').toLowerCase();
    var profileUserId = String(profile.userId || '').toLowerCase();
    var profileEmail = String(profile.email || '').toLowerCase();
    var matches = (profileUserId && sessionUserId && profileUserId === sessionUserId) ||
      (profileEmail && sessionEmail && profileEmail === sessionEmail);

    if (!matches) {
      // Never let a cloud account hijack a different local device account.
      store.cloud = false;
      store.uid = null;
      store.profile = null;
      detachSnapshot();
      setStatus('device');
      return;
    }

    store.cloud = true;
    store.uid = fbUser.uid;
    store.profile = profile;

    var profileChanged = absorbProfile(profile);
    if (profileChanged) emitChange('profile');

    if (!store.snapshotUnsub) {
      setStatus('connecting');
      store.snapshotUnsub = ref.onSnapshot(function (doc) {
        if (!doc.exists) {
          store.cloud = false;
          store.uid = null;
          detachSnapshot();
          setStatus('device');
          return;
        }
        var record = doc.data() || {};
        store.profile = record;
        if (absorbProfile(record)) emitChange('profile');
        applyRemote(record.dashboard, 'remote');
      }, function () {
        if (store.accountId === account) {
          setStatus('offline');
          scheduleReconnect();
        }
      });
    }

    /* Use the document we just fetched instead of waiting for the first
       snapshot event, which can lag on slow connections and leave the badge
       stuck on "Syncing". The snapshot listener still handles live updates. */
    if (profile.dashboard) {
      applyRemote(profile.dashboard, 'remote');
    } else {
      if (contentSignature(store.data) !== contentSignature(defaultData())) queuePush(0);
      else setStatus('synced');
    }
  }

  function connectCloud() {
    if (!isCloudConfigured() || !store.ready || !store.user) {
      setStatus('device');
      return Promise.resolve();
    }
    if (store.connectPromise) return store.connectPromise;

    store.connectPromise = (async function () {
      setStatus('connecting');
      try {
        var cloud = await ensureFirebase();
        if (!store.authUnsub) {
          store.authUnsub = cloud.auth.onAuthStateChanged(function (fbUser) {
            handleAuthUser(fbUser).catch(function () { /* ignore */ });
          });
        }
        await handleAuthUser(cloud.auth.currentUser || null);
      } catch (e) {
        setStatus('offline');
        scheduleReconnect();
      }
    })().then(function () {
      store.connectPromise = null;
    }, function () {
      store.connectPromise = null;
    });

    return store.connectPromise;
  }

  function scheduleReconnect() {
    if (store.retryTimer || !store.ready) return;
    store.retryTimer = setTimeout(function () {
      store.retryTimer = null;
      if (!store.ready) return;
      if (store.auth) {
        if (store.cloud) detachSnapshot();
        handleAuthUser(store.auth.currentUser || null).catch(function () { /* ignore */ });
      } else {
        connectCloud();
      }
    }, 15000);
  }

  /* ---------- Writes ---------- */
  function queuePush(delay) {
    if (!store.cloud || !store.uid || !store.db) return;
    setStatus('saving');
    if (store.saveTimer) clearTimeout(store.saveTimer);
    store.saveTimer = setTimeout(pushNow, typeof delay === 'number' ? delay : PUSH_DELAY);
  }

  async function pushNow() {
    store.saveTimer = null;
    if (!store.cloud || !store.uid || !store.db) return;
    var uid = store.uid;
    var account = store.accountId;
    store.pushing = true;
    try {
      await store.db.collection('users').doc(uid).set({ dashboard: store.data }, { merge: true });
      store.pushing = false;
      if (store.accountId !== account) return;
      if (!store.saveTimer) setStatus('synced');
    } catch (e) {
      store.pushing = false;
      if (store.accountId !== account) return;
      setStatus('offline');
      if (store.retryTimer) clearTimeout(store.retryTimer);
      store.retryTimer = setTimeout(function () {
        store.retryTimer = null;
        if (store.cloud) queuePush(0);
      }, 12000);
    }
  }

  /* ---------- Public: account lifecycle ---------- */
  function attachUser(user) {
    var clean = sanitizeUser(user);
    if (!clean) {
      detachUser();
      return store.data;
    }

    var accountId = accountIdFor(clean);
    if (store.ready && store.accountId === accountId && store.user) {
      var changed = JSON.stringify(adoptUser(clean)) !== JSON.stringify(store.user);
      store.user = adoptUser(clean);
      if (changed) emitChange('profile');
      connectCloud();
      return store.data;
    }

    detachCloud();
    store.user = clean;
    store.accountId = accountId;
    store.data = loadData(accountId);
    store.uid = null;
    store.cloud = false;
    store.profile = null;
    store.ready = true;
    setStatus('device');
    emitChange('attach');
    connectCloud();
    return store.data;
  }

  function detachUser(options) {
    var opts = options || {};
    teardownAll();
    store.ready = false;
    store.user = null;
    store.accountId = '';
    store.data = defaultData();
    store.uid = null;
    store.cloud = false;
    store.profile = null;
    store.connectPromise = null;
    setStatus('device');
    emitChange('detach');
    if (opts.signOut && store.auth) {
      try { store.auth.signOut().catch(function () { /* ignore */ }); } catch (e) { /* ignore */ }
    }
  }

  function init() {
    if (store.ready) return store.data;
    var session = readSession();
    if (!session || !session.user) {
      setStatus('device');
      return store.data;
    }
    return attachUser(session.user);
  }

  /* ---------- Public: data mutations ---------- */
  function commit(options) {
    if (!store.ready) return store.data;
    var opts = options || {};
    var normalized = normalizeData(store.data);
    normalized.updatedAt = new Date().toISOString();
    store.data = normalized;
    saveData();
    emitChange('local');
    if (store.cloud) queuePush(opts.immediate ? 0 : PUSH_DELAY);
    else setStatus('device');
    return store.data;
  }

  function recordUsage(url, name) {
    if (!store.ready || !url) return;
    var entry = {
      url: String(url),
      name: String(name || '').slice(0, 140),
      at: Date.now()
    };
    var existing = null;
    store.data.recent.forEach(function (item) {
      if (item.url === entry.url) existing = item;
    });
    if (!entry.name && existing) entry.name = existing.name;
    store.data.recent = [entry].concat(store.data.recent.filter(function (item) {
      return item.url !== entry.url;
    })).slice(0, MAX_RECENT);
    store.data.usage[entry.url] = (Number(store.data.usage[entry.url]) || 0) + 1;
    commit();
  }

  function isFavorite(url) {
    return !!url && store.data.favorites.indexOf(url) > -1;
  }

  function toggleFavorite(url) {
    if (!store.ready || !url) return false;
    var index = store.data.favorites.indexOf(url);
    var added;
    if (index > -1) {
      store.data.favorites.splice(index, 1);
      added = false;
    } else {
      store.data.favorites.push(url);
      added = true;
    }
    commit();
    return added;
  }

  function setPreferences(patch) {
    if (!store.ready || !patch) return;
    Object.keys(patch).forEach(function (key) {
      if (key === 'compact' || key === 'newTab' || key === 'reduceMotion') {
        store.data.prefs[key] = !!patch[key];
      }
    });
    commit();
  }

  function clearActivity() {
    if (!store.ready) return;
    store.data.recent = [];
    store.data.usage = {};
    store.data.clearedAt = Date.now();
    commit({ immediate: true });
  }

  function resetData() {
    if (!store.ready) return;
    var cleared = Date.now();
    store.data = defaultData();
    store.data.clearedAt = cleared;
    commit({ immediate: true });
  }

  async function pull() {
    if (!store.cloud || !store.uid || !store.db) throw new Error('cloud-not-ready');
    setStatus('connecting');
    var snap = await store.db.collection('users').doc(store.uid).get();
    if (snap.exists) {
      var record = snap.data() || {};
      store.profile = record;
      if (absorbProfile(record)) emitChange('profile');
      applyRemote(record.dashboard, 'remote');
    } else {
      queuePush(0);
    }
    if (store.status === 'connecting') setStatus('synced');
    return store.data;
  }

  /* ---------- Public: getters + subscriptions ---------- */
  function subscribe(listener) {
    if (typeof listener !== 'function') return function () {};
    changeListeners.push(listener);
    return function () {
      changeListeners = changeListeners.filter(function (fn) { return fn !== listener; });
    };
  }

  function onStatus(listener) {
    if (typeof listener !== 'function') return function () {};
    statusListeners.push(listener);
    try { listener(store.status, store.cloud); } catch (e) { /* ignore */ }
    return function () {
      statusListeners = statusListeners.filter(function (fn) { return fn !== listener; });
    };
  }

  function getUser() {
    return store.user ? Object.assign({}, store.user) : null;
  }

  function getData() {
    return store.data;
  }

  /* ---------- Cross-tab + network ---------- */
  window.addEventListener('storage', function (event) {
    if (!event.key) return;

    if (store.ready && event.key === dataKey(store.accountId) && event.newValue) {
      var incoming = safeParse(event.newValue, null);
      if (incoming) applyRemoteFromTab(incoming);
      return;
    }

    if (event.key === SESSION_KEY) {
      if (!event.newValue) {
        if (store.ready) detachUser();
        return;
      }
      var session = safeParse(event.newValue, null);
      if (session && session.user) {
        if (!store.ready || accountIdFor(session.user) !== store.accountId) {
          attachUser(session.user);
        } else {
          store.user = adoptUser(session.user);
          emitChange('profile');
        }
      }
    }
  });

  window.addEventListener('online', function () {
    if (!store.ready) return;
    if (store.cloud) {
      queuePush(0);
    } else if (store.auth) {
      handleAuthUser(store.auth.currentUser || null).catch(function () { /* ignore */ });
    } else {
      connectCloud();
    }
  });

  window.addEventListener('offline', function () {
    if (store.cloud) setStatus('offline');
  });

  /* ---------- Boot ---------- */
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      if (!store.ready) init();
    });
  } else {
    setTimeout(function () {
      if (!store.ready) init();
    }, 0);
  }

  window.SaitoolsSync = {
    init: init,
    attachUser: attachUser,
    detachUser: detachUser,
    getUser: getUser,
    getProfile: function () { return store.profile ? Object.assign({}, store.profile) : null; },
    getUid: function () { return store.uid; },
    isCloud: function () { return !!store.cloud; },
    getStatus: function () { return store.status; },
    isCloudConfigured: isCloudConfigured,
    getData: getData,
    commit: commit,
    recordUsage: recordUsage,
    toggleFavorite: toggleFavorite,
    isFavorite: isFavorite,
    setPreferences: setPreferences,
    clearActivity: clearActivity,
    resetData: resetData,
    pull: pull,
    getCloudProfile: getCloudProfile,
    subscribe: subscribe,
    onStatus: onStatus
  };
})(window, document);

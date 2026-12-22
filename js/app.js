/* Discord Lite - client. Plain ES5 (no Promise, fetch, arrow functions, let/const) for old Android WebViews. */
(function () {
  'use strict';

  var CFG = window.DL_CONFIG || {};
  var MD = window.DLMarkdown;
  var esc = MD.esc;
  var app = document.getElementById('app');

  // Show script errors on screen: invaluable on a phone with no dev tools.
  window.onerror = function (msg, src, line) {
    var d = document.createElement('div');
    d.className = 'toast';
    d.appendChild(document.createTextNode('JS error: ' + msg + ' (' + String(src || '').split('/').pop() + ':' + line + ')'));
    document.body.appendChild(d);
  };

  /* ------------------------------------------------------------------ storage */

  var mem = {};
  function sget(k) {
    var v = null;
    try { v = window.localStorage.getItem(k); if (v === null) v = window.sessionStorage.getItem(k); } catch (e) {}
    return v !== null ? v : (mem[k] || null);
  }
  function sset(k, v, session) {
    mem[k] = v;
    try { (session ? window.sessionStorage : window.localStorage).setItem(k, v); } catch (e) {}
  }
  function sdel(k) {
    delete mem[k];
    try { window.localStorage.removeItem(k); } catch (e) {}
    try { window.sessionStorage.removeItem(k); } catch (e) {}
  }
  function jget(k, def) {
    var v = sget(k);
    if (!v) return def;
    try { return JSON.parse(v); } catch (e) { return def; }
  }

  var S = jget('dl_settings', {});
  (function () {
    var d = { theme: 'dark', fontSize: 15, limit: 40, poll: 5, images: 'on', emoji: 'native', enterSends: !('ontouchstart' in window), apiBase: '', imgBase: '' };
    for (var k in d) { if (!(k in S)) S[k] = d[k]; }
  })();
  function saveSettings() { sset('dl_settings', JSON.stringify(S)); }
  function applyTheme() {
    document.body.className = 't-' + S.theme;
    document.body.style.fontSize = S.fontSize + 'px';
  }

  var auth = jget('dl_auth', null);   // { token, isBot }
  var me = null;
  var seen = jget('dl_seen', {});     // channelId -> last message id the user has viewed
  var cache = { guilds: null, dms: null, channels: {}, roles: {}, emojis: {} };
  var chat = null;
  var gen = 0;
  var retryFn = null;
  var pingState = { list: [], loaded: false };
  var chInfo = {};          // channel id -> {name, type, guild_id} for channels we only know from pings
  var pingTimer = null;
  var recent = jget('dl_recent', []);
  var gifFavs = { loaded: false, list: [], error: null };
  var searchState = null;
  var pendingLoginMsg = '';

  /* ------------------------------------------------------------------ helpers */

  function $(id) { return document.getElementById(id); }
  function hasClass(el, c) { return (' ' + el.className + ' ').indexOf(' ' + c + ' ') > -1; }
  function addClass(el, c) { if (!hasClass(el, c)) el.className += (el.className ? ' ' : '') + c; }
  function removeClass(el, c) { el.className = (' ' + el.className + ' ').replace(' ' + c + ' ', ' ').replace(/^\s+|\s+$/g, ''); }

  function cmpId(a, b) {
    a = String(a || ''); b = String(b || '');
    if (a.length !== b.length) return a.length < b.length ? -1 : 1;
    return a < b ? -1 : (a > b ? 1 : 0);
  }
  function sortById(arr) { return arr.slice().sort(function (a, b) { return cmpId(a.id, b.id); }); }

  function parseTs(s) {
    var m = /^(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)(?:\.\d+)?(?:Z|([+-])(\d+):(\d+))?$/.exec(s || '');
    if (!m) return 0;
    var t = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    if (m[7]) t -= (m[7] === '+' ? 1 : -1) * ((+m[8]) * 60 + (+m[9])) * 60000;
    return t;
  }
  function clock(d) {
    var h = d.getHours(), ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12; if (h === 0) h = 12;
    var mi = d.getMinutes();
    return h + ':' + (mi < 10 ? '0' : '') + mi + ' ' + ap;
  }
  function fmtStamp(t) {
    var d = new Date(t), n = new Date(), ds = d.toDateString();
    if (ds === n.toDateString()) return 'Today at ' + clock(d);
    if (ds === new Date(n.getTime() - 86400000).toDateString()) return 'Yesterday at ' + clock(d);
    return (d.getMonth() + 1) + '/' + d.getDate() + '/' + d.getFullYear() + ' ' + clock(d);
  }

  function userName(u) { return (u && (u.global_name || u.username)) || 'Unknown'; }

  function defaultAvatarIndex(u) {
    if (u.discriminator && u.discriminator !== '0') return parseInt(u.discriminator, 10) % 5;
    // (id >> 22) % 6 using string long-division, since snowflakes exceed 2^53
    var s = String(u.id), rem = 0, q = '', i;
    for (i = 0; i < s.length; i++) {
      var cur = rem * 10 + (s.charCodeAt(i) - 48);
      q += Math.floor(cur / 4194304);
      rem = cur % 4194304;
    }
    var m = 0;
    for (i = 0; i < q.length; i++) m = (m * 10 + (q.charCodeAt(i) - 48)) % 6;
    return m;
  }

  var CDN_RE = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net|images-ext-[12]\.discordapp\.net)\//;
  function proxied(url) {
    var b = S.imgBase || CFG.imgBase || '';
    if (b === 'none') b = '';
    return (b && CDN_RE.test(url)) ? b + encodeURIComponent(url) : url;
  }
  function avatarUrl(u, size) {
    var url = u.avatar
      ? 'https://cdn.discordapp.com/avatars/' + u.id + '/' + u.avatar + '.png?size=' + (size || 64)
      : 'https://cdn.discordapp.com/embed/avatars/' + defaultAvatarIndex(u) + '.png';
    return proxied(url);
  }
  function guildIcon(g) { return proxied('https://cdn.discordapp.com/icons/' + g.id + '/' + g.icon + '.png?size=64'); }
  function acronym(name) {
    return String(name || '?').split(/\s+/).map(function (w) { return w.charAt(0); }).join('').slice(0, 4);
  }

  function maxImg() { return Math.max(120, Math.min(320, (window.innerWidth || 320) - 90)); }
  function fit(w, h, max) {
    if (!w || !h) return null;
    var r = Math.min(1, max / w, max / h);
    return { w: Math.round(w * r), h: Math.round(h * r) };
  }
  function isGifUrl(u) { return /\.(gif|apng)(\?|#|$)/i.test(u || ''); }
  var FAKE_URL_RE = /^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:emojis|stickers)\//;

  // Only Discord's own media proxy understands width/height. Animated formats must NOT be forced to a still format.
  function sizedUrl(url, d, type) {
    if (!d || !url || !CDN_RE.test(url)) return url;
    var animated = type === 'image/gif' || type === 'image/apng' || type === 'image/webp' || isGifUrl(url);
    var fmt = animated ? '' : (type === 'image/png' ? '&format=png' : '&format=jpeg');
    return url + (url.indexOf('?') > -1 ? '&' : '?') + 'width=' + d.w + '&height=' + d.h + fmt;
  }

  function emojiBase() {
    return S.emoji === 'image' ? (CFG.emojiBase || 'https://cdn.jsdelivr.net/gh/twitter/twemoji@14.0.2/assets/72x72/') : '';
  }
  // A unicode emoji as text, or as an image when the device font can't be trusted.
  function glyph(ch) { return S.emoji === 'image' ? MD.emojiImg(ch, emojiBase()) : esc(ch); }

  function toast(text) {
    var d = document.createElement('div');
    d.className = 'toast';
    d.appendChild(document.createTextNode(text));
    document.body.appendChild(d);
    setTimeout(function () { if (d.parentNode) d.parentNode.removeChild(d); }, 3800);
  }
  function errText(err) {
    if (!err) return 'Something went wrong';
    if (err.status === 0) return 'Network problem. Check your connection.';
    if (err.status === 401) return 'Your token was rejected.';
    if (err.status === 403) return "You don't have permission to do that.";
    if (err.status === 404) return 'Not found.';
    return err.message || ('Error ' + err.status);
  }

  /* ------------------------------------------------------------------ api */

  function apiBase() { return String(S.apiBase || CFG.apiBase || 'https://discord.com/api/v9').replace(/\/+$/, ''); }

  function api(method, path, body, cb, tries) {
    tries = tries || 0;
    var xhr = new XMLHttpRequest();
    var done = false;
    xhr.open(method, apiBase() + path, true);
    if (auth) xhr.setRequestHeader('Authorization', (auth.isBot ? 'Bot ' : '') + auth.token);
    var payload = null;
    if (body && typeof FormData !== 'undefined' && body instanceof FormData) {
      payload = body;
    } else if (body != null) {
      xhr.setRequestHeader('Content-Type', 'application/json');
      payload = JSON.stringify(body);
    }
    try { xhr.timeout = 25000; } catch (e) {}

    function finish(err, data) {
      if (done) return;
      done = true;
      if (err && err.status === 401 && me) { logout('Your session expired. Please log in again.'); return; }
      if (cb) cb(err, data);
    }
    xhr.ontimeout = function () { finish({ status: 0, message: 'Timed out' }); };
    xhr.onerror = function () { finish({ status: 0, message: 'Network error' }); };
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4 || done) return;
      var data = null;
      if (xhr.responseText) { try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; } }
      var st = xhr.status;
      if (st >= 200 && st < 300) return finish(null, data);
      if (st === 429 && tries < 3 && path.indexOf('/auth/') !== 0) {
        done = true;
        var wait = (data && data.retry_after) ? data.retry_after : 1;
        setTimeout(function () { api(method, path, body, cb, tries + 1); }, Math.ceil(wait * 1000) + 100);
        return;
      }
      if (st === 0) return; // onerror / ontimeout will report it
      finish({ status: st, message: data && data.message, code: data && data.code, data: data });
    };
    xhr.send(payload);
  }

  /* ------------------------------------------------------------------ routing */

  function route() {
    var parts = String(location.hash || '').replace(/^#\/?/, '').split('/');
    stopChat();
    closeSheet();
    clearTimeout(pingTimer);
    closeLightbox();
    ++gen;   // any response still in flight for the screen we are leaving must not repaint over the new one
    if (!auth) {
      if (parts[0] !== 'login') { location.hash = '#/login'; return; }
      return viewLogin();
    }
    if (!me) {
      setBoot('Signing in\u2026');
      api('GET', '/users/@me', null, function (err, data) {
        if (err) {
          if (err.status === 401) return logout('Your token was rejected. Please log in again.');
          return showError(err, route);
        }
        me = data;
        route();
      });
      return;
    }
    var okId = /^\d+$/;
    switch (parts[0]) {
      case 'settings': return viewSettings();
      case 'pings': return viewPings();
      case 'search': return viewSearch(parts[1], parts[2]);
      case 'c':
        if ((parts[1] === '@me' || okId.test(parts[1] || '')) && okId.test(parts[2] || '')) return viewChat(parts[1], parts[2], okId.test(parts[3] || '') ? parts[3] : null);
        break;
      case 'g':
        if (parts[1] === '@me' || okId.test(parts[1] || '')) return viewHome(parts[1]);
        break;
      case 'login':
        location.hash = '#/';
        return;
    }
    var last = sget('dl_lastguild');
    viewHome(last && (last === '@me' || okId.test(last)) ? last : '@me');
  }

  function setBoot(text) { app.innerHTML = '<div class="boot">' + esc(text) + '</div>'; }

  function showError(err, fn) {
    retryFn = fn;
    app.innerHTML = '<div class="login"><div class="err">' + esc(errText(err)) + '</div>' +
      '<button class="btn block" data-act="retry">Try again</button>' +
      '<p style="text-align:center"><a href="#/settings">Settings</a></p></div>';
  }

  /* ------------------------------------------------------------------ login */

  var loginMode = 'pw';   // 'pw' = email + password, 'token'
  var mfaTicket = null;

  function viewLogin() {
    var msg = pendingLoginMsg; pendingLoginMsg = '';
    mfaTicket = null;
    app.innerHTML =
      '<div class="login"><h1>Discord Lite</h1><p class="sub">A lightweight client for older devices</p><div class="box">' +
      '<div class="tabs"><a class="tab" id="tab_pw" data-act="loginmode" data-mode="pw">Email</a><a class="tab" id="tab_token" data-act="loginmode" data-mode="token">Token</a></div>' +
      '<div id="loginmsg" class="err' + (msg ? '' : ' hide') + '">' + esc(msg) + '</div>' +

      '<form id="pwform"><label class="lbl" for="email">Email or phone</label>' +
      '<input class="field" id="email" type="text" autocomplete="username" autocapitalize="off" autocorrect="off">' +
      '<label class="lbl" for="pw">Password</label>' +
      '<input class="field" id="pw" type="password" autocomplete="current-password">' +
      '<div id="mfarow" class="hide"><label class="lbl" for="mfa">Authenticator code</label>' +
      '<input class="field" id="mfa" type="text" inputmode="numeric" autocomplete="off" maxlength="8" placeholder="6-digit code"></div>' +
      '<label class="chk"><input type="checkbox" id="remember_pw" checked> Stay signed in on this device</label>' +
      '<button class="btn block" type="submit" id="pwbtn">Log in</button>' +
      '<p class="help" style="margin:12px 0 0">Your password goes straight to Discord and is never saved here, only the session token it returns. ' +
      'Discord often asks for a captcha or an email check on logins like this, and this page can\u2019t show those. If that happens, use the Token tab.</p></form>' +

      '<form id="tokform"><label class="lbl" for="tok">Token</label>' +
      '<input class="field" id="tok" type="password" autocomplete="off" autocapitalize="off" autocorrect="off" placeholder="Paste your token">' +
      '<label class="chk"><input type="checkbox" id="isbot"> This is a bot token</label>' +
      '<label class="chk"><input type="checkbox" id="remember_tok" checked> Stay signed in on this device</label>' +
      '<button class="btn block" type="submit" id="tokbtn">Log in</button></form></div>' +
      '<p class="help" style="margin-top:14px">Your login is sent only to Discord. The session token is stored on this device.</p></div>';
    setLoginMode(loginMode);
    $('pwform').onsubmit = function () { doPasswordLogin(); return false; };
    $('tokform').onsubmit = function () { doTokenLogin(); return false; };
  }

  function setLoginMode(mode) {
    loginMode = mode;
    if (!$('pwform')) return;
    var pw = mode === 'pw';
    if (pw) { removeClass($('pwform'), 'hide'); addClass($('tokform'), 'hide'); } else { addClass($('pwform'), 'hide'); removeClass($('tokform'), 'hide'); }
    $('tab_pw').className = 'tab' + (pw ? ' sel' : '');
    $('tab_token').className = 'tab' + (pw ? '' : ' sel');
  }

  function setLoginMsg(text) {
    var b = $('loginmsg'); if (!b) return;
    b.innerHTML = esc(text || '');
    if (text) removeClass(b, 'hide'); else addClass(b, 'hide');
  }

  function trim(v) { return String(v || '').replace(/^\s+|\s+$/g, ''); }

  // Verifies a token with /users/@me and, if it works, signs in.
  function finishLogin(token, isBot, remember, onFail) {
    auth = { token: token, isBot: isBot };
    api('GET', '/users/@me', null, function (err, data) {
      if (err) {
        auth = null;
        return onFail(err.status === 401 ? 'That token was rejected.' : errText(err));
      }
      me = data;
      sset('dl_auth', JSON.stringify(auth), !remember);
      location.hash = '#/';
    });
  }

  function doTokenLogin() {
    var token = trim($('tok').value).replace(/^["']|["']$/g, '');
    if (!token) return;
    var btn = $('tokbtn');
    btn.disabled = true; btn.innerHTML = 'Logging in\u2026';
    finishLogin(token, $('isbot').checked, $('remember_tok').checked, function (msg) {
      pendingLoginMsg = msg; loginMode = 'token'; viewLogin();
    });
  }

  // Collects the human-readable messages out of Discord's nested "Invalid Form Body" errors.
  function formErrors(node, out) {
    out = out || [];
    if (!node || typeof node !== 'object') return out;
    if (node._errors) node._errors.forEach(function (e) { if (e && e.message) out.push(e.message); });
    for (var k in node) { if (k !== '_errors') formErrors(node[k], out); }
    return out;
  }

  function loginFailure(err) {
    var d = err && err.data;
    if (d && d.captcha_key) return 'Discord wants a captcha for this login, which this page can\u2019t show. Use the Token tab instead.';
    if (err && err.status === 0) return 'Couldn\u2019t reach Discord\u2019s login service from the browser (it may block this site). Use the Token tab instead.';
    if (err && err.status === 429) return 'Too many login attempts. Wait a few minutes and try again, or use the Token tab.';
    var msgs = d && d.errors ? formErrors(d.errors) : [];
    if (msgs.length) return msgs.join(' ');
    if (d && d.message && d.message !== 'Invalid Form Body') return d.message;
    return 'Login failed' + (err && err.status ? ' (error ' + err.status + ')' : '') + '. Try the Token tab instead.';
  }

  function doPasswordLogin() {
    var login = trim($('email').value), pass = $('pw').value, code = trim($('mfa').value);
    if (!login || !pass) return setLoginMsg('Enter your email and password.');
    if (mfaTicket && !code) return setLoginMsg('Enter the code from your authenticator app.');
    var btn = $('pwbtn'), remember = $('remember_pw').checked;
    btn.disabled = true; btn.innerHTML = 'Logging in\u2026';
    setLoginMsg('');

    function fail(text) {
      btn.disabled = false; btn.innerHTML = 'Log in';
      setLoginMsg(text);
    }
    function handle(err, data) {
      data = data || (err && err.data) || null;
      if (data && data.token) {
        $('pw').value = '';
        return finishLogin(data.token, false, remember, function (msg) { fail(msg); });
      }
      if (data && data.mfa && data.ticket) {
        if (!data.totp) return fail('This account\u2019s second factor (SMS, security key or backup code) isn\u2019t supported here. Use the Token tab.');
        mfaTicket = data.ticket;
        removeClass($('mfarow'), 'hide');
        btn.disabled = false; btn.innerHTML = 'Verify';
        $('mfa').focus();
        return setLoginMsg('Enter the 6-digit code from your authenticator app.');
      }
      fail(loginFailure(err));
    }

    if (mfaTicket) {
      api('POST', '/auth/mfa/totp', { code: code, ticket: mfaTicket, login_source: null, gift_code_sku_id: null }, handle);
    } else {
      api('POST', '/auth/login', { login: login, password: pass, undelete: false, login_source: null, gift_code_sku_id: null }, handle);
    }
  }

  function logout(msg) {
    stopChat();
    auth = null; me = null;
    cache = { guilds: null, dms: null, channels: {}, roles: {}, emojis: {} };
    sdel('dl_auth');
    pendingLoginMsg = msg || '';
    pingState = { list: [], loaded: false }; chInfo = {}; searchState = null; gifFavs = { loaded: false, list: [], error: null };
    if (location.hash === '#/login') route(); else location.hash = '#/login';
  }

  /* ------------------------------------------------------------------ home: server rail + channel list */

  function isUnread(c) {
    var s = seen[c.id];
    return !!(s && c.last_message_id && cmpId(c.last_message_id, s) > 0);
  }
  function dmName(c) {
    if (c.name) return c.name;
    return (c.recipients || []).map(userName).join(', ') || 'Direct message';
  }
  function sortByPos(a, b) { return ((a.position || 0) - (b.position || 0)) || cmpId(a.id, b.id); }

  /* ---- pings (mentions) ---- */

  var PING_WINDOW = 86400000; // 24 hours

  function pingsAvailable() { return !!(auth && !auth.isBot); }

  // A ping is "unread" if it is recent and the user hasn't opened that channel since it arrived.
  function pingUnread(m) {
    if (parseTs(m.timestamp) < new Date().getTime() - PING_WINDOW) return false;
    var s = seen[m.channel_id];
    return !(s && cmpId(m.id, s) <= 0);
  }

  function channelMeta(cid) {
    if (chInfo[cid]) return chInfo[cid];
    var g, i, list;
    for (g in cache.channels) {
      list = cache.channels[g];
      for (i = 0; i < list.length; i++) if (list[i].id === cid) return { id: cid, name: list[i].name, type: list[i].type, guild_id: g };
    }
    list = cache.dms || [];
    for (i = 0; i < list.length; i++) if (list[i].id === cid) return { id: cid, name: dmName(list[i]), type: list[i].type, guild_id: null, dm: true };
    return null;
  }

  // The "server" a ping belongs to: a guild id, '@me' for DMs, or null while still unknown.
  function pingGuild(m) {
    var meta = channelMeta(m.channel_id);
    if (!meta) return m.guild_id || null;
    if (meta.dm || meta.type === 1 || meta.type === 3) return '@me';
    return meta.guild_id || m.guild_id || null;
  }

  function pingCounts() {
    var r = { total: 0, byChannel: {}, byGuild: {} };
    if (!pingsAvailable()) return r;
    pingState.list.forEach(function (m) {
      if (!pingUnread(m)) return;
      r.total++;
      r.byChannel[m.channel_id] = (r.byChannel[m.channel_id] || 0) + 1;
      var g = pingGuild(m);
      if (g) r.byGuild[g] = (r.byGuild[g] || 0) + 1;
    });
    return r;
  }

  function resolvePingChannels(cb) {
    var todo = [], mark = {};
    pingState.list.forEach(function (m) {
      if (!channelMeta(m.channel_id) && !mark[m.channel_id]) { mark[m.channel_id] = 1; todo.push(m.channel_id); }
    });
    todo = todo.slice(0, 8);
    if (!todo.length) { if (cb) cb(); return; }
    var left = todo.length;
    todo.forEach(function (cid) {
      api('GET', '/channels/' + cid, null, function (err, d) {
        chInfo[cid] = (!err && d)
          ? { id: d.id, name: d.name || (d.recipients ? (d.recipients || []).map(userName).join(', ') : ''), type: d.type, guild_id: d.guild_id || null, dm: d.type === 1 || d.type === 3 }
          : { id: cid, name: 'unknown channel', type: 0, guild_id: null, unknown: true };
        if (--left === 0 && cb) cb();
      });
    });
  }

  function fetchPings(cb) {
    if (!pingsAvailable()) { if (cb) cb(); return; }
    api('GET', '/users/@me/mentions?limit=25&roles=false&everyone=false', null, function (err, data) {
      if (!err && data) { pingState.list = data; pingState.loaded = true; }
      resolvePingChannels(cb);
    });
  }

  function ensureDms(cb) {
    if (cache.dms) return cb();
    api('GET', '/users/@me/channels', null, function (err, data) {
      if (!err) cache.dms = (data || []).sort(function (a, b) { return cmpId(b.last_message_id, a.last_message_id); });
      cb();
    });
  }

  function startPingLoop(token, rerender) {
    clearTimeout(pingTimer);
    pingTimer = setTimeout(function () {
      if (gen !== token) return;
      if (document.hidden) return startPingLoop(token, rerender);
      fetchPings(function () {
        if (gen !== token) return;
        rerender();
        startPingLoop(token, rerender);
      });
    }, 45000);
  }

  function badge(n) { return n ? '<span class="badge">' + (n > 99 ? '99+' : n) + '</span>' : ''; }

  function railItem(cls, href, inner, n, title) {
    return '<div class="rw"><a class="rail-item ' + cls + '" href="' + href + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + inner + '</a>' +
      (n ? '<span class="rbadge">' + (n > 99 ? '99+' : n) + '</span>' : '') + '</div>';
  }

  function viewHome(gid) {
    sset('dl_lastguild', gid);
    var token = ++gen;
    if (!cache.guilds) {
      setBoot('Loading servers\u2026');
      api('GET', '/users/@me/guilds', null, function (err, data) {
        if (gen !== token) return;
        if (err) return showError(err, route);
        cache.guilds = data || [];
        viewHome(gid);
      });
      return;
    }
    function redraw() { if (gen === token) renderHome(gid); }
    renderHome(gid);
    if (gid === '@me') {
      api('GET', '/users/@me/channels', null, function (err, data) {
        if (gen !== token || err) return;
        cache.dms = (data || []).sort(function (a, b) { return cmpId(b.last_message_id, a.last_message_id); });
        renderHome(gid);
        fetchPings(redraw);
      });
    } else {
      api('GET', '/guilds/' + gid + '/channels', null, function (err, data) {
        if (gen !== token) return;
        if (err) { cache.channels[gid] = cache.channels[gid] || []; if (!cache.channels[gid].length) toast(errText(err)); renderHome(gid); return; }
        cache.channels[gid] = data || [];
        renderHome(gid);
        ensureDms(function () { fetchPings(redraw); });
      });
    }
    startPingLoop(token, redraw);
  }

  function renderHome(gid) {
    var y = window.pageYOffset || 0;
    var pc = pingCounts();
    var dmUnread = (cache.dms || []).filter(isUnread).length;
    var h = '<div class="home"><div class="rail">';
    h += railItem('dm' + (gid === '@me' ? ' sel' : ''), '#/g/@me', 'DMs', dmUnread, 'Direct messages');
    if (pingsAvailable()) h += railItem('pingbtn', '#/pings', '@', pc.total, 'Pings');
    h += '<div class="sep"></div>';
    var guild = null;
    cache.guilds.forEach(function (g) {
      if (g.id === gid) guild = g;
      h += railItem(g.id === gid ? 'sel' : '', '#/g/' + g.id,
        g.icon ? '<img src="' + esc(guildIcon(g)) + '" alt="" width="48" height="48">' : esc(acronym(g.name)), pc.byGuild[g.id] || 0, g.name);
    });
    h += '<div class="sep"></div>' + railItem('gear', '#/settings', '&#9881;', 0, 'Settings') + '</div><div class="panel">';
    h += '<div class="panel-head">' + (gid === '@me' ? 'Direct Messages' : '<a class="panel-search" href="#/search/' + gid + '/_">&#128269;</a>' + esc(guild ? guild.name : 'Server')) + '</div>';
    h += gid === '@me' ? dmListHtml(pc) : channelListHtml(gid, pc);
    h += '</div><div class="clear"></div></div>';
    app.innerHTML = h;
    // Fill the screen so the panel colour reaches the bottom (vh units don't exist on Android < 4.4).
    if (app.firstChild && app.firstChild.style) app.firstChild.style.minHeight = (window.innerHeight || 600) + 'px';
    window.scrollTo(0, y);
  }

  function dmListHtml(pc) {
    if (!cache.dms) return '<div class="empty">Loading\u2026</div>';
    if (!cache.dms.length) return '<div class="empty">No direct messages' + (auth && auth.isBot ? ' (bots cannot see DMs).' : '.') + '</div>';
    return cache.dms.map(function (c) {
      var first = (c.recipients && c.recipients[0]) || null;
      var pic = (c.type === 1 && first)
        ? '<img src="' + esc(avatarUrl(first, 64)) + '" alt="">'
        : '<span class="rail-item ph" style="display:inline-block;width:32px;height:32px;line-height:32px;border-radius:16px;margin:0 10px 0 0;font-size:12px;background:#5865f2;color:#fff;text-align:center;vertical-align:middle">' + esc(acronym(dmName(c)).charAt(0)) + '</span>';
      return '<a class="ch dmrow' + (isUnread(c) ? ' unread' : '') + '" href="#/c/@me/' + c.id + '">' + badge(pc.byChannel[c.id]) + pic + esc(dmName(c)) + '</a>';
    }).join('');
  }

  function channelListHtml(gid, pc) {
    var chs = cache.channels[gid];
    if (!chs) return '<div class="empty">Loading channels\u2026</div>';
    var texts = chs.filter(function (c) { return c.type === 0 || c.type === 5; }).sort(sortByPos);
    var cats = chs.filter(function (c) { return c.type === 4; }).sort(sortByPos);
    function row(c) {
      return '<a class="ch' + (isUnread(c) ? ' unread' : '') + '" href="#/c/' + gid + '/' + c.id + '">' + badge(pc.byChannel[c.id]) + '<span class="hash">#</span>' + esc(c.name) + '</a>';
    }
    var h = '';
    texts.filter(function (c) { return !c.parent_id; }).forEach(function (c) { h += row(c); });
    cats.forEach(function (cat) {
      var kids = texts.filter(function (c) { return c.parent_id === cat.id; });
      if (!kids.length) return;
      h += '<div class="cat">' + esc(cat.name) + '</div>';
      kids.forEach(function (c) { h += row(c); });
    });
    return h || '<div class="empty">No text channels.</div>';
  }

  /* ---- pings page ---- */

  function guildName(gid) {
    if (gid === '@me') return 'Direct message';
    var g = null;
    (cache.guilds || []).forEach(function (x) { if (x.id === gid) g = x; });
    return g ? g.name : '';
  }

  function plainText(m) {
    var users = {};
    (m.mentions || []).forEach(function (u) { users[u.id] = userName(u); });
    return String(m.content || '')
      .replace(/<@!?(\d+)>/g, function (x, id) { return '@' + (users[id] || 'user'); })
      .replace(/<a?:(\w+):\d+>/g, ':$1:').replace(/<#\d+>/g, '#channel').replace(/<@&\d+>/g, '@role')
      .replace(/(\*\*|__|~~|\|\||`+)/g, '')
      .replace(/\s+/g, ' ');
  }

  function viewPings() {
    var token = ++gen;
    function draw() { if (gen === token) renderPings(); }
    renderPings();
    if (!cache.guilds) {
      api('GET', '/users/@me/guilds', null, function (err, data) { if (!err) cache.guilds = data || []; draw(); });
    }
    if (pingsAvailable()) { fetchPings(draw); startPingLoop(token, draw); }
  }

  function renderPings() {
    var last = sget('dl_lastguild') || '@me';
    var h = '<div class="set-wrap"><div class="set-head"><a href="#/g/' + esc(last) + '">&#8249;</a> Pings</div>';
    if (!pingsAvailable()) {
      h += '<div class="empty">Pings need a user account. Bot tokens can\u2019t list mentions.</div>';
    } else if (!pingState.loaded) {
      h += '<div class="empty">Loading\u2026</div>';
    } else if (!pingState.list.length) {
      h += '<div class="empty">No recent mentions.</div>';
    } else {
      h += '<p class="help">Highlighted: mentions from the last 24 hours in channels you haven\u2019t opened since. Tap one to jump to the message.</p>';
      pingState.list.forEach(function (m) {
        var g = pingGuild(m), meta = channelMeta(m.channel_id), unread = pingUnread(m);
        var where = meta ? ((meta.dm || meta.type === 1 || meta.type === 3) ? '@' + meta.name : '#' + meta.name) : 'a channel';
        var sub = g ? guildName(g) : '';
        var inner = '<img class="av" src="' + esc(avatarUrl(m.author || {}, 64)) + '" alt="" width="36" height="36">' +
          '<div class="pi-top"><b>' + esc(userName(m.author)) + '</b> in <b>' + esc(where) + '</b>' + (sub && g !== '@me' ? ' \u00B7 ' + esc(sub) : '') +
          ' <span class="time">' + fmtStamp(parseTs(m.timestamp)) + '</span></div>' +
          '<div class="pi-body">' + esc(plainText(m) || '(attachment)').slice(0, 200) + '</div>';
        h += g
          ? '<a class="ping-item' + (unread ? ' unread' : '') + '" href="#/c/' + g + '/' + m.channel_id + '/' + m.id + '">' + inner + '</a>'
          : '<div class="ping-item">' + inner + '</div>';
      });
    }
    app.innerHTML = h + '</div>';
  }

  /* ------------------------------------------------------------------ chat */

  function findChannel(gid, cid) {
    var list = gid === '@me' ? (cache.dms || []) : (cache.channels[gid] || []);
    for (var i = 0; i < list.length; i++) if (list[i].id === cid) return list[i];
    return null;
  }
  function channelTitle(c) { return (c.type === 1 || c.type === 3) ? '@' + dmName(c) : '#' + (c.name || 'channel'); }

  function stopChat() {
    if (chat) { clearTimeout(chat.timer); chat = null; }
  }

  function viewChat(gid, cid, jump) {
    var c = chat = {
      gid: gid, cid: cid, gen: ++gen, messages: [], hasMore: true, loaded: false, sig: '', fails: 0,
      reply: null, edit: null, ping: true, file: null, lastTyping: 0, sending: false, scrollNext: true, anchor: null, timer: null,
      jump: jump || null, detached: false, picker: null
    };
    var info = findChannel(gid, cid);
    var title = info ? channelTitle(info) : '#channel';
    var canUpload = typeof FormData !== 'undefined' && typeof File !== 'undefined';

    app.innerHTML =
      '<div class="chat-head"><a class="back" href="#/g/' + gid + '">&#8249;</a><a class="topic" href="#/search/' + gid + '/' + cid + '">&#128269;</a><span id="ctitle">' + esc(title) + '</span></div>' +
      '<div id="banner" class="banner hide"></div>' +
      '<div class="msgs" id="msgs"><div class="empty">Loading messages\u2026</div></div>' +
      '<div class="composer" id="composer"><div id="cbar" class="cbar hide"></div><div class="crow">' +
      (canUpload ? '<div class="c-btn"><button type="button" class="cbtn" data-act="attach">+</button></div>' : '') +
      '<div class="c-btn"><button type="button" class="cbtn" data-act="emoji">&#9786;</button></div>' +
      '<div class="c-in"><textarea id="input" rows="1" placeholder="Message ' + esc(title) + '"></textarea></div>' +
      '<div class="c-btn"><button type="button" class="cbtn send" data-act="send">&#10148;</button></div></div>' +
      (canUpload ? '<input type="file" id="fileinput">' : '') + '</div>';

    var ta = $('input');
    ta.oninput = function () {
      autosize();
      var now = new Date().getTime();
      if (chat === c && now - c.lastTyping > 8000 && /\S/.test(ta.value)) {
        c.lastTyping = now;
        api('POST', '/channels/' + cid + '/typing', null, function () {});
      }
    };
    ta.onkeydown = function (e) {
      e = e || window.event;
      if (e.keyCode === 13 && (S.enterSends ? !e.shiftKey : (e.ctrlKey || e.metaKey))) {
        if (e.preventDefault) e.preventDefault();
        sendMessage();
        return false;
      }
    };
    if (canUpload) {
      $('fileinput').onchange = function () {
        c.file = this.files && this.files[0] ? this.files[0] : null;
        updateBar();
      };
    }
    adjustPad();

    if (!info) {
      api('GET', '/channels/' + cid, null, function (err, data) {
        if (chat !== c || err || !data) return;
        var t = $('ctitle'); if (t) t.innerHTML = esc(channelTitle(data));
        if (ta) ta.setAttribute('placeholder', 'Message ' + channelTitle(data));
      });
    }
    if (gid !== '@me' && !cache.roles[gid]) {
      api('GET', '/guilds/' + gid + '/roles', null, function (err, data) {
        var map = {};
        (data || []).forEach(function (r) { map[r.id] = r.name; });
        cache.roles[gid] = map;
        if (chat === c && c.loaded) {
          var needs = c.messages.some(function (m) { return (m.content || '').indexOf('<@&') > -1; });
          if (needs) renderMessages(c, true);
        }
      });
    }
    fetchLatest(c);
  }

  function schedule(c) {
    clearTimeout(c.timer);
    if (c.detached) return;
    var delay = Math.max(2, S.poll) * 1000 * (1 + Math.min(c.fails, 4));
    c.timer = setTimeout(function () {
      if (chat !== c) return;
      if (document.hidden) { schedule(c); return; }
      fetchLatest(c);
    }, delay);
  }

  function setBanner(text, withLatest) {
    var b = $('banner'); if (!b) return;
    if (text) {
      b.innerHTML = esc(text) + (withLatest ? ' <a data-act="tolatest" style="color:#1e1f22;text-decoration:underline;font-weight:bold">Jump to latest</a>' : '');
      removeClass(b, 'hide');
    } else { addClass(b, 'hide'); }
  }

  function fetchLatest(c) {
    api('GET', '/channels/' + c.cid + '/messages?limit=' + S.limit, null, function (err, data) {
      if (chat !== c || c.detached) return;
      if (err) return chatError(c, err);
      c.fails = 0; setBanner('');
      var firstLoad = !c.loaded;
      var msgs = sortById(data || []);
      if (!c.loaded) {
        c.messages = msgs;
        c.hasMore = (data || []).length >= S.limit;
      } else if (!msgs.length) {
        c.messages = [];
      } else {
        var first = msgs[0].id;
        c.messages = c.messages.filter(function (m) { return cmpId(m.id, first) < 0; }).concat(msgs);
      }
      c.loaded = true;
      renderMessages(c);
      markSeen(c);
      schedule(c);
      if (firstLoad) afterFirstLoad(c);
    });
  }

  // Opened from the Pings page: scroll to the message, loading an older window if it isn't in the latest page.
  function focusMsg(id) {
    var el = document.querySelector('[data-mid="' + id + '"]');
    if (!el) return;
    var top = el.getBoundingClientRect().top + (window.pageYOffset || 0) - 110;
    window.scrollTo(0, Math.max(0, top));
    addClass(el, 'flash');
    setTimeout(function () { removeClass(el, 'flash'); }, 2500);
  }

  function afterFirstLoad(c) {
    if (!c.jump) return;
    var id = c.jump; c.jump = null;
    if (findMsg(c, id)) return focusMsg(id);
    api('GET', '/channels/' + c.cid + '/messages?around=' + id + '&limit=' + S.limit, null, function (err, data) {
      if (chat !== c) return;
      if (err) return toast(errText(err));
      clearTimeout(c.timer);
      c.messages = sortById(data || []);
      c.hasMore = true; c.detached = true; c.scrollNext = false; c.anchor = null;
      renderMessages(c, true);
      setBanner('Viewing an older part of the chat.', true);
      focusMsg(id);
    });
  }

  function chatError(c, err) {
    if (err.status === 403 || err.status === 404) {
      var box = $('msgs');
      if (box) box.innerHTML = '<div class="empty">' + (err.status === 403 ? "You don't have permission to view this channel." : 'This channel could not be found.') + '</div>';
      return;
    }
    c.fails++;
    if (c.loaded) {
      setBanner('Connection problem \u2014 retrying\u2026');
    } else {
      var b = $('msgs');
      if (b) b.innerHTML = '<div class="empty">' + esc(errText(err)) + '</div>';
    }
    schedule(c);
  }

  function markSeen(c) {
    if (c.detached) return;
    var last = c.messages[c.messages.length - 1];
    if (last && seen[c.cid] !== last.id) { seen[c.cid] = last.id; sset('dl_seen', JSON.stringify(seen)); }
  }

  function docHeight() { return Math.max(document.body.scrollHeight, document.documentElement.scrollHeight); }
  function atBottom() { return (window.pageYOffset || 0) + (window.innerHeight || 0) >= docHeight() - 140; }
  function scrollBottom() { window.scrollTo(0, docHeight()); }

  function reactSig(m) {
    return (m.reactions || []).map(function (r) { return r.count + (r.me ? 'm' : ''); }).join(',');
  }

  function mdCtx(c) {
    var users = {}, channels = {};
    c.messages.forEach(function (m) {
      if (m.author) users[m.author.id] = userName(m.author);
      (m.mentions || []).forEach(function (u) { users[u.id] = userName(u); });
    });
    (cache.channels[c.gid] || []).forEach(function (ch) { channels[ch.id] = ch.name; });
    return { users: users, roles: cache.roles[c.gid] || {}, channels: channels, img: proxied, emojiBase: emojiBase() };
  }

  function renderMessages(c, force) {
    var sig = c.messages.map(function (m) { return m.id + ':' + (m.edited_timestamp || '') + ':' + reactSig(m) + ':' + (m.embeds ? m.embeds.length : 0) + (m.pinned ? 'p' : ''); }).join('|') + '#' + c.hasMore;
    if (!force && sig === c.sig) return;
    c.sig = sig;
    var box = $('msgs');
    if (!box) return;
    var wasBottom = atBottom(), y = window.pageYOffset || 0;
    var ctx = mdCtx(c), h = '', prev = null;

    if (!c.messages.length) {
      h = '<div class="empty">No messages here yet. Say something!</div>';
    } else {
      h += c.hasMore ? '<button class="btn grey older" data-act="older">Load older messages</button>' : '<div class="sys"><b>This is the start of the conversation.</b></div>';
      c.messages.forEach(function (m) { h += msgHtml(m, prev, ctx); prev = m; });
    }
    box.innerHTML = h;

    if (c.anchor) {
      window.scrollTo(0, c.anchor.y + (docHeight() - c.anchor.h));
      c.anchor = null;
    } else if (c.scrollNext || wasBottom) {
      scrollBottom(); c.scrollNext = false;
    } else {
      window.scrollTo(0, y);
    }
  }

  var NORMAL = { 0: 1, 19: 1, 20: 1 };

  function mentionsMe(m) {
    if (m.mention_everyone) return true;
    var list = m.mentions || [];
    for (var i = 0; i < list.length; i++) if (me && list[i].id === me.id) return true;
    return false;
  }

  function snippet(text, n) {
    return String(text || '').replace(/\s+/g, ' ').slice(0, n || 80);
  }

  function mediaHtml(o) {
    var full = proxied(o.link || o.url);
    if (S.images === 'off') return '<a href="' + esc(o.link || o.url) + '" target="_blank">' + esc(o.label || 'Image') + '</a>';
    var d = fit(o.w, o.h, maxImg());
    var src = proxied(sizedUrl(o.url, d, o.type));
    var gif = o.type === 'image/gif' || isGifUrl(o.url) || isGifUrl(o.link);
    if (S.images === 'tap') {
      return '<span class="imgph" data-act="loadimg" data-src="' + esc(src) + '" data-full="' + esc(full) + '" data-w="' + (d ? d.w : '') + '" data-h="' + (d ? d.h : '') + '" data-cls="' + esc(o.cls || '') + '">Tap to load ' + (gif ? 'GIF' : 'image') + '</span>';
    }
    return '<a class="zoom" href="' + esc(full) + '" data-act="viewimg" data-full="' + esc(full) + '"><img' + (o.cls ? ' class="' + o.cls + '"' : '') + ' src="' + esc(src) + '"' + (d ? ' width="' + d.w + '" height="' + d.h + '"' : '') + ' alt=""></a>';
  }

  // Full-screen viewer: loads the original file, so GIFs animate at full quality.
  function closeLightbox() { var d = $('lightbox'); if (d && d.parentNode) d.parentNode.removeChild(d); }
  function openLightbox(url) {
    closeLightbox();
    var d = document.createElement('div');
    d.id = 'lightbox'; d.className = 'lightbox';
    d.setAttribute('data-act', 'closelb');
    d.innerHTML = '<div class="lb-top"><a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">Open original</a><span class="lb-x">&times;</span></div><img class="lb-img" src="' + esc(url) + '" alt="">';
    document.body.appendChild(d);
  }

  // Bare image/GIF links that Discord didn't unfurl (and that aren't already shown as an embed) are shown inline.
  function linkMediaHtml(m) {
    if (!m.content || S.images === 'off') return '';
    var re = /https:\/\/[^\s<>()]+?\.(?:gif|apng|webp)(?:\?[^\s<>()]*)?(?=[\s)]|$)/gi, out = '', n = 0, x, seen = {}, known = {};
    (m.embeds || []).forEach(function (e) {
      [e.url, e.thumbnail && e.thumbnail.url, e.thumbnail && e.thumbnail.proxy_url, e.image && e.image.url, e.image && e.image.proxy_url, e.video && e.video.url].forEach(function (u) { if (u) known[u] = 1; });
    });
    while ((x = re.exec(m.content)) && n < 3) {
      var u = x[0];
      if (seen[u] || known[u] || FAKE_URL_RE.test(u)) continue;
      seen[u] = 1; n++;
      out += '<div class="att">' + mediaHtml({ url: u, link: u, type: isGifUrl(u) ? 'image/gif' : 'image/webp' }) + '</div>';
    }
    return out;
  }

  var VIDEO_EXT = /\.(mp4|m4v|mov|webm|3gp)$/i, AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;

  function sizeLabel(a) {
    if (!a.size) return '';
    return a.size > 1048576 ? (a.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(a.size / 1024)) + ' KB';
  }

  // Native <video>/<audio>. preload="none" so nothing downloads until the user taps play (kind to old data plans),
  // and a link underneath lets the phone's own player/downloader take over if the browser can't decode the file.
  function playerHtml(a, kind) {
    var cap = '<div class="pcap"><a href="' + esc(a.url) + '" target="_blank">' + esc(a.filename || kind) + '</a>' + (a.size ? ' <small>' + sizeLabel(a) + '</small>' : '') + '</div>';
    if (S.images === 'off') return '<div class="att">' + cap + '</div>';
    // Browsers skip a <source> whose type they don't list, and Chrome doesn't list video/quicktime even though it
    // plays most .mov files (H.264). So leave the type off for QuickTime and let the browser sniff the file.
    var isMov = /quicktime/i.test(a.content_type || '') || /\.mov$/i.test(a.filename || '');
    var type = (a.content_type && !isMov) ? ' type="' + esc(a.content_type) + '"' : '';
    if (kind === 'video') {
      var d = fit(a.width, a.height, maxImg());
      return '<div class="att"><video class="vid" controls preload="none" playsinline webkit-playsinline' +
        (d ? ' width="' + d.w + '" height="' + d.h + '"' : ' style="width:100%;max-width:320px"') +
        '><source src="' + esc(a.url) + '"' + type + '>This browser can\u2019t play this video.</video>' + cap + '</div>';
    }
    return '<div class="att"><audio class="aud" controls preload="none"><source src="' + esc(a.url) + '"' + type + '></audio>' +
      (a.waveform ? '<div class="pcap">Voice message</div>' : cap) + '</div>';
  }

  function attHtml(a) {
    var ct = a.content_type || '';
    if (ct.indexOf('video/') === 0 || (!ct && VIDEO_EXT.test(a.filename || ''))) return playerHtml(a, 'video');
    if (ct.indexOf('audio/') === 0 || (!ct && AUDIO_EXT.test(a.filename || ''))) return playerHtml(a, 'audio');
    var isImg = (ct.indexOf('image/') === 0) || (!ct && ((a.width && a.height) || /\.(gif|png|jpe?g|webp|apng|bmp)$/i.test(a.filename || '')));
    if (isImg) {
      return '<div class="att">' + mediaHtml({ url: a.proxy_url || a.url, link: a.url, w: a.width, h: a.height, type: ct || (/\.gif$/i.test(a.filename || '') ? 'image/gif' : ''), label: a.filename }) + '</div>';
    }
    var kb = sizeLabel(a);
    return '<a class="file" href="' + esc(a.url) + '" target="_blank">' + esc(a.filename || 'file') + (kb ? '<small>' + kb + '</small>' : '') + '</a>';
  }

  function embedHtml(e, ctx) {
    var im;
    if (e.url && FAKE_URL_RE.test(e.url)) return '';
    if (e.type === 'gifv' && e.video && e.video.url && S.images !== 'off') {
      var th = e.thumbnail, vd = fit(e.video.width, e.video.height, maxImg());
      return '<div class="att"><video class="vid" controls loop muted preload="none" playsinline webkit-playsinline' +
        (th ? ' poster="' + esc(proxied(th.proxy_url || th.url)) + '"' : '') +
        (vd ? ' width="' + vd.w + '" height="' + vd.h + '"' : ' style="width:100%;max-width:320px"') +
        '><source src="' + esc(e.video.url) + '" type="video/mp4"></video></div>';
    }
    if (e.type === 'image' || e.type === 'gifv') {
      im = e.thumbnail || e.image;
      if (!im) return '';
      return '<div class="att">' + mediaHtml({ url: im.proxy_url || im.url, link: e.url || im.url, w: im.width, h: im.height }) + '</div>';
    }
    var color = (e.color != null) ? '#' + ('000000' + e.color.toString(16)).slice(-6) : '';
    var h = '<div class="embed"' + (color ? ' style="border-left-color:' + color + '"' : '') + '>';
    if (e.author && e.author.name) h += '<div class="e-author">' + esc(e.author.name) + '</div>';
    if (e.thumbnail && S.images !== 'off') {
      im = e.thumbnail;
      h += '<img class="e-thumb" src="' + esc(proxied(sizedUrl(im.proxy_url || im.url, { w: 70, h: 70 }, im.content_type || 'image/jpeg'))) + '" alt="">';
    }
    if (e.title) h += '<div class="e-title">' + (e.url ? '<a href="' + esc(e.url) + '" target="_blank">' + esc(e.title) + '</a>' : esc(e.title)) + '</div>';
    if (e.description) h += '<div class="e-desc">' + MD.render(e.description, ctx) + '</div>';
    (e.fields || []).forEach(function (f) { h += '<div class="e-field"><b>' + esc(f.name) + '</b>' + MD.render(f.value, ctx) + '</div>'; });
    if (e.image) { im = e.image; h += mediaHtml({ url: im.proxy_url || im.url, link: im.url, w: im.width, h: im.height, cls: 'e-img' }); }
    if (e.footer && e.footer.text) h += '<div class="e-foot">' + esc(e.footer.text) + '</div>';
    return h + '<div class="clear"></div></div>';
  }

  function reactKey(emoji) { return emoji.id ? emoji.name + ':' + emoji.id : emoji.name; }

  function reactionsHtml(m) {
    if (!m.reactions || !m.reactions.length) return '';
    return '<div class="reacts">' + m.reactions.map(function (r) {
      var face = r.emoji.id
        ? '<img src="' + esc(proxied('https://cdn.discordapp.com/emojis/' + r.emoji.id + '.png?size=32')) + '" alt="">'
        : glyph(r.emoji.name);
      return '<span class="react' + (r.me ? ' me' : '') + '" data-act="react" data-mid="' + m.id + '" data-emoji="' + esc(encodeURIComponent(reactKey(r.emoji))) + '">' + face + '<b>' + r.count + '</b></span>';
    }).join('') + '</div>';
  }

  function stickersHtml(m) {
    return (m.sticker_items || []).map(function (s) {
      if (s.format_type === 3) return '<div class="body">[Sticker: ' + esc(s.name) + ']</div>';
      var ext = s.format_type === 4 ? 'gif' : 'png';
      var url = 'https://media.discordapp.net/stickers/' + s.id + '.' + ext + '?size=160';
      return S.images === 'off' ? '<div class="body">[Sticker: ' + esc(s.name) + ']</div>' : '<img class="sticker" src="' + esc(proxied(url)) + '" alt="' + esc(s.name) + '">';
    }).join('');
  }

  function replyHtml(m) {
    var r = m.referenced_message;
    if (r) {
      return '<div class="reply"><b>@' + esc(userName(r.author)) + '</b>' + esc(snippet(r.content) || 'Click to see attachment') + '</div>';
    }
    return m.message_reference ? '<div class="reply"><i>Original message was deleted</i></div>' : '';
  }

  function sysHtml(m) {
    var n = '<b>' + esc(userName(m.author)) + '</b>';
    var t = {
      1: ' added someone to the group.', 2: ' left the group.', 3: ' started a call.', 4: ' changed the channel name.',
      5: ' changed the channel icon.', 6: ' pinned a message to this channel.', 7: ' joined the server. Say hi!',
      8: ' just boosted the server!', 9: ' just boosted the server!', 10: ' just boosted the server!', 11: ' just boosted the server!'
    }[m.type];
    return '<div class="sys" data-mid="' + m.id + '">' + n + (t || ' sent a message Discord Lite can\u2019t display.') + ' <span class="time">' + fmtStamp(parseTs(m.timestamp)) + '</span></div>';
  }

  function msgHtml(m, prev, ctx) {
    if (!NORMAL[m.type]) return sysHtml(m);
    var a = m.author || {};
    var group = prev && NORMAL[prev.type] && m.type !== 19 && prev.author && prev.author.id === a.id &&
      (parseTs(m.timestamp) - parseTs(prev.timestamp) < 420000);
    var reply = (!group && m.type === 19) ? replyHtml(m) : '';
    var h = '<div class="msg' + (group ? '' : ' first') + (reply ? ' hasreply' : '') + (m.pinned ? ' pinned' : '') + (mentionsMe(m) ? ' mentioned' : '') + '" data-mid="' + m.id + '">' + reply;
    if (!group) {
      h += '<img class="av" src="' + esc(avatarUrl(a, 64)) + '" alt="" width="40" height="40">' +
        '<div class="head"><span class="name">' + esc(userName(a)) + '</span>' + (a.bot ? '<span class="bot">BOT</span>' : '') +
        '<span class="time">' + fmtStamp(parseTs(m.timestamp)) + '</span></div>';
    }
    if (m.pinned) h += '<div class="pinlabel">Pinned</div>';
    if (m.content || m.edited_timestamp) {
      h += '<div class="body">' + MD.render(m.content || '', ctx) + (m.edited_timestamp ? ' <span class="edited">(edited)</span>' : '') + '</div>';
    }
    (m.attachments || []).forEach(function (x) { h += attHtml(x); });
    (m.embeds || []).forEach(function (x) { h += embedHtml(x, ctx); });
    h += linkMediaHtml(m) + stickersHtml(m) + reactionsHtml(m);
    return h + '</div>';
  }

  /* ---- composer ---- */

  function adjustPad() {
    var box = $('msgs'), comp = $('composer');
    if (box && comp) box.style.paddingBottom = (comp.offsetHeight + 12) + 'px';
  }
  function autosize() {
    var ta = $('input'); if (!ta) return;
    ta.style.height = '42px';
    ta.style.height = Math.max(42, Math.min(120, ta.scrollHeight)) + 'px';
    adjustPad();
  }
  function updateBar() {
    var c = chat, bar = $('cbar'); if (!c || !bar) return;
    var h = '';
    if (c.edit) h += '<div><span class="x" data-act="cancelbar">&times;</span>Editing message</div>';
    if (c.reply) h += '<div><span class="x" data-act="cancelbar">&times;</span><span class="ping" data-act="pingtoggle">@ ' + (c.ping ? 'ON' : 'OFF') + '</span>Replying to <b>' + esc(userName(c.reply.author)) + '</b></div>';
    if (c.file) h += '<div><span class="x" data-act="cancelfile">&times;</span>Attaching <b>' + esc(c.file.name) + '</b></div>';
    bar.innerHTML = h;
    if (h) removeClass(bar, 'hide'); else addClass(bar, 'hide');
    adjustPad();
  }

  function sendMessage() {
    var c = chat; if (!c || c.sending) return;
    var ta = $('input'), text = ta.value, hasText = /\S/.test(text);

    if (c.edit) {
      if (!hasText) return toast('A message can\u2019t be empty.');
      c.sending = true;
      api('PATCH', '/channels/' + c.cid + '/messages/' + c.edit.id, { content: fakeNitroText(text, c) }, function (err) {
        c.sending = false;
        if (chat !== c) return;
        if (err) return toast(errText(err));
        c.edit = null; ta.value = ''; autosize(); updateBar();
        fetchLatest(c);
      });
      return;
    }
    if (!hasText && !c.file) return;

    var body = { content: fakeNitroText(text, c) };
    if (c.reply) {
      body.message_reference = { message_id: c.reply.id, channel_id: c.cid, fail_if_not_exists: false };
      if (c.gid !== '@me') body.message_reference.guild_id = c.gid;
      body.allowed_mentions = { parse: ['users', 'roles', 'everyone'], replied_user: c.ping };
    }
    var payload = body;
    if (c.file) {
      var fd = new FormData();
      body.attachments = [{ id: 0, filename: c.file.name }];
      fd.append('payload_json', JSON.stringify(body));
      fd.append('files[0]', c.file, c.file.name);
      payload = fd;
    }
    c.sending = true;
    api('POST', '/channels/' + c.cid + '/messages', payload, function (err, data) {
      c.sending = false;
      if (chat !== c) return;
      if (err) return toast(errText(err));
      ta.value = ''; c.reply = null; c.file = null;
      var fi = $('fileinput'); if (fi) { try { fi.value = ''; } catch (e) {} }
      autosize(); updateBar();
      if (c.detached) { c.detached = false; c.loaded = false; c.scrollNext = true; setBanner(''); fetchLatest(c); return; }
      if (data && !c.messages.some(function (m) { return m.id === data.id; })) c.messages.push(data);
      c.scrollNext = true;
      renderMessages(c, true);
      markSeen(c);
      schedule(c);
    });
  }

  /* ---- message actions ---- */

  function findMsg(c, id) {
    for (var i = 0; i < c.messages.length; i++) if (c.messages[i].id === id) return c.messages[i];
    return null;
  }

  var QUICK = ['\uD83D\uDC4D', '\u2764\uFE0F', '\uD83D\uDE02', '\uD83D\uDE2E', '\uD83D\uDE22', '\uD83D\uDD25'];

  function openSheet(mid) {
    var c = chat; if (!c) return;
    var m = findMsg(c, mid); if (!m) return;
    closeSheet();
    var mine = m.author && me && m.author.id === me.id;
    var h = '<div class="shade" data-act="closesheet"></div><div class="sheet">' +
      '<div class="sheet-title">' + esc(userName(m.author)) + ': ' + esc(snippet(m.content, 60) || '(attachment)') + '</div><div class="quick">';
    QUICK.forEach(function (e) { h += '<span data-act="quickreact" data-mid="' + mid + '" data-emoji="' + esc(encodeURIComponent(e)) + '">' + glyph(e) + '</span>'; });
    h += '</div>';
    h += '<a class="item" data-act="morereact" data-mid="' + mid + '">Add reaction\u2026</a>';
    if (NORMAL[m.type]) h += '<a class="item" data-act="reply" data-mid="' + mid + '">Reply</a>';
    if (mine && m.type !== 7) h += '<a class="item" data-act="edit" data-mid="' + mid + '">Edit message</a>';
    if (m.content) h += '<a class="item" data-act="copy" data-mid="' + mid + '">Copy text</a>';
    if (mine) h += '<a class="item danger" data-act="delete" data-mid="' + mid + '">Delete message</a>';
    h += '<a class="item" data-act="closesheet">Cancel</a></div>';
    var d = document.createElement('div');
    d.id = 'sheetwrap'; d.innerHTML = h;
    document.body.appendChild(d);
  }
  function closeSheet() { var d = $('sheetwrap'); if (d && d.parentNode) d.parentNode.removeChild(d); }

  function toggleReaction(mid, key) {
    var c = chat; if (!c) return;
    var m = findMsg(c, mid); if (!m) return;
    var mine = false;
    (m.reactions || []).forEach(function (r) { if (reactKey(r.emoji) === key && r.me) mine = true; });
    api(mine ? 'DELETE' : 'PUT', '/channels/' + c.cid + '/messages/' + mid + '/reactions/' + encodeURIComponent(key) + '/@me', null, function (err) {
      if (chat !== c) return;
      if (err) return toast(errText(err));
      fetchLatest(c);
    });
  }

  function loadOlder() {
    var c = chat; if (!c || !c.messages.length) return;
    api('GET', '/channels/' + c.cid + '/messages?limit=' + S.limit + '&before=' + c.messages[0].id, null, function (err, data) {
      if (chat !== c) return;
      if (err) return toast(errText(err));
      c.hasMore = (data || []).length >= S.limit;
      c.anchor = { h: docHeight(), y: window.pageYOffset || 0 };
      c.messages = sortById(data || []).concat(c.messages);
      renderMessages(c, true);
    });
  }

  function handleAct(act, el) {
    var c = chat, mid = el.getAttribute('data-mid'), m;
    switch (act) {
      case 'send': sendMessage(); break;
      case 'attach': var fi = $('fileinput'); if (fi) fi.click(); break;
      case 'older': loadOlder(); break;
      case 'closesheet': closeSheet(); break;
      case 'cancelbar':
        if (c) {
          var wasEdit = !!c.edit;
          c.reply = null; c.edit = null;
          if (wasEdit) { $('input').value = ''; autosize(); }
          updateBar();
        }
        break;
      case 'cancelfile': if (c) { c.file = null; var f2 = $('fileinput'); if (f2) { try { f2.value = ''; } catch (e) {} } updateBar(); } break;
      case 'pingtoggle': if (c) { c.ping = !c.ping; updateBar(); } break;
      case 'reply':
        closeSheet();
        if (c && (m = findMsg(c, mid))) { c.reply = m; if (c.edit) { c.edit = null; $('input').value = ''; } updateBar(); $('input').focus(); }
        break;
      case 'edit':
        closeSheet();
        if (c && (m = findMsg(c, mid))) { c.edit = m; c.reply = null; $('input').value = m.content || ''; autosize(); updateBar(); $('input').focus(); }
        break;
      case 'copy':
        closeSheet();
        if (c && (m = findMsg(c, mid))) window.prompt('Select and copy:', m.content || '');
        break;
      case 'delete':
        closeSheet();
        if (c && window.confirm('Delete this message?')) {
          api('DELETE', '/channels/' + c.cid + '/messages/' + mid, null, function (err) {
            if (chat !== c) return;
            if (err) return toast(errText(err));
            c.messages = c.messages.filter(function (x) { return x.id !== mid; });
            renderMessages(c, true);
          });
        }
        break;
      case 'quickreact':
        closeSheet();
        toggleReaction(mid, decodeURIComponent(el.getAttribute('data-emoji')));
        break;
      case 'react':
        toggleReaction(mid, decodeURIComponent(el.getAttribute('data-emoji')));
        break;
      case 'loadimg':
        var w = el.getAttribute('data-w'), hh = el.getAttribute('data-h'), cls = el.getAttribute('data-cls');
        var img = document.createElement('img');
        img.src = el.getAttribute('data-src');
        if (w) img.width = +w;
        if (hh) img.height = +hh;
        if (cls) img.className = cls;
        img.alt = '';
        var full = el.getAttribute('data-full') || img.src;
        var za = document.createElement('a');
        za.className = 'zoom'; za.href = full;
        za.setAttribute('data-act', 'viewimg'); za.setAttribute('data-full', full);
        za.appendChild(img);
        el.parentNode.replaceChild(za, el);
        break;
      case 'viewimg': openLightbox(el.getAttribute('data-full')); break;
      case 'closelb': closeLightbox(); break;
      case 'searchmore': runSearch(false); break;
      case 'logout': logout(''); break;
      case 'emoji': togglePicker('compose'); break;
      case 'morereact': togglePicker('react', mid); break;
      case 'closepicker': closePicker(); break;
      case 'pickertab': if (c && c.picker) { c.picker.tab = el.getAttribute('data-tab'); c.picker.q = ''; renderPicker(); } break;
      case 'pickemoji': pickEmoji(decodeURIComponent(el.getAttribute('data-e'))); break;
      case 'pickerkind':
        if (c && c.picker) { c.lastKind = c.picker.kind = el.getAttribute('data-kind'); c.picker.tab = defaultTab(c, c.picker.kind); c.picker.q = ''; renderPicker(); }
        break;
      case 'picksticker': pickSticker(el.getAttribute('data-sid')); break;
      case 'pickgif':
        if (c && c.picker) {
          var gfv = gifFavs.list[parseInt(el.getAttribute('data-i'), 10)];
          if (gfv) { closePicker(); quickSend(c, gfv.src, null, null); }
        }
        break;
      case 'moregifs': if (c && c.picker) { c.picker.gifShown += 12; fillGrid(); } break;
      case 'retrygifs': gifFavs.loaded = false; gifFavs.error = null; fillGrid(); break;
      case 'tolatest':
        if (c) { c.detached = false; c.loaded = false; c.scrollNext = true; setBanner(''); fetchLatest(c); }
        break;
      case 'loginmode': setLoginMode(el.getAttribute('data-mode')); break;
      case 'retry': if (retryFn) retryFn(); break;
    }
  }

  // If the browser can't decode a video/audio file (e.g. HEVC .mov from an iPhone), say so and offer the file.
  document.addEventListener('error', function (e) {
    var t = e.target;
    if (!t || !t.tagName) return;
    var media = t.tagName === 'SOURCE' ? t.parentNode : ((t.tagName === 'VIDEO' || t.tagName === 'AUDIO') ? t : null);
    if (!media || (media.tagName !== 'VIDEO' && media.tagName !== 'AUDIO') || media.getAttribute('data-failed')) return;
    media.setAttribute('data-failed', '1');
    var src = media.querySelector('source');
    var url = (src && src.getAttribute('src')) || media.getAttribute('src') || '';
    var note = document.createElement('div');
    note.className = 'pcap warn';
    note.innerHTML = 'This browser can\u2019t play this file (its format may be unsupported, such as HEVC video from an iPhone). <a href="' + esc(url) + '" target="_blank">Open or download it</a>';
    if (media.parentNode) media.parentNode.insertBefore(note, media.nextSibling);
  }, true);

  function onClick(e) {
    e = e || window.event;
    var t = e.target || e.srcElement, el;
    if (t && t.nodeType === 3) t = t.parentNode;
    if (t && t.className && hasClass(t, 'spoiler')) {
      if (hasClass(t, 'revealed')) removeClass(t, 'revealed'); else addClass(t, 'revealed');
      return;
    }
    for (el = t; el && el !== document; el = el.parentNode) {
      var act = el.getAttribute && el.getAttribute('data-act');
      if (act) { if (e.preventDefault) e.preventDefault(); handleAct(act, el); return; }
      if (el.tagName === 'A' && el.getAttribute('href')) return;
    }
    var inLink = false;
    for (el = t; el && el !== document; el = el.parentNode) {
      if (el.tagName === 'A') inLink = true;
      if (el.className && hasClass(el, 'msg') && el.getAttribute('data-mid')) {
        var sel = window.getSelection ? String(window.getSelection()) : '';
        if (!inLink && !sel) openSheet(el.getAttribute('data-mid'));
        return;
      }
    }
  }


  /* ------------------------------------------------------------------ emoji picker */

  var EMOJI_CATS = [
    ['\uD83D\uDE00', 'Smileys', '\uD83D\uDE00 \uD83D\uDE03 \uD83D\uDE04 \uD83D\uDE01 \uD83D\uDE06 \uD83D\uDE05 \uD83D\uDE02 \uD83E\uDD23 \uD83D\uDE0A \uD83D\uDE07 \uD83D\uDE42 \uD83D\uDE43 \uD83D\uDE09 \uD83D\uDE0C \uD83D\uDE0D \uD83D\uDE18 \uD83D\uDE17 \uD83D\uDE19 \uD83D\uDE1A \uD83D\uDE0B \uD83D\uDE1B \uD83D\uDE1D \uD83D\uDE1C \uD83E\uDD2A \uD83E\uDD28 \uD83E\uDDD0 \uD83E\uDD13 \uD83D\uDE0E \uD83E\uDD29 \uD83D\uDE0F \uD83D\uDE12 \uD83D\uDE1E \uD83D\uDE14 \uD83D\uDE1F \uD83D\uDE15 \uD83D\uDE41 \u2639\uFE0F \uD83D\uDE23 \uD83D\uDE16 \uD83D\uDE2B \uD83D\uDE29 \uD83D\uDE22 \uD83D\uDE2D \uD83D\uDE24 \uD83D\uDE20 \uD83D\uDE21 \uD83E\uDD2C \uD83E\uDD2F \uD83D\uDE33 \uD83D\uDE31 \uD83D\uDE28 \uD83D\uDE30 \uD83D\uDE25 \uD83D\uDE13 \uD83E\uDD17 \uD83E\uDD14 \uD83E\uDD2D \uD83E\uDD2B \uD83E\uDD25 \uD83D\uDE36 \uD83D\uDE10 \uD83D\uDE11 \uD83D\uDE2C \uD83D\uDE44 \uD83D\uDE2F \uD83D\uDE26 \uD83D\uDE27 \uD83D\uDE2E \uD83D\uDE32 \uD83D\uDE34 \uD83E\uDD24 \uD83D\uDE2A \uD83D\uDE35 \uD83E\uDD10 \uD83E\uDD22 \uD83E\uDD2E \uD83E\uDD27 \uD83D\uDE37 \uD83E\uDD12 \uD83E\uDD15 \uD83E\uDD11 \uD83E\uDD20 \uD83D\uDE08 \uD83D\uDC7F \uD83D\uDC79 \uD83D\uDC7A \uD83E\uDD21 \uD83D\uDCA9 \uD83D\uDC7B \uD83D\uDC80 \uD83D\uDC7D \uD83D\uDC7E \uD83E\uDD16 \uD83C\uDF83 \uD83D\uDE3A \uD83D\uDE38 \uD83D\uDE39 \uD83D\uDE3B \uD83D\uDE3C \uD83D\uDE3D \uD83D\uDE40 \uD83D\uDE3F \uD83D\uDE3E'],
    ['\uD83D\uDC4B', 'People', '\uD83D\uDC4D \uD83D\uDC4E \uD83D\uDC4C \u270C\uFE0F \uD83E\uDD1E \uD83E\uDD1F \uD83E\uDD18 \uD83E\uDD19 \uD83D\uDC48 \uD83D\uDC49 \uD83D\uDC46 \uD83D\uDC47 \u261D\uFE0F \u270B \uD83E\uDD1A \uD83D\uDD90 \uD83D\uDD96 \uD83D\uDC4B \uD83E\uDD0F \uD83D\uDCAA \uD83D\uDE4F \uD83E\uDD1D \uD83D\uDC4F \uD83D\uDE4C \uD83D\uDC50 \uD83E\uDD32 \u270D\uFE0F \uD83D\uDC85 \uD83D\uDC40 \uD83D\uDC41 \uD83D\uDC45 \uD83D\uDC44 \uD83E\uDDE0 \uD83D\uDC76 \uD83D\uDC66 \uD83D\uDC67 \uD83D\uDC68 \uD83D\uDC69 \uD83D\uDC74 \uD83D\uDC75 \uD83D\uDE4B \uD83D\uDE45 \uD83D\uDE46 \uD83E\uDD37 \uD83E\uDD26 \uD83D\uDC81 \uD83D\uDE47'],
    ['\uD83D\uDC36', 'Nature', '\uD83D\uDC36 \uD83D\uDC31 \uD83D\uDC2D \uD83D\uDC39 \uD83D\uDC30 \uD83E\uDD8A \uD83D\uDC3B \uD83D\uDC3C \uD83D\uDC28 \uD83D\uDC2F \uD83E\uDD81 \uD83D\uDC2E \uD83D\uDC37 \uD83D\uDC38 \uD83D\uDC35 \uD83D\uDE48 \uD83D\uDE49 \uD83D\uDE4A \uD83D\uDC14 \uD83D\uDC27 \uD83D\uDC26 \uD83D\uDC24 \uD83E\uDD86 \uD83E\uDD85 \uD83E\uDD89 \uD83E\uDD87 \uD83D\uDC3A \uD83D\uDC17 \uD83D\uDC34 \uD83E\uDD84 \uD83D\uDC1D \uD83D\uDC1B \uD83E\uDD8B \uD83D\uDC0C \uD83D\uDC1E \uD83D\uDC1C \uD83E\uDD82 \uD83D\uDC22 \uD83D\uDC0D \uD83E\uDD8E \uD83D\uDC19 \uD83E\uDD91 \uD83E\uDD90 \uD83E\uDD80 \uD83D\uDC21 \uD83D\uDC20 \uD83D\uDC1F \uD83D\uDC2C \uD83D\uDC33 \uD83D\uDC0B \uD83E\uDD88 \uD83D\uDC0A \uD83D\uDC05 \uD83D\uDC06 \uD83E\uDD93 \uD83E\uDD8D \uD83D\uDC18 \uD83E\uDD8F \uD83D\uDC2A \uD83D\uDC2B \uD83E\uDD92 \uD83D\uDC03 \uD83D\uDC02 \uD83D\uDC04 \uD83D\uDC0E \uD83D\uDC16 \uD83D\uDC0F \uD83D\uDC11 \uD83D\uDC10 \uD83E\uDD8C \uD83D\uDC15 \uD83D\uDC29 \uD83D\uDC08 \uD83D\uDC13 \uD83E\uDD83 \uD83D\uDD4A \uD83D\uDC07 \uD83D\uDC01 \uD83D\uDC00 \uD83D\uDC3F \uD83C\uDF35 \uD83C\uDF84 \uD83C\uDF32 \uD83C\uDF33 \uD83C\uDF34 \uD83C\uDF31 \uD83C\uDF3F \u2618\uFE0F \uD83C\uDF40 \uD83C\uDF3E \uD83C\uDF37 \uD83C\uDF39 \uD83C\uDF3A \uD83C\uDF38 \uD83C\uDF3C \uD83C\uDF3B \uD83C\uDF41 \uD83C\uDF42 \uD83C\uDF43 \uD83C\uDF44 \uD83C\uDF0D \uD83C\uDF19 \u2B50 \uD83C\uDF1F \u2600\uFE0F \u26C5 \u2601\uFE0F \u26A1 \uD83D\uDD25 \uD83D\uDCA7 \uD83C\uDF08 \u2744\uFE0F \u2603\uFE0F'],
    ['\uD83C\uDF54', 'Food', '\uD83C\uDF4F \uD83C\uDF4E \uD83C\uDF50 \uD83C\uDF4A \uD83C\uDF4B \uD83C\uDF4C \uD83C\uDF49 \uD83C\uDF47 \uD83C\uDF53 \uD83C\uDF48 \uD83C\uDF52 \uD83C\uDF51 \uD83C\uDF4D \uD83E\uDD5D \uD83C\uDF45 \uD83C\uDF46 \uD83E\uDD51 \uD83E\uDD66 \uD83E\uDD55 \uD83C\uDF3D \uD83C\uDF36 \uD83E\uDD54 \uD83C\uDF60 \uD83E\uDD50 \uD83C\uDF5E \uD83E\uDD56 \uD83E\uDDC0 \uD83E\uDD5A \uD83C\uDF73 \uD83E\uDD5E \uD83E\uDD53 \uD83E\uDD69 \uD83C\uDF57 \uD83C\uDF56 \uD83C\uDF2D \uD83C\uDF54 \uD83C\uDF5F \uD83C\uDF55 \uD83E\uDD6A \uD83C\uDF2E \uD83C\uDF2F \uD83E\uDD57 \uD83C\uDF5D \uD83C\uDF5C \uD83C\uDF72 \uD83C\uDF5B \uD83C\uDF63 \uD83C\uDF71 \uD83E\uDD5F \uD83C\uDF64 \uD83C\uDF59 \uD83C\uDF5A \uD83C\uDF58 \uD83C\uDF65 \uD83C\uDF62 \uD83C\uDF61 \uD83C\uDF67 \uD83C\uDF68 \uD83C\uDF66 \uD83C\uDF70 \uD83C\uDF82 \uD83C\uDF6E \uD83C\uDF6D \uD83C\uDF6C \uD83C\uDF6B \uD83C\uDF7F \uD83C\uDF69 \uD83C\uDF6A \uD83E\uDD5B \u2615 \uD83C\uDF75 \uD83C\uDF76 \uD83C\uDF7A \uD83C\uDF7B \uD83E\uDD42 \uD83C\uDF77 \uD83E\uDD43 \uD83C\uDF78 \uD83C\uDF79 \uD83C\uDF7E'],
    ['\u26BD', 'Activity', '\u26BD \uD83C\uDFC0 \uD83C\uDFC8 \u26BE \uD83C\uDFBE \uD83C\uDFD0 \uD83C\uDFC9 \uD83C\uDFB1 \uD83C\uDFD3 \uD83C\uDFF8 \uD83E\uDD4A \uD83E\uDD4B \u26F3 \uD83C\uDFC6 \uD83E\uDD47 \uD83E\uDD48 \uD83E\uDD49 \uD83C\uDFC5 \uD83C\uDFAE \uD83D\uDD79 \uD83C\uDFB2 \uD83C\uDFAF \uD83C\uDFB3 \uD83C\uDFB0 \uD83E\uDDE9 \uD83C\uDFA8 \uD83C\uDFAC \uD83C\uDFA4 \uD83C\uDFA7 \uD83C\uDFBC \uD83C\uDFB9 \uD83E\uDD41 \uD83C\uDFB7 \uD83C\uDFBA \uD83C\uDFB8 \uD83C\uDFBB \uD83C\uDFAD \uD83C\uDFAA'],
    ['\uD83D\uDE97', 'Travel', '\uD83D\uDE97 \uD83D\uDE95 \uD83D\uDE99 \uD83D\uDE8C \uD83D\uDE8E \uD83C\uDFCE \uD83D\uDE93 \uD83D\uDE91 \uD83D\uDE92 \uD83D\uDE9A \uD83D\uDE9C \uD83D\uDEB2 \uD83D\uDEF5 \uD83C\uDFCD \uD83D\uDEA8 \uD83D\uDE82 \u2708\uFE0F \uD83D\uDE80 \uD83D\uDEF8 \uD83D\uDE81 \u26F5 \uD83D\uDEA4 \uD83D\uDEA2 \u2693 \uD83D\uDDFA \uD83C\uDFE0 \uD83C\uDFE1 \uD83C\uDFE2 \uD83C\uDFE5 \uD83C\uDFEB \uD83C\uDFF0 \u26EA \uD83C\uDF0B \u26F0 \uD83C\uDFD6 \uD83C\uDFDD \uD83C\uDF03 \uD83C\uDF06 \uD83C\uDF09'],
    ['\uD83D\uDCA1', 'Objects', '\u231A \uD83D\uDCF1 \uD83D\uDCBB \u2328\uFE0F \uD83D\uDDA5 \uD83D\uDDA8 \uD83D\uDDB1 \uD83D\uDCBE \uD83D\uDCBF \uD83D\uDCF7 \uD83D\uDCF9 \uD83C\uDFA5 \uD83D\uDCFA \uD83D\uDCFB \u23F0 \uD83D\uDD0B \uD83D\uDD0C \uD83D\uDCA1 \uD83D\uDD26 \uD83D\uDCB0 \uD83D\uDCB5 \uD83D\uDCB3 \uD83D\uDC8E \uD83D\uDD27 \uD83D\uDD28 \u2699\uFE0F \uD83D\uDD2B \uD83D\uDCA3 \uD83D\uDD2A \uD83D\uDEE1 \uD83D\uDD2E \uD83D\uDC8A \uD83D\uDC89 \uD83D\uDD11 \uD83D\uDEAA \uD83D\uDECF \uD83E\uDDF8 \uD83C\uDF81 \uD83C\uDF88 \uD83C\uDF89 \uD83C\uDF8A \u2709\uFE0F \uD83D\uDCE6 \uD83D\uDCDD \uD83D\uDCCE \uD83D\uDCCC \u2702\uFE0F \uD83D\uDD12 \uD83D\uDD13 \uD83D\uDD14 \uD83D\uDD0D \uD83D\uDCDA \uD83D\uDCD6'],
    ['\u2764\uFE0F', 'Symbols', '\u2764\uFE0F \uD83E\uDDE1 \uD83D\uDC9B \uD83D\uDC9A \uD83D\uDC99 \uD83D\uDC9C \uD83D\uDDA4 \uD83D\uDC94 \u2763\uFE0F \uD83D\uDC95 \uD83D\uDC9E \uD83D\uDC93 \uD83D\uDC97 \uD83D\uDC96 \uD83D\uDC98 \uD83D\uDC9D \uD83D\uDCAF \uD83D\uDCA2 \uD83D\uDCA5 \uD83D\uDCAB \uD83D\uDCA6 \uD83D\uDCA8 \uD83D\uDCA4 \u2705 \u274C \u2753 \u2757 \u2B55 \u26A0\uFE0F \uD83D\uDEAB \u267B\uFE0F \u2714\uFE0F \u2795 \u2796 \u2716\uFE0F \u27A1\uFE0F \u2B05\uFE0F \u2B06\uFE0F \u2B07\uFE0F \uD83D\uDD34 \uD83D\uDD35 \u26AB \u26AA \u25B6\uFE0F \u23F8 \u23F9 \u23E9 \u23EA \uD83D\uDD00 \uD83D\uDD01 \uD83C\uDFB5 \uD83C\uDFB6 \u2122\uFE0F \u00A9\uFE0F \u00AE\uFE0F']
  ];
  EMOJI_CATS.forEach(function (c) { c[2] = c[2].split(' '); });

  var CUSTOM_RE = /^<(a?):(\w+):(\d+)>$/;

  function hasNitro() { return !!(me && me.premium_type > 0); }

  function ensureCaches() {
    cache.emojis = cache.emojis || {};
    cache.emojiGuild = cache.emojiGuild || {};
    cache.stickers = cache.stickers || {};
    cache.stickerIndex = cache.stickerIndex || {};
    cache.pend = cache.pend || {};
  }

  // Fetch each list once, even if several parts of the UI ask for it at the same time.
  function loadList(key, path, onData, cb) {
    ensureCaches();
    var q = cache.pend[key];
    if (q) { if (cb) q.push(cb); return; }
    q = cache.pend[key] = cb ? [cb] : [];
    api('GET', path, null, function (err, data) {
      onData(err, data);
      delete cache.pend[key];
      q.forEach(function (f) { f(); });
    });
  }

  // The server list normally comes from the home screen, but a chat opened directly (reload, link) skips that.
  function ensureGuilds(cb) {
    ensureCaches();
    if (cache.guilds) { cb(); return; }
    loadList('guilds', '/users/@me/guilds', function (err, data) { if (!err) cache.guilds = data || []; }, cb);
  }

  function fetchEmojis(gid, cb) {
    ensureCaches();
    if (cache.emojis[gid]) { if (cb) cb(); return; }
    loadList('e' + gid, '/guilds/' + gid + '/emojis', function (err, data) {
      var list = err ? [] : (data || []).filter(function (x) { return x.available !== false; });
      cache.emojis[gid] = list;
      list.forEach(function (x) { cache.emojiGuild[x.id] = gid; });
    }, cb);
  }

  function fetchStickers(gid, cb) {
    ensureCaches();
    if (cache.stickers[gid]) { if (cb) cb(); return; }
    loadList('s' + gid, '/guilds/' + gid + '/stickers', function (err, data) {
      var list = err ? [] : (data || []).filter(function (x) { return x.available !== false; });
      cache.stickers[gid] = list;
      list.forEach(function (x) { cache.stickerIndex[x.id] = x; });
    }, cb);
  }

  function fetchPacks(cb) {
    ensureCaches();
    if (cache.packs) { if (cb) cb(); return; }
    loadList('packs', '/sticker-packs', function (err, data) {
      var packs = (!err && data && (data.sticker_packs || data)) || [];
      cache.packs = [];
      packs.forEach(function (p) {
        (p.stickers || []).forEach(function (x) { cache.stickerIndex[x.id] = x; });
        cache.packs.push({ name: p.name, stickers: p.stickers || [] });
      });
    }, cb);
  }

  // Every server's emoji, a few requests at a time, for the "search all servers" tab.
  function loadAllEmojis(cb) {
    ensureCaches();
    if (cache.loadAll) { cache.loadAll.cb = cb; return; }
    var gs = (cache.guilds || []).filter(function (g) { return !cache.emojis[g.id]; });
    var st = cache.loadAll = { n: 0, total: gs.length, done: !gs.length, cb: cb };
    var idx = 0, active = 0;
    function next() {
      while (active < 3 && idx < gs.length) {
        (function (g) {
          active++; idx++;
          fetchEmojis(g.id, function () {
            active--; st.n++;
            if (st.n >= st.total) st.done = true;
            if (st.cb) st.cb();
            next();
          });
        })(gs[idx]);
      }
    }
    next();
  }

  /* ---- fakenitro ---- */

  function emojiLink(id, name, anim) {
    return 'https://cdn.discordapp.com/emojis/' + id + '.' + (anim ? 'gif' : 'webp') + '?size=48&quality=lossless&name=' + encodeURIComponent(name);
  }
  function stickerLink(st) {
    return 'https://media.discordapp.net/stickers/' + st.id + '.' + (st.format_type === 4 ? 'gif' : 'png') + '?size=160&name=' + encodeURIComponent(st.name || 'sticker');
  }
  // Emoji from other servers are only real emoji for Nitro users. Everyone else gets them as image links,
  // which Discord shows as pictures. Emoji from the current server (or any, with Nitro) stay normal.
  function fakeNitroText(text, c) {
    if (!text || hasNitro()) return text;
    ensureCaches();
    return text.replace(/<(a?):(\w+):(\d+)>/g, function (m, anim, name, id) {
      if (c && c.gid !== '@me' && cache.emojiGuild[id] === c.gid) return m;
      return emojiLink(id, name, !!anim) + ' ';
    });
  }

  /* ---- favorite GIFs (stored in your account's settings as a protobuf) ---- */

  function b64ToBytes(b64) {
    var bin = atob(String(b64 || '').replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+\/=]/g, ''));
    var out = [], i;
    for (i = 0; i < bin.length; i++) out.push(bin.charCodeAt(i));
    return out;
  }
  function pbVarint(b, i) {
    var v = 0, mul = 1, byte;
    do {
      if (i >= b.length) throw new Error('eof');
      byte = b[i++];
      v += (byte & 0x7f) * mul;
      mul *= 128;
    } while (byte & 0x80);
    return { v: v, i: i };
  }
  function pbFields(b, s0, e0) {
    var out = [], i = s0, r, key, len, f, w;
    while (i < e0) {
      r = pbVarint(b, i); i = r.i; key = r.v;
      f = Math.floor(key / 8); w = key % 8;
      if (w === 0) { r = pbVarint(b, i); i = r.i; out.push({ f: f, w: 0, v: r.v }); }
      else if (w === 2) {
        r = pbVarint(b, i); i = r.i; len = r.v;
        if (i + len > e0) throw new Error('len');
        out.push({ f: f, w: 2, s: i, e: i + len }); i += len;
      }
      else if (w === 1) i += 8;
      else if (w === 5) i += 4;
      else throw new Error('wire');
    }
    return out;
  }
  function pbString(b, s0, e0) {
    var str = '', i;
    for (i = s0; i < e0; i++) str += String.fromCharCode(b[i]);
    try { return decodeURIComponent(escape(str)); } catch (x) { return str; }
  }
  // FrecencyUserSettings.favorite_gifs (field 2) -> FavoriteGIFs.gifs (field 1, a map) -> FavoriteGIF {format, src, width, height, order}
  function decodeFavGifs(b64) {
    var b = b64ToBytes(b64), list = [];
    pbFields(b, 0, b.length).forEach(function (top) {
      if (top.f !== 2 || top.w !== 2) return;
      pbFields(b, top.s, top.e).forEach(function (ent) {
        if (ent.f !== 1 || ent.w !== 2) return;
        pbFields(b, ent.s, ent.e).forEach(function (x) {
          if (x.f !== 2 || x.w !== 2) return;
          var g = { format: 0, src: '', width: 0, height: 0, order: 0 };
          pbFields(b, x.s, x.e).forEach(function (y) {
            if (y.f === 1 && y.w === 0) g.format = y.v;
            else if (y.f === 2 && y.w === 2) g.src = pbString(b, y.s, y.e);
            else if (y.f === 3 && y.w === 0) g.width = y.v;
            else if (y.f === 4 && y.w === 0) g.height = y.v;
            else if (y.f === 5 && y.w === 0) g.order = y.v;
          });
          if (g.src) list.push(g);
        });
      });
    });
    list.sort(function (p1, p2) { return p2.order - p1.order; });
    return list;
  }

  function loadGifFavs(cb) {
    gifFavs.cb = cb;
    if (gifFavs.loading) return;
    gifFavs.loading = true;
    api('GET', '/users/@me/settings-proto/2', null, function (err, data) {
      gifFavs.loading = false; gifFavs.loaded = true;
      if (err) {
        gifFavs.error = errText(err);
      } else {
        try { gifFavs.list = decodeFavGifs(data && data.settings); gifFavs.error = null; }
        catch (e) { gifFavs.error = 'Couldn\u2019t read your favorites from Discord.'; }
      }
      if (gifFavs.cb) gifFavs.cb();
    });
  }

  /* ---- picker UI ---- */

  function emojiCell(e) {
    var m = CUSTOM_RE.exec(e);
    var body = m
      ? '<img class="emoji big" src="' + esc(proxied('https://cdn.discordapp.com/emojis/' + m[3] + (m[1] ? '.gif' : '.png') + '?size=48')) + '" alt=":' + esc(m[2]) + ':">'
      : glyph(e);
    return '<span class="em" title="' + (m ? ':' + esc(m[2]) + ':' : '') + '" data-act="pickemoji" data-e="' + esc(encodeURIComponent(e)) + '">' + body + '</span>';
  }
  function emojiCode(x) { return '<' + (x.animated ? 'a' : '') + ':' + x.name + ':' + x.id + '>'; }

  function stickerUrl(st, size) {
    return proxied('https://media.discordapp.net/stickers/' + st.id + '.' + (st.format_type === 4 ? 'gif' : 'png') + '?size=' + (size || 96));
  }
  function stickerShown(st) { return st.format_type !== 3; }   // Lottie (animated vector) stickers can't be drawn here
  function stickerCell(st) {
    return '<span class="st" data-act="picksticker" data-sid="' + st.id + '"><img src="' + esc(stickerUrl(st, 96)) + '" alt="' + esc(st.name) + '" title="' + esc(st.name) + '"></span>';
  }

  function gifKind(src) {
    if (/\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(src)) return 'v';
    if (/\.(gif|webp|png|jpe?g|apng)(\?|#|$)/i.test(src)) return 'i';
    return 'x';
  }
  function gifTile(g, i) {
    var url = String(g.src).replace(/^http:/, 'https:'), k = gifKind(url), inner;
    if (k === 'x' && g.format === 1) k = 'i';
    if (k === 'i') inner = '<img src="' + esc(url) + '" alt="GIF">';
    else if (k === 'v') inner = '<video muted preload="metadata" playsinline webkit-playsinline src="' + esc(url) + '#t=0.1"></video>';
    else inner = '<span class="gf-ph">GIF</span>';
    return '<span class="gf" data-act="pickgif" data-i="' + i + '">' + inner + '</span>';
  }

  function guildTabList(c) {
    var out = [], cur = null;
    (cache.guilds || []).forEach(function (g) { if (g.id === c.gid) cur = g; });
    if (cur) out.push(cur);
    (cache.guilds || []).forEach(function (g) { if (g.id !== c.gid) out.push(g); });
    return out;
  }
  function guildTabLabel(g) {
    return g.icon
      ? '<img class="gi" src="' + esc(guildIcon(g)) + '" alt="' + esc(g.name) + '" title="' + esc(g.name) + '">'
      : '<span class="ga" title="' + esc(g.name) + '">' + esc(acronym(g.name).slice(0, 2)) + '</span>';
  }

  function pickerTabs(c, pk) {
    var tabs = [];
    if (pk.kind === 'emoji') {
      if (recent.length) tabs.push(['recent', 'Recent']);
      EMOJI_CATS.forEach(function (cat, i) { tabs.push([String(i), glyph(cat[0])]); });
      tabs.push(['search', '&#128269;']);
    }
    if (pk.kind !== 'gif') guildTabList(c).forEach(function (g) { tabs.push(['g:' + g.id, guildTabLabel(g)]); });
    if (pk.kind === 'sticker') tabs.push(['packs', 'Discord']);
    return tabs;
  }

  function defaultTab(c, kind) {
    if (kind === 'emoji') return recent.length ? 'recent' : '0';
    if (kind === 'sticker') return c.gid !== '@me' ? 'g:' + c.gid : 'packs';
    return 'favs';
  }

  function emojiGridHtml(c, pk, redraw) {
    var tab = pk.tab, list, st, note = '';
    if (tab === 'recent') list = recent;
    else if (tab === 'search') {
      loadAllEmojis(redraw);
      st = cache.loadAll;
      if (st && !st.done) note = '<div class="pk-note">Loading servers\u2026 ' + st.n + '/' + st.total + '</div>';
      var q = String(pk.q || '').toLowerCase().replace(/^:|:$/g, '');
      if (q.length < 2) return note + '<div class="pk-note">Type at least 2 letters to search emoji from every server you\u2019re in.</div>';
      var all = [];
      (cache.guilds || []).forEach(function (g) { (cache.emojis[g.id] || []).forEach(function (x) { all.push(x); }); });
      list = all.filter(function (x) { return x.name.toLowerCase().indexOf(q) > -1; }).slice(0, 80).map(emojiCode);
      if (!list.length) return note + '<div class="pk-note">No matches' + (st && !st.done ? ' yet' : '') + '.</div>';
      return note + list.map(emojiCell).join('');
    } else if (tab.indexOf('g:') === 0) {
      var gid = tab.slice(2);
      if (!cache.emojis[gid]) { fetchEmojis(gid, redraw); return '<div class="pk-note">Loading\u2026</div>'; }
      list = cache.emojis[gid].map(emojiCode);
      if (!list.length) return '<div class="pk-note">This server has no custom emoji.</div>';
      if (!hasNitro() && pk.mode === 'compose' && gid !== c.gid) note = '<div class="pk-note small">From another server: sent as an image link.</div>';
      return note + list.map(emojiCell).join('');
    } else list = (EMOJI_CATS[parseInt(tab, 10)] || EMOJI_CATS[0])[2];
    return list.map(emojiCell).join('');
  }

  function stickerGridHtml(c, pk, redraw) {
    var tab = pk.tab, h = '';
    if (tab === 'packs') {
      if (!cache.packs) { fetchPacks(redraw); return '<div class="pk-note">Loading\u2026</div>'; }
      cache.packs.forEach(function (p) {
        var l = p.stickers.filter(stickerShown);
        if (l.length) h += '<div class="pk-cat">' + esc(p.name) + '</div>' + l.map(stickerCell).join('');
      });
      return h || '<div class="pk-note">No sticker packs available.</div>';
    }
    var gid = tab.slice(2);
    if (!cache.stickers[gid]) { fetchStickers(gid, redraw); return '<div class="pk-note">Loading\u2026</div>'; }
    var list = cache.stickers[gid].filter(stickerShown);
    if (!list.length) return '<div class="pk-note">No stickers in this server.</div>';
    if (!hasNitro() && gid !== c.gid) h = '<div class="pk-note small">From another server: sent as an image link.</div>';
    return h + list.map(stickerCell).join('');
  }

  function gifGridHtml(c, pk, redraw) {
    if (!pingsAvailable()) return '<div class="pk-note">Favorite GIFs live in a user account. Bot tokens don\u2019t have any.</div>';
    if (!gifFavs.loaded) { loadGifFavs(redraw); return '<div class="pk-note">Loading your favorite GIFs\u2026</div>'; }
    if (gifFavs.error) return '<div class="pk-note">' + esc(gifFavs.error) + '</div><div class="gf-more"><button type="button" class="btn grey" data-act="retrygifs">Try again</button></div>';
    if (!gifFavs.list.length) return '<div class="pk-note">No favorite GIFs found on your account. Star a GIF in Discord and it will show up here.</div>';
    var n = Math.min(pk.gifShown, gifFavs.list.length), h = '', i;
    for (i = 0; i < n; i++) h += gifTile(gifFavs.list[i], i);
    if (n < gifFavs.list.length) h += '<div class="gf-more"><button type="button" class="btn grey" data-act="moregifs">Show more (' + (gifFavs.list.length - n) + ')</button></div>';
    return h;
  }

  function fillGrid() {
    var c = chat, pk = c && c.picker, g = $('pk_grid');
    if (!pk || !g) return;
    function redraw() { if (chat === c && c.picker === pk) fillGrid(); }
    g.innerHTML = pk.kind === 'gif' ? gifGridHtml(c, pk, redraw) : (pk.kind === 'sticker' ? stickerGridHtml(c, pk, redraw) : emojiGridHtml(c, pk, redraw));
  }

  function closePicker() {
    var c = chat; if (c) c.picker = null;
    var p = $('picker'); if (p && p.parentNode) p.parentNode.removeChild(p);
    adjustPad();
  }

  function togglePicker(mode, mid) {
    var c = chat; if (!c) return;
    closeSheet();
    if (c.picker && mode === 'compose' && c.picker.mode === 'compose') return closePicker();
    var kind = (mode === 'compose' && c.lastKind) || 'emoji';
    c.picker = { mode: mode, mid: mid || null, kind: kind, tab: defaultTab(c, kind), q: '', gifShown: 12 };
    renderPicker();
    if (!cache.guilds) ensureGuilds(function () { if (chat === c && c.picker) renderPicker(); });
  }

  function renderPicker() {
    var c = chat, pk = c && c.picker, comp = $('composer');
    if (!pk || !comp) return;
    var old = $('picker'); if (old && old.parentNode) old.parentNode.removeChild(old);
    var h = '<div class="pk-head">';
    if (pk.mode === 'react') h += '<span class="pk-title">Pick a reaction</span>';
    else {
      [['emoji', 'Emoji'], ['gif', 'GIFs'], ['sticker', 'Stickers']].forEach(function (k) {
        h += '<span class="pk-seg' + (pk.kind === k[0] ? ' sel' : '') + '" data-act="pickerkind" data-kind="' + k[0] + '">' + k[1] + '</span>';
      });
    }
    h += '<span class="pk-close" data-act="closepicker">&times;</span></div>';
    var tabs = pickerTabs(c, pk);
    if (tabs.length) {
      h += '<div class="pk-tabs">';
      tabs.forEach(function (t) {
        h += '<span class="pk-tab' + (pk.tab === t[0] ? ' sel' : '') + '" data-act="pickertab" data-tab="' + esc(t[0]) + '">' + t[1] + '</span>';
      });
      h += '</div>';
    }
    if (pk.kind === 'emoji' && pk.tab === 'search') {
      h += '<div class="pk-search"><input class="field" id="pk_q" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" placeholder="Search emoji in all your servers"></div>';
    }
    var ph = Math.max(110, Math.min(190, Math.round((window.innerHeight || 600) * 0.32)));
    h += '<div class="pk-grid" id="pk_grid" style="height:' + ph + 'px"></div>';
    if (pk.kind === 'emoji' && S.emoji !== 'image' && pk.tab !== 'recent') h += '<div class="pk-note small">Seeing boxes? Settings &gt; Emoji style &gt; Images.</div>';
    var div = document.createElement('div');
    div.id = 'picker'; div.className = 'picker'; div.innerHTML = h;
    comp.insertBefore(div, comp.firstChild);
    var q = $('pk_q'); if (q) q.value = pk.q || '';
    fillGrid();
    adjustPad();
  }

  function insertAtCursor(str) {
    var ta = $('input'); if (!ta) return;
    var v = ta.value, st = v.length, en = v.length;
    try { if (typeof ta.selectionStart === 'number') { st = ta.selectionStart; en = ta.selectionEnd; } } catch (e) {}
    ta.value = v.slice(0, st) + str + v.slice(en);
    var pos = st + str.length;
    try { ta.setSelectionRange(pos, pos); } catch (e2) {}
    autosize();
  }

  function pickEmoji(e) {
    var c = chat; if (!c || !c.picker) return;
    var i = recent.indexOf(e); if (i > -1) recent.splice(i, 1);
    recent.unshift(e); recent = recent.slice(0, 24);
    sset('dl_recent', JSON.stringify(recent));
    if (c.picker.mode === 'react') {
      var m = CUSTOM_RE.exec(e), mid = c.picker.mid;
      closePicker();
      toggleReaction(mid, m ? m[2] + ':' + m[3] : e);
    } else {
      insertAtCursor(e);
    }
  }

  // Sends straight away (GIFs and stickers don't wait for the Send button), keeping any reply that is pending.
  function quickSend(c, content, extra, onError) {
    if (!c || c.sending) return;
    var body = extra || {};
    if (content) body.content = content;
    if (c.reply) {
      body.message_reference = { message_id: c.reply.id, channel_id: c.cid, fail_if_not_exists: false };
      if (c.gid !== '@me') body.message_reference.guild_id = c.gid;
      body.allowed_mentions = { parse: ['users', 'roles', 'everyone'], replied_user: c.ping };
    }
    c.sending = true;
    api('POST', '/channels/' + c.cid + '/messages', body, function (err, data) {
      c.sending = false;
      if (chat !== c) return;
      if (err) { if (onError && onError(err)) return; return toast(errText(err)); }
      c.reply = null; updateBar();
      if (c.detached) { c.detached = false; c.loaded = false; c.scrollNext = true; setBanner(''); fetchLatest(c); return; }
      if (data && !c.messages.some(function (m) { return m.id === data.id; })) c.messages.push(data);
      c.scrollNext = true;
      renderMessages(c, true);
      markSeen(c);
      schedule(c);
    });
  }

  function pickSticker(sid) {
    var c = chat; ensureCaches();
    var st = cache.stickerIndex[sid];
    if (!c || !st) return;
    closePicker();
    var real = !st.guild_id || st.guild_id === c.gid || hasNitro();
    function fake() { quickSend(c, stickerLink(st), null, null); }
    if (!real) return fake();
    // Try a real sticker first; if Discord refuses (it needs Nitro or the sticker's own server), fall back to the image link.
    quickSend(c, '', { sticker_ids: [st.id] }, function (err) {
      if (err.status === 400 || err.status === 403) { fake(); return true; }
      return false;
    });
  }

  document.addEventListener('input', function (e) {
    var t = (e || window.event).target || (e || window.event).srcElement;
    if (t && t.id === 'pk_q' && chat && chat.picker) { chat.picker.q = t.value; fillGrid(); }
  }, false);

  /* ------------------------------------------------------------------ message search */

  function hilite(text, q) {
    var words = String(q || '').split(/\s+/).filter(function (w) { return w; }).slice(0, 5);
    if (!words.length) return esc(text);
    var re = new RegExp('(' + words.map(function (w) { return w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }).join('|') + ')', 'gi');
    var parts = text.split(re), out = '', i;
    for (i = 0; i < parts.length; i++) out += i % 2 ? '<mark>' + esc(parts[i]) + '</mark>' : esc(parts[i]);
    return out;
  }

  function viewSearch(gid, cid) {
    var ok = /^\d+$/;
    if (!(gid === '@me' || ok.test(gid || ''))) { location.hash = '#/'; return; }
    var chId = ok.test(cid || '') ? cid : null;
    var token = ++gen;
    if (!searchState || searchState.gid !== gid || searchState.cid !== chId) {
      searchState = { gid: gid, cid: chId, q: '', scope: chId ? 'channel' : 'server', has: '', pinned: false, results: [], total: 0, offset: 0, loading: false, msg: '', done: false, searched: false };
    }
    renderSearch();
    if (gid !== '@me' && !cache.channels[gid] && pingsAvailable()) {
      api('GET', '/guilds/' + gid + '/channels', null, function (err, data) {
        if (err) return;
        cache.channels[gid] = data || [];
        if (gen === token) renderSearchResults();
      });
    }
  }

  function renderSearch() {
    var s = searchState;
    var back = s.cid ? '#/c/' + s.gid + '/' + s.cid : '#/g/' + s.gid;
    var h = '<div class="set-wrap"><div class="set-head"><a href="' + back + '">&#8249;</a> Search</div>';
    if (!pingsAvailable()) {
      app.innerHTML = h + '<div class="empty">Search needs a user account. Bot tokens can\u2019t search messages.</div></div>';
      return;
    }
    if (s.gid === '@me' && !s.cid) {
      app.innerHTML = h + '<div class="empty">Open a conversation first, then use its search button.</div></div>';
      return;
    }
    h += '<form id="searchform"><input class="field" id="sq" type="text" autocomplete="off" autocapitalize="off" placeholder="Search messages" value="' + esc(s.q) + '">';
    if (s.gid !== '@me' && s.cid) h += '<select class="field" id="sscope">' + optionsHtml([['channel', 'This channel'], ['server', 'Whole server']], s.scope) + '</select>';
    h += '<select class="field" id="shas">' + optionsHtml([['', 'Any message'], ['link', 'Has a link'], ['image', 'Has an image'], ['video', 'Has a video'], ['sound', 'Has audio'], ['file', 'Has a file'], ['embed', 'Has an embed']], s.has) + '</select>';
    h += '<label class="chk" style="display:block;margin:0 0 12px"><input type="checkbox" id="spin"' + (s.pinned ? ' checked' : '') + '> Pinned messages only</label>';
    h += '<button class="btn block" type="submit">Search</button></form><div id="sresults"></div></div>';
    app.innerHTML = h;
    $('searchform').onsubmit = function () { runSearch(true); return false; };
    renderSearchResults();
  }

  function runSearch(fresh, tries) {
    var s = searchState; if (!s || s.loading) return;
    if (fresh) {
      s.q = trim($('sq').value);
      var sc = $('sscope');
      s.scope = sc ? sc.value : (s.cid ? 'channel' : 'server');
      s.has = $('shas').value; s.pinned = $('spin').checked;
      s.results = []; s.offset = 0; s.total = 0; s.searched = true; s.msg = ''; s.done = false;
    }
    if (!s.q && !s.has && !s.pinned) { s.msg = 'Type something to search for.'; s.searched = false; return renderSearchResults(); }
    var path, qs = [];
    if (s.gid === '@me') path = '/channels/' + s.cid + '/messages/search';
    else { path = '/guilds/' + s.gid + '/messages/search'; if (s.scope === 'channel' && s.cid) qs.push('channel_id=' + s.cid); }
    if (s.q) qs.push('content=' + encodeURIComponent(s.q));
    if (s.has) qs.push('has=' + s.has);
    if (s.pinned) qs.push('pinned=true');
    qs.push('sort_by=timestamp', 'sort_order=desc');
    if (s.offset) qs.push('offset=' + s.offset);
    s.loading = true; s.msg = '';
    renderSearchResults();
    var token = gen;
    api('GET', path + '?' + qs.join('&'), null, function (err, data) {
      if (searchState !== s || gen !== token) return;
      s.loading = false;
      if (err) { s.msg = err.status === 403 ? 'You can\u2019t search here.' : errText(err); return renderSearchResults(); }
      if (data && data.code === 110000) {   // 202: Discord is still building the search index
        if ((tries || 0) >= 4) { s.msg = 'Discord hasn\u2019t finished indexing yet. Try again in a moment.'; return renderSearchResults(); }
        s.loading = true; s.msg = 'Discord is indexing messages\u2026 retrying';
        renderSearchResults();
        setTimeout(function () {
          if (searchState !== s || gen !== token) return;
          s.loading = false; s.msg = '';
          runSearch(false, (tries || 0) + 1);
        }, Math.max(0.2, Math.min(8, data.retry_after || 2)) * 1000);
        return;
      }
      var groups = (data && data.messages) || [];
      groups.forEach(function (g) {
        var hit = null, i;
        for (i = 0; i < g.length; i++) if (g[i].hit) hit = g[i];
        hit = hit || g[0];
        if (hit) s.results.push(hit);
      });
      s.offset += groups.length;
      s.total = (data && data.total_results) || 0;
      s.done = !groups.length || s.offset >= s.total;
      renderSearchResults();
    });
  }

  function renderSearchResults() {
    var box = $('sresults'), s = searchState;
    if (!box || !s) return;
    var h = '';
    if (s.msg) h += '<div class="empty">' + esc(s.msg) + '</div>';
    if (s.searched && !s.loading && !s.msg && !s.results.length) h += '<div class="empty">No messages found.</div>';
    if (s.results.length) h += '<p class="help">' + s.total + ' result' + (s.total === 1 ? '' : 's') + '. Tap one to jump to it.</p>';
    s.results.forEach(function (m) {
      var meta = channelMeta(m.channel_id);
      var where = meta ? ((meta.dm || meta.type === 1 || meta.type === 3) ? '@' : '#') + meta.name : (s.gid === '@me' ? 'this chat' : 'a channel');
      var body = plainText(m).slice(0, 300) || '(attachment)';
      h += '<a class="ping-item" href="#/c/' + s.gid + '/' + m.channel_id + '/' + m.id + '">' +
        '<img class="av" src="' + esc(avatarUrl(m.author || {}, 64)) + '" alt="" width="36" height="36">' +
        '<div class="pi-top"><b>' + esc(userName(m.author)) + '</b> in <b>' + esc(where) + '</b>' + (m.pinned ? ' \u00B7 pinned' : '') +
        ' <span class="time">' + fmtStamp(parseTs(m.timestamp)) + '</span></div>' +
        '<div class="pi-body">' + hilite(body, s.q) + '</div></a>';
    });
    if (s.loading && !s.msg) h += '<div class="empty">Searching\u2026</div>';
    if (!s.loading && !s.done && s.results.length) h += '<button type="button" class="btn grey block" data-act="searchmore">Load more</button>';
    box.innerHTML = h;
  }

  /* ------------------------------------------------------------------ settings */

  function optionsHtml(opts, cur) {
    return opts.map(function (o) {
      return '<option value="' + esc(o[0]) + '"' + (String(o[0]) === String(cur) ? ' selected' : '') + '>' + esc(o[1]) + '</option>';
    }).join('');
  }

  function viewSettings() {
    var last = sget('dl_lastguild') || '@me';
    app.innerHTML =
      '<div class="set-wrap"><div class="set-head"><a href="#/g/' + esc(last) + '">&#8249;</a> Settings</div>' +
      '<div class="set-who"><img src="' + esc(avatarUrl(me, 64)) + '" alt=""> <b>' + esc(userName(me)) + '</b>' + (auth.isBot ? ' (bot)' : '') + '</div>' +
      '<label class="lbl" for="set_theme">Theme</label><select class="field" id="set_theme">' + optionsHtml([['dark', 'Dark'], ['light', 'Light'], ['amoled', 'AMOLED black']], S.theme) + '</select>' +
      '<label class="lbl" for="set_fontSize">Text size</label><select class="field" id="set_fontSize">' + optionsHtml([[13, 'Small'], [15, 'Normal'], [17, 'Large'], [19, 'Extra large']], S.fontSize) + '</select>' +
      '<label class="lbl" for="set_images">Images</label><select class="field" id="set_images">' + optionsHtml([['on', 'Load automatically'], ['tap', 'Tap to load (saves data)'], ['off', 'Never load']], S.images) + '</select>' +
      '<label class="lbl" for="set_emoji">Emoji style</label><select class="field" id="set_emoji">' + optionsHtml([['native', 'Device font'], ['image', 'Images (if emoji show as boxes)']], S.emoji) + '</select>' +
      '<label class="lbl" for="set_limit">Messages to load</label><select class="field" id="set_limit">' + optionsHtml([[20, '20'], [40, '40'], [75, '75'], [100, '100']], S.limit) + '</select>' +
      '<label class="lbl" for="set_poll">Refresh every</label><select class="field" id="set_poll">' + optionsHtml([[3, '3 seconds'], [5, '5 seconds'], [10, '10 seconds'], [20, '20 seconds']], S.poll) + '</select>' +
      '<label class="chk" style="display:block;margin:0 0 16px"><input type="checkbox" id="set_enterSends"' + (S.enterSends ? ' checked' : '') + '> Enter key sends the message</label>' +
      '<p class="help">Advanced (leave blank to use the site defaults)</p>' +
      '<label class="lbl" for="set_apiBase">API address</label><input class="field" id="set_apiBase" type="text" autocapitalize="off" autocorrect="off" value="' + esc(S.apiBase) + '" placeholder="' + esc(CFG.apiBase || '') + '">' +
      '<label class="lbl" for="set_imgBase">Image proxy prefix (or \u201Cnone\u201D)</label><input class="field" id="set_imgBase" type="text" autocapitalize="off" autocorrect="off" value="' + esc(S.imgBase) + '" placeholder="' + esc(CFG.imgBase || '') + '">' +
      '<button class="btn red block" data-act="logout">Log out</button></div>';
  }

  document.addEventListener('change', function (e) {
    var t = (e || window.event).target || (e || window.event).srcElement;
    if (!t || !t.id || t.id.indexOf('set_') !== 0) return;
    var key = t.id.slice(4), v = t.type === 'checkbox' ? t.checked : t.value;
    if (key === 'fontSize' || key === 'limit' || key === 'poll') v = parseInt(v, 10);
    S[key] = v;
    saveSettings();
    applyTheme();
  }, false);

  /* ------------------------------------------------------------------ boot */

  document.addEventListener('click', onClick, false);
  window.addEventListener('hashchange', route, false);
  window.addEventListener('resize', adjustPad, false);
  applyTheme();
  route();
})();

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
    var d = { theme: 'dark', fontSize: 15, limit: 40, poll: 5, images: 'on', enterSends: !('ontouchstart' in window), apiBase: '', imgBase: '' };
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
  var cache = { guilds: null, dms: null, channels: {}, roles: {} };
  var chat = null;
  var gen = 0;
  var retryFn = null;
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
  function sizedUrl(url, d, type) {
    if (!d || !url) return url;
    var fmt = type === 'image/gif' ? '' : ((type === 'image/png' || type === 'image/webp') ? '&format=png' : '&format=jpeg');
    return url + (url.indexOf('?') > -1 ? '&' : '?') + 'width=' + d.w + '&height=' + d.h + fmt;
  }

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
      case 'c':
        if ((parts[1] === '@me' || okId.test(parts[1] || '')) && okId.test(parts[2] || '')) return viewChat(parts[1], parts[2]);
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
    cache = { guilds: null, dms: null, channels: {}, roles: {} };
    sdel('dl_auth');
    pendingLoginMsg = msg || '';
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
    renderHome(gid);
    if (gid === '@me') {
      api('GET', '/users/@me/channels', null, function (err, data) {
        if (gen !== token || err) return;
        cache.dms = (data || []).sort(function (a, b) { return cmpId(b.last_message_id, a.last_message_id); });
        renderHome(gid);
      });
    } else {
      api('GET', '/guilds/' + gid + '/channels', null, function (err, data) {
        if (gen !== token) return;
        if (err) { cache.channels[gid] = cache.channels[gid] || []; if (!cache.channels[gid].length) toast(errText(err)); renderHome(gid); return; }
        cache.channels[gid] = data || [];
        renderHome(gid);
      });
    }
  }

  function renderHome(gid) {
    var y = window.pageYOffset || 0;
    var h = '<div class="home"><div class="rail">';
    h += '<a class="rail-item dm' + (gid === '@me' ? ' sel' : '') + '" href="#/g/@me">DMs</a><div class="sep"></div>';
    var guild = null;
    cache.guilds.forEach(function (g) {
      if (g.id === gid) guild = g;
      h += '<a class="rail-item' + (g.id === gid ? ' sel' : '') + '" href="#/g/' + g.id + '" title="' + esc(g.name) + '">' +
        (g.icon ? '<img src="' + esc(guildIcon(g)) + '" alt="" width="48" height="48">' : esc(acronym(g.name))) + '</a>';
    });
    h += '<div class="sep"></div><a class="rail-item gear" href="#/settings">&#9881;</a></div><div class="panel">';
    h += '<div class="panel-head">' + (gid === '@me' ? 'Direct Messages' : esc(guild ? guild.name : 'Server')) + '</div>';
    h += gid === '@me' ? dmListHtml() : channelListHtml(gid);
    h += '</div><div class="clear"></div></div>';
    app.innerHTML = h;
    // Fill the screen so the panel colour reaches the bottom (vh units don't exist on Android < 4.4).
    if (app.firstChild && app.firstChild.style) app.firstChild.style.minHeight = (window.innerHeight || 600) + 'px';
    window.scrollTo(0, y);
  }

  function dmListHtml() {
    if (!cache.dms) return '<div class="empty">Loading\u2026</div>';
    if (!cache.dms.length) return '<div class="empty">No direct messages' + (auth && auth.isBot ? ' (bots cannot see DMs).' : '.') + '</div>';
    return cache.dms.map(function (c) {
      var first = (c.recipients && c.recipients[0]) || null;
      var pic = (c.type === 1 && first)
        ? '<img src="' + esc(avatarUrl(first, 64)) + '" alt="">'
        : '<span class="rail-item ph" style="display:inline-block;width:32px;height:32px;line-height:32px;border-radius:16px;margin:0 10px 0 0;font-size:12px;background:#5865f2;color:#fff;text-align:center;vertical-align:middle">' + esc(acronym(dmName(c)).charAt(0)) + '</span>';
      return '<a class="ch dmrow' + (isUnread(c) ? ' unread' : '') + '" href="#/c/@me/' + c.id + '">' + pic + esc(dmName(c)) + '</a>';
    }).join('');
  }

  function channelListHtml(gid) {
    var chs = cache.channels[gid];
    if (!chs) return '<div class="empty">Loading channels\u2026</div>';
    var texts = chs.filter(function (c) { return c.type === 0 || c.type === 5; }).sort(sortByPos);
    var cats = chs.filter(function (c) { return c.type === 4; }).sort(sortByPos);
    function row(c) {
      return '<a class="ch' + (isUnread(c) ? ' unread' : '') + '" href="#/c/' + gid + '/' + c.id + '"><span class="hash">#</span>' + esc(c.name) + '</a>';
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

  function viewChat(gid, cid) {
    var c = chat = {
      gid: gid, cid: cid, gen: ++gen, messages: [], hasMore: true, loaded: false, sig: '', fails: 0,
      reply: null, edit: null, ping: true, file: null, lastTyping: 0, sending: false, scrollNext: true, anchor: null, timer: null
    };
    var info = findChannel(gid, cid);
    var title = info ? channelTitle(info) : '#channel';
    var canUpload = typeof FormData !== 'undefined' && typeof File !== 'undefined';

    app.innerHTML =
      '<div class="chat-head"><a class="back" href="#/g/' + gid + '">&#8249;</a><span id="ctitle">' + esc(title) + '</span></div>' +
      '<div id="banner" class="banner hide"></div>' +
      '<div class="msgs" id="msgs"><div class="empty">Loading messages\u2026</div></div>' +
      '<div class="composer" id="composer"><div id="cbar" class="cbar hide"></div><div class="crow">' +
      (canUpload ? '<div class="c-btn"><button type="button" class="cbtn" data-act="attach">+</button></div>' : '') +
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
    var delay = Math.max(2, S.poll) * 1000 * (1 + Math.min(c.fails, 4));
    c.timer = setTimeout(function () {
      if (chat !== c) return;
      if (document.hidden) { schedule(c); return; }
      fetchLatest(c);
    }, delay);
  }

  function setBanner(text) {
    var b = $('banner'); if (!b) return;
    if (text) { b.innerHTML = esc(text); removeClass(b, 'hide'); } else { addClass(b, 'hide'); }
  }

  function fetchLatest(c) {
    api('GET', '/channels/' + c.cid + '/messages?limit=' + S.limit, null, function (err, data) {
      if (chat !== c) return;
      if (err) return chatError(c, err);
      c.fails = 0; setBanner('');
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
    return { users: users, roles: cache.roles[c.gid] || {}, channels: channels, img: proxied };
  }

  function renderMessages(c, force) {
    var sig = c.messages.map(function (m) { return m.id + ':' + (m.edited_timestamp || '') + ':' + reactSig(m) + ':' + (m.embeds ? m.embeds.length : 0); }).join('|') + '#' + c.hasMore;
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

  function snippet(text, n) {
    return String(text || '').replace(/\s+/g, ' ').slice(0, n || 80);
  }

  function mediaHtml(o) {
    if (S.images === 'off') return '<a href="' + esc(o.link || o.url) + '" target="_blank">' + esc(o.label || 'Image') + '</a>';
    var d = fit(o.w, o.h, maxImg());
    var src = proxied(sizedUrl(o.url, d, o.type));
    if (S.images === 'tap') {
      return '<span class="imgph" data-act="loadimg" data-src="' + esc(src) + '" data-w="' + (d ? d.w : '') + '" data-h="' + (d ? d.h : '') + '" data-cls="' + esc(o.cls || '') + '">Tap to load image</span>';
    }
    return '<a href="' + esc(proxied(o.link || o.url)) + '" target="_blank"><img' + (o.cls ? ' class="' + o.cls + '"' : '') + ' src="' + esc(src) + '"' + (d ? ' width="' + d.w + '" height="' + d.h + '"' : '') + ' alt=""></a>';
  }

  function attHtml(a) {
    var isImg = (a.content_type && a.content_type.indexOf('image/') === 0) || (!a.content_type && a.width && a.height);
    if (isImg) {
      return '<div class="att">' + mediaHtml({ url: a.proxy_url || a.url, link: a.url, w: a.width, h: a.height, type: a.content_type, label: a.filename }) + '</div>';
    }
    var kb = a.size ? (a.size > 1048576 ? (a.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(a.size / 1024)) + ' KB') : '';
    return '<a class="file" href="' + esc(a.url) + '" target="_blank">' + esc(a.filename || 'file') + (kb ? '<small>' + kb + '</small>' : '') + '</a>';
  }

  function embedHtml(e, ctx) {
    var im;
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
        : esc(r.emoji.name);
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
    var h = '<div class="msg' + (group ? '' : ' first') + (reply ? ' hasreply' : '') + '" data-mid="' + m.id + '">' + reply;
    if (!group) {
      h += '<img class="av" src="' + esc(avatarUrl(a, 64)) + '" alt="" width="40" height="40">' +
        '<div class="head"><span class="name">' + esc(userName(a)) + '</span>' + (a.bot ? '<span class="bot">BOT</span>' : '') +
        '<span class="time">' + fmtStamp(parseTs(m.timestamp)) + '</span></div>';
    }
    if (m.content || m.edited_timestamp) {
      h += '<div class="body">' + MD.render(m.content || '', ctx) + (m.edited_timestamp ? ' <span class="edited">(edited)</span>' : '') + '</div>';
    }
    (m.attachments || []).forEach(function (x) { h += attHtml(x); });
    (m.embeds || []).forEach(function (x) { h += embedHtml(x, ctx); });
    h += stickersHtml(m) + reactionsHtml(m);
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
      api('PATCH', '/channels/' + c.cid + '/messages/' + c.edit.id, { content: text }, function (err) {
        c.sending = false;
        if (chat !== c) return;
        if (err) return toast(errText(err));
        c.edit = null; ta.value = ''; autosize(); updateBar();
        fetchLatest(c);
      });
      return;
    }
    if (!hasText && !c.file) return;

    var body = { content: text };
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
    QUICK.forEach(function (e) { h += '<span data-act="quickreact" data-mid="' + mid + '" data-emoji="' + esc(encodeURIComponent(e)) + '">' + e + '</span>'; });
    h += '</div>';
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
        el.parentNode.replaceChild(img, el);
        break;
      case 'logout': logout(''); break;
      case 'loginmode': setLoginMode(el.getAttribute('data-mode')); break;
      case 'retry': if (retryFn) retryFn(); break;
    }
  }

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

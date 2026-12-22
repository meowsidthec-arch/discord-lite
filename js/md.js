/* Discord-flavoured markdown -> HTML. Plain ES5 so it runs on old Android browsers. */
(function (root) {
  'use strict';

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  var DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function clock(d, secs) {
    var h = d.getHours(), ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12; if (h === 0) h = 12;
    return h + ':' + pad(d.getMinutes()) + (secs ? ':' + pad(d.getSeconds()) : '') + ' ' + ap;
  }

  function relative(unix) {
    var diff = unix - Math.floor(new Date().getTime() / 1000);
    var past = diff < 0, s = Math.abs(diff);
    var units = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
    for (var i = 0; i < units.length; i++) {
      if (s >= units[i][1] || i === units.length - 1) {
        var n = Math.floor(s / units[i][1]);
        var label = n + ' ' + units[i][0] + (n === 1 ? '' : 's');
        return past ? label + ' ago' : 'in ' + label;
      }
    }
    return '';
  }

  function formatTimestamp(unix, style) {
    var d = new Date(unix * 1000);
    var date = (d.getMonth() + 1) + '/' + d.getDate() + '/' + d.getFullYear();
    var longDate = MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear();
    switch (style) {
      case 't': return clock(d, false);
      case 'T': return clock(d, true);
      case 'd': return date;
      case 'D': return longDate;
      case 'F': return DAYS[d.getDay()] + ', ' + longDate + ' ' + clock(d, false);
      case 'R': return relative(unix);
      default: return longDate + ' ' + clock(d, false);
    }
  }


  // Unicode emoji -> Twemoji <img> (for old devices whose fonts lack newer emoji).
  var EMOJI_RE = /(?:\uD83C[\uDDE6-\uDDFF]\uD83C[\uDDE6-\uDDFF]|(?:[\uD83C-\uD83E][\uDC00-\uDFFF](?:\uD83C[\uDFFB-\uDFFF])?|[\u00A9\u00AE\u203C\u2049\u2122\u2139\u2194-\u21AA\u231A-\u23FF\u24C2\u25AA-\u25FE\u2600-\u27BF\u2934\u2935\u2B05-\u2B55\u3030\u303D\u3297\u3299])\uFE0F?(?:\u200D(?:[\uD83C-\uD83E][\uDC00-\uDFFF]|[\u2640\u2642\u2695-\u2708\u2764])\uFE0F?)*)/g;

  function emojiImg(ch, base) {
    var cps = [], i, c, n;
    for (i = 0; i < ch.length; i++) {
      c = ch.charCodeAt(i);
      if (c >= 0xD800 && c <= 0xDBFF && i + 1 < ch.length) {
        n = ch.charCodeAt(i + 1);
        cps.push(((c - 0xD800) * 0x400 + (n - 0xDC00) + 0x10000).toString(16));
        i++;
      } else {
        cps.push(c.toString(16));
      }
    }
    var hasZwj = false;
    for (i = 0; i < cps.length; i++) if (cps[i] === '200d') hasZwj = true;
    if (!hasZwj) cps = cps.filter(function (x) { return x !== 'fe0f'; });
    return '<img class="emoji" alt="' + ch + '" src="' + base + cps.join('-') + '.png">';
  }

  function render(text, ctx) {
    ctx = ctx || {};
    var users = ctx.users || {}, roles = ctx.roles || {}, channels = ctx.channels || {};
    var stash = [];
    function hold(html) { stash.push(html); return '\u0000' + (stash.length - 1) + '\u0000'; }

    text = String(text == null ? '' : text);

    // 1. code (must come first so nothing inside gets formatted)
    text = text.replace(/```(?:([a-zA-Z0-9_+\-]+)\n)?([\s\S]*?)```/g, function (m, lang, code) {
      return hold('<pre class="codeblock"><code>' + esc(code.replace(/^\n+|\n+$/g, '')) + '</code></pre>');
    });
    text = text.replace(/``([\s\S]+?)``(?!`)|`([^`\n]+)`/g, function (m, a, b) {
      return hold('<code class="inline">' + esc(a || b) + '</code>');
    });

    // 2. mentions, emoji, timestamps (before HTML-escaping)
    text = text.replace(/<@!?(\d+)>/g, function (m, id) {
      return hold('<span class="mention">@' + esc(users[id] || 'unknown-user') + '</span>');
    });
    text = text.replace(/<@&(\d+)>/g, function (m, id) {
      return hold('<span class="mention">@' + esc(roles[id] || 'role') + '</span>');
    });
    text = text.replace(/<#(\d+)>/g, function (m, id) {
      return hold('<span class="mention">#' + esc(channels[id] || 'channel') + '</span>');
    });
    text = text.replace(/<(a?):(\w+):(\d+)>/g, function (m, anim, name, id) {
      var src = 'https://cdn.discordapp.com/emojis/' + id + '.png?size=48';
      if (ctx.img) src = ctx.img(src);
      return hold('<img class="emoji" alt=":' + esc(name) + ':" title=":' + esc(name) + ':" src="' + esc(src) + '">');
    });
    text = text.replace(/<t:(-?\d+)(?::([tTdDfFR]))?>/g, function (m, unix, style) {
      return hold('<span class="timestamp">' + esc(formatTimestamp(parseInt(unix, 10), style)) + '</span>');
    });
    text = text.replace(/@(everyone|here)\b/g, function (m, w) {
      return hold('<span class="mention">@' + w + '</span>');
    });

    // 3. escape everything else
    text = esc(text);

    // 4. links
    text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, function (m, label, url) {
      return hold('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + '</a>');
    });
    text = text.replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, function (m, url) {
      return hold('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>');
    });
    // "fakenitro": emoji and sticker image links (how non-Nitro users send them) show inline instead of as bare links
    text = text.replace(/https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/emojis\/(\d+)\.(png|webp|gif|jpg)(?:\?[^\s<\u0000]*)?/g, function (m, id, ext) {
      var nm = /name=([\w\-]+)/.exec(m);
      var src = 'https://cdn.discordapp.com/emojis/' + id + '.' + (ext === 'gif' ? 'gif' : 'png') + '?size=48';
      if (ctx.img) src = ctx.img(src);
      var label = nm ? ':' + esc(nm[1]) + ':' : 'emoji';
      return hold('<img class="emoji" alt="' + label + '" title="' + label + '" src="' + esc(src) + '">');
    });
    text = text.replace(/https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\/stickers\/(\d+)\.(png|webp|gif)(?:\?[^\s<\u0000]*)?/g, function (m, id, ext) {
      var nm = /name=([^&\s<\u0000]+)/.exec(m);
      var src = 'https://media.discordapp.net/stickers/' + id + '.' + (ext === 'gif' ? 'gif' : 'png') + '?size=160';
      if (ctx.img) src = ctx.img(src);
      var label = nm ? esc(decodeURIComponent(nm[1].replace(/\+/g, ' '))) : 'sticker';
      return hold('<img class="sticker" alt="' + label + '" title="' + label + '" src="' + esc(src) + '">');
    });
    text = text.replace(/(https?:\/\/[^\s<\u0000]+[^\s<.,;:!?)\]'"\u0000])/g, function (url) {
      return hold('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>');
    });

    // 5. inline styles
    text = text.replace(/\|\|([\s\S]+?)\|\|/g, '<span class="spoiler">$1</span>');
    text = text.replace(/\*\*\*([\s\S]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
    text = text.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/__([\s\S]+?)__/g, '<u>$1</u>');
    text = text.replace(/~~([\s\S]+?)~~/g, '<s>$1</s>');
    text = text.replace(/\*(?!\s)([^*\n]+?)\*/g, '<em>$1</em>');
    text = text.replace(/(^|[^A-Za-z0-9_])_(?!\s)([^_\n]+?)_(?![A-Za-z0-9_])/g, '$1<em>$2</em>');

    // 6. block level (quotes, headers, lists), line by line
    var lines = text.split('\n');
    var out = '', prevBlock = true, quote = null, rest = false;

    function flushQuote() {
      if (quote) { out += '<blockquote>' + quote.join('<br>') + '</blockquote>'; quote = null; prevBlock = true; }
    }

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i], m;

      if (!rest && i === 0 && /^&gt;&gt;&gt; /.test(line)) {
        rest = true;
        line = line.slice(13);
        quote = [];
        quote.push(line);
        continue;
      }
      if (rest) { quote.push(line); continue; }

      if ((m = /^&gt; ?(.*)$/.exec(line))) {
        if (!quote) quote = [];
        quote.push(m[1]);
        continue;
      }
      flushQuote();

      if ((m = /^(#{1,3}) (.+)$/.exec(line))) {
        out += '<div class="h h' + m[1].length + '">' + m[2] + '</div>';
        prevBlock = true;
      } else if ((m = /^-# (.+)$/.exec(line))) {
        out += '<div class="subtext">' + m[1] + '</div>';
        prevBlock = true;
      } else if (/^\u0000\d+\u0000$/.test(line) && stash[parseInt(line.slice(1), 10)].indexOf('<pre') === 0) {
        out += line;
        prevBlock = true;
      } else {
        if ((m = /^(\s*)[-*] (.+)$/.exec(line))) line = m[1] + '\u2022 ' + m[2];
        if (!prevBlock) out += '<br>';
        out += line;
        prevBlock = false;
      }
    }
    flushQuote();
    text = out;

    // 6b. unicode emoji as images (before restoring, so links/code are untouched)
    if (ctx.emojiBase) {
      text = text.replace(EMOJI_RE, function (m) { return emojiImg(m, ctx.emojiBase); });
    }

    // 7. restore held fragments (links can hold mentions, so loop a few times)
    for (var pass = 0; pass < 3 && /\u0000\d+\u0000/.test(text); pass++) {
      text = text.replace(/\u0000(\d+)\u0000/g, function (m, n) { return stash[parseInt(n, 10)]; });
    }

    // 8. emoji-only messages get big emoji
    if (/^(\s*<img class="emoji"[^>]*>\s*){1,27}$/.test(text)) {
      text = text.replace(/class="emoji"/g, 'class="emoji jumbo"');
    }
    return text;
  }

  var api = { render: render, esc: esc, formatTimestamp: formatTimestamp, emojiImg: emojiImg };
  root.DLMarkdown = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : this);

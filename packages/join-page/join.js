/* rhwp-cowork join page. ES5 only: it must run in Internet Explorer 11 so that
   IE-only PCs (Windows 10 LTSC 2019) get guidance and the desktop program. */
(function () {
  'use strict';

  function $(id) { return document.getElementById(id); }
  function show(id) { $(id).className = $(id).className.replace(/\s*hidden\b/g, ''); }
  function hide(id) { if (!/\bhidden\b/.test($(id).className)) $(id).className += ' hidden'; }
  function text(id, s) {
    var el = $(id);
    while (el.firstChild) el.removeChild(el.firstChild);
    el.appendChild(document.createTextNode(s));
  }

  function request(method, url, body, done) {
    var xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.setRequestHeader('Accept', 'application/json');
    if (body !== null) xhr.setRequestHeader('Content-Type', 'application/json');
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      var data = null;
      try { data = JSON.parse(xhr.responseText); } catch (e) { data = null; }
      done(xhr.status, data);
    };
    xhr.send(body === null ? null : JSON.stringify(body));
  }

  function pad(n) { return n < 10 ? '0' + n : String(n); }
  function timeText(ms) {
    var d = new Date(ms);
    return (d.getMonth() + 1) + '월 ' + d.getDate() + '일 ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /** The editor needs a current Chromium-class browser (WebAssembly, ES modules, structuredClone). */
  function editorSupported() {
    if (document.documentMode) return false; // Internet Explorer / IE mode
    if (typeof WebAssembly !== 'object' || typeof window.Promise !== 'function') return false;
    if (!('noModule' in document.createElement('script'))) return false;
    if (typeof window.structuredClone !== 'function') return false;
    return typeof Array.prototype.at === 'function';
  }

  function query(name) {
    var m = new RegExp('[?&]' + name + '=([^&]*)').exec(window.location.search);
    return m ? decodeURIComponent(m[1]) : '';
  }

  // Relay links carry the co-editing session ("room") in front: /s/<room>/j/<token> (0.9.0).
  // Every call of this page goes under the same prefix; direct links have none.
  var match = /^((?:\/s\/[0-9a-f]{12})?)\/j\/([A-Za-z0-9_-]+)/.exec(window.location.pathname);
  var base = match ? match[1] : '';
  var token = match ? match[2] : '';
  // The session key rides in the fragment (never sent to the server); it goes on to the editor.
  var keyFrag = /^#k=[A-Za-z0-9_-]{43}$/.test(window.location.hash) ? window.location.hash : '';
  var desktop = query('shell') === 'desktop' || /rhwp-cowork/i.test(navigator.userAgent);
  var supported = editorSupported();
  // Name and colour used last time: the desktop app keeps them for every host, a browser per host address.
  var shellProfile = window.rhwpCoworkShell && window.rhwpCoworkShell.profile ? window.rhwpCoworkShell.profile : null;
  var savedColor = '';

  function stored(key) {
    try { return window.localStorage.getItem(key) || ''; } catch (e) { return ''; }
  }

  function loadSaved(done) {
    var local = { name: stored('rhwp-cowork-name'), color: stored('rhwp-cowork-color') };
    if (!shellProfile) { done(local); return; }
    shellProfile.get().then(function (p) {
      done({ name: (p && p.name) || local.name, color: (p && p.color) || local.color });
    }, function () { done(local); });
  }

  if (!token) {
    text('doc', '문서를 공유한 분에게 받은 참여 링크로 접속하세요.');
    return;
  }
  if (!keyFrag) {
    text('doc', '참여 링크가 잘렸습니다. 끝의 #k=... 부분까지 포함한 링크 전체로 접속하세요.');
    return;
  }

  function setupApp(hasApp) {
    if (desktop) return;
    show('app');
    var link = window.location.href.replace(/[?#].*$/, '') + keyFrag;
    $('this-url').value = link;
    $('open-app').href = 'rhwp-cowork://join?u=' + encodeURIComponent(link);
    if (hasApp) {
      $('download').href = '/download/app?t=' + encodeURIComponent(token);
    } else {
      hide('download');
    }
    $('this-url').onclick = function () { this.select(); };
  }

  request('GET', base + '/api/invite/' + encodeURIComponent(token), null, function (status, data) {
    if (!data) {
      text('doc', '호스트 PC에 연결할 수 없습니다. 호스트가 실행 중인지, 같은 네트워크인지 확인하세요.');
      return;
    }
    if (data.status !== 'ok') {
      text('doc', data.doc ? '문서: ' + data.doc : '');
      if (data.status === 'expired') text('expired-text', '링크 사용 기간이 지났습니다. 문서를 공유한 분에게 새 링크를 요청하세요. 이미 참여한 사람은 계속 편집할 수 있습니다.');
      show('expired');
      return;
    }
    text('doc', '문서: ' + data.doc + '  (링크 유효: ' + timeText(data.expiresAt) + '까지)');
    setupApp(Boolean(data.app));
    if (!supported) {
      show('unsupported');
      return;
    }
    show('form');
    loadSaved(function (saved) {
      if (!$('name').value) $('name').value = saved.name;
      savedColor = saved.color;
      $('name').focus();
    });
  });

  var REASONS = {
    'invalid-token': '링크가 잘못되었습니다.',
    'expired': '링크 사용 기간이 지났습니다.',
    'full': '참여 인원이 가득 찼습니다.',
    'rate-limited': '잠시 후 다시 시도하세요.',
    'bad-name': '표시 이름을 입력하세요.',
    'name-taken': '같은 이름의 참여자가 있습니다. 다른 이름을 쓰세요.',
    'denied': '호스트가 이 이름의 입장을 거절했습니다.'
  };

  $('form').onsubmit = function (ev) {
    if (ev && ev.preventDefault) ev.preventDefault();
    var name = $('name').value.replace(/^\s+|\s+$/g, '');
    if (!name) {
      text('error', REASONS['bad-name']);
      show('error');
      return false;
    }
    $('go').disabled = true;
    hide('error');
    var body = { token: token, name: name };
    if (savedColor) body.color = savedColor;
    request('POST', base + '/api/join', body, function (status, data) {
      if (data && data.ok) {
        try { window.localStorage.setItem('rhwp-cowork-name', name); } catch (e) { /* ignore */ }
        if (shellProfile) shellProfile.set({ name: name });
        window.location.href = base + (data.redirect || '/edit/') + keyFrag;
        return;
      }
      $('go').disabled = false;
      text('error', (data && REASONS[data.reason]) || '참여하지 못했습니다. (' + status + ')');
      show('error');
    });
    return false;
  };
})();

// Download page of the relay's registration port (docs/relay-server.md): ES5 only (IE11).
// Reads /relay/version: shows the relay's version and hides the button while the relay's exe is not
// confirmed by the trust server. When the version cannot be read, the button stays (the server
// answers 404 itself if there is nothing to give).
(function () {
  'use strict';

  function $(id) {
    return document.getElementById(id);
  }

  function show(id, on) {
    var el = $(id);
    if (!el) return;
    var cls = ' ' + el.className + ' ';
    if (on) el.className = cls.replace(' hidden ', ' ').replace(/^\s+|\s+$/g, '');
    else if (cls.indexOf(' hidden ') < 0) el.className = (el.className + ' hidden').replace(/^\s+/, '');
  }

  function setText(id, text) {
    var el = $(id);
    if (!el) return;
    if ('textContent' in el) el.textContent = text;
    else el.innerText = text;
  }

  var xhr = new XMLHttpRequest();
  xhr.open('GET', '/relay/version', true);
  xhr.setRequestHeader('Accept', 'application/json');
  xhr.onreadystatechange = function () {
    if (xhr.readyState !== 4) return;
    var info = null;
    if (xhr.status === 200) {
      try {
        info = JSON.parse(xhr.responseText);
      } catch (e) {
        info = null;
      }
    }
    if (!info || typeof info.app !== 'string') {
      setText('version', '');
      return;
    }
    setText('version', '중계 서버 ' + info.app);
    if (info.exe === false) {
      show('app', false);
      show('unavailable', true);
    }
  };
  xhr.send(null);
})();

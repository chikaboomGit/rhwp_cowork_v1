// Start screen of the desktop app (runs in the sandboxed renderer; actions go to the main process).
// Four ways to start (user decision 2026-12-22): blank document, form (양식), a previous file, a join URL.
(function () {
  var shell = window.rhwpCoworkShell;
  var api = shell && shell.start;
  if (!api) return;

  function $(id) {
    return document.getElementById(id);
  }

  function el(tag, text, cls) {
    var e = document.createElement(tag);
    if (text) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }

  function time(ts) {
    var d = new Date(ts);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') +
      ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function size(n) {
    return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  }

  /** A list entry: one button with the name and a smaller second line. */
  function item(name, sub, title, onClick) {
    var li = el('li');
    var b = el('button');
    b.type = 'button';
    if (title) b.title = title;
    b.appendChild(el('span', name, 'name'));
    b.appendChild(el('span', sub, 'sub'));
    b.addEventListener('click', onClick);
    li.appendChild(b);
    return li;
  }

  // ------------------------------------------------------------ modes

  var MODES = ['blank', 'form', 'file', 'join'];
  var formsLoaded = false;

  function showMode(mode) {
    if (MODES.indexOf(mode) < 0) mode = 'file';
    var buttons = document.querySelectorAll('.modes button');
    for (var i = 0; i < buttons.length; i++) buttons[i].classList.toggle('on', buttons[i].getAttribute('data-mode') === mode);
    for (var j = 0; j < MODES.length; j++) $('pane-' + MODES[j]).hidden = MODES[j] !== mode;
    try {
      localStorage.setItem('rc_start_mode', mode);
    } catch (e) {
      /* remembered for this window only */
    }
    if (mode === 'form' && !formsLoaded) loadForms();
    if (mode === 'join') $('link').focus();
  }

  var modeButtons = document.querySelectorAll('.modes button');
  for (var k = 0; k < modeButtons.length; k++) {
    modeButtons[k].addEventListener('click', function () {
      showMode(this.getAttribute('data-mode'));
    });
  }

  // ------------------------------------------------------------ actions

  $('blank').addEventListener('click', function () {
    api.blank();
  });

  $('open').addEventListener('click', function () {
    api.open();
  });

  $('join').addEventListener('submit', function (ev) {
    ev.preventDefault();
    api.join($('link').value).then(function (ok) {
      $('join-error').hidden = ok;
    });
  });

  // ------------------------------------------------------------ forms

  function loadForms() {
    formsLoaded = true;
    api.forms().then(function (r) {
      var list = $('forms');
      list.textContent = '';
      var forms = (r && r.forms) || [];
      forms.forEach(function (f) {
        list.appendChild(item(f.name, (f.createdAt ? time(f.createdAt) + ' · ' : '') + size(f.size), '이 양식으로 새 문서 만들기', function () {
          api.form(f.id);
        }));
      });
      $('forms-empty').hidden = forms.length > 0;
      $('forms-dir').textContent = r && r.dir ? '양식 폴더: ' + r.dir : '';
    });
  }

  $('forms-folder').addEventListener('click', function () {
    api.formsFolder();
  });

  $('relay-forms').addEventListener('click', function () {
    var box = $('relay-box');
    var list = $('relay-list');
    var msg = $('relay-msg');
    box.hidden = false;
    list.textContent = '';
    msg.textContent = '중계 서버에 묻는 중…';
    api.relayForms().then(function (r) {
      if (!r) return;
      $('relay-title').textContent = '중계 서버의 양식' + (r.relay ? ' (' + r.relay + ')' : '');
      if (!r.ok) {
        msg.textContent = r.error;
        return;
      }
      msg.textContent = r.forms.length ? '받을 양식을 누르세요. 이 PC의 양식 폴더에 저장됩니다.' : '중계 서버에 양식이 없습니다.';
      r.forms.forEach(function (f) {
        var li = item(f.name, (f.createdAt ? time(f.createdAt) + ' · ' : '') + size(f.size), '이 PC로 받기', function () {
          var b = li.querySelector('button');
          b.disabled = true;
          msg.textContent = f.name + ' 받는 중…';
          api.relayForm(f.id).then(function (got) {
            b.disabled = false;
            if (got && got.ok) {
              msg.textContent = f.name + ' 양식을 받았습니다.';
              loadForms();
            } else {
              msg.textContent = (got && got.error) || '받지 않았습니다.';
            }
          });
        });
        list.appendChild(li);
      });
    });
  });

  // ------------------------------------------------------------ state

  function busy(text) {
    $('busy').hidden = !text;
    $('busy-text').textContent = text || '';
  }
  if (api.onBusy) api.onBusy(busy);

  var version = '';
  function footer(note) {
    $('version').textContent = 'rhwp-cowork ' + version + (note ? ' · ' + note : '');
  }
  if (api.onNote) api.onNote(footer);

  var saved = null;
  try {
    saved = localStorage.getItem('rc_start_mode');
  } catch (e) {
    /* none */
  }
  showMode(saved || 'file');

  api.state().then(function (s) {
    if (!s) return;
    if (s.busy) busy(s.busy);
    version = s.version;
    footer(s.note);

    var rec = $('recover');
    s.recover.forEach(function (r) {
      rec.appendChild(item(r.name, time(r.createdAt) + ' 시작', '', function () { api.resume(r.id); }));
    });
    $('recover-card').hidden = s.recover.length === 0;

    var docs = 0;
    var joins = 0;
    s.recent.forEach(function (r) {
      if (r.kind === 'doc') {
        docs++;
        $('recent-docs').appendChild(item(r.label, time(r.at), r.target, function () { api.host(r.target); }));
      } else {
        joins++;
        $('recent-joins').appendChild(item(r.label, time(r.at), r.target, function () { api.join(r.target); }));
      }
    });
    $('recent-docs-empty').hidden = docs > 0;
    $('recent-joins-empty').hidden = joins > 0;
  });
})();

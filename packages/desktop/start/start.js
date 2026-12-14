// Start screen of the desktop app (runs in the sandboxed renderer; actions go to the main process).
(function () {
  var shell = window.rhwpCoworkShell;
  var api = shell && shell.start;
  if (!api) return;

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

  document.getElementById('open').addEventListener('click', function () {
    api.open();
  });

  document.getElementById('blank').addEventListener('click', function () {
    api.blank();
  });

  document.getElementById('join').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var link = document.getElementById('link').value;
    api.join(link).then(function (ok) {
      document.getElementById('join-error').hidden = ok;
    });
  });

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

  function busy(text) {
    var box = document.getElementById('busy');
    box.hidden = !text;
    document.getElementById('busy-text').textContent = text || '';
  }
  if (api.onBusy) api.onBusy(busy);

  api.state().then(function (s) {
    if (!s) return;
    if (s.busy) busy(s.busy);
    document.getElementById('version').textContent = 'rhwp-cowork ' + s.version;

    var rec = document.getElementById('recover');
    s.recover.forEach(function (r) {
      rec.appendChild(item(r.name, time(r.createdAt) + ' 시작', '', function () { api.resume(r.id); }));
    });
    document.getElementById('recover-card').hidden = s.recover.length === 0;

    var recent = document.getElementById('recent');
    s.recent.forEach(function (r) {
      recent.appendChild(item(r.label, (r.kind === 'doc' ? '문서 · ' : '참여 · ') + time(r.at), r.target, function () {
        if (r.kind === 'doc') api.host(r.target);
        else api.join(r.target);
      }));
    });
    document.getElementById('recent-empty').hidden = s.recent.length > 0;
  });
})();

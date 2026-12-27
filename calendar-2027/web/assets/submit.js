document.addEventListener('DOMContentLoaded', function () {
  var kind = 'photo';
  var photoBlob = null;
  var $ = function (id) { return document.getElementById(id); };

  // tabs
  document.querySelectorAll('[role=tab]').forEach(function (b) {
    b.addEventListener('click', function () {
      kind = b.getAttribute('data-kind');
      document.querySelectorAll('[role=tab]').forEach(function (x) { x.setAttribute('aria-selected', x === b ? 'true' : 'false'); });
      $('pane-photo').classList.toggle('hidden', kind !== 'photo');
      $('pane-doodle').classList.toggle('hidden', kind !== 'doodle');
    });
  });

  // photo
  $('photo').addEventListener('change', async function () {
    var f = $('photo').files[0];
    photoBlob = null;
    $('photo-preview').classList.add('hidden');
    if (!f) return;
    photoBlob = await window.shrinkImage(f);
    var url = URL.createObjectURL(photoBlob);
    $('photo-preview').src = url; $('photo-preview').classList.remove('hidden');
  });

  // doodle
  var canvas = $('doodle'), ctx = canvas.getContext('2d'), drawing = false, color = '#111', touched = false;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = 10;
  ['#111', '#e5484d', '#f2b544', '#3ddc84', '#4c8dff', '#ffffff'].forEach(function (c, i) {
    var b = document.createElement('button'); b.type = 'button'; b.style.background = c; b.setAttribute('aria-pressed', i === 0 ? 'true' : 'false');
    b.addEventListener('click', function () { color = c; document.querySelectorAll('#palette button').forEach(function (x) { x.setAttribute('aria-pressed', x === b ? 'true' : 'false'); }); });
    $('palette').appendChild(b);
  });
  function pos(e) { var r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * canvas.width / r.width, (e.clientY - r.top) * canvas.height / r.height]; }
  canvas.addEventListener('pointerdown', function (e) { drawing = true; touched = true; ctx.strokeStyle = color; ctx.beginPath(); ctx.moveTo.apply(ctx, pos(e)); canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', function (e) { if (!drawing) return; ctx.lineTo.apply(ctx, pos(e)); ctx.stroke(); });
  ['pointerup', 'pointercancel'].forEach(function (ev) { canvas.addEventListener(ev, function () { drawing = false; }); });
  $('doodle-clear').addEventListener('click', function () { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); touched = false; });

  // favourite months: up to MAX_FAVOURITES; at the limit the others switch off until one is released
  var MAX_FAVOURITES = 3, favourites = [];
  if ($('favourites')) { // a cached older page has no poll; sending must still work there
    var monthButtons = window.MONTHS.map(function (m) {
      var b = document.createElement('button'); b.type = 'button';
      b.addEventListener('click', function () {
        var i = favourites.indexOf(m);
        if (i >= 0) favourites.splice(i, 1); else if (favourites.length < MAX_FAVOURITES) favourites.push(m);
        paintFavourites();
      });
      $('favourites').appendChild(b);
      return b;
    });
    var paintFavourites = function () {
      monthButtons.forEach(function (b, i) {
        var on = favourites.indexOf(window.MONTHS[i]) >= 0;
        b.textContent = window.monthName(i).slice(0, 3);
        b.setAttribute('aria-label', window.monthName(i));
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.disabled = window.isPreview || (!on && favourites.length >= MAX_FAVOURITES);
      });
    };
    paintFavourites();
    document.addEventListener('langchange', paintFavourites);
  }

  if (window.isPreview) {
    $('preview-note').classList.remove('hidden');
    $('send').classList.add('hidden');
    ['photo', 'name', 'text', 'doodle-clear'].forEach(function (id) { $(id).disabled = true; });
    document.querySelectorAll('#palette button').forEach(function (b) { b.disabled = true; });
    canvas.classList.add('locked');
    document.querySelector('header.top h1 a').setAttribute('href', '/preview');
    return;
  }

  function status(msg, isError) { $('status').textContent = msg || ''; $('status').classList.toggle('error', !!isError); }

  // send
  $('send').addEventListener('click', async function () {
    var text = $('text').value.trim();
    var name = $('name').value.trim();
    if (!name) return status(window.t('err_name'), true);
    if (kind === 'photo' && !photoBlob) return status(window.t('err_empty'), true);
    if (kind === 'doodle' && !touched) return status(window.t('err_empty'), true);
    $('send').disabled = true; status(window.t('sending'));
    var blob = kind === 'photo' ? photoBlob : await new Promise(function (r) { canvas.toBlob(r, 'image/png'); });
    var body = { kind: kind, name: name, text: text, favourites: favourites.slice(), pow: await window.proofOfWork(), website: $('website').value };
    body.upload = { size: blob.size, type: blob.type || 'image/jpeg' };
    var r = await window.api('POST', '/api/posts', body);
    if (r.status !== 201) {
      $('send').disabled = false; window.resetProofOfWork();
      return status(window.t(window.errorKey(r.status, r.data)), true);
    }
    status(window.t('uploading'));
    var ok = await window.uploadTo(r.data.upload, blob);
    if (!ok) { $('send').disabled = false; return status(window.t('err_generic'), true); }
    status('');
    $('code').textContent = r.data.code;
    $('form-card').classList.add('hidden'); $('done-card').classList.remove('hidden');
    window.scrollTo(0, 0);
  });
  $('another').addEventListener('click', function () { location.reload(); });
});

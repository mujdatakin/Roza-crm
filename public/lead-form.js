// Telefon yazılırken arka planda mükerrer kontrolü yapar.
(function () {
  var input = document.getElementById('phone');
  var box = document.getElementById('phone-warning');
  var btn = document.getElementById('save-btn');
  if (!input) return;
  var timer, last = '';
  function check() {
    var v = input.value.trim();
    if (v === last) return;
    last = v;
    var url = '/api/phone-check?phone=' + encodeURIComponent(v) + '&exclude=' + (input.dataset.exclude || '');
    fetch(url, { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.exists) {
          box.innerHTML = '';
          box.appendChild(document.createTextNode(d.message));
          if (d.leadId) {
            var a = document.createElement('a');
            a.href = '/leads/' + d.leadId; a.textContent = ' Kayda git →';
            box.appendChild(a);
          }
          box.classList.remove('hidden');
          btn.disabled = true;
        } else {
          box.classList.add('hidden');
          btn.disabled = false;
        }
      })
      .catch(function () {});
  }
  input.addEventListener('input', function () { clearTimeout(timer); timer = setTimeout(check, 300); });
  input.addEventListener('blur', check);
  if (input.value) check();
})();

// Programa göre YKS alanı ve kayıt türü seçeneklerini göster/gizle.
(function () {
  var program = document.getElementById('program');
  var type = document.getElementById('enroll-type');
  var yksWrap = document.getElementById('yks-field-wrap');
  var lessonsWrap = document.getElementById('lessons-wrap');
  if (!program || !type) return;
  function sync() {
    var opt = program.options[program.selectedIndex];
    var yks = opt && opt.dataset.yks === '1';
    yksWrap.style.visibility = yks ? 'visible' : 'hidden';
    if (!yks) yksWrap.querySelector('select').value = '';
    Array.prototype.forEach.call(type.options, function (o) {
      if (o.dataset.yksOnly === '1') {
        o.hidden = !yks; o.disabled = !yks;
        if (!yks && o.selected) type.value = '';
      }
    });
    var t = type.options[type.selectedIndex];
    lessonsWrap.classList.toggle('hidden', !(t && t.dataset.lessons === '1'));
  }
  program.addEventListener('change', sync);
  type.addEventListener('change', sync);
  sync();
})();

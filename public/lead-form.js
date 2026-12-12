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

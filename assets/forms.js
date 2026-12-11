/*
 * Bay Area Local Networks - form submit handler
 * Sends form data to the Google Apps Script web app as JSON.
 * Content-Type is text/plain on purpose: it avoids a CORS preflight,
 * which Apps Script web apps cannot answer.
 */
(function () {
  'use strict';

  // REPLACE with the Apps Script web app /exec URL after deploying Code.gs.
  var ENDPOINT = 'https://script.google.com/macros/s/AKfycbx6G4g80a_SIYIbztCeouzICViDn6GKLclc90_ClqHUdgvAjVbYyRCNJOuHeMYlALJumg/exec';

  var loadedAt = Date.now();

  function setStatus(form, text, kind) {
    var el = form.querySelector('.status');
    if (!el) return;
    el.textContent = text;
    el.className = 'status' + (kind ? ' ' + kind : '');
  }

  function resetTurnstile(form) {
    var widget = form.querySelector('.cf-turnstile');
    if (window.turnstile && widget) {
      try { window.turnstile.reset(widget); } catch (e) { /* widget not rendered yet */ }
    }
  }

  function firstInvalidMessage(form) {
    var fields = form.querySelectorAll('input, select, textarea');
    for (var i = 0; i < fields.length; i++) {
      var f = fields[i];
      if (f.closest('.hp')) continue;
      if (!f.checkValidity()) {
        f.focus();
        if (f.type === 'checkbox') return 'Please check the consent box to continue.';
        var label = form.querySelector('label[for="' + f.id + '"]');
        var first = label && label.firstChild;
        var name = (first && first.nodeType === 3 && first.textContent.trim()) || f.name;
        return 'Check this field: ' + name + '. ' + f.validationMessage;
      }
    }
    return '';
  }

  var forms = document.querySelectorAll('form[data-form]');
  Array.prototype.forEach.call(forms, function (form) {
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();

      var msg = firstInvalidMessage(form);
      if (msg) { setStatus(form, msg, 'error'); return; }

      var data = new FormData(form);
      var payload = { form: form.getAttribute('data-form'), loaded_at: loadedAt };
      data.forEach(function (value, key) {
        if (key === 'cf-turnstile-response') payload.turnstile_token = value;
        else payload[key] = typeof value === 'string' ? value.trim() : '';
      });

      if (!payload.turnstile_token) {
        setStatus(form, 'Please wait for the verification check to finish, then submit again.', 'error');
        return;
      }

      var button = form.querySelector('button[type="submit"]');
      if (button) button.disabled = true;
      setStatus(form, 'Sending...', '');

      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify(payload),
        redirect: 'follow'
      })
        .then(function (res) { return res.json(); })
        .then(function (res) {
          if (res && res.ok) {
            form.reset();
            setStatus(form, res.message || 'Received. Thank you.', 'success');
          } else {
            setStatus(form, (res && res.message) || 'The submission was not accepted. Please check the form and try again.', 'error');
          }
        })
        .catch(function () {
          setStatus(form, 'Network error. Please try again in a moment.', 'error');
        })
        .then(function () {
          if (button) button.disabled = false;
          resetTurnstile(form);
        });
    });
  });
})();

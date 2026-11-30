(function () {
  if (window.__cwPasteFilesHooked) return 'already-hooked';
  window.__cwPasteFilesHooked = true;

  var MAX_FILES = 10;
  var MAX_SINGLE_BYTES = 50 * 1024 * 1024;
  var MAX_TOTAL_BYTES = 100 * 1024 * 1024;
  var toastEl = null;
  var toastTimer = null;

  function showToast(msg, isError) {
    if (!msg) return;
    try {
      if (!toastEl || !toastEl.isConnected) {
        toastEl = document.createElement('div');
        toastEl.setAttribute('data-cw-paste-toast', '1');
        toastEl.style.cssText =
          'position:fixed;right:20px;bottom:24px;z-index:2147483647;' +
          'max-width:340px;padding:9px 14px;border-radius:10px;' +
          'font:500 13px/1.45 "Microsoft YaHei",system-ui,sans-serif;' +
          'color:#fff;box-shadow:0 8px 24px rgba(15,23,42,.28);' +
          'pointer-events:none;transition:opacity .2s ease;opacity:0;';
        document.body.appendChild(toastEl);
      }
      toastEl.style.background = isError
        ? 'rgba(220,38,38,.92)'
        : 'rgba(15,23,42,.88)';
      toastEl.textContent = String(msg);
      toastEl.style.opacity = '1';
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () {
        if (toastEl) toastEl.style.opacity = '0';
      }, 2400);
    } catch (e) {}
  }

  function isElementHidden(el) {
    if (!el || el.nodeType !== 1) return true;
    try {
      var cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return true;
      var rect = el.getBoundingClientRect();
      return rect.width === 0 && rect.height === 0;
    } catch (e) {
      return false;
    }
  }

  function hasVisiblePasswordInput(doc) {
    try {
      var list = doc.querySelectorAll('input[type="password"]');
      for (var i = 0; i < list.length; i++) {
        if (!isElementHidden(list[i])) return true;
      }
    } catch (e) {}
    return false;
  }

  function collectDocs() {
    var docs = [document];
    try {
      var frames = document.querySelectorAll('iframe');
      for (var i = 0; i < frames.length; i++) {
        try {
          if (frames[i].contentDocument) docs.push(frames[i].contentDocument);
        } catch (e) {}
      }
    } catch (e) {}
    return docs;
  }

  function isImageFile(file) {
    var mime = String((file && file.type) || '').toLowerCase();
    if (mime.indexOf('image/') === 0) return true;
    var name = String((file && file.name) || '').toLowerCase();
    return /\.(png|jpe?g|gif|webp|bmp|svg|ico|heic|jfif)$/.test(name);
  }

  function fileMatchesAccept(file, acceptAttr) {
    var raw = String(acceptAttr || '').trim();
    if (!raw) return { ok: true, specific: false };
    var tokens = raw.split(',').map(function (t) { return t.trim().toLowerCase(); }).filter(Boolean);
    if (!tokens.length) return { ok: true, specific: false };

    var nameLower = String(file.name || '').toLowerCase();
    var dot = nameLower.lastIndexOf('.');
    var ext = dot >= 0 ? nameLower.slice(dot) : '';
    var mime = String(file.type || '').toLowerCase();

    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (t === '*/*') return { ok: true, specific: false };
      if (t.charAt(0) === '.') {
        if (ext && ext === t) return { ok: true, specific: true };
      } else if (t.endsWith('/*')) {
        var prefix = t.slice(0, -1);
        if (mime && mime.indexOf(prefix) === 0) return { ok: true, specific: true };
      } else if (mime && mime === t) {
        return { ok: true, specific: true };
      }
    }
    return { ok: false, specific: false };
  }

  function isImageOnlyAccept(acceptAttr) {
    var raw = String(acceptAttr || '').trim().toLowerCase();
    if (!raw) return false;
    var tokens = raw.split(',').map(function (t) { return t.trim(); }).filter(Boolean);
    if (!tokens.length) return false;
    var imgExtRe = /^\.(png|jpe?g|gif|webp|bmp|svg|ico|heic|jfif)$/;
    for (var i = 0; i < tokens.length; i++) {
      var t = tokens[i];
      if (t.indexOf('image/') === 0 || imgExtRe.test(t)) continue;
      return false;
    }
    return true;
  }

  function findChatEditable(doc) {
    var active = doc.activeElement;
    if (active && !isElementHidden(active)) {
      if (active.tagName === 'TEXTAREA' || active.isContentEditable) return active;
    }
    var candidates = doc.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]');
    var best = null;
    var bestArea = 0;
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (el.disabled || el.readOnly || isElementHidden(el)) continue;
      try {
        var r = el.getBoundingClientRect();
        var area = r.width * r.height;
        if (area > bestArea) {
          bestArea = area;
          best = el;
        }
      } catch (e) {}
    }
    return best;
  }

  function domDistance(a, b) {
    if (!a || !b) return 99;
    var ancestors = [];
    for (var cur = a, d = 0; cur && d < 20; cur = cur.parentElement, d++) {
      ancestors.push(cur);
    }
    for (var cur2 = b, d2 = 0; cur2 && d2 < 20; cur2 = cur2.parentElement, d2++) {
      var idx = ancestors.indexOf(cur2);
      if (idx >= 0) return idx + d2;
    }
    return 99;
  }

  function containerIsVisible(input) {
    var cur = input.parentElement;
    for (var depth = 0; cur && depth < 5; depth++, cur = cur.parentElement) {
      if (!isElementHidden(cur)) return true;
    }
    return false;
  }

  function findBestFileInput(files) {
    var allImages = files.every(isImageFile);
    var docs = collectDocs();
    var best = null;
    var bestScore = -1e9;

    for (var d = 0; d < docs.length; d++) {
      var doc = docs[d];
      var editable = findChatEditable(doc);
      var inputs = doc.querySelectorAll('input[type="file"]');

      for (var i = 0; i < inputs.length; i++) {
        var input = inputs[i];
        if (input.disabled) continue;
        var accept = input.getAttribute('accept') || '';

        if (!allImages && isImageOnlyAccept(accept)) continue;

        var matchedFiles = [];
        var specificCount = 0;
        for (var k = 0; k < files.length; k++) {
          var m = fileMatchesAccept(files[k], accept);
          if (m.ok) {
            matchedFiles.push(files[k]);
            if (m.specific) specificCount++;
          }
        }
        if (!matchedFiles.length) continue;

        var score = 0;
        if (containerIsVisible(input)) score += 60;
        if (matchedFiles.length === files.length) score += 25;

        if (allImages) {
          if (isImageOnlyAccept(accept)) score += 35;
          else if (!accept) score += 15;
          else if (specificCount > 0) score += 20;
        } else {
          if (!accept) score += 30;
          else if (specificCount > 0) score += 35;
          else score += 10;
        }

        if (editable) {
          var dist = domDistance(input, editable);
          if (dist < 20) score += Math.max(0, 45 - dist * 3);
        }

        var hint = (
          (input.id || '') + ' ' +
          (input.name || '') + ' ' +
          (input.className || '') + ' ' +
          (input.getAttribute('aria-label') || '') + ' ' +
          (input.parentElement ? (input.parentElement.className || '') + ' ' + (input.parentElement.title || '') : '')
        ).toLowerCase();

        if (/avatar|headimg|portrait|logo|import|template|excel-import/.test(hint)) score -= 80;
        if (/chat|msg|message|send|attach|file|upload|editor|toolbar/.test(hint)) score += 15;

        if (score > bestScore) {
          bestScore = score;
          best = { input: input, files: matchedFiles, doc: doc };
        }
      }
    }
    return best;
  }

  function assignFilesToInput(input, files) {
    function pushBatch(batch) {
      var dt = new DataTransfer();
      for (var i = 0; i < batch.length; i++) dt.items.add(batch[i]);
      try { input.value = ''; } catch (e) {}
      input.files = dt.files;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    if (files.length <= 1 || input.multiple) {
      pushBatch(files);
      return;
    }

    pushBatch([files[0]]);
    for (var idx = 1; idx < files.length; idx++) {
      (function (file, delay) {
        setTimeout(function () {
          try { pushBatch([file]); } catch (e) {}
        }, delay);
      })(files[idx], idx * 240);
    }
  }

  function dispatchFallbackEvents(files, allowSyntheticPaste) {
    var docs = collectDocs();
    for (var d = 0; d < docs.length; d++) {
      var target = findChatEditable(docs[d]);
      if (!target) continue;

      var dt = new DataTransfer();
      for (var i = 0; i < files.length; i++) dt.items.add(files[i]);

      var handled = false;
      if (allowSyntheticPaste) {
        try {
          var pasteEv = new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          });
          target.dispatchEvent(pasteEv);
          handled = pasteEv.defaultPrevented;
        } catch (e) {}
      }

      if (!handled) {
        try {
          target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
          target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
          var dropEv = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
          target.dispatchEvent(dropEv);
          handled = true;
        } catch (e) {}
      }
      if (handled) return true;
    }
    return false;
  }

  function deliverFiles(files, notice, allowSyntheticPaste) {
    var match = findBestFileInput(files);
    if (match) {
      assignFilesToInput(match.input, match.files);
      var label = match.files.length === 1
        ? '已粘贴文件：' + match.files[0].name
        : '已粘贴 ' + match.files.length + ' 个文件';
      if (notice) label += '（' + notice + '）';
      showToast(label, false);
      return true;
    }

    if (dispatchFallbackEvents(files, allowSyntheticPaste)) {
      var fbLabel = files.length === 1
        ? '已尝试粘贴文件：' + files[0].name
        : '已尝试粘贴 ' + files.length + ' 个文件';
      showToast(fbLabel, false);
      return true;
    }

    showToast('当前页面未找到文件上传入口，请先打开对话窗口', true);
    return false;
  }

  function filterNativeFiles(clipboardData) {
    var raw = [];
    if (clipboardData.items && clipboardData.items.length) {
      for (var i = 0; i < clipboardData.items.length; i++) {
        var it = clipboardData.items[i];
        if (!it || it.kind !== 'file') continue;
        try {
          if (typeof it.webkitGetAsEntry === 'function') {
            var entry = it.webkitGetAsEntry();
            if (entry && entry.isDirectory) continue;
          }
        } catch (e) {}
        var f = typeof it.getAsFile === 'function' ? it.getAsFile() : null;
        if (f) raw.push(f);
      }
    }
    if (!raw.length && clipboardData.files && clipboardData.files.length) {
      for (var j = 0; j < clipboardData.files.length; j++) {
        raw.push(clipboardData.files[j]);
      }
    }

    var valid = [];
    var skippedReason = '';
    var total = 0;
    for (var k = 0; k < raw.length; k++) {
      var file = raw[k];
      if (valid.length >= MAX_FILES) {
        if (!skippedReason) skippedReason = '单次最多粘贴 ' + MAX_FILES + ' 个文件';
        continue;
      }
      var size = Number(file.size || 0);
      if (size > MAX_SINGLE_BYTES) {
        if (!skippedReason) skippedReason = '超过单文件 50MB 限制';
        continue;
      }
      if (total + size > MAX_TOTAL_BYTES) {
        if (!skippedReason) skippedReason = '超过单次总大小 100MB 限制';
        continue;
      }
      total += size;
      valid.push(file);
    }
    return { valid: valid, skippedReason: skippedReason, rawCount: raw.length };
  }

  function onNativePaste(e) {
    if (!e || e.defaultPrevented) return;
    if (hasVisiblePasswordInput(document)) return;
    var cd = e.clipboardData;
    if (!cd) return;

    var res = filterNativeFiles(cd);
    // Pure text / HTML paste: leave 100% untouched for native browser paste.
    if (!res.rawCount) return;

    // Pure image / screenshot paste: leave untouched for the site's native image paste handler.
    if (res.valid.length && res.valid.every(isImageFile)) return;

    if (!res.valid.length) {
      if (res.skippedReason) {
        e.preventDefault();
        showToast(res.skippedReason, true);
      }
      return;
    }

    if (deliverFiles(res.valid, res.skippedReason, false)) {
      e.preventDefault();
    }
  }

  function bindPasteListener(doc) {
    if (!doc || typeof doc.addEventListener !== 'function') return;
    if (doc.__cwPasteListenerBound) return;
    doc.__cwPasteListenerBound = true;
    doc.addEventListener('paste', onNativePaste, false);
  }

  function handlePasteFiles(payload) {
    if (!payload) return;
    if (hasVisiblePasswordInput(document)) return;

    var rawList = Array.isArray(payload.files) ? payload.files : [];
    if (!rawList.length) {
      if (payload.notice) showToast(payload.notice, true);
      return;
    }

    var files = [];
    for (var i = 0; i < rawList.length; i++) {
      var item = rawList[i];
      if (!item || !item.name || !item.data) continue;
      try {
        files.push(new File([item.data], item.name, {
          type: item.type || 'application/octet-stream',
          lastModified: item.lastModified || Date.now(),
        }));
      } catch (e) {}
    }
    if (!files.length) return;

    deliverFiles(files, payload.notice || '', true);
  }

  var docs = collectDocs();
  for (var i = 0; i < docs.length; i++) bindPasteListener(docs[i]);

  if (typeof window.__cwOnPasteFiles === 'function') {
    window.__cwOnPasteFiles(handlePasteFiles);
  }
  return 'ok';
})();

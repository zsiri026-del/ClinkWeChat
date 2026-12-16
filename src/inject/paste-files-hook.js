(function () {
  if (window.__cwPasteFilesHooked) {
    if (typeof window.__cwRebindPasteDocs === 'function') {
      try { window.__cwRebindPasteDocs(); } catch (e) {}
    }
    return 'already-hooked';
  }
  window.__cwPasteFilesHooked = true;

  var MAX_FILES = 10;
  var MAX_SINGLE_BYTES = 200 * 1024 * 1024;
  var MAX_TOTAL_BYTES = 300 * 1024 * 1024;
  var MAX_SNAPSHOT_BYTES = 80 * 1024 * 1024;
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

  function findBestFileInput(files, relaxAccept) {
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
        var accept = input.getAttribute('accept') || '';
        var vis = containerIsVisible(input);
        var dist = editable ? domDistance(input, editable) : 99;

        if (input.disabled) continue;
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
        if (!matchedFiles.length) {
          if (relaxAccept) {
            matchedFiles = files.slice();
          } else {
            continue;
          }
        }

        var score = 0;
        if (vis) score += 60;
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

        if (editable && dist < 20) {
          score += Math.max(0, 45 - dist * 3);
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
          best = { input: input, files: matchedFiles, doc: doc, score: score, accept: accept };
        }
      }
    }
    return best;
  }

  function primeFileInputClick(input) {
    if (!input || typeof input.addEventListener !== 'function' || typeof MouseEvent !== 'function') {
      return false;
    }
    var seenFirst = false;
    var guardClick = function (ev) {
      ev.preventDefault();
      if (seenFirst && typeof ev.stopPropagation === 'function') {
        ev.stopPropagation();
        return;
      }
      seenFirst = true;
    };
    input.addEventListener('click', guardClick, true);
    try {
      var ev = new MouseEvent('click', { bubbles: true, cancelable: true });
      input.dispatchEvent(ev);
      return true;
    } catch (e) {
      return false;
    } finally {
      input.removeEventListener('click', guardClick, true);
    }
  }

  var UPLOAD_URL_WAIT_TIMEOUT_MS = 4000;
  var UPLOAD_URL_SETTLE_MS = 30;

  function primeFileInputAndWait(input, onReady) {
    var wins = [];
    if (typeof window !== 'undefined' && window && window.XMLHttpRequest && window.XMLHttpRequest.prototype) {
      wins.push(window);
    }
    try {
      var ownerWin = input && input.ownerDocument && input.ownerDocument.defaultView;
      if (ownerWin && ownerWin.XMLHttpRequest && ownerWin.XMLHttpRequest.prototype && wins.indexOf(ownerWin) < 0) {
        wins.push(ownerWin);
      }
    } catch (e) {}

    var trackedXhrs = [];
    var patches = [];
    var seenProtos = [];
    for (var i = 0; i < wins.length; i++) {
      (function (w) {
        var proto = w.XMLHttpRequest.prototype;
        if (seenProtos.indexOf(proto) >= 0) return;
        var origOpen = proto.open;
        if (typeof origOpen !== 'function') return;
        seenProtos.push(proto);
        patches.push({ proto: proto, origOpen: origOpen });
        proto.open = function (method, url) {
          try {
            if (typeof url === 'string' && url.indexOf('/api/media/upload-url') >= 0) {
              trackedXhrs.push(this);
            }
          } catch (e) {}
          return origOpen.apply(this, arguments);
        };
      })(wins[i]);
    }

    var primed = false;
    try {
      primed = primeFileInputClick(input);
    } finally {
      for (var p = patches.length - 1; p >= 0; p--) {
        try { patches[p].proto.open = patches[p].origOpen; } catch (e) {}
      }
    }

    if (!primed) {
      onReady();
      return;
    }

    if (!trackedXhrs.length) {
      setTimeout(onReady, 220);
      return;
    }

    var finished = false;
    var remaining = trackedXhrs.length;
    var timer = setTimeout(function () {
      if (finished) return;
      finished = true;
      onReady();
    }, UPLOAD_URL_WAIT_TIMEOUT_MS);

    function onOneDone() {
      remaining--;
      if (remaining > 0 || finished) return;
      finished = true;
      clearTimeout(timer);
      setTimeout(onReady, UPLOAD_URL_SETTLE_MS);
    }

    for (var k = 0; k < trackedXhrs.length; k++) {
      var xhr = trackedXhrs[k];
      if (xhr.readyState === 4) {
        onOneDone();
      } else if (typeof xhr.addEventListener === 'function') {
        xhr.addEventListener('loadend', onOneDone, { once: true });
      } else {
        onOneDone();
      }
    }
  }

  function assignFilesToInput(input, files) {
    function pushBatch(batch) {
      var dt = new DataTransfer();
      for (var i = 0; i < batch.length; i++) dt.items.add(batch[i]);
      try { input.value = ''; } catch (e) {}
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function runBatches() {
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

    // Trigger the button's click handler (without opening the OS file picker) so Clink
    // refreshes its /api/media/upload-url token, and wait for that XHR to finish before
    // `change` starts uploading (prevents falling back to POST /api/livechat/chat_media 502).
    primeFileInputAndWait(input, runBatches);
  }

  function snapshotFileToMemory(file) {
    if (!file || typeof file.arrayBuffer !== 'function') return Promise.resolve(file);
    var size = Number(file.size || 0);
    if (size <= 0 || size > MAX_SNAPSHOT_BYTES) return Promise.resolve(file);
    return file.arrayBuffer().then(
      function (ab) {
        return new File([ab], file.name, {
          type: file.type || 'application/octet-stream',
          lastModified: file.lastModified || Date.now(),
        });
      },
      function () {
        return file;
      },
    );
  }

  function tryNativeDropOnTarget(files, preferredTarget) {
    var target = preferredTarget && preferredTarget.nodeType === 1 ? preferredTarget : null;
    if (!target) {
      var docs = collectDocs();
      for (var d = 0; d < docs.length; d++) {
        target = findChatEditable(docs[d]);
        if (target) break;
      }
    }
    if (!target || typeof target.dispatchEvent !== 'function') return false;

    try {
      var dt = new DataTransfer();
      for (var i = 0; i < files.length; i++) dt.items.add(files[i]);

      var enterEv = new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt });
      var overEv = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
      var dropEv = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
      target.dispatchEvent(enterEv);
      target.dispatchEvent(overEv);
      target.dispatchEvent(dropEv);

      return Boolean(dropEv.defaultPrevented);
    } catch (e) {
      return false;
    }
  }

  function dispatchFallbackEvents(files, allowSyntheticPaste, preferredTarget) {
    var targets = [];
    if (preferredTarget && preferredTarget.nodeType === 1) targets.push(preferredTarget);
    var docs = collectDocs();
    for (var d = 0; d < docs.length; d++) {
      var ed = findChatEditable(docs[d]);
      if (ed && targets.indexOf(ed) < 0) targets.push(ed);
    }

    for (var t = 0; t < targets.length; t++) {
      var target = targets[t];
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
          handled = Boolean(pasteEv.defaultPrevented);
        } catch (e) {}
      }

      if (!handled) {
        try {
          target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
          target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
          target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
          handled = true;
        } catch (e) {}
      }
      if (handled) return true;
    }
    return false;
  }

  function deliverFiles(files, notice, allowSyntheticPaste, preferredTarget) {
    // Strategy 1: Match and populate the best <input type="file"> in the page / same-origin iframes.
    // (Must run BEFORE synthetic drop, because #editArea calls drop.preventDefault() without uploading.)
    var match = findBestFileInput(files, false);
    if (!match) {
      match = findBestFileInput(files, true);
    }

    if (match) {
      assignFilesToInput(match.input, match.files);
      var label = match.files.length === 1
        ? '已粘贴文件：' + match.files[0].name
        : '已粘贴 ' + match.files.length + ' 个文件';
      if (notice) label += '（' + notice + '）';
      showToast(label, false);
      return true;
    }

    // Strategy 2: If no <input type="file"> exists in DOM, try native drag-and-drop on chat area.
    if (preferredTarget && tryNativeDropOnTarget(files, preferredTarget)) {
      var dropLabel = files.length === 1
        ? '已粘贴文件：' + files[0].name
        : '已粘贴 ' + files.length + ' 个文件';
      if (notice) dropLabel += '（' + notice + '）';
      showToast(dropLabel, false);
      return true;
    }

    // Strategy 3: Fallback event dispatch when no file input matched.
    if (dispatchFallbackEvents(files, allowSyntheticPaste, preferredTarget)) {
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
    var dirCount = 0;
    if (clipboardData.items && clipboardData.items.length) {
      for (var i = 0; i < clipboardData.items.length; i++) {
        var it = clipboardData.items[i];
        if (!it || it.kind !== 'file') continue;
        try {
          if (typeof it.webkitGetAsEntry === 'function') {
            var entry = it.webkitGetAsEntry();
            if (entry && entry.isDirectory) {
              dirCount++;
              continue;
            }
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
        if (!skippedReason) skippedReason = '超过单文件 200MB 限制';
        continue;
      }
      if (total + size > MAX_TOTAL_BYTES) {
        if (!skippedReason) skippedReason = '超过单次总大小 300MB 限制';
        continue;
      }
      total += size;
      valid.push(file);
    }
    return { valid: valid, skippedReason: skippedReason, rawCount: raw.length, dirCount: dirCount };
  }

  function onNativePasteCapture(e) {
    if (!e || !e.clipboardData) return;
    if (hasVisiblePasswordInput(document)) return;

    var res = filterNativeFiles(e.clipboardData);

    // Pure text / HTML paste: leave 100% untouched for native browser paste.
    if (!res.rawCount) return;

    // Pure image / screenshot paste: leave 100% untouched for the site's native image paste handler.
    if (res.valid.length > 0 && res.valid.every(isImageFile)) return;

    // Non-image local files (Word/PDF/exe/bat/zip/...): handle right here in CAPTURE phase
    // before the site's #editArea paste listener calls stopPropagation() and discards non-image files.
    if (!res.valid.length) {
      if (res.skippedReason) {
        e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        showToast(res.skippedReason, true);
      } else if (res.dirCount > 0) {
        e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        showToast('暂不支持直接粘贴文件夹', true);
      }
      return;
    }

    var preferredTarget = (e.target && e.target.nodeType === 1) ? e.target : document.activeElement;
    var needsSnapshot = res.valid.some(function (f) {
      var sz = Number((f && f.size) || 0);
      return f && typeof f.arrayBuffer === 'function' && sz > 0 && sz <= MAX_SNAPSHOT_BYTES;
    });

    if (needsSnapshot && typeof Promise !== 'undefined' && typeof Promise.all === 'function') {
      e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      Promise.all(res.valid.map(snapshotFileToMemory)).then(function (stableFiles) {
        deliverFiles(stableFiles, res.skippedReason, false, preferredTarget);
      });
      return;
    }

    if (deliverFiles(res.valid, res.skippedReason, false, preferredTarget)) {
      e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
    }
  }

  function bindPasteListener(doc) {
    if (!doc || typeof doc.addEventListener !== 'function') return;
    if (doc.__cwPasteListenerBound) return;
    doc.__cwPasteListenerBound = true;
    doc.addEventListener('paste', onNativePasteCapture, true);
  }

  function rebindAllDocs() {
    var docs = collectDocs();
    for (var i = 0; i < docs.length; i++) bindPasteListener(docs[i]);
  }

  window.__cwRebindPasteDocs = rebindAllDocs;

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

    deliverFiles(files, payload.notice || '', true, document.activeElement);
  }

  rebindAllDocs();

  if (typeof window.__cwOnPasteFiles === 'function') {
    window.__cwOnPasteFiles(handlePasteFiles);
  }
  return 'ok';
})();

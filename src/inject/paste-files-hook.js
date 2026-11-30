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

  function diag(tag, data) {
    try {
      if (typeof window.__cwPasteDiag === 'function') {
        window.__cwPasteDiag(tag, data);
      }
    } catch (e) {}
  }

  function descEl(el) {
    if (!el || el.nodeType !== 1) return null;
    var cls = typeof el.className === 'string' ? el.className.trim().slice(0, 80) : '';
    return {
      tag: el.tagName || '',
      id: el.id || '',
      cls: cls,
      editable: Boolean(el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'),
      title: (el.getAttribute && (el.getAttribute('title') || el.getAttribute('aria-label'))) || '',
    };
  }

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

  function collectDocsInfo() {
    var docs = [document];
    var crossOrigin = [];
    try {
      var frames = document.querySelectorAll('iframe');
      for (var i = 0; i < frames.length; i++) {
        try {
          if (frames[i].contentDocument) docs.push(frames[i].contentDocument);
        } catch (e) {
          crossOrigin.push(String(frames[i].src || '(no-src)').slice(0, 140));
        }
      }
    } catch (e) {}
    return { docs: docs, crossOrigin: crossOrigin };
  }

  function collectDocs() {
    return collectDocsInfo().docs;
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

  function collectToolbarHints(docs) {
    var hints = [];
    var kw = /file|upload|attach|folder|img|image|文件|附件|上传|图片/i;
    for (var d = 0; d < docs.length && hints.length < 20; d++) {
      try {
        var nodes = docs[d].querySelectorAll('button, [role="button"], label, i, span, a');
        for (var i = 0; i < nodes.length && hints.length < 20; i++) {
          var el = nodes[i];
          if (isElementHidden(el)) continue;
          var cls = typeof el.className === 'string' ? el.className : '';
          var title = (el.getAttribute && (el.getAttribute('title') || el.getAttribute('aria-label'))) || '';
          var combined = title + ' ' + cls;
          if (!kw.test(combined)) continue;
          hints.push({
            docIdx: d,
            tag: el.tagName,
            id: el.id || '',
            cls: cls.trim().slice(0, 70),
            title: title.slice(0, 40),
          });
        }
      } catch (e) {}
    }
    return hints;
  }

  function findBestFileInput(files, auditOut, relaxAccept) {
    var allImages = files.every(isImageFile);
    var info = collectDocsInfo();
    var docs = info.docs;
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
        var entry = auditOut
          ? {
              docIdx: d,
              id: input.id || '',
              name: input.name || '',
              cls: typeof input.className === 'string' ? input.className.slice(0, 60) : '',
              accept: accept.slice(0, 180),
              multiple: Boolean(input.multiple),
              disabled: Boolean(input.disabled),
              vis: vis,
              dist: dist,
              parentCls: input.parentElement && typeof input.parentElement.className === 'string'
                ? input.parentElement.className.slice(0, 60)
                : '',
              status: '',
              score: null,
            }
          : null;

        if (input.disabled) {
          if (entry) { entry.status = 'skip:disabled'; auditOut.push(entry); }
          continue;
        }
        if (!allImages && isImageOnlyAccept(accept)) {
          if (entry) { entry.status = 'skip:image-only'; auditOut.push(entry); }
          continue;
        }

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
            if (entry) { entry.status = 'skip:accept-mismatch'; auditOut.push(entry); }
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

        if (entry) {
          entry.status = 'candidate';
          entry.score = score;
          entry.matchedCount = matchedFiles.length;
          auditOut.push(entry);
        }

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
      diag('prime-input-click', { inputId: input.id || '', prevented: Boolean(ev.defaultPrevented) });
      return true;
    } catch (e) {
      diag('prime-input-click-err', String(e));
      return false;
    } finally {
      input.removeEventListener('click', guardClick, true);
    }
  }

  function assignFilesToInput(input, files) {
    function pushBatch(batch) {
      var dt = new DataTransfer();
      for (var i = 0; i < batch.length; i++) dt.items.add(batch[i]);
      try { input.value = ''; } catch (e) {}
      input.files = dt.files;
      var assignedCount = input.files ? input.files.length : -1;
      var chRes = input.dispatchEvent(new Event('change', { bubbles: true }));
      diag('assign-batch', {
        inputId: input.id || '',
        inputAccept: (input.getAttribute && input.getAttribute('accept')) || '',
        batchNames: batch.map(function (f) { return f.name; }),
        batchSizes: batch.map(function (f) { return Number(f.size || 0); }),
        assignedCount: assignedCount,
        changeEv: chRes,
      });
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
            try { pushBatch([file]); } catch (e) {
              diag('assign-batch-err', String(e));
            }
          }, delay);
        })(files[idx], idx * 240);
      }
    }

    // Trigger the button's click handler (without opening the OS file picker) so Clink
    // refreshes its /api/media/upload-url token before `change` starts the OSS upload.
    if (primeFileInputClick(input)) {
      setTimeout(runBatches, 220);
      return;
    }
    runBatches();
  }

  function snapshotFileToMemory(file) {
    if (!file || typeof file.arrayBuffer !== 'function') return Promise.resolve(file);
    var size = Number(file.size || 0);
    if (size <= 0 || size > MAX_SNAPSHOT_BYTES) return Promise.resolve(file);
    var t0 = Date.now();
    return file.arrayBuffer().then(
      function (ab) {
        var cloned = new File([ab], file.name, {
          type: file.type || 'application/octet-stream',
          lastModified: file.lastModified || Date.now(),
        });
        diag('file-snapshot-ok', { name: file.name, bytes: ab.byteLength, ms: Date.now() - t0 });
        return cloned;
      },
      function (err) {
        diag('file-snapshot-err', { name: file.name, err: String(err) });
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

      var accepted = Boolean(dropEv.defaultPrevented);
      diag('native-drop-try', {
        target: descEl(target),
        overPrevented: Boolean(overEv.defaultPrevented),
        dropPrevented: accepted,
        fileNames: files.map(function (f) { return f.name; }),
      });
      return accepted;
    } catch (e) {
      diag('native-drop-err', String(e));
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
      var pastePrevented = false;
      if (allowSyntheticPaste) {
        try {
          var pasteEv = new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          });
          target.dispatchEvent(pasteEv);
          pastePrevented = Boolean(pasteEv.defaultPrevented);
          handled = pastePrevented;
        } catch (e) {}
      }

      var dropPrevented = false;
      if (!handled) {
        try {
          target.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
          target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
          var dropEv = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
          target.dispatchEvent(dropEv);
          dropPrevented = Boolean(dropEv.defaultPrevented);
          handled = true;
        } catch (e) {}
      }
      diag('fallback-dispatch', {
        target: descEl(target),
        allowSyntheticPaste: Boolean(allowSyntheticPaste),
        pastePrevented: pastePrevented,
        dropPrevented: dropPrevented,
        fileNames: files.map(function (f) { return f.name; }),
      });
      if (handled) return true;
    }
    return false;
  }

  function deliverFiles(files, notice, allowSyntheticPaste, triggerSource, preferredTarget) {
    // Strategy 1: Match and populate the best <input type="file"> in the page / same-origin iframes.
    // (Must run BEFORE synthetic drop, because #editArea calls drop.preventDefault() without uploading.)
    var audit = [];
    var docsInfo = collectDocsInfo();
    var match = findBestFileInput(files, audit, false);
    var relaxed = false;
    if (!match) {
      match = findBestFileInput(files, null, true);
      relaxed = Boolean(match);
    }

    diag('inputs-census', {
      source: triggerSource || 'unknown',
      docsCount: docsInfo.docs.length,
      crossOriginIframes: docsInfo.crossOrigin,
      files: files.map(function (f) { return { name: f.name, type: f.type, size: Number(f.size || 0) }; }),
      inputs: audit,
      matched: match
        ? { id: match.input.id || '', accept: match.accept || '', score: match.score, matchedCount: match.files.length, relaxed: relaxed }
        : null,
      toolbarHints: match ? [] : collectToolbarHints(docsInfo.docs),
    });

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

  function snapshotClipboardData(cd) {
    var types = [];
    var items = [];
    var files = [];
    var textLen = 0;
    try {
      if (cd.types) {
        for (var t = 0; t < cd.types.length; t++) types.push(String(cd.types[t]));
      }
      if (cd.items) {
        for (var i = 0; i < cd.items.length; i++) {
          var it = cd.items[i];
          var f = it && it.kind === 'file' && typeof it.getAsFile === 'function' ? it.getAsFile() : null;
          items.push({
            kind: it ? it.kind : '',
            type: it ? it.type : '',
            file: f ? { name: f.name, size: Number(f.size || 0), type: f.type } : null,
          });
        }
      }
      if (cd.files) {
        for (var j = 0; j < cd.files.length; j++) {
          var fl = cd.files[j];
          files.push({ name: fl.name, size: Number(fl.size || 0), type: fl.type });
        }
      }
      if (typeof cd.getData === 'function') {
        textLen = String(cd.getData('text/plain') || '').length;
      }
    } catch (e) {}
    return { types: types, items: items, files: files, textLen: textLen };
  }

  function onNativePasteCapture(e) {
    if (!e || !e.clipboardData) return;
    var cd = e.clipboardData;
    var docsInfo = collectDocsInfo();
    var res = filterNativeFiles(cd);
    var hasPwd = hasVisiblePasswordInput(document);
    var allImages = res.valid.length > 0 && res.valid.every(isImageFile);

    diag('paste-capture', {
      target: descEl(e.target),
      active: descEl(document.activeElement),
      docsCount: docsInfo.docs.length,
      crossOriginIframes: docsInfo.crossOrigin,
      hasPwd: hasPwd,
      rawCount: res.rawCount,
      validCount: res.valid.length,
      dirCount: res.dirCount,
      allImages: allImages,
      cd: snapshotClipboardData(cd),
    });

    if (hasPwd) return;

    // Pure text / HTML paste: leave 100% untouched for native browser paste.
    if (!res.rawCount) return;

    // Pure image / screenshot paste: leave 100% untouched for the site's native image paste handler.
    if (allImages) return;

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
        deliverFiles(stableFiles, res.skippedReason, false, 'capture-paste-mem', preferredTarget);
      });
      return;
    }

    if (deliverFiles(res.valid, res.skippedReason, false, 'capture-paste', preferredTarget)) {
      e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
    }
  }

  function onTrustedDropObserve(e) {
    if (!e || !e.isTrusted || !e.dataTransfer) return;
    var fl = e.dataTransfer.files;
    if (!fl || !fl.length) return;
    var names = [];
    for (var i = 0; i < fl.length; i++) names.push(fl[i].name);
    diag('real-os-drop', { target: descEl(e.target), names: names });
  }

  function bindPasteListener(doc) {
    if (!doc || typeof doc.addEventListener !== 'function') return;
    if (doc.__cwPasteListenerBound) return;
    doc.__cwPasteListenerBound = true;
    doc.addEventListener('paste', onNativePasteCapture, true);
    doc.addEventListener('drop', onTrustedDropObserve, true);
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

    deliverFiles(files, payload.notice || '', true, 'context-menu-ipc', document.activeElement);
  }

  rebindAllDocs();

  if (typeof window.__cwOnPasteFiles === 'function') {
    window.__cwOnPasteFiles(handlePasteFiles);
  }
  return 'ok';
})();

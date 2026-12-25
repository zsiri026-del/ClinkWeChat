'use strict';

(function () {
  const { $, onCleanup, flashToast } = window.Shell;
  let timer = null;
  let settleTimer = null;
  let busy = false;
  let deepConfirmUntil = 0;

  function renderMem(stats) {
    if (!stats || typeof stats.totalMB !== 'number') return;
    const pill = $('memPill');
    const text = $('memText');
    if (!pill || !text) return;
    text.textContent = stats.totalMB + ' MB';
    pill.classList.toggle('warn', stats.totalMB >= 360 && stats.totalMB < 520);
    pill.classList.toggle('high', stats.totalMB >= 520);
    const otherPart = stats.otherMB ? ` / 其他 ${stats.otherMB}` : '';
    const actionTip = deepConfirmUntil > Date.now()
      ? '再次点击将重载工作台进程彻底释放（保留登录）'
      : '点击立即释放内存';
    pill.title = `总内存 ${stats.totalMB} MB（主进程 ${stats.mainMB} / 页面 ${stats.rendererMB} / GPU ${stats.gpuMB}${otherPart}）· ${actionTip}`;
  }

  async function pollOnce() {
    if (document.visibilityState !== 'visible') return;
    try {
      renderMem(await window.app.memoryStats());
    } catch {}
  }

  function startPoll() {
    stopPoll();
    pollOnce();
    timer = setInterval(pollOnce, 12000);
  }

  function stopPoll() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function runDeepRecycle() {
    if (busy) return;
    busy = true;
    deepConfirmUntil = 0;
    try {
      flashToast('正在重置工作台进程以深度释放内存（保留登录态）…', 3000);
      const r = await window.app.memoryDeepRecycle();
      if (r && r.stats) renderMem(r.stats);
      if (!r || (!r.ok && !r.partial)) {
        flashToast('深度释放失败，请稍后重试', 3500);
        return;
      }
      const msg = r.freedMB > 0
        ? `工作台已重建，释放约 ${r.freedMB} MB（当前 ${r.afterMB} MB）`
        : `工作台已重建（当前 ${r.afterMB || '--'} MB）`;
      flashToast(msg, 4500);
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        pollOnce();
      }, 2500);
    } catch {
      flashToast('深度释放失败', 3000);
    } finally {
      busy = false;
    }
  }

  async function runOptimize() {
    if (busy) return;
    if (deepConfirmUntil > Date.now()) {
      return runDeepRecycle();
    }
    busy = true;
    try {
      const r = await window.app.memoryOptimize();
      if (r && r.stats) renderMem(r.stats);
      if (!r || (!r.ok && !r.partial)) {
        flashToast('内存清理失败，请稍后重试', 3500);
        return;
      }
      if (r.suggestDeepRecycle) {
        deepConfirmUntil = Date.now() + 10000;
        if (r.stats) renderMem(r.stats);
        const prefix = r.freedMB > 0
          ? `常规清理释放 ${r.freedMB} MB（当前 ${r.afterMB} MB，网页存在驻留内存）`
          : `常规清理已达上限（当前 ${r.afterMB} MB，网页存在驻留内存）`;
        flashToast(`${prefix}。10 秒内再点一次可重载工作台彻底释放`, 6500);
        return;
      }
      deepConfirmUntil = 0;
      if (r.partial) {
        flashToast(`部分内存已清理（当前 ${r.afterMB} MB），仍有少量清理失败`, 4500);
        return;
      }
      const msg = r.freedMB > 0
        ? `内存已清理，释放约 ${r.freedMB} MB（当前 ${r.afterMB} MB）`
        : `内存已整理（当前 ${r.afterMB || '--'} MB）`;
      flashToast(msg, 4500);
    } catch {
      flashToast('内存清理失败', 3000);
    } finally {
      busy = false;
    }
  }

  function init() {
    const onVis = () => (document.visibilityState === 'visible' ? startPoll() : stopPoll());
    document.addEventListener('visibilitychange', onVis);
    const pill = $('memPill');
    const railBtn = $('railBoostBtn');
    if (pill) pill.addEventListener('click', runOptimize);
    if (railBtn) railBtn.addEventListener('click', runOptimize);

    onCleanup(window.app.onMemoryOptimized((r) => {
      if (!r) return;
      if (r.deep || (r.stats && r.stats.totalMB < 520)) deepConfirmUntil = 0;
      if (r.stats) renderMem(r.stats);
    }));
    onCleanup(() => {
      stopPoll();
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      document.removeEventListener('visibilitychange', onVis);
      if (pill) pill.removeEventListener('click', runOptimize);
      if (railBtn) railBtn.removeEventListener('click', runOptimize);
    });

    if (document.visibilityState === 'visible') startPoll();
  }

  window.Shell.memory = { init, runOptimize, runDeepRecycle };
})();

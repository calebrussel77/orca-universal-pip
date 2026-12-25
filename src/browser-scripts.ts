export const PIP_TRIGGER_BUTTON_ID = '__orca_universal_pip_trigger__'

const ATTACH_LEAVE_TRACKER_HELPER = `
function attachPipLeaveTracker(videoEl) {
  if (!videoEl) return;
  window.__orcaUniversalPipLeave = null;
  window.__orcaUniversalPipLeavePending = false;
  window.__orcaUniversalPipSelfExit = false;
  if (videoEl.__orcaUniversalPipLeaveHooked) return;
  videoEl.__orcaUniversalPipLeaveHooked = true;

  let lastPausedAt = videoEl.paused ? Date.now() - 1000 : 0;

  videoEl.addEventListener('play', () => {
    lastPausedAt = 0;
  });

  videoEl.addEventListener('pause', () => {
    lastPausedAt = Date.now();
  });

  videoEl.addEventListener('leavepictureinpicture', () => {
    if (window.__orcaUniversalPipSelfExit) {
      window.__orcaUniversalPipSelfExit = false;
      window.__orcaUniversalPipLeavePending = false;
      window.__orcaUniversalPipLeave = { reason: 'plugin_exit', at: Date.now() };
      return;
    }
    const leaveAt = Date.now();
    window.__orcaUniversalPipLeavePending = true;
    setTimeout(() => {
      window.__orcaUniversalPipLeavePending = false;
      const stillPlaying = !videoEl.paused && !videoEl.ended;
      if (stillPlaying) {
        window.__orcaUniversalPipLeave = { reason: 'back_to_tab', at: Date.now() };
        return;
      }
      // If Chromium just paused a playing video right as PiP closed (<400ms window), user clicked Close (X).
      const justPausedByClose = lastPausedAt > 0 && Math.abs(lastPausedAt - leaveAt) < 400;
      window.__orcaUniversalPipLeave = {
        reason: justPausedByClose ? 'close' : 'leave_while_paused',
        at: Date.now()
      };
    }, 80);
  });
}
`

const COLLECT_VIDEOS_HELPER = `
function collectVideos(rootDoc, minWidth) {
  const found = [];
  const seenDocs = new Set();

  function walkRoot(root, ownerDoc) {
    if (!root) return;
    const elements = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of elements) {
      if (el.tagName === 'VIDEO') {
        const rect = el.getBoundingClientRect();
        const width = Math.max(el.videoWidth || 0, Math.round(rect.width || 0));
        const height = Math.max(el.videoHeight || 0, Math.round(rect.height || 0));
        const isPip = ownerDoc.pictureInPictureElement === el;
        if (isPip || (el.readyState >= 1 && width >= minWidth && height >= 80)) {
          const isPlaying = !el.paused && !el.ended && el.readyState >= 2;
          found.push({
            el,
            doc: ownerDoc,
            isPip,
            isPlaying,
            muted: Boolean(el.muted || el.volume === 0),
            width,
            height,
            area: width * height
          });
        }
      }
      if (el.shadowRoot) {
        walkRoot(el.shadowRoot, ownerDoc);
      }
      if (el.tagName === 'IFRAME') {
        try {
          const childDoc = el.contentDocument;
          if (childDoc && !seenDocs.has(childDoc)) {
            seenDocs.add(childDoc);
            walkRoot(childDoc, childDoc);
          }
        } catch {
          // Cross-origin iframe: cannot inspect directly.
        }
      }
    }
  }

  seenDocs.add(rootDoc);
  walkRoot(rootDoc, rootDoc);
  return found;
}

function pickBestVideo(candidates, onlyPlaying) {
  const existingPip = candidates.find((c) => c.isPip);
  if (existingPip) return existingPip;

  const eligible = onlyPlaying ? candidates.filter((c) => c.isPlaying) : candidates;
  if (eligible.length === 0) return null;

  eligible.sort((a, b) => {
    if (a.isPlaying !== b.isPlaying) return a.isPlaying ? -1 : 1;
    if (a.muted !== b.muted) return a.muted ? 1 : -1;
    return b.area - a.area;
  });
  return eligible[0];
}
`

export function buildInspectVideoScript(minWidth: number): string {
  const safeMinWidth = Math.max(50, Math.min(1920, Math.floor(minWidth)))
  return `(() => {
    ${COLLECT_VIDEOS_HELPER}
    const candidates = collectVideos(document, ${safeMinWidth});
    const best = pickBestVideo(candidates, false);
    if (!best) {
      return JSON.stringify({
        found: false,
        isPlaying: false,
        isPip: false,
        title: document.title || '',
        width: 0,
        height: 0,
        muted: false
      });
    }
    return JSON.stringify({
      found: true,
      isPlaying: best.isPlaying,
      isPip: best.isPip,
      title: document.title || '',
      width: best.width,
      height: best.height,
      muted: best.muted
    });
  })()`
}

export function buildInjectPipTriggerScript(minWidth: number, onlyPlaying: boolean): string {
  const safeMinWidth = Math.max(50, Math.min(1920, Math.floor(minWidth)))
  const safeOnlyPlaying = Boolean(onlyPlaying)
  return `(() => {
    ${ATTACH_LEAVE_TRACKER_HELPER}
    ${COLLECT_VIDEOS_HELPER}
    document.getElementById('${PIP_TRIGGER_BUTTON_ID}')?.remove();
    window.__orcaUniversalPipResult = JSON.stringify({ ok: false, error: 'pending' });

    const btn = document.createElement('button');
    btn.id = '${PIP_TRIGGER_BUTTON_ID}';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Universal PiP trigger');
    Object.assign(btn.style, {
      position: 'fixed',
      top: '2px',
      left: '2px',
      width: '28px',
      height: '28px',
      opacity: '0.01',
      zIndex: '2147483647',
      pointerEvents: 'auto',
      border: '0',
      padding: '0',
      margin: '0',
      background: 'transparent'
    });

    const cleanupTimer = setTimeout(() => btn.remove(), 12000);

    btn.addEventListener('click', async (event) => {
      event.stopPropagation();
      clearTimeout(cleanupTimer);
      try {
        const candidates = collectVideos(document, ${safeMinWidth});
        const best = pickBestVideo(candidates, ${safeOnlyPlaying});
        if (!best) {
          window.__orcaUniversalPipResult = JSON.stringify({ ok: false, error: 'no_video' });
          return;
        }
        if (best.isPip) {
          attachPipLeaveTracker(best.el);
          window.__orcaUniversalPipResult = JSON.stringify({
            ok: true,
            alreadyActive: true,
            width: best.width,
            height: best.height
          });
          return;
        }
        if (best.el.disablePictureInPicture) {
          best.el.disablePictureInPicture = false;
        }
        attachPipLeaveTracker(best.el);
        const pipWin = await best.el.requestPictureInPicture();
        window.__orcaUniversalPipResult = JSON.stringify({
          ok: true,
          alreadyActive: false,
          width: pipWin.width,
          height: pipWin.height
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        window.__orcaUniversalPipResult = JSON.stringify({ ok: false, error: message });
      } finally {
        btn.remove();
      }
    }, { once: true });

    (document.body || document.documentElement).appendChild(btn);
    return 'injected';
  })()`
}

export function buildReadPipResultScript(): string {
  return `(() => {
    const raw = window.__orcaUniversalPipResult;
    if (typeof raw === 'string') return raw;
    return JSON.stringify({ ok: Boolean(document.pictureInPictureElement) });
  })()`
}

export function buildCheckPipActiveScript(): string {
  return `(() => {
    ${ATTACH_LEAVE_TRACKER_HELPER}
    function findActivePip(rootDoc, seen = new Set()) {
      if (!rootDoc || seen.has(rootDoc)) return null;
      seen.add(rootDoc);
      if (rootDoc.pictureInPictureElement) {
        return rootDoc.pictureInPictureElement;
      }
      const iframes = rootDoc.querySelectorAll ? rootDoc.querySelectorAll('iframe') : [];
      for (const frame of iframes) {
        try {
          const hit = findActivePip(frame.contentDocument, seen);
          if (hit) return hit;
        } catch {
          // Cross-origin iframe.
        }
      }
      return null;
    }
    const pipEl = findActivePip(document);
    if (pipEl) {
      attachPipLeaveTracker(pipEl);
      return JSON.stringify({
        active: true,
        paused: typeof pipEl.paused === 'boolean' ? pipEl.paused : null,
        title: document.title || '',
        leaveReason: null
      });
    }
    if (window.__orcaUniversalPipLeavePending) {
      return JSON.stringify({
        active: false,
        paused: null,
        title: document.title || '',
        leaveReason: 'pending'
      });
    }
    const leave = window.__orcaUniversalPipLeave || null;
    window.__orcaUniversalPipLeave = null;
    return JSON.stringify({
      active: false,
      paused: null,
      title: document.title || '',
      leaveReason: leave && typeof leave.reason === 'string' ? leave.reason : null
    });
  })()`
}

export function buildExitPipScript(): string {
  return `(async () => {
    window.__orcaUniversalPipSelfExit = true;
    window.__orcaUniversalPipLeave = null;
    window.__orcaUniversalPipLeavePending = false;
    async function exitInDoc(rootDoc, seen = new Set()) {
      if (!rootDoc || seen.has(rootDoc)) return false;
      seen.add(rootDoc);
      if (rootDoc.pictureInPictureElement && typeof rootDoc.exitPictureInPicture === 'function') {
        await rootDoc.exitPictureInPicture();
        return true;
      }
      const iframes = rootDoc.querySelectorAll ? rootDoc.querySelectorAll('iframe') : [];
      for (const frame of iframes) {
        try {
          if (await exitInDoc(frame.contentDocument, seen)) return true;
        } catch {
          // Cross-origin iframe.
        }
      }
      return false;
    }
    try {
      const exited = await exitInDoc(document);
      if (!exited) {
        window.__orcaUniversalPipSelfExit = false;
      }
      return JSON.stringify({ exited });
    } catch {
      window.__orcaUniversalPipSelfExit = false;
      return JSON.stringify({ exited: false });
    }
  })()`
}

export function buildTogglePlayPauseScript(): string {
  return `(async () => {
    function findActivePip(rootDoc, seen = new Set()) {
      if (!rootDoc || seen.has(rootDoc)) return null;
      seen.add(rootDoc);
      if (rootDoc.pictureInPictureElement) {
        return rootDoc.pictureInPictureElement;
      }
      const iframes = rootDoc.querySelectorAll ? rootDoc.querySelectorAll('iframe') : [];
      for (const frame of iframes) {
        try {
          const hit = findActivePip(frame.contentDocument, seen);
          if (hit) return hit;
        } catch {
          // Cross-origin iframe.
        }
      }
      return null;
    }
    const pipEl = findActivePip(document);
    if (!pipEl) {
      return JSON.stringify({ ok: false, paused: null });
    }
    try {
      if (pipEl.paused) {
        await pipEl.play();
      } else {
        pipEl.pause();
      }
      return JSON.stringify({ ok: true, paused: Boolean(pipEl.paused) });
    } catch {
      return JSON.stringify({ ok: false, paused: Boolean(pipEl.paused) });
    }
  })()`
}

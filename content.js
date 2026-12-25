// ChatGPT Quick Bar — dynamically adapts to ChatGPT's model/effort slider stops
// and adds Web / Image tool toggles above the composer.
(() => {
  'use strict';
  if (window.__cgqbLoaded) return;
  window.__cgqbLoaded = true;

  const BAR_ID = 'cgqb-bar';
  const CACHE_KEY = 'cgqb_stops_v3';
  const SESSION_SYNC_KEY = 'cgqb_synced_v3';
  const LAST_INDEX_KEY = 'cgqb_last_stop_index_v3';
  const CACHE_MAX_AGE_MS = 6 * 60 * 60 * 1000; // 6 hours

  // Fallback used only if initial discovery fails before any cache exists.
  const FALLBACK_STOPS = [
    { index: 0, model: '', effort: 'Instant', fullLabel: 'Instant', sig: { effortAttr: 'none' } },
    { index: 1, model: '', effort: 'Medium', fullLabel: 'Medium', sig: { effortAttr: 'medium' } },
    { index: 2, model: '', effort: 'High', fullLabel: 'High', sig: { effortAttr: 'high' } },
  ];

  const IGNORED_TRIGGER_ATTRS = new Set([
    'id', 'class', 'style', 'type', 'tabindex',
    'data-state', 'aria-expanded', 'aria-controls', 'aria-owns', 'aria-haspopup',
    'data-radix-collection-item', 'data-slot',
  ]);

  const ICONS = {
    web:
      '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="10" cy="10" r="7.25"/><path d="M2.75 10h14.5"/>' +
      '<path d="M10 2.75c1.9 2 2.9 4.4 2.9 7.25S11.9 15.25 10 17.25C8.1 15.25 7.1 12.85 7.1 10S8.1 4.75 10 2.75z"/></svg>',
    image:
      '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<rect x="2.75" y="3.75" width="14.5" height="12.5" rx="3"/><circle cx="7.25" cy="8" r="1.4"/>' +
      '<path d="M3.25 14l4.1-3.6a1.2 1.2 0 0 1 1.6 0l1.55 1.4 2.4-2.35a1.2 1.2 0 0 1 1.7 0l2.15 2.15"/></svg>',
  };

  const HINTS = [
    { key: 'web', label: 'Web', type: 'search', menuText: /^web search/i, title: 'Web search' },
    { key: 'image', label: 'Image', type: 'picture_v2', menuText: /^create image/i, title: 'Create image' },
  ];

  // ---------- state ----------
  let stops = [];
  let cacheTimestamp = 0;
  let lastKnownIndex = loadLastIndex();
  let busy = false;
  let needsRediscover = false;
  let autoSyncTimer = null;
  let autoSyncAttempts = 0;
  let renderedSignature = '';

  function loadCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.stops) || parsed.stops.length === 0) return false;
      stops = parsed.stops;
      cacheTimestamp = Number(parsed.updatedAt) || 0;
      return true;
    } catch (_) {
      return false;
    }
  }

  function saveCache(nextStops) {
    stops = nextStops;
    cacheTimestamp = Date.now();
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({
        version: 2,
        updatedAt: cacheTimestamp,
        stops: nextStops,
      }));
    } catch (_) {}
  }

  function loadLastIndex() {
    try {
      const v = sessionStorage.getItem(LAST_INDEX_KEY);
      if (v === null) return null;
      const n = Number(v);
      return Number.isInteger(n) && n >= 0 ? n : null;
    } catch (_) {
      return null;
    }
  }

  function setLastIndex(idx) {
    if (!Number.isInteger(idx) || idx < 0) return;
    lastKnownIndex = idx;
    try {
      sessionStorage.setItem(LAST_INDEX_KEY, String(idx));
    } catch (_) {}
  }

  function hasSyncedThisSession() {
    try {
      return sessionStorage.getItem(SESSION_SYNC_KEY) === '1';
    } catch (_) {
      return false;
    }
  }

  function markSyncedThisSession() {
    try {
      sessionStorage.setItem(SESSION_SYNC_KEY, '1');
    } catch (_) {}
  }

  loadCache();

  // ---------- helpers ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(fn, timeout = 2000, step = 35) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  function cleanText(s) {
    return (s || '')
      .replace(/[›>]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function pointer(el, type, x, y) {
    el.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true, cancelable: true, composed: true,
        clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse',
        isPrimary: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0,
      })
    );
  }

  function pressAt(el, x, y) {
    if (x === undefined) {
      const r = el.getBoundingClientRect();
      x = r.left + r.width / 2;
      y = r.top + r.height / 2;
    }
    pointer(el, 'pointerdown', x, y);
    pointer(el, 'pointerup', x, y);
  }

  function pressEscape() {
    const opts = { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true };
    (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', opts));
    document.dispatchEvent(new KeyboardEvent('keydown', opts));
  }

  const editor = () =>
    document.querySelector('[data-composer-markdown][contenteditable="true"]') ||
    document.querySelector('#prompt-textarea');

  const composerForm = () => {
    const ed = editor();
    if (!ed) return null;
    return ed.closest('form') || ed.closest('fieldset')?.parentElement || null;
  };

  const effortTrigger = () =>
    document.querySelector('button[data-composer-navigation-target="reasoning"]') ||
    document.querySelector('button[aria-label="Select ChatGPT model"]') ||
    document.querySelector('button[data-selected-reasoning-effort]') ||
    document.querySelector('button[aria-label*="Select" i][aria-label*="model" i]');

  const modelSwitcher = () =>
    document.querySelector('button[data-testid="model-switcher-dropdown-button"]');

  const plusButton = () =>
    document.querySelector('button[data-composer-navigation-target="add-context"]') ||
    document.querySelector('button[aria-label="Add files and more"]');

  const pill = (type) => editor()?.querySelector(`[data-system-hint-type="${type}"]`) || null;

  function focusEditorEnd() {
    const ed = editor();
    if (!ed) return;
    ed.focus();
    try {
      const sel = getSelection();
      const r = document.createRange();
      r.selectNodeContents(ed);
      r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    } catch (_) {}
  }

  // ---------- inspecting ChatGPT's slider menu ----------
  function getSortedDots(root) {
    if (!root) return [];
    const dots = [...root.querySelectorAll('span[data-selected]')];
    if (dots.length < 2) return [];
    return dots.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  }

  function findOpenSlider() {
    const containers = document.querySelectorAll(
      '[role="menu"][data-state="open"], [data-radix-popper-content-wrapper] [data-state="open"]'
    );
    for (const c of containers) {
      const menu = c.closest('[role="menu"]') || c;
      let root = menu.querySelector('span[data-locked]');
      if (!root) {
        const firstDot = menu.querySelector('span[data-selected]');
        if (firstDot) {
          let p = firstDot.parentElement;
          while (p && p !== menu && p.querySelectorAll('span[data-selected]').length < 2) {
            p = p.parentElement;
          }
          if (p && p !== menu) root = p;
        }
      }
      if (!root) {
        const slider = menu.querySelector('[role="slider"]');
        if (slider) root = slider.parentElement;
      }
      const dots = getSortedDots(root);
      if (root && dots.length >= 2) {
        return { menu, root, dots };
      }
    }
    return null;
  }

  function getActiveDotIndex(menu, root, dots) {
    if (!dots || dots.length === 0) return -1;

    // 1. Standard ARIA slider attributes if present.
    const slider = menu.querySelector('[role="slider"]');
    if (slider) {
      const val = Number(slider.getAttribute('aria-valuenow'));
      const min = Number(slider.getAttribute('aria-valuemin') ?? 0);
      const max = Number(slider.getAttribute('aria-valuemax') ?? (dots.length - 1));
      if (Number.isFinite(val) && Number.isFinite(min) && Number.isFinite(max) && max > min) {
        const idx = Math.round(((val - min) / (max - min)) * (dots.length - 1));
        if (idx >= 0 && idx < dots.length) return idx;
      }
    }

    // 2. data-selected="true" on the stop dots (either single active dot or cumulative 0..k).
    const selected = [];
    for (let i = 0; i < dots.length; i++) {
      if (dots[i].getAttribute('data-selected') === 'true') selected.push(i);
    }
    if (selected.length === 1) return selected[0];
    if (selected.length > 1) return selected[selected.length - 1];

    // 3. Visual fallback: match the slider thumb's X center to the closest dot.
    const thumb =
      menu.querySelector('[role="slider"]') ||
      [...root.querySelectorAll('*')].find((el) => {
        if (dots.includes(el)) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 16 && r.width <= 40 && Math.abs(r.width - r.height) <= 4;
      });
    if (thumb) {
      const tx = thumb.getBoundingClientRect().left + thumb.getBoundingClientRect().width / 2;
      let bestIdx = 0;
      let bestDist = Infinity;
      dots.forEach((d, i) => {
        const dr = d.getBoundingClientRect();
        const dist = Math.abs(dr.left + dr.width / 2 - tx);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      });
      return bestIdx;
    }

    return -1;
  }

  function extractTextChunks(container, excludeNode) {
    const chunks = [];
    if (!container) return chunks;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = cleanText(node.nodeValue);
      if (!text) continue;
      const el = node.parentElement;
      if (!el) continue;
      if (excludeNode && excludeNode.contains(el)) continue;
      if (el.closest('svg, style, script, noscript, .sr-only')) continue;
      chunks.push(text);
    }
    return chunks;
  }

  function readMenuLabel(menu, root) {
    const effortEl = menu.querySelector('[data-effort-only]');
    const effort = cleanText(effortEl?.textContent);

    // Find the title/header row containing [data-effort-only] without scooping up
    // unrelated description text or the slider root itself.
    let header = null;
    if (effortEl) {
      let cur = effortEl.parentElement;
      while (cur && cur !== menu && !cur.contains(root)) {
        header = cur;
        if (extractTextChunks(cur, root).length >= 2) break;
        if (cur.tagName === 'BUTTON' || cur.getAttribute('role') === 'menuitem') break;
        cur = cur.parentElement;
      }
    }

    let chunks = [];
    if (header) {
      chunks = extractTextChunks(header, root);
    } else {
      // Fallback if [data-effort-only] is ever removed: collect text above the slider track.
      const rootTop = root.getBoundingClientRect().top;
      const all = [];
      const walker = document.createTreeWalker(menu, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const text = cleanText(node.nodeValue);
        if (!text) continue;
        const el = node.parentElement;
        if (!el || root.contains(el) || el.closest('svg, style, script, noscript, .sr-only')) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.bottom <= rootTop + 10) all.push(text);
      }
      chunks = all;
    }

    const fullLabel = cleanText(chunks.join(' '));
    let model = '';
    let finalEffort = effort;

    if (finalEffort && fullLabel) {
      if (fullLabel.toLowerCase().endsWith(finalEffort.toLowerCase())) {
        model = cleanText(fullLabel.slice(0, fullLabel.length - finalEffort.length));
      } else {
        model = cleanText(chunks.filter((c) => c.toLowerCase() !== finalEffort.toLowerCase()).join(' '));
      }
    } else if (chunks.length >= 2) {
      finalEffort = chunks[chunks.length - 1];
      model = cleanText(chunks.slice(0, -1).join(' '));
    } else if (chunks.length === 1) {
      finalEffort = chunks[0];
    }

    return {
      model,
      effort: finalEffort,
      fullLabel: fullLabel || cleanText(`${model} ${finalEffort}`),
    };
  }

  // Capture non-volatile DOM attributes on the trigger & model switcher so we can
  // identify the active stop when the slider menu is closed.
  function capturePageState() {
    const trig = effortTrigger();
    const attrs = {};
    if (trig) {
      for (const a of trig.attributes) {
        if (IGNORED_TRIGGER_ATTRS.has(a.name)) continue;
        if (a.name.startsWith('data-') || a.name === 'aria-label') {
          attrs[a.name] = (a.value || '').trim();
        }
      }
    }
    return {
      attrs,
      effortAttr: (trig?.getAttribute('data-selected-reasoning-effort') || '').trim().toLowerCase(),
      trigText: cleanText(trig?.innerText),
      switcherText: cleanText(modelSwitcher()?.innerText),
    };
  }

  function matchStopIndex() {
    const list = activeStops();
    if (list.length === 0) return -1;
    const trig = effortTrigger();
    if (!trig) return -1;

    // If ChatGPT's native slider menu is currently open, read directly from it!
    const open = findOpenSlider();
    if (open && !busy) {
      const idx = getActiveDotIndex(open.menu, open.root, open.dots);
      if (idx >= 0 && idx < list.length) {
        setLastIndex(idx);
        return idx;
      }
    }

    const live = capturePageState();

    // Score each stop against captured page state signatures.
    let bestScore = -1;
    let tied = [];

    for (let i = 0; i < list.length; i++) {
      const stop = list[i];
      const sig = stop.sig || {};
      let score = 0;
      let mismatch = false;

      // Compare every captured data-* / aria-label attribute on effortTrigger.
      if (sig.attrs && Object.keys(sig.attrs).length > 0) {
        for (const [k, v] of Object.entries(sig.attrs)) {
          if (live.attrs[k] === v) {
            score += k === 'data-selected-reasoning-effort' ? 6 : 4;
          } else if (v !== '' && live.attrs[k] !== undefined) {
            mismatch = true;
          }
        }
      } else if (sig.effortAttr) {
        if (live.effortAttr === sig.effortAttr) score += 6;
        else if (live.effortAttr) mismatch = true;
      }

      if (sig.switcherText && live.switcherText) {
        if (sig.switcherText === live.switcherText) score += 8;
        else mismatch = true;
      }

      if (sig.trigText && live.trigText && sig.trigText !== 'Select model') {
        if (sig.trigText === live.trigText) score += 5;
        else mismatch = true;
      }

      // Bonus if switcher text contains this stop's model name.
      if (stop.model && live.switcherText && live.switcherText.toLowerCase().includes(stop.model.toLowerCase())) {
        score += 4;
      }

      // Fallback text matching if no signature attributes matched.
      if (!mismatch && score === 0) {
        const eff = (stop.effort || '').toLowerCase();
        if (eff && live.effortAttr && (live.effortAttr === eff || (eff === 'instant' && live.effortAttr === 'none'))) {
          score += 3;
        }
        if (stop.fullLabel && live.trigText.toLowerCase().includes(stop.fullLabel.toLowerCase())) {
          score += 3;
        }
      }

      if (mismatch) continue;
      if (score > bestScore) {
        bestScore = score;
        tied = [i];
      } else if (score === bestScore) {
        tied.push(i);
      }
    }

    if (bestScore > 0) {
      if (tied.length === 1) {
        setLastIndex(tied[0]);
        return tied[0];
      }
      // Multiple stops share the same closed-menu attributes (e.g. two "Medium" stops
      // if the trigger doesn't expose the model name): prefer the last known index.
      if (lastKnownIndex !== null && tied.includes(lastKnownIndex)) {
        return lastKnownIndex;
      }
      return tied[0];
    }

    // Trigger state doesn't match any cached stop — schedule a background re-sync.
    if (stops.length > 0 && !busy) {
      needsRediscover = true;
    }
    return lastKnownIndex !== null && lastKnownIndex < list.length ? lastKnownIndex : -1;
  }

  function activeStops() {
    return stops.length > 0 ? stops : FALLBACK_STOPS;
  }

  // ---------- driving ChatGPT ----------
  async function drive(fn) {
    if (busy) return false;
    busy = true;
    const bar = document.getElementById(BAR_ID);
    bar?.classList.add('cgqb-busy');
    document.documentElement.classList.add('cgqb-driving');
    try {
      await fn();
      return true;
    } catch (err) {
      console.warn('[ChatGPT Quick Bar]', err);
      return false;
    } finally {
      document.documentElement.classList.remove('cgqb-driving');
      bar?.classList.remove('cgqb-busy');
      busy = false;
      renderEffortControls();
      refresh();
    }
  }

  async function readStableMenuLabel(menu, root) {
    let prev = readMenuLabel(menu, root);
    await sleep(45);
    let curr = readMenuLabel(menu, root);
    if (curr.fullLabel !== prev.fullLabel) {
      await sleep(50);
      curr = readMenuLabel(menu, root);
    }
    return curr;
  }

  async function selectDotInMenu(menu, root, dots, targetIndex, prevLabel, { waitForLabelChange = false } = {}) {
    const liveDots = getSortedDots(root);
    const dotList = liveDots.length ? liveDots : dots;
    const dot = dotList[targetIndex];
    if (!dot) return false;
    const r = dot.getBoundingClientRect();
    const rootRect = root.getBoundingClientRect();
    let cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;

    const isDone = () => {
      const curDots = getSortedDots(root);
      const idx = getActiveDotIndex(menu, root, curDots.length ? curDots : dotList);
      const labelNow = readMenuLabel(menu, root).fullLabel;
      if (waitForLabelChange && prevLabel) {
        return !!labelNow && labelNow !== prevLabel && (idx < 0 || idx === targetIndex);
      }
      if (idx === targetIndex && (!prevLabel || !waitForLabelChange)) return true;
      if (prevLabel && labelNow && labelNow !== prevLabel) return true;
      return false;
    };

    pressAt(root, cx, cy);
    let moved = await waitFor(isDone, 350, 25);

    if (!moved) {
      // Retry directly on the dot (nudging slightly toward the outer edge for first/last stops).
      if (targetIndex === 0) cx = Math.min(cx, rootRect.left + 6);
      else if (targetIndex === dotList.length - 1) cx = Math.max(cx, rootRect.right - 6);
      pressAt(root, cx, cy);
      pressAt(dot, cx, cy);
      moved = await waitFor(isDone, 350, 25);
    }

    await sleep(40);
    return !!moved;
  }

  async function closeSliderMenu(trig) {
    pressEscape();
    const closed = await waitFor(() => !findOpenSlider(), 600, 30);
    if (!closed && trig) {
      pressAt(trig);
      await waitFor(() => !findOpenSlider(), 400, 30);
    }
    await sleep(40);
  }

  async function scanOpenSlider(open) {
    const { menu, root, dots } = open;
    const origIndex = getActiveDotIndex(menu, root, dots);
    const origLabel = readMenuLabel(menu, root);
    const origSig = capturePageState();

    const discovered = [];
    let currentIndex = origIndex;
    let currentLabelText = origLabel.fullLabel;

    for (let i = 0; i < dots.length; i++) {
      if (i === origIndex && origLabel.fullLabel) {
        discovered.push({
          index: i,
          model: origLabel.model,
          effort: origLabel.effort,
          fullLabel: origLabel.fullLabel,
          sig: origSig,
        });
        continue;
      }

      await selectDotInMenu(menu, root, dots, i, currentLabelText, {
        waitForLabelChange: i !== currentIndex,
      });
      const label = await readStableMenuLabel(menu, root);
      const sig = capturePageState();
      currentIndex = getActiveDotIndex(menu, root, dots);
      currentLabelText = label.fullLabel;

      discovered.push({
        index: i,
        model: label.model,
        effort: label.effort || `Option ${i + 1}`,
        fullLabel: label.fullLabel || `Option ${i + 1}`,
        sig,
      });
    }

    // Restore original stop if we moved away from it.
    if (origIndex >= 0 && origIndex < dots.length && currentIndex !== origIndex) {
      await selectDotInMenu(menu, root, dots, origIndex, currentLabelText, {
        waitForLabelChange: true,
      });
    }

    if (origIndex >= 0) setLastIndex(origIndex);
    return discovered;
  }

  async function discoverStops({ restoreFocus = false } = {}) {
    const trig = effortTrigger();
    if (!trig || busy) return false;
    const wasEditorFocused = document.activeElement === editor();

    return drive(async () => {
      pressAt(trig);
      const open = await waitFor(findOpenSlider, 2000, 35);
      if (!open) throw new Error('Model/effort slider menu did not open');

      const discovered = await scanOpenSlider(open);
      await closeSliderMenu(trig);

      if (discovered.length > 0) {
        saveCache(discovered);
        needsRediscover = false;
        markSyncedThisSession();
      }

      if (restoreFocus || wasEditorFocused) focusEditorEnd();
    });
  }

  async function setStop(targetIndex) {
    const trig = effortTrigger();
    if (!trig) return flashUnavailable(targetIndex);

    const list = activeStops();
    const expected = list[targetIndex];
    if (!expected) return flashUnavailable(targetIndex);

    if (matchStopIndex() === targetIndex && !needsRediscover) {
      focusEditorEnd();
      return;
    }

    await drive(async () => {
      pressAt(trig);
      const open = await waitFor(findOpenSlider, 2000, 35);
      if (!open) throw new Error('Model/effort slider menu did not open');

      const { menu, root, dots } = open;
      const beforeLabel = readMenuLabel(menu, root).fullLabel;

      // If ChatGPT changed the number of stops on the slider, re-discover immediately!
      if (dots.length !== stops.length) {
        const fresh = await scanOpenSlider(open);
        if (fresh.length > 0) {
          saveCache(fresh);
          needsRediscover = false;
          markSyncedThisSession();
          // Try to find the stop the user clicked by full label or effort name, otherwise clamp.
          let byLabel = fresh.findIndex(
            (s) => s.fullLabel.toLowerCase() === expected.fullLabel.toLowerCase()
          );
          if (byLabel < 0 && expected.effort) {
            byLabel = fresh.findIndex(
              (s) => s.effort.toLowerCase() === expected.effort.toLowerCase()
            );
          }
          targetIndex = byLabel >= 0 ? byLabel : Math.min(targetIndex, fresh.length - 1);
        }
      }

      const clamped = Math.max(0, Math.min(targetIndex, dots.length - 1));
      await selectDotInMenu(menu, root, dots, clamped, beforeLabel);

      const actualLabel = readMenuLabel(menu, root);
      const actualSig = capturePageState();
      const actualIdx = getActiveDotIndex(menu, root, dots);
      const finalIdx = actualIdx >= 0 ? actualIdx : clamped;

      // Self-heal if the name at this stop changed since our last scan.
      if (
        stops[finalIdx] &&
        actualLabel.fullLabel &&
        stops[finalIdx].fullLabel.toLowerCase() !== actualLabel.fullLabel.toLowerCase()
      ) {
        const fresh = await scanOpenSlider(open);
        if (fresh.length > 0) {
          saveCache(fresh);
          needsRediscover = false;
          markSyncedThisSession();
          // Re-select the clicked index after scanning.
          await selectDotInMenu(menu, root, dots, finalIdx, '');
        }
      } else if (stops[finalIdx]) {
        // Keep the closed-menu signature fresh.
        stops[finalIdx].sig = actualSig;
        saveCache(stops);
      }

      setLastIndex(finalIdx);
      await closeSliderMenu(trig);
      // Refresh stored signature after the menu closes (in case trigger attributes settle on close).
      if (stops[finalIdx]) {
        stops[finalIdx].sig = capturePageState();
        saveCache(stops);
      }
      focusEditorEnd();
    });
  }

  // Passive observation when the user opens ChatGPT's native slider menu themselves:
  // sync active button live and detect if ChatGPT added/removed/renamed stops.
  function observeNativeMenu() {
    if (busy) return;
    const open = findOpenSlider();
    if (!open) {
      if (needsRediscover) scheduleAutoSync(250);
      return;
    }

    const { menu, root, dots } = open;
    const idx = getActiveDotIndex(menu, root, dots);
    const label = readMenuLabel(menu, root);

    if (idx >= 0) setLastIndex(idx);

    if (stops.length === 0 || dots.length !== stops.length) {
      needsRediscover = true;
    } else if (
      idx >= 0 &&
      stops[idx] &&
      label.fullLabel &&
      stops[idx].fullLabel.toLowerCase() !== label.fullLabel.toLowerCase()
    ) {
      // Immediately patch this stop's label from the live menu and schedule full re-sync.
      stops[idx] = {
        ...stops[idx],
        model: label.model,
        effort: label.effort || label.fullLabel,
        fullLabel: label.fullLabel,
      };
      saveCache(stops);
      needsRediscover = true;
    }
  }

  function scheduleAutoSync(delay = 900) {
    if (autoSyncTimer || busy) return;
    const cacheStale = !cacheTimestamp || Date.now() - cacheTimestamp > CACHE_MAX_AGE_MS;
    const shouldSync =
      stops.length === 0 ||
      needsRediscover ||
      cacheStale ||
      !hasSyncedThisSession();

    if (!shouldSync) return;
    if (autoSyncAttempts >= 4) return;

    autoSyncTimer = setTimeout(async () => {
      autoSyncTimer = null;
      if (busy || !effortTrigger() || findOpenSlider()) return;

      // If we already have cached stops and the user is actively typing, wait until later.
      const hasDraft = (editor()?.textContent || '').trim().length > 0;
      if (stops.length > 0 && hasDraft && !needsRediscover) return;

      autoSyncAttempts++;
      await discoverStops({ restoreFocus: false });
    }, delay);
  }

  // ---------- Web / Image tool hints ----------
  function removePill(node) {
    const ed = editor();
    if (!ed || !node) return;
    ed.focus();
    const sel = getSelection();
    const r = document.createRange();
    r.selectNode(node);
    sel.removeAllRanges();
    sel.addRange(r);
    document.execCommand('delete');
  }

  async function toggleHint(key) {
    const hint = HINTS.find((h) => h.key === key);
    if (!hint) return;

    const existing = pill(hint.type);
    if (existing) {
      await drive(async () => {
        removePill(existing);
        await waitFor(() => !pill(hint.type), 500);
        focusEditorEnd();
      });
      return;
    }

    const plus = plusButton();
    if (!plus) return flashUnavailable(key);

    await drive(async () => {
      // ChatGPT only allows one tool chip per message; clear the other one cleanly first.
      for (const other of HINTS) {
        if (other.key !== key && pill(other.type)) {
          removePill(pill(other.type));
          await waitFor(() => !pill(other.type), 500);
        }
      }

      const ed = editor();
      if (ed && document.activeElement !== ed) focusEditorEnd();

      if (plus.getAttribute('aria-expanded') !== 'true') plus.click();

      const findItem = () => {
        const items = document.querySelectorAll(
          '[data-mention-list-scroll-area] button, [data-composer-overlay-floating-ui] button, [role="menu"] [role="menuitem"]'
        );
        for (const it of items) {
          const first = (it.innerText || '').trim().split('\n')[0].trim();
          if (hint.menuText.test(first)) return it;
        }
        return null;
      };

      const item = await waitFor(findItem, 2500);
      if (!item) {
        pressEscape();
        if (plus.getAttribute('aria-expanded') === 'true') plus.click();
        flashUnavailable(key);
        return;
      }
      item.click();
      await waitFor(() => pill(hint.type), 1000);
      if (plus.getAttribute('aria-expanded') === 'true') pressEscape();
      focusEditorEnd();
    });
  }

  // ---------- UI ----------
  function flashUnavailable(key) {
    const btn = document.querySelector(`#${BAR_ID} button[data-key="${key}"]`);
    if (!btn) return;
    btn.classList.add('cgqb-unavailable');
    setTimeout(() => btn.classList.remove('cgqb-unavailable'), 900);
  }

  function makeButton(key, label, onClick, title, iconHtml = '') {
    const b = document.createElement('button');
    b.type = 'button';
    if (iconHtml) b.insertAdjacentHTML('beforeend', iconHtml);
    const span = document.createElement('span');
    span.textContent = label;
    b.appendChild(span);
    b.dataset.key = String(key);
    b.title = title;
    b.setAttribute('aria-pressed', 'false');
    // Keep focus (and the caret) in ChatGPT's editor.
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick(key);
    });
    return b;
  }

  // Group contiguous stops that share a model name so multi-model sliders stay compact & clear.
  function groupStops(list) {
    const groups = [];
    for (const stop of list) {
      const m = stop.model || '';
      const last = groups[groups.length - 1];
      if (last && last.model === m) {
        last.items.push(stop);
      } else {
        groups.push({ model: m, items: [stop] });
      }
    }
    return groups;
  }

  function renderEffortControls() {
    const wrap = document.querySelector(`#${BAR_ID} .cgqb-effort-wrap`);
    if (!wrap) return;

    const list = activeStops();
    const sig = list.map((s) => `${s.index}:${s.model}:${s.effort}:${s.fullLabel}`).join('|');
    if (sig === renderedSignature && wrap.children.length > 0) return;
    renderedSignature = sig;

    wrap.textContent = '';
    const groups = groupStops(list);
    const distinctModels = new Set(groups.map((g) => g.model).filter(Boolean));
    const showModelTags = distinctModels.size > 1;

    const pillEl = document.createElement('div');
    pillEl.className = 'cgqb-group cgqb-effort' + (showModelTags ? ' cgqb-grouped' : '');
    pillEl.setAttribute('role', 'radiogroup');

    groups.forEach((group, groupIdx) => {
      if (showModelTags && groupIdx > 0) {
        const divider = document.createElement('span');
        divider.className = 'cgqb-model-divider';
        divider.setAttribute('aria-hidden', 'true');
        pillEl.appendChild(divider);
      }

      const seg = document.createElement('div');
      seg.className = 'cgqb-model-segment';
      if (group.model) seg.dataset.model = group.model;

      if (showModelTags && group.model) {
        const tag = document.createElement('span');
        tag.className = 'cgqb-model-tag';
        tag.textContent = group.model;
        tag.title = `${group.model} (right-click to re-sync models)`;
        seg.appendChild(tag);
      }

      for (const stop of group.items) {
        const btnLabel = stop.effort || stop.fullLabel;
        const btn = makeButton(
          stop.index,
          btnLabel,
          (idx) => setStop(Number(idx)),
          stop.fullLabel || btnLabel
        );
        btn.dataset.stopIndex = String(stop.index);
        seg.appendChild(btn);
      }

      pillEl.appendChild(seg);
    });

    wrap.appendChild(pillEl);
  }

  function buildBar() {
    const bar = document.createElement('div');
    bar.id = BAR_ID;

    const effortWrap = document.createElement('div');
    effortWrap.className = 'cgqb-effort-wrap';
    // Right-clicking the effort strip forces an immediate re-sync of slider stops.
    effortWrap.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      autoSyncAttempts = 0;
      needsRediscover = true;
      discoverStops({ restoreFocus: true });
    });

    const sep = document.createElement('span');
    sep.className = 'cgqb-sep';

    const hintGroup = document.createElement('div');
    hintGroup.className = 'cgqb-group cgqb-tools';
    HINTS.forEach((h) =>
      hintGroup.appendChild(makeButton(h.key, h.label, toggleHint, h.title, ICONS[h.key] || ''))
    );

    bar.append(effortWrap, sep, hintGroup);
    return bar;
  }

  // Match the page background (so chat text doesn't show behind the bar) and pick light/dark.
  let lastThemeCheck = 0;
  function applyTheme(bar) {
    const now = Date.now();
    if (now - lastThemeCheck < 1000 && bar.dataset.theme) return;
    lastThemeCheck = now;
    let bg = null;
    for (let p = bar.parentElement; p; p = p.parentElement) {
      const c = getComputedStyle(p).backgroundColor;
      const m = c && c.match(/rgba?\(([^)]+)\)/);
      if (!m) continue;
      const parts = m[1].split(',').map((s) => parseFloat(s));
      if (parts.length === 4 && parts[3] < 0.95) continue;
      bg = parts;
      break;
    }
    if (!bg) bg = [255, 255, 255];
    const [r, g, b] = bg;
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    bar.dataset.theme = lum < 128 ? 'dark' : 'light';
    bar.style.setProperty('--cgqb-page-bg', `rgb(${r}, ${g}, ${b})`);
  }

  function refresh() {
    const bar = document.getElementById(BAR_ID);
    if (!bar) return;
    applyTheme(bar);
    renderEffortControls();

    const hasTrigger = !!effortTrigger();
    const activeIdx = hasTrigger ? matchStopIndex() : -1;

    const wrap = bar.querySelector('.cgqb-effort-wrap');
    if (wrap) {
      wrap.style.display = hasTrigger ? '' : 'none';
      const segments = wrap.querySelectorAll('.cgqb-model-segment');
      segments.forEach((seg) => {
        let segActive = false;
        seg.querySelectorAll('button[data-stop-index]').forEach((b) => {
          const on = Number(b.dataset.stopIndex) === activeIdx;
          if (on) segActive = true;
          b.classList.toggle('cgqb-on', on);
          b.setAttribute('aria-pressed', String(on));
        });
        seg.classList.toggle('cgqb-segment-active', segActive);
      });
    }

    const sep = bar.querySelector('.cgqb-sep');
    if (sep) sep.style.display = hasTrigger ? '' : 'none';

    HINTS.forEach((h) => {
      const b = bar.querySelector(`.cgqb-tools button[data-key="${h.key}"]`);
      if (!b) return;
      const on = !!pill(h.type);
      b.classList.toggle('cgqb-on', on);
      b.setAttribute('aria-pressed', String(on));
    });
  }

  function ensureBar() {
    const form = composerForm();
    if (!form || !form.parentElement) return;
    let bar = document.getElementById(BAR_ID);
    if (!bar) {
      bar = buildBar();
      renderedSignature = '';
    }
    if (bar.nextElementSibling !== form) {
      form.parentElement.insertBefore(bar, form);
    }
    observeNativeMenu();
    refresh();
    if (effortTrigger()) scheduleAutoSync();
  }

  // ---------- keep in sync with ChatGPT's SPA ----------
  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      ensureBar();
    });
  };

  new MutationObserver(schedule).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'data-selected-reasoning-effort',
      'data-selected-model',
      'data-system-hint-type',
      'data-selected',
      'data-state',
    ],
  });

  ensureBar();
})();

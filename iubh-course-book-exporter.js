// ==UserScript==
// @name         IU myCampus Course Book PDF Exporter
// @namespace    http://tampermonkey.net
// @version      50.0
// @updateURL    https://raw.githubusercontent.com/sarumaj/iubh-tempermonkey-course-registration/main/iubh-course-book-exporter.js
// @downloadURL  https://raw.githubusercontent.com/sarumaj/iubh-tempermonkey-course-registration/main/iubh-course-book-exporter.js
// @description  Textbook PDF exporter for mycampus.iu.org that waits for formula rendering, embeds MathML-SVG formulas as vector snapshots, and keeps clean pagination
// @match        https://mycampus.iu.org/learn/courses/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=iu.org
// @connect      idss-assets.iu.org
// @connect      iu.org
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;

  const STAR = String.fromCharCode(42);
  // Page margins are built into the content (repeating table header/footer),
  // so they are identical whether the print dialog says "None" or "Default".
  // The site's own layout already provides the left/right gutters.
  const PAGE_MARGIN = { top: '20mm', bottom: '18mm' };
  const HEADER_INSET = '10mm'; // left/right inset of header label and page number
  const MAX_NUMBERED_PAGES = 1000;
  // Chrome lays A4 pages out at 1123 CSS px (297mm = 1122.52px, rounded up),
  // while 100vh is 1122px in print - using vh or mm makes the page numbers
  // drift by ~0.26mm per page. Must match the @page size below.
  const PAGE_PITCH_PX = 1123;

  // Chrome only supports counter(page) in real @page margins, which
  // "Margins: None" removes. Page numbers are therefore drawn as background
  // layers of <html>, one tiny SVG per page, placed in the footer band at
  // multiples of the page height (PAGE_PITCH_PX). The root background is
  // painted on the whole page canvas, so the last page is numbered even when
  // its content ends early; backgrounds never create extra pages.
  // Relies on @page margin 0 and a transparent <body> background.
  function buildPageNumberBackgroundCSS() {
    const images = [];
    const positions = [];
    for (let n = 2; n <= MAX_NUMBERED_PAGES; n++) { // page 1 is the cover
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="16">' +
        '<text x="90" y="12" text-anchor="end" font-family="Inter, Arial, sans-serif" font-size="10.67" fill="#6e6e85">Seite ' + n + '</text></svg>';
      images.push('url("data:image/svg+xml,' + encodeURIComponent(svg) + '")');
      positions.push(`right ${HEADER_INSET} top calc(${n * PAGE_PITCH_PX}px - 11mm)`);
    }
    return `background-image: ${images.join(',')} !important;
          background-position: ${positions.join(',')} !important;
          background-repeat: no-repeat !important;`;
  }
  const DEBUG_STORAGE_KEY = 'iu_pdf_exporter_debug';
  let isDebugMode = localStorage.getItem(DEBUG_STORAGE_KEY) === 'true';
  let isCrawling = false;
  let collectedChapters = [];
  const globalDataUrlCache = new Map();

  const logDebug = (...args) => {
    if (isDebugMode) console.log('[IU PDF Exporter]', ...args);
  };
  const warnDebug = (...args) => {
    if (isDebugMode) console.warn('[IU PDF Exporter]', ...args);
  };

  function injectPanel() {
    if (document.getElementById('iu-pdf-exporter-panel')) return;

    const panel = document.createElement('div');
    panel.id = 'iu-pdf-exporter-panel';
    Object.assign(panel.style, {
      position: 'fixed',
      bottom: '20px',
      left: '20px',
      zIndex: '2147483647',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      backgroundColor: '#101019',
      color: '#fff',
      padding: '10px 14px',
      borderRadius: '10px',
      boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
      fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, sans-serif',
      fontSize: '13px'
    });

    const createBtn = (label, bgColor) => {
      const btn = document.createElement('button');
      btn.textContent = label;
      Object.assign(btn.style, {
        backgroundColor: bgColor,
        color: '#fff',
        border: 'none',
        borderRadius: '6px',
        padding: '7px 12px',
        cursor: 'pointer',
        fontWeight: '600',
        whiteSpace: 'nowrap'
      });
      return btn;
    };

    const btnAutoBook = createBtn('Export Full Book PDF', '#5757e5');
    const btnSingleView = createBtn('Export Loaded View', '#2b2b3d');
    const btnStopExport = createBtn('Stop & Save Now', '#cc2a1e');

    const debugLabel = document.createElement('label');
    Object.assign(debugLabel.style, {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      fontSize: '11.5px',
      color: '#b8b8cc',
      cursor: 'pointer',
      userSelect: 'none',
      whiteSpace: 'nowrap',
      paddingLeft: '2px'
    });
    const debugCheckbox = document.createElement('input');
    debugCheckbox.type = 'checkbox';
    debugCheckbox.checked = isDebugMode;
    debugCheckbox.style.cursor = 'pointer';
    debugCheckbox.onchange = () => {
      isDebugMode = debugCheckbox.checked;
      localStorage.setItem(DEBUG_STORAGE_KEY, String(isDebugMode));
    };
    debugLabel.append(debugCheckbox, document.createTextNode('Debug Logs'));

    const statusText = document.createElement('span');
    statusText.style.fontSize = '12px';
    statusText.style.color = '#dadae7';
    statusText.style.maxWidth = '340px';
    statusText.style.overflow = 'hidden';
    statusText.style.textOverflow = 'ellipsis';
    statusText.style.whiteSpace = 'nowrap';
    btnStopExport.style.display = 'none';

    panel.append(btnAutoBook, btnSingleView, btnStopExport, debugLabel, statusText);
    (document.body || document.documentElement).appendChild(panel);

    btnAutoBook.onclick = () => {
      if (!isCrawling) startFullBookCrawl(btnAutoBook, btnSingleView, btnStopExport, statusText);
    };

    btnSingleView.onclick = async () => {
      if (isCrawling) return;
      btnAutoBook.disabled = true;
      btnSingleView.disabled = true;
      let chapter = null;
      try {
        chapter = await extractCurrentChapter(statusText);
      } catch (e) {
        console.error('[IU PDF Exporter] Export failed:', e);
        statusText.textContent = 'Export failed - see console.';
      } finally {
        btnAutoBook.disabled = false;
        btnSingleView.disabled = false;
      }
      if (chapter) await printInPlace([chapter], statusText, true);
    };

    btnStopExport.onclick = () => {
      isCrawling = false;
      statusText.textContent = 'Stopping & preparing PDF...';
    };
  }

  const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  function waitForSelector(selector, timeoutMs = 900) {
    return new Promise((resolve) => {
      const existing = document.querySelector(selector);
      if (existing) return resolve(existing);

      let done = false;
      const finish = (el) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        observer.disconnect();
        resolve(el || null);
      };

      const observer = new MutationObserver(() => {
        const found = document.querySelector(selector);
        if (found) finish(found);
      });

      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      const poll = setInterval(() => {
        const found = document.querySelector(selector);
        if (found) finish(found);
      }, 25);

      const timer = setTimeout(() => finish(document.querySelector(selector)), timeoutMs);
    });
  }

  function waitForSelectorGone(selector, timeoutMs = 700) {
    return new Promise((resolve) => {
      if (!document.querySelector(selector)) return resolve(true);

      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        observer.disconnect();
        resolve(true);
      };

      const observer = new MutationObserver(() => {
        if (!document.querySelector(selector)) finish();
      });

      observer.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true
      });

      const poll = setInterval(() => {
        if (!document.querySelector(selector)) finish();
      }, 25);

      const timer = setTimeout(finish, timeoutMs);
    });
  }

  async function waitForImgReady(img, timeoutMs = 450) {
    if (!img) return;
    if (img.complete && img.naturalWidth > 0) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        img.removeEventListener('load', finish);
        img.removeEventListener('error', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      img.addEventListener('load', finish, { once: true });
      img.addEventListener('error', finish, { once: true });
    });
  }

  // The site shows a blank, correctly sized PNG data URL until an image nears
  // the viewport, then swaps in the real URL (IntersectionObserver, so it
  // needs a rendered frame). Images this script embedded carry data-orig-src.
  function isLazyPlaceholder(img) {
    return (img.getAttribute('src') || '').startsWith('data:') &&
      !img.hasAttribute('data-orig-src') &&
      !img.closest('.mathml-container');
  }

  async function waitForRealSrc(img, timeoutMs = 1500) {
    const deadline = Date.now() + timeoutMs;
    while (isLazyPlaceholder(img) && Date.now() < deadline) await sleep(20);
    return !isLazyPlaceholder(img);
  }

  const CONTENT_EXCLUDE = 'nav, header, aside, [data-testid="layout-header"], #iu-pdf-exporter-panel, #iu-inplace-print-mount';
  const THUMB_SELECTOR = '[data-testid' + STAR + '="thumbnail"]';
  const FULLSCREEN_SELECTOR = '[data-testid="book-fullscreen"]';

  function getContentMathContainers(root) {
    return Array.from(root.querySelectorAll('.mathml-container')).filter(el => !el.closest(CONTENT_EXCLUDE));
  }

  // Outermost thumbnails only, so a nested match is not clicked twice.
  function getContentThumbnails(root) {
    return Array.from(root.querySelectorAll(THUMB_SELECTOR)).filter(
      el => !el.closest(CONTENT_EXCLUDE) && !el.parentElement?.closest(THUMB_SELECTOR)
    );
  }

  // Lazy formula rendering, modal animations and timers all stall while the
  // tab is in the background, which silently leaves formulas and tables
  // unexpanded. Pause until the tab is visible again.
  async function waitUntilTabVisible(statusText) {
    while (document.hidden) {
      statusText.textContent = 'Paused - keep this tab in the foreground...';
      await new Promise(resolve => document.addEventListener('visibilitychange', resolve, { once: true }));
    }
  }

  function getRenderedMathSvg(container) {
    const svg = container.querySelector('.mathml-svg-container svg');
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1 ? { svg, rect } : null;
  }

  // The page renders formulas lazily (only near the viewport), so every
  // unrendered container is scrolled into view before it is snapshotted.
  // Snapshots stay vector (SVG data URL): sharp at any zoom and far smaller
  // than PNGs for books with >1000 formulas.
  async function snapshotMathmlFormulas(root, statusText) {
    const snapshotMap = new Map();
    const containers = getContentMathContainers(root);
    if (!containers.length) return snapshotMap;

    let consecutiveMisses = 0;
    for (let i = 0; i < containers.length; i++) {
      const container = containers[i];
      if (document.hidden) await waitUntilTabVisible(statusText);
      let rendered = getRenderedMathSvg(container);

      if (!rendered) {
        container.scrollIntoView({ behavior: 'instant', block: 'center' });
        // Back off when the renderer is evidently not producing anything.
        const deadline = Date.now() + (consecutiveMisses >= 5 ? 120 : 900);
        while (!(rendered = getRenderedMathSvg(container)) && Date.now() < deadline) {
          await sleep(30);
        }
      }

      if (!rendered) {
        consecutiveMisses++;
      } else {
        consecutiveMisses = 0;
        try {
          const { svg, rect } = rendered;
          const svgClone = svg.cloneNode(true);
          const w = Math.max(1, Math.round(rect.width));
          const h = Math.max(1, Math.round(rect.height));
          svgClone.setAttribute('width', String(w));
          svgClone.setAttribute('height', String(h));
          svgClone.style.color = '#181824';
          const serialized = new XMLSerializer().serializeToString(svgClone);
          snapshotMap.set(container, {
            dataUrl: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(serialized),
            widthPx: w,
            heightPx: h,
            verticalAlign: getComputedStyle(svg).verticalAlign
          });
        } catch (e) {
          warnDebug('Formula snapshot error:', e);
        }
      }

      if (i % 25 === 0) {
        statusText.textContent = `Snapshotting formulas (${i + 1}/${containers.length})...`;
      }
    }

    logDebug(`Snapshotted ${snapshotMap.size}/${containers.length} MathML formulas.`);
    return snapshotMap;
  }

  // Clones liveRoot and swaps each formula container for its snapshot image.
  // Live and cloned containers are paired through a temporary attribute, not
  // by position, so removed or inserted nodes cannot shift the mapping.
  function cloneWithMathSnapshots(liveRoot, containers, snapshotMap) {
    containers.forEach((el, i) => el.setAttribute('data-pdf-math-idx', String(i)));
    const clone = liveRoot.cloneNode(true);
    containers.forEach(el => el.removeAttribute('data-pdf-math-idx'));

    clone.querySelectorAll('[data-pdf-math-idx]').forEach(clonedMc => {
      const snap = snapshotMap.get(containers[Number(clonedMc.getAttribute('data-pdf-math-idx'))]);
      clonedMc.removeAttribute('data-pdf-math-idx');
      if (!snap) return;
      const snapImg = document.createElement('img');
      snapImg.src = snap.dataUrl;
      snapImg.alt = 'Formula';
      snapImg.className = 'pdf-formula-img';
      snapImg.style.width = `${snap.widthPx}px`;
      snapImg.style.height = `${snap.heightPx}px`;
      if (snap.verticalAlign) snapImg.style.verticalAlign = snap.verticalAlign;
      clonedMc.replaceWith(snapImg);
    });
    return clone;
  }

  const TABLE_CAPTION_RE = /^(Tabelle|Table)\s+\d+/i;
  const MAX_UNBREAKABLE_TABLE_ROWS = 22;
  const BLOCK_HOST_TAGS = ['DIV', 'SECTION', 'FIGURE', 'SPAN'];

  // A table is turned sideways when its narrowest possible width (cells
  // wrapped at word boundaries), scaled to the print font size, exceeds the
  // text column. The column count is only a fallback when no width was measured.
  const PRINT_TABLE_FONT_PX = 11.33;  // 8.5pt, the table font size in the print CSS
  const PRINT_COLUMN_PX = 495;        // text column width in the A4 export (~131mm)
  const PRINT_SIDEWAYS_PX = 940;      // width available to a sideways table (~249mm)
  const LANDSCAPE_MIN_COLS = 9;

  // Narrowest width the live table can take, in print pixels. offsetWidth is
  // used because it ignores the modal's zoom/transform animations.
  function measureTableMinWidthPx(table) {
    const cell = table.querySelector('td, th');
    const fontPx = parseFloat(getComputedStyle(cell || table).fontSize) || 16;
    const savedStyle = table.getAttribute('style');
    table.style.setProperty('width', 'min-content', 'important');
    table.style.setProperty('min-width', '0', 'important');
    table.style.setProperty('table-layout', 'auto', 'important');
    const widthPx = table.offsetWidth;
    if (savedStyle === null) table.removeAttribute('style');
    else table.setAttribute('style', savedStyle);
    return widthPx * (PRINT_TABLE_FONT_PX / fontPx);
  }

  const LANDSCAPE_ROWS_PER_PAGE = 16; // body rows that fit on one sideways page

  // Splits a wide table into sideways (rotated 90 degrees) full-page blocks.
  // The PDF page itself stays A4 portrait so the page frame and the page
  // numbers keep working; the header row and caption repeat on every block.
  // Rows are moved out of the original table. Cells with rowspan that cross
  // a block boundary are not handled.
  function buildLandscapePages(table, captionText) {
    const allRows = Array.from(table.rows);
    let headRows = table.tHead ? Array.from(table.tHead.rows) : [];
    if (!headRows.length && allRows[0] && allRows[0].querySelector('th')) headRows = [allRows[0]];
    const bodyRows = allRows.filter(row => !headRows.includes(row));
    const colgroup = Array.from(table.children).find(el => el.tagName === 'COLGROUP');

    // Balance the blocks so the last one is not a two-row leftover.
    const pageCount = Math.max(1, Math.ceil(bodyRows.length / LANDSCAPE_ROWS_PER_PAGE));
    const rowsPerPage = Math.max(1, Math.ceil(bodyRows.length / pageCount));

    const pages = [];
    for (let i = 0; i < pageCount; i++) {
      const chunk = table.cloneNode(false);
      if (colgroup) chunk.appendChild(colgroup.cloneNode(true));
      if (headRows.length) {
        const thead = document.createElement('thead');
        headRows.forEach(row => thead.appendChild(row.cloneNode(true)));
        chunk.appendChild(thead);
      }
      const tbody = document.createElement('tbody');
      bodyRows.slice(i * rowsPerPage, (i + 1) * rowsPerPage).forEach(row => tbody.appendChild(row));
      chunk.appendChild(tbody);

      const page = document.createElement('div');
      page.className = 'pdf-rotated-page';
      const inner = document.createElement('div');
      inner.className = 'pdf-rotated-inner';
      if (captionText) {
        const capDiv = document.createElement('div');
        capDiv.className = 'pdf-figure-caption';
        capDiv.textContent = i === 0 ? captionText : `${captionText} (Fortsetzung)`;
        inner.appendChild(capDiv);
      }
      const holder = document.createElement('div');
      holder.className = 'inline-extracted-table pdf-table-long';
      holder.appendChild(chunk);
      inner.appendChild(holder);
      page.appendChild(inner);
      pages.push(page);
    }
    return pages;
  }

  // Called after an extracted table replaced its thumbnail inside the clone.
  // - The thumbnail slot and the modal's inner wrappers shrink-wrap their
  //   content; they are marked so the table can use the full column width.
  // - A table with LANDSCAPE_MIN_COLS or more columns is turned sideways.
  // - Otherwise a short table is glued to its "Tabelle n" caption; a long
  //   one may break across pages (its header row repeats).
  function placeExtractedTable(wrapper, boundary) {
    const tables = Array.from(wrapper.querySelectorAll('table'));
    let maxCols = 0;
    let rowCount = 0;
    tables.forEach(table => {
      rowCount += table.rows.length;
      Array.from(table.rows).forEach(row => {
        let cols = 0;
        Array.from(row.cells).forEach(cell => { cols += cell.colSpan || 1; });
        maxCols = Math.max(maxCols, cols);
      });
      for (let el = table.parentElement; el && el !== wrapper; el = el.parentElement) {
        if (BLOCK_HOST_TAGS.includes(el.tagName)) el.classList.add('pdf-table-host');
      }
    });

    // Ancestors that hold nothing but this table.
    const ownText = wrapper.textContent.trim();
    let top = wrapper;
    for (let i = 0; i < 4; i++) {
      const parent = top.parentElement;
      if (!parent || parent === boundary || !BLOCK_HOST_TAGS.includes(parent.tagName)) break;
      if (parent.textContent.trim() !== ownText) break;
      parent.classList.add('pdf-table-host');
      top = parent;
    }

    let caption = null;
    let captionText = '';
    for (let el = top, i = 0; el && el !== boundary && i < 4; el = el.parentElement, i++) {
      const prev = el.previousElementSibling;
      if (!prev) continue;
      const text = prev.textContent.replace(/\s+/g, ' ').trim();
      if (TABLE_CAPTION_RE.test(text) && text.length < 200) {
        caption = prev;
        captionText = text;
        top = el;
      }
      break;
    }

    const minWidthPx = parseFloat(wrapper.getAttribute('data-pdf-table-minw')) || 0;
    wrapper.removeAttribute('data-pdf-table-minw');
    const tooWide = minWidthPx ? minWidthPx > PRINT_COLUMN_PX : maxCols >= LANDSCAPE_MIN_COLS;

    if (tooWide && tables.length === 1) {
      const anchor = caption || top;
      const pages = buildLandscapePages(tables[0], captionText);
      // Still too wide when sideways: shrink the text instead of overflowing.
      const shrinkClass = minWidthPx > PRINT_SIDEWAYS_PX * 1.13 ? 'pdf-table-xwide'
        : minWidthPx > PRINT_SIDEWAYS_PX ? 'pdf-table-wide' : '';
      pages.forEach(page => {
        if (shrinkClass) page.querySelector('.inline-extracted-table').classList.add(shrinkClass);
        anchor.parentNode.insertBefore(page, anchor);
      });
      if (caption) caption.remove();
      top.remove();
      return;
    }

    // Too wide but not splittable (several tables in one modal): keep
    // portrait, but compact.
    if (tooWide) wrapper.classList.add(maxCols >= 13 ? 'pdf-table-xwide' : 'pdf-table-wide');

    const isLong = rowCount > MAX_UNBREAKABLE_TABLE_ROWS;
    if (isLong) wrapper.classList.add('pdf-table-long');
    if (!caption) return;

    if (isLong) {
      caption.classList.add('pdf-keep-with-next');
    } else {
      const block = document.createElement('div');
      block.className = 'pdf-table-block';
      caption.parentNode.insertBefore(block, caption);
      block.append(caption, top);
    }
  }

  async function closeFullscreenModal() {
    for (let attempt = 0; attempt < 5 && document.querySelector(FULLSCREEN_SELECTOR); attempt++) {
      const closeBtn = document.querySelector('[data-testid="fullscreen-modal-close-button"]');
      if (closeBtn) {
        try { closeBtn.click(); } catch (e) {}
      } else {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
      }
      await waitForSelectorGone(FULLSCREEN_SELECTOR, 900);
    }
    return !document.querySelector(FULLSCREEN_SELECTOR);
  }

  // Resolves once the subtree has had no mutations for quietMs.
  function waitForDomSettled(root, quietMs = 350, timeoutMs = 5000) {
    return new Promise((resolve) => {
      let quietTimer;
      const finish = () => {
        clearTimeout(quietTimer);
        clearTimeout(hardTimer);
        observer.disconnect();
        resolve();
      };
      const arm = () => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(finish, quietMs);
      };
      const observer = new MutationObserver(arm);
      observer.observe(root, { childList: true, subtree: true, characterData: true });
      const hardTimer = setTimeout(finish, timeoutMs);
      arm();
    });
  }

  const MISSING_IMG_NOTE = 'Bild konnte beim Export nicht geladen werden (Zugriff verweigert / 403).';

  // For images that could not be embedded: keep the original URL (the browser
  // can usually still load it) and show the note only if it really fails.
  // Call after the image has been inserted into its final parent.
  function attachMissingImageFallback(img) {
    const swap = () => {
      const noteDiv = document.createElement('div');
      noteDiv.className = 'pdf-missing-img-note';
      noteDiv.textContent = MISSING_IMG_NOTE;
      img.replaceWith(noteDiv);
    };
    if (!img.getAttribute('src') || (img.complete && img.naturalWidth === 0)) return swap();
    img.addEventListener('error', swap, { once: true });
  }

  function stripNothingToShow(container) {
    if (!container) return;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const toRemove = [];
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeValue && node.nodeValue.includes('Nothing to show')) {
        const cleaned = node.nodeValue.replace(/Nothing to show/gi, '').trim();
        if (cleaned) {
          node.nodeValue = cleaned;
        } else {
          toRemove.push(node);
        }
      }
    }
    toRemove.forEach(n => n.remove());
  }

  function getCleanTitle() {
    return document.title.replace(' - myCampus - IU International University', '').trim();
  }

  function getSectionSignature() {
    const root = document.querySelector('#platform-content') || document.querySelector('#app');
    const firstH = root?.querySelector('h1, h2, h3')?.textContent.replace(/\s+/g, ' ').trim() || '';
    return `${window.location.href}::${getCleanTitle()}::${firstH.slice(0, 80)}`;
  }

  function getCourseCodeFromPath() {
    const segments = window.location.pathname.split('/');
    const idx = segments.indexOf('courses');
    return (idx !== -1 && segments.at(idx + 1)) ? segments.at(idx + 1).trim() : 'IU_Course';
  }

  function sanitizeFilename(name) {
    const forbidden = ['<', '>', ':', '"', '/', String.fromCharCode(92), '|', '?', STAR];
    let cleaned = name;
    forbidden.forEach(ch => {
      cleaned = cleaned.split(ch).join('');
    });
    return cleaned.trim().split(' ').filter(Boolean).join('_');
  }

  function getBookMainTitle(chaptersArray) {
    const breadcrumbOrHeader = document.querySelector(
      '[data-testid="title-page-title"], [data-testid="course-title"], [data-testid="book-title"], nav[aria-label*="breadcrumb" i] a:last-of-type'
    );
    if (breadcrumbOrHeader) {
      // innerText keeps line breaks between child blocks ("BSTA01-02" / "Statistik").
      const courseCode = getCourseCodeFromPath();
      let title = (breadcrumbOrHeader.innerText || breadcrumbOrHeader.textContent).replace(/\s+/g, ' ').trim();
      if (title.startsWith(courseCode)) title = title.slice(courseCode.length).trim();
      if (title.length > 3) return title;
    }

    for (const ch of chaptersArray) {
      const blocks = Array.from(ch.node.querySelectorAll('h1, h2, p, div'));
      const tocIdx = blocks.findIndex(el => {
        const t = el.textContent.trim().toLowerCase();
        return t === 'inhaltsverzeichnis' || t === 'table of contents';
      });
      if (tocIdx > 0) {
        for (let i = tocIdx - 1; i >= 0; i--) {
          const candidate = blocks[i].textContent.replace(/\s+/g, ' ').trim();
          if (candidate && candidate.length > 4 && candidate.length < 160 && !/^[A-Z]{3,}[A-Z0-9]*\d{2}/.test(candidate)) {
            return candidate;
          }
        }
      }
    }

    return chaptersArray[0]?.title || getCleanTitle();
  }

  function buildCourseFilename(chaptersArray) {
    const courseId = getCourseCodeFromPath();
    const bookTitle = getBookMainTitle(chaptersArray);
    const safeId = sanitizeFilename(courseId);
    const safeName = sanitizeFilename(bookTitle);
    return (safeName && safeName !== safeId) ? `${safeId}_${safeName}` : `${safeId}_Course_Book`;
  }

  function getValidAssetUrl(img) {
    const attrSrc = img.getAttribute('src') || img.getAttribute('data-src') || '';
    if (!attrSrc || attrSrc.startsWith('data:') || attrSrc.startsWith('blob:')) return null;
    const resolved = img.currentSrc || img.src || attrSrc;
    if (
      resolved.includes('idss-assets.iu.org') ||
      /\.(jpg|jpeg|png|webp|gif|svg)(\?|$)/i.test(resolved)
    ) {
      return resolved;
    }
    return null;
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve) => {
      // Error pages served with HTTP 200 must not be embedded as images.
      if (!blob || blob.size === 0 || /^text\/|json|html/i.test(blob.type || '')) return resolve(null);
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result || null);
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    });
  }

  function fetchViaGM(url) {
    return new Promise((resolve) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: url,
        anonymous: false,
        headers: {
          'Referer': 'https://mycampus.iu.org/',
          'Origin': 'https://mycampus.iu.org'
        },
        responseType: 'blob',
        timeout: 15000,
        onload: async (res) => {
          if (res.status >= 200 && res.status < 300 && res.response) {
            const dataUrl = await blobToDataUrl(res.response);
            resolve({ dataUrl, reason: dataUrl ? `gm-ok (${res.response.size}B)` : 'empty-blob' });
          } else {
            resolve({ dataUrl: null, reason: `gm-http-${res.status}` });
          }
        },
        onerror: () => resolve({ dataUrl: null, reason: 'gm-error' }),
        ontimeout: () => resolve({ dataUrl: null, reason: 'gm-timeout' })
      });
    });
  }

  async function fetchViaPageFetch(url) {
    try {
      const resp = await fetch(url, {
        credentials: 'include',
        referrer: 'https://mycampus.iu.org/',
        referrerPolicy: 'strict-origin-when-cross-origin'
      });
      if (!resp.ok) return { dataUrl: null, reason: `fetch-http-${resp.status}` };
      const blob = await resp.blob();
      const dataUrl = await blobToDataUrl(blob);
      return { dataUrl, reason: dataUrl ? `fetch-ok (${blob.size}B)` : 'fetch-empty-blob' };
    } catch (e) {
      return { dataUrl: null, reason: `fetch-error-${e?.name || 'err'}` };
    }
  }

  async function fetchImageAsDataURL(url, label = '') {
    if (!url || url.startsWith('data:') || url.startsWith('blob:')) return url || null;
    if (globalDataUrlCache.has(url)) return globalDataUrlCache.get(url);

    let lastReason = 'unknown';
    for (let attempt = 1; attempt <= 2; attempt++) {
      const gmRes = await fetchViaGM(url);
      if (gmRes.dataUrl) {
        globalDataUrlCache.set(url, gmRes.dataUrl);
        return gmRes.dataUrl;
      }
      lastReason = gmRes.reason;

      const fetchRes = await fetchViaPageFetch(url);
      if (fetchRes.dataUrl) {
        globalDataUrlCache.set(url, fetchRes.dataUrl);
        return fetchRes.dataUrl;
      }
      lastReason = `${gmRes.reason} / ${fetchRes.reason}`;
      await sleep(120 * attempt);
    }

    warnDebug(`Could not fetch ${label || 'img'} (${lastReason}):`, url);
    return null;
  }

  function createCaptionResolver(root) {
    if (!isDebugMode) return () => '';
    const candidates = Array.from(root.querySelectorAll('h1, h2, h3, p, div')).filter(el => {
      if (el.closest('nav, header, aside, [data-testid="layout-header"], #iu-pdf-exporter-panel, #iu-inplace-print-mount')) return false;
      if (el.children.length > 3) return false;
      const t = el.textContent.replace(/\s+/g, ' ').trim();
      return /^(Abbildung|Figure|Tabelle|Table)\s+\d+/i.test(t) && t.length < 180;
    });

    const entries = [];
    const seen = new Set();
    for (const el of candidates) {
      const text = el.textContent.replace(/\s+/g, ' ').trim();
      if (seen.has(text)) continue;
      seen.add(text);
      entries.push({ el, text });
    }

    return function resolveCaption(targetEl) {
      for (const item of entries) {
        if (item.el.contains(targetEl) || targetEl.contains(item.el)) return item.text;
      }
      let best = null;
      for (const item of entries) {
        const pos = item.el.compareDocumentPosition(targetEl);
        if (pos & Node.DOCUMENT_POSITION_FOLLOWING) {
          best = item.text;
        } else {
          break;
        }
      }
      return best || '(no caption found)';
    };
  }

  function collectAbbildungSnapshots(root) {
    const seenKeys = new Set();
    const rows = [];
    const imgs = Array.from(root.querySelectorAll('img')).filter(
      img => !img.closest('nav, header, aside, [data-testid="layout-header"], #iu-pdf-exporter-panel, #iu-inplace-print-mount')
    );

    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      const rawSrc = img.getAttribute('data-orig-src') || img.getAttribute('src') || img.currentSrc || '';
      const key = rawSrc || `no-src-${i}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      let cur = img.parentElement;
      let steps = 0;
      let caption = '';
      while (cur && steps < 9) {
        const h = cur.querySelector('h1, h2, h3');
        if (h && /^(Abbildung|Figure)\s+\d+/i.test(h.textContent.trim())) {
          caption = h.textContent.replace(/\s+/g, ' ').trim();
          break;
        }
        const prev = cur.previousElementSibling;
        if (prev && /^(Abbildung|Figure)\s+\d+/i.test(prev.textContent.trim())) {
          caption = prev.textContent.replace(/\s+/g, ' ').trim();
          break;
        }
        cur = cur.parentElement;
        steps++;
      }

      if (!caption) continue;

      const hasDataSrc = rawSrc.startsWith('data:');
      const status = hasDataSrc
        ? 'embedded-data-url'
        : rawSrc
          ? `403-or-unfetched (${rawSrc.slice(-32)})`
          : 'no-src';

      rows.push({
        caption,
        status,
        naturalWidth: img.naturalWidth,
        src: hasDataSrc ? '(base64 data url)' : (rawSrc || '(none)')
      });
    }

    return rows;
  }

  async function mountAndEmbedAllImages(root, statusText) {
    const resolveCaption = createCaptionResolver(root);
    const queuedUrls = new Set();
    const urlLabels = new Map();
    const queue = [];
    let activeWorkers = 0;
    let completed = 0;
    const maxConcurrency = 12;

    const pumpQueue = () => {
      while (activeWorkers < maxConcurrency && queue.length > 0) {
        const rawUrl = queue.shift();
        activeWorkers++;
        const lbl = urlLabels.get(rawUrl) || '';
        fetchImageAsDataURL(rawUrl, lbl)
          .then(dataUrl => {
            if (dataUrl) {
              globalDataUrlCache.set(rawUrl, dataUrl);
              root.querySelectorAll(`img[data-orig-src="${CSS.escape(rawUrl)}"]`).forEach(liveImg => {
                liveImg.src = dataUrl;
              });
            }
          })
          .finally(() => {
            activeWorkers--;
            completed++;
            pumpQueue();
          });
      }
    };

    const harvestAndQueueLiveImages = () => {
      const imgs = root.querySelectorAll('img');
      for (let i = 0; i < imgs.length; i++) {
        const img = imgs[i];
        if (img.closest('nav, header, aside, [data-testid="layout-header"], #iu-pdf-exporter-panel')) continue;
        img.removeAttribute('loading');
        img.loading = 'eager';

        const currentAttr = img.getAttribute('src') || '';
        if (currentAttr.startsWith('data:')) continue;

        const validUrl = getValidAssetUrl(img);
        if (!validUrl) continue;

        img.setAttribute('data-orig-src', validUrl);
        if (isDebugMode && !urlLabels.has(validUrl)) {
          urlLabels.set(validUrl, resolveCaption(img));
        }

        if (globalDataUrlCache.has(validUrl)) {
          img.src = globalDataUrlCache.get(validUrl);
          if (!queuedUrls.has(validUrl)) {
            queuedUrls.add(validUrl);
            completed++;
          }
        } else if (!queuedUrls.has(validUrl)) {
          queuedUrls.add(validUrl);
          queue.push(validUrl);
        }
      }
      pumpQueue();
    };

    const pass1Targets = Array.from(root.querySelectorAll('[data-testid="image"], img')).filter(
      el => !el.closest('nav, header, aside, [data-testid="layout-header"], #iu-pdf-exporter-panel')
    );

    let placeholderMisses = 0;
    for (let i = 0; i < pass1Targets.length; i++) {
      const el = pass1Targets[i];
      if (document.hidden) await waitUntilTabVisible(statusText);
      el.scrollIntoView({ behavior: 'instant', block: 'center' });
      const lazyImg = el.tagName === 'IMG' ? el : el.querySelector('img');
      if (lazyImg && isLazyPlaceholder(lazyImg)) {
        // Back off when data URLs evidently are not placeholders here.
        const swapped = await waitForRealSrc(lazyImg, placeholderMisses >= 5 ? 150 : 1500);
        placeholderMisses = swapped ? 0 : placeholderMisses + 1;
      }
      harvestAndQueueLiveImages();
      if (i % 3 === 0) {
        statusText.textContent = `Scanning figures (${i + 1}/${pass1Targets.length} | ${completed}/${queuedUrls.size} ready)...`;
        await sleep(60);
      }
    }

    while (queue.length > 0 || activeWorkers > 0) {
      statusText.textContent = `Embedding images (${completed}/${queuedUrls.size})...`;
      await sleep(40);
    }

    const leftovers = Array.from(root.querySelectorAll('img')).filter(img => {
      if (img.closest('nav, header, aside, [data-testid="layout-header"], #iu-pdf-exporter-panel')) return false;
      const src = img.getAttribute('src') || '';
      return !src.startsWith('data:') || isLazyPlaceholder(img);
    });

    for (let i = 0; i < leftovers.length; i++) {
      const img = leftovers[i];
      const cap = resolveCaption(img);
      statusText.textContent = `Recovering image ${i + 1}/${leftovers.length}...`;
      img.scrollIntoView({ behavior: 'instant', block: 'center' });
      if (isLazyPlaceholder(img)) await waitForRealSrc(img);
      await waitForImgReady(img, 350);
      const validUrl = getValidAssetUrl(img);
      if (validUrl) {
        img.setAttribute('data-orig-src', validUrl);
        const dataUrl = await fetchImageAsDataURL(validUrl, cap);
        if (dataUrl) {
          globalDataUrlCache.set(validUrl, dataUrl);
          img.src = dataUrl;
        }
      }
    }

    harvestAndQueueLiveImages();

    const stillBlank = Array.from(root.querySelectorAll('img')).filter(
      img => !img.closest(CONTENT_EXCLUDE) && isLazyPlaceholder(img)
    ).length;
    if (stillBlank) console.warn(`[IU PDF Exporter] ${stillBlank} lazy image(s) never loaded and will be blank.`);

    const mathSvgCount = root.querySelectorAll('.mathml-container svg, .mathml-svg-container svg').length;

    if (isDebugMode) {
      const finalSnapshots = collectAbbildungSnapshots(root);
      const problemFigures = finalSnapshots.filter(s => s.status !== 'embedded-data-url');
      console.group(`[IU PDF Exporter] Final Audit (${finalSnapshots.length - problemFigures.length}/${finalSnapshots.length} Abbildungen embedded | ${mathSvgCount} MathML SVGs)`);
      console.table(finalSnapshots);
      if (problemFigures.length > 0) {
        warnDebug('Figures not embedded as data URL:', problemFigures);
      }
      console.groupEnd();
    }

    statusText.textContent = `Embedded ${globalDataUrlCache.size} imgs, ${mathSvgCount} math SVGs.`;
    return globalDataUrlCache;
  }

  async function extractThumbnailPreviews(root, statusText) {
    const extractedMap = new Map(); // live thumbnail element -> extracted table
    const thumbnails = getContentThumbnails(root);

    for (let i = 0; i < thumbnails.length; i++) {
      const thumb = thumbnails[i];
      statusText.textContent = `Expanding table ${i + 1} of ${thumbnails.length}...`;

      // Opening can be slow on a page with thousands of rendered formulas,
      // and a click during the previous modal's close animation is ignored,
      // so every table gets a few attempts.
      let fullscreenContainer = null;
      for (let attempt = 1; attempt <= 3 && !fullscreenContainer; attempt++) {
        await waitUntilTabVisible(statusText);
        // A modal left open would be captured for the wrong thumbnail.
        if (!(await closeFullscreenModal())) continue;
        try {
          thumb.scrollIntoView({ behavior: 'instant', block: 'center' });
          thumb.click();
        } catch (e) {}
        fullscreenContainer = await waitForSelector(FULLSCREEN_SELECTOR, 2500);
        if (fullscreenContainer) {
          await waitForSelector(`${FULLSCREEN_SELECTOR} table`, 1500);
          await sleep(80); // let the open animation settle so "close" is accepted
        }
      }
      if (!fullscreenContainer) console.warn('[IU PDF Exporter] Could not open table', i + 1);

      if (fullscreenContainer) {
        let tableMinWidthPx = 0;
        fullscreenContainer.querySelectorAll('table').forEach(table => {
          try { tableMinWidthPx = Math.max(tableMinWidthPx, measureTableMinWidthPx(table)); } catch (e) {}
        });
        const modalMath = getContentMathContainers(fullscreenContainer);
        const modalSnapshots = modalMath.length
          ? await snapshotMathmlFormulas(fullscreenContainer, { textContent: '' }) // keep the "Expanding table" status
          : new Map();
        const modalClone = cloneWithMathSnapshots(fullscreenContainer, modalMath, modalSnapshots);
        const allInModal = modalClone.getElementsByTagName(STAR);
        for (let j = 0; j < allInModal.length; j++) {
          const el = allInModal[j];
          el.style.position = 'static';
          if (el.classList.contains('pdf-formula-img')) continue;
          el.style.height = 'auto';
          el.style.maxHeight = 'none';
          el.style.overflow = 'visible';
          el.style.transform = 'none';
        }
        const wrapper = document.createElement('div');
        wrapper.className = 'inline-extracted-table';
        if (tableMinWidthPx > 0) wrapper.setAttribute('data-pdf-table-minw', String(Math.round(tableMinWidthPx)));
        wrapper.append(...Array.from(modalClone.childNodes));
        extractedMap.set(thumb, wrapper);
      }

      await closeFullscreenModal();
    }
    if (thumbnails.length) {
      const summary = `Expanded ${extractedMap.size}/${thumbnails.length} tables.`;
      statusText.textContent = summary;
      if (extractedMap.size < thumbnails.length) console.warn('[IU PDF Exporter]', summary);
    }
    return extractedMap;
  }

  async function expandAccordions(root) {
    root.querySelectorAll('details:not([open])').forEach(d => d.setAttribute('open', 'true'));

    const ariaToggles = Array.from(root.querySelectorAll('[aria-expanded="false"]'));
    let clickedAny = false;
    for (let i = 0; i < ariaToggles.length; i++) {
      const el = ariaToggles[i];
      if (el.closest('nav, header, aside, [data-testid="layout-header"], #iu-pdf-exporter-panel')) continue;
      const checkStr = (el.getAttribute('aria-label') || el.textContent || '').toLowerCase();
      if (['menu', 'navigation', 'sidebar', 'syntea', 'profile', 'account'].some(w => checkStr.includes(w))) continue;
      try { el.click(); clickedAny = true; } catch (e) {}
    }

    const expandWords = ['show more', 'expand', 'more', 'view full', 'open table', 'mehr anzeigen', 'alle anzeigen', 'vollbild', 'tabelle anzeigen', 'vergrößern'];
    const buttons = Array.from(root.querySelectorAll('button, [role="button"]'));
    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i];
      if (btn.closest('nav, header, aside, [data-testid="layout-header"], #iu-pdf-exporter-panel')) continue;
      const label = (btn.textContent || btn.getAttribute('aria-label') || '').trim().toLowerCase();
      if (expandWords.includes(label)) {
        try { btn.click(); clickedAny = true; } catch (e) {}
      }
    }
    if (clickedAny) await sleep(80);
  }

  async function extractCurrentChapter(statusText) {
    const root = document.querySelector('#platform-content') || document.querySelector('#app');
    if (!root) return null;

    const sectionTitle = getCleanTitle();
    logDebug(`Extracting section: "${sectionTitle}"`);
    await expandAccordions(root);
    await closeFullscreenModal(); // an "expand" button may have opened one
    const dataUrlMap = await mountAndEmbedAllImages(root, statusText);
    const mathSnapshotMap = await snapshotMathmlFormulas(root, statusText);
    const thumbnailMap = await extractThumbnailPreviews(root, statusText);

    const liveMathContainers = getContentMathContainers(root);
    const liveThumbs = getContentThumbnails(root);
    liveThumbs.forEach((el, i) => el.setAttribute('data-pdf-thumb-idx', String(i)));
    const clone = cloneWithMathSnapshots(root, liveMathContainers, mathSnapshotMap);
    liveThumbs.forEach(el => el.removeAttribute('data-pdf-thumb-idx'));
    clone.querySelector('#iu-pdf-exporter-panel')?.remove();

    const firstHeading = root.querySelector('h1, h2');
    if (firstHeading) firstHeading.scrollIntoView({ behavior: 'instant', block: 'start' });

    clone.querySelectorAll('[data-pdf-thumb-idx]').forEach(thumbEl => {
      const extracted = thumbnailMap.get(liveThumbs[Number(thumbEl.getAttribute('data-pdf-thumb-idx'))]);
      if (!extracted) {
        // The raw preview widget clips a wide table; unclipped in print it
        // overflows the page and makes Chrome shrink the whole document.
        const noteDiv = document.createElement('div');
        noteDiv.className = 'pdf-missing-img-note';
        noteDiv.textContent = 'Tabelle konnte beim Export nicht geöffnet werden.';
        thumbEl.replaceWith(noteDiv);
        return;
      }
      thumbEl.replaceWith(extracted);
      placeExtractedTable(extracted, clone);
    });

    clone.querySelectorAll('details').forEach(d => d.setAttribute('open', 'true'));
    clone.querySelectorAll('[hidden], [aria-hidden="true"]').forEach(el => {
      if (!el.closest('nav, header, aside, [data-testid="layout-header"], .plyr, .quiz, .katex')) {
        el.removeAttribute('hidden');
        el.removeAttribute('aria-hidden');
        el.style.display = '';
      }
    });

    const removeSelectors = [
      'nav', 'button', 'header', 'footer', 'aside',
      '[data-testid="layout-header"]', '[data-testid="back-button"]',
      '[data-testid="image-rotation-button"]', '[role="button"]',
      '.plyr', '[data-testid' + STAR + '="navbar"]', '[data-testid' + STAR + '="sidebar"]',
      '[data-testid' + STAR + '="syntea"]', '.quiz', 'input', 'textarea', 'select', 'iframe',
      '.katex-mathml', '.sr-only'
    ];
    removeSelectors.forEach(sel => clone.querySelectorAll(sel).forEach(el => el.remove()));

    stripNothingToShow(clone);

    clone.querySelectorAll('a').forEach(a => {
      if (a.textContent.trim().toLowerCase() === 'impressum') a.remove();
    });
    clone.querySelectorAll('[data-testid="image"] + span').forEach(sp => {
      if (sp.textContent.trim().toLowerCase() === 'image') sp.remove();
    });

    clone.querySelectorAll('img[data-testid="image"], img').forEach(img => {
      if (img.classList.contains('pdf-formula-img')) return;
      const originalKey = img.getAttribute('data-orig-src') || getValidAssetUrl(img) || img.getAttribute('src');
      const embeddedDataUrl = dataUrlMap.get(originalKey) || originalKey;
      const isEmbedded = Boolean(embeddedDataUrl && embeddedDataUrl.startsWith('data:'));

      if (embeddedDataUrl) {
        img.setAttribute('src', embeddedDataUrl);
      }
      img.removeAttribute('srcset');
      img.removeAttribute('loading');
      img.removeAttribute('class');
      img.removeAttribute('style');
      img.className = 'pdf-safe-img';

      let figureWrapper = img.parentElement;
      let matchedFigure = null;
      let depth = 0;

      while (figureWrapper && figureWrapper !== clone && depth < 12) {
        if (figureWrapper.querySelectorAll('img').length > 1) break;
        const hasHeading = figureWrapper.querySelector('h1, h2, h3');
        const hasQuelle = /(Quelle|Source):/.test(figureWrapper.textContent);
        if (hasHeading && hasQuelle && figureWrapper.textContent.trim().length < 700) {
          matchedFigure = figureWrapper;
          break;
        }
        figureWrapper = figureWrapper.parentElement;
        depth++;
      }

      if (matchedFigure && !matchedFigure.classList.contains('pdf-figure-card')) {
        const capEl = matchedFigure.querySelector('h1, h2, h3');
        const captionText = capEl ? capEl.textContent.replace(/\s+/g, ' ').trim() : '';

        const allLeaves = Array.from(matchedFigure.querySelectorAll('div, p, span'));
        const quelleNode = allLeaves.find(d => /^(Quelle|Source):/.test(d.textContent.trim()) && d.children.length <= 2);
        const quelleText = quelleNode ? quelleNode.textContent.replace(/\s+/g, ' ').trim() : '';

        const cleanCard = document.createElement('div');
        cleanCard.className = 'pdf-figure-card';

        if (captionText) {
          const capDiv = document.createElement('div');
          capDiv.className = 'pdf-figure-caption';
          capDiv.textContent = captionText;
          cleanCard.appendChild(capDiv);
        }

        cleanCard.appendChild(img);

        if (quelleText) {
          const srcDiv = document.createElement('div');
          srcDiv.className = 'pdf-figure-source';
          srcDiv.textContent = quelleText;
          cleanCard.appendChild(srcDiv);
        }

        matchedFigure.replaceWith(cleanCard);
        if (!isEmbedded) attachMissingImageFallback(img);
      } else if (!matchedFigure) {
        const spanHost = img.closest('div[class*="mt-"], span[data-v-b302a9d2]') || img.parentElement;
        const guard = document.createElement('div');
        guard.className = 'pdf-unbreakable-block';

        const prev = spanHost?.previousElementSibling;
        if (prev && /^(Abbildung|Figure|Tabelle|Table)\s+\d+/i.test(prev.textContent.trim())) {
          const capDiv = document.createElement('div');
          capDiv.className = 'pdf-figure-caption';
          capDiv.textContent = prev.textContent.replace(/\s+/g, ' ').trim();
          guard.appendChild(capDiv);
          prev.remove();
        }

        // Place the guard first, then move the image into it. (Moving the
        // image first made insertBefore(guard, img) target the guard itself.)
        if (spanHost && spanHost !== clone && spanHost.textContent.trim() === '') {
          spanHost.replaceWith(guard);
        } else {
          img.parentNode?.insertBefore(guard, img);
        }
        guard.appendChild(img);
        if (!isEmbedded) attachMissingImageFallback(img);
      }
    });

    clone.querySelectorAll('svg').forEach(svg => {
      if (svg.closest('.katex, [role="button"]')) return;
      // The clone is detached, so getBoundingClientRect() is always 0 here.
      const viewBox = svg.viewBox?.baseVal;
      const w = parseFloat(svg.getAttribute('width') || '0') || viewBox?.width || 0;
      const h = parseFloat(svg.getAttribute('height') || '0') || viewBox?.height || 0;
      if ((w > 120 || h > 80) && !svg.closest('.pdf-unbreakable-block, .pdf-figure-card')) {
        const wrap = document.createElement('div');
        wrap.className = 'pdf-unbreakable-block';
        svg.parentNode?.insertBefore(wrap, svg);
        wrap.appendChild(svg);
      }
    });

    const cloneAll = clone.getElementsByTagName(STAR);
    for (let i = 0; i < cloneAll.length; i++) {
      const el = cloneAll[i];
      if (
        el.tagName === 'IMG' ||
        el.tagName === 'SVG' ||
        el.closest('.katex, svg') ||
        el.classList.contains('pdf-figure-card') ||
        el.classList.contains('pdf-unbreakable-block') ||
        el.classList.contains('pdf-formula-img')
      ) {
        continue;
      }
      el.style.height = 'auto';
      el.style.minHeight = '0';
      el.style.maxHeight = 'none';
      el.style.overflow = 'visible';
      el.style.position = 'static';
      el.style.transform = 'none';
      if (el.style.marginTop && el.style.marginTop.startsWith('-')) el.style.marginTop = '0px';
      el.style.webkitLineClamp = 'unset';
    }

    const article = document.createElement('article');
    article.className = 'chapter-section';

    const bodyDiv = document.createElement('div');
    bodyDiv.className = 'chapter-body';
    // Move nodes instead of re-serializing megabytes of data URLs.
    bodyDiv.append(...Array.from(clone.childNodes));
    article.appendChild(bodyDiv);

    return { title: sectionTitle, signature: getSectionSignature(), node: article };
  }

  function findNextButton() {
    const root = document.querySelector('#platform-content') || document.body;
    const explicitNext = root.querySelector('[data-testid' + STAR + '="next"], [aria-label' + STAR + '="Next" i], [aria-label' + STAR + '="Weiter" i]');
    if (explicitNext && !explicitNext.disabled) return explicitNext;

    return Array.from(root.querySelectorAll('button, a')).find(el => {
      if (el.closest('#iu-pdf-exporter-panel, [data-testid="layout-header"]')) return false;
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const text = el.textContent.trim().toLowerCase();
      return text === 'next' || text === 'weiter' || text.startsWith('next ') || text.startsWith('weiter ');
    }) || null;
  }

  function buildCoverPage(chaptersArray, courseCode) {
    const bookTitle = getBookMainTitle(chaptersArray);
    const exportDate = new Date().toLocaleDateString('de-DE', { year: 'numeric', month: 'long', day: 'numeric' });

    const cover = document.createElement('section');
    cover.className = 'pdf-cover-page';
    cover.innerHTML = `
      <div class="pdf-cover-badge"></div>
      <div class="pdf-cover-title"></div>
      <div class="pdf-cover-divider"></div>
      <p class="pdf-cover-meta"></p>
    `;
    cover.querySelector('.pdf-cover-badge').textContent = `${courseCode} \u2022 IU Internationale Hochschule`;
    cover.querySelector('.pdf-cover-title').textContent = bookTitle;
    cover.querySelector('.pdf-cover-meta').textContent = `Digitales Lernskript \u2022 Exportiert am ${exportDate}`;
    return cover;
  }

  async function printInPlace(chaptersArray, statusText, includeCover = true) {
    if (!chaptersArray.length) return alert('No chapters were captured.');

    document.getElementById('iu-inplace-print-mount')?.remove();
    document.getElementById('iu-inplace-print-style')?.remove();

    const courseCode = getCourseCodeFromPath();
    const printMount = document.createElement('div');
    printMount.id = 'iu-inplace-print-mount';

    if (includeCover) {
      printMount.appendChild(buildCoverPage(chaptersArray, courseCode));
    }

    // Chrome repeats <thead>/<tfoot> on every printed page; they act as the
    // top and bottom margin. Real @page margins are zeroed by "Margins: None".
    const frame = document.createElement('table');
    frame.className = includeCover ? 'pdf-page-frame pdf-after-cover' : 'pdf-page-frame';
    frame.innerHTML =
      '<thead><tr><td class="pdf-page-head"></td></tr></thead>' +
      '<tfoot><tr><td class="pdf-page-foot"></td></tr></tfoot>' +
      '<tbody><tr><td class="pdf-page-body"></td></tr></tbody>';
    frame.querySelector('.pdf-page-head').textContent = `${courseCode} \u2014 IU Lernskript`;
    const frameBody = frame.querySelector('.pdf-page-body');

    chaptersArray.forEach((c, idx) => {
      if (idx > 0) {
        const pageBreak = document.createElement('div');
        pageBreak.style.pageBreakBefore = 'always';
        pageBreak.style.breakBefore = 'page';
        frameBody.appendChild(pageBreak);
      }
      frameBody.appendChild(c.node);
    });
    printMount.appendChild(frame);

    const printCSS = `
      #iu-inplace-print-mount { display: none; }
      @media print {
        @page {
          size: A4 portrait;
          margin: 0 !important;
        }

        /* Page frame: repeating header/footer rows provide the margins */
        #iu-inplace-print-mount > .pdf-page-frame {
          display: table !important;
          width: 100% !important;
          table-layout: fixed !important;
          border-collapse: collapse !important;
          margin: 0 !important;
          font-size: 10pt !important;
          background: transparent !important;
        }
        #iu-inplace-print-mount > .pdf-page-frame.pdf-after-cover {
          break-before: page !important;
          page-break-before: always !important;
        }
        #iu-inplace-print-mount > .pdf-page-frame > thead { display: table-header-group !important; break-inside: avoid !important; }
        #iu-inplace-print-mount > .pdf-page-frame > tfoot { display: table-footer-group !important; break-inside: avoid !important; }
        #iu-inplace-print-mount > .pdf-page-frame > tbody > tr { break-inside: auto !important; page-break-inside: auto !important; }
        #iu-inplace-print-mount > .pdf-page-frame > thead > tr > td,
        #iu-inplace-print-mount > .pdf-page-frame > tfoot > tr > td,
        #iu-inplace-print-mount > .pdf-page-frame > tbody > tr > td {
          border: none !important;
          background: transparent !important;
          padding: 0 !important;
        }
        #iu-inplace-print-mount > .pdf-page-frame > thead > tr > td.pdf-page-head {
          height: ${PAGE_MARGIN.top} !important;
          padding: 0 ${HEADER_INSET} 5mm ${HEADER_INSET} !important;
          vertical-align: bottom !important;
          font-size: 8pt !important;
          color: #6e6e85 !important;
        }
        #iu-inplace-print-mount > .pdf-page-frame > tfoot > tr > td.pdf-page-foot {
          height: ${PAGE_MARGIN.bottom} !important;
        }

        html, body {
          background: #ffffff !important;
          color: #181824 !important;
          height: auto !important;
          width: 100% !important;
          max-width: none !important;
          overflow: visible !important;
          position: static !important;
          margin: 0 !important;
          padding: 0 !important;
          font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif !important;
          font-size: 10pt !important;
          line-height: 1.55 !important;
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
        }

        body > :not(#iu-inplace-print-mount) { display: none !important; }
        #iu-inplace-print-mount {
          display: block !important;
          width: 100% !important;
        }
        body { background: transparent !important; }
        html {
          ${buildPageNumberBackgroundCSS()}
        }

        /* Cover Page */
        .pdf-cover-page {
          padding: 60mm 18mm 20mm 18mm;
          text-align: left;
        }
        .pdf-cover-badge {
          display: inline-block;
          background: #ededfc;
          color: #4242c7;
          font-weight: 700;
          font-size: 9pt;
          padding: 5pt 10pt;
          border-radius: 4pt;
          margin-bottom: 16pt;
        }
        .pdf-cover-title {
          font-size: 26pt !important;
          line-height: 1.22 !important;
          font-weight: 800 !important;
          color: #101019 !important;
          margin: 0 0 16pt 0 !important;
          border: none !important;
          padding: 0 !important;
        }
        .pdf-cover-divider {
          width: 60mm;
          height: 3pt;
          background: #5757e5;
          margin-bottom: 16pt;
        }
        .pdf-cover-meta {
          font-size: 10pt;
          color: #5a5a72;
        }

        /* Layout Reset (Safe for KaTeX, Formula Snapshots & Figures) */
        #iu-inplace-print-mount .chapter-body > div,
        #iu-inplace-print-mount .chapter-body main,
        #iu-inplace-print-mount .chapter-body section,
        #iu-inplace-print-mount .chapter-body article {
          width: 100% !important;
          max-width: 100% !important;
          margin-left: 0 !important;
          margin-right: 0 !important;
          padding-left: 0 !important;
          padding-right: 0 !important;
        }

        /* Rasterized Formula Images */
        #iu-inplace-print-mount .sr-only,
        #iu-inplace-print-mount .katex-mathml { display: none !important; }
        #iu-inplace-print-mount .katex-html { display: inline-block !important; }
        #iu-inplace-print-mount img.pdf-formula-img {
          display: inline-block !important;
          vertical-align: middle !important;
          max-width: 100% !important;
          break-inside: avoid !important;
          page-break-inside: avoid !important;
        }

        /* Headings & Anti-Orphan Rules */
        #iu-inplace-print-mount .chapter-body h1 {
          font-size: 15pt !important;
          font-weight: 800 !important;
          color: #101019 !important;
          margin: 18pt 0 8pt 0 !important;
          break-after: avoid !important;
          page-break-after: avoid !important;
          break-inside: avoid !important;
        }
        #iu-inplace-print-mount .chapter-body h2 {
          font-size: 13pt !important;
          font-weight: 700 !important;
          color: #101019 !important;
          border-bottom: 0.75pt solid #e2e2ee;
          padding-bottom: 3pt;
          margin: 14pt 0 6pt 0 !important;
          break-after: avoid !important;
          page-break-after: avoid !important;
          break-inside: avoid !important;
        }
        #iu-inplace-print-mount .chapter-body h3,
        #iu-inplace-print-mount .chapter-body h4 {
          font-size: 11pt !important;
          font-weight: 700 !important;
          color: #101019 !important;
          margin: 11pt 0 5pt 0 !important;
          break-after: avoid !important;
          page-break-after: avoid !important;
          break-inside: avoid !important;
        }
        #iu-inplace-print-mount p { margin: 0 0 7.5pt 0 !important; orphans: 4; widows: 4; }
        #iu-inplace-print-mount ul, #iu-inplace-print-mount ol { margin: 4pt 0 9pt 0 !important; padding-left: 18pt !important; }
        #iu-inplace-print-mount li { margin-bottom: 3.5pt !important; orphans: 3; widows: 3; break-inside: avoid !important; }

        /* Clean Unbreakable Figure Card (Caption + Image + Quelle) */
        #iu-inplace-print-mount .pdf-figure-card,
        #iu-inplace-print-mount .pdf-unbreakable-block {
          display: block !important;
          width: 100% !important;
          background: #fafafd !important;
          border: 1px solid #e2e2ee !important;
          border-radius: 5pt !important;
          padding: 8pt 10pt !important;
          margin: 10pt 0 !important;
          break-inside: avoid !important;
          page-break-inside: avoid !important;
        }
        #iu-inplace-print-mount .pdf-figure-caption {
          font-size: 9.5pt !important;
          font-weight: 700 !important;
          color: #101019 !important;
          margin-bottom: 6pt !important;
          break-after: avoid !important;
          page-break-after: avoid !important;
        }
        #iu-inplace-print-mount img.pdf-safe-img {
          display: block !important;
          max-width: 96% !important;
          width: auto !important;
          height: auto !important;
          max-height: 145mm !important;
          object-fit: contain !important;
          margin: 4pt auto !important;
          background: #ffffff !important;
          break-inside: avoid !important;
        }
        #iu-inplace-print-mount .pdf-missing-img-note {
          font-size: 8.5pt !important;
          color: #8a2c2c !important;
          background: #fff5f5 !important;
          border: 1px dashed #e0a0a0 !important;
          border-radius: 4pt !important;
          padding: 6pt 8pt !important;
          margin: 4pt 0 !important;
        }
        #iu-inplace-print-mount .pdf-figure-source {
          font-size: 8pt !important;
          color: #64647a !important;
          margin-top: 5pt !important;
          text-align: right !important;
          break-before: avoid !important;
          page-break-before: avoid !important;
        }

        /* Callouts, Blockquotes & Code Blocks */
        #iu-inplace-print-mount blockquote,
        #iu-inplace-print-mount [class*="callout"],
        #iu-inplace-print-mount [class*="border-l-"] {
          background-color: #f6f6fb !important;
          border-left: 3.5pt solid #5757e5 !important;
          padding: 8pt 12pt !important;
          border-radius: 0 4pt 4pt 0 !important;
          margin: 9pt 0 !important;
          break-inside: avoid !important;
          page-break-inside: avoid !important;
        }
        #iu-inplace-print-mount pre {
          background-color: #f4f4f8 !important;
          border: 1px solid #dcdce8 !important;
          border-radius: 4pt !important;
          padding: 7pt 9pt !important;
          font-family: "JetBrains Mono", Consolas, monospace !important;
          font-size: 8.5pt !important;
          white-space: pre-wrap !important;
          word-break: break-word !important;
          break-inside: avoid !important;
          page-break-inside: avoid !important;
        }
        #iu-inplace-print-mount code {
          font-family: "JetBrains Mono", Consolas, monospace !important;
          font-size: 8.8pt !important;
          background: #f0f0f6 !important;
          padding: 1pt 3pt !important;
          border-radius: 2pt !important;
        }
        #iu-inplace-print-mount pre code { background: transparent !important; padding: 0 !important; }

        /* Tables */
        #iu-inplace-print-mount .inline-extracted-table {
          display: block !important;
          width: 100% !important;
          box-sizing: border-box !important;
          margin: 8pt 0 !important;
          break-inside: avoid !important;
          page-break-inside: avoid !important;
        }
        #iu-inplace-print-mount .inline-extracted-table.pdf-table-long {
          break-inside: auto !important;
          page-break-inside: auto !important;
        }
        #iu-inplace-print-mount .pdf-table-host {
          display: block !important;
          width: 100% !important;
          max-width: none !important;
          min-width: 0 !important;
          float: none !important;
          margin-left: 0 !important;
          margin-right: 0 !important;
          box-sizing: border-box !important;
        }
        /* Sideways table: one full page between the header and footer bands.
           The inner box takes the block's height as its width (container
           query units) and is rotated into place. */
        #iu-inplace-print-mount .pdf-rotated-page {
          position: relative !important;
          display: block !important;
          width: 100% !important;
          height: calc(${PAGE_PITCH_PX}px - ${PAGE_MARGIN.top} - ${PAGE_MARGIN.bottom} - 4mm) !important;
          margin: 0 !important;
          padding: 0 !important;
          container-type: size !important;
          overflow: visible !important;
          break-before: page !important;
          page-break-before: always !important;
          break-after: page !important;
          page-break-after: always !important;
          break-inside: avoid !important;
        }
        #iu-inplace-print-mount .pdf-rotated-inner {
          position: absolute !important;
          top: 0 !important;
          left: 0 !important;
          width: 100cqh !important;
          height: 100cqw !important;
          box-sizing: border-box !important;
          padding: 3mm 0 !important;
          overflow: visible !important;
          transform-origin: top left !important;
          transform: rotate(-90deg) translateX(-100%) !important;
        }
        #iu-inplace-print-mount .pdf-rotated-inner .inline-extracted-table { margin: 0 !important; }
        #iu-inplace-print-mount .pdf-table-block {
          break-inside: avoid !important;
          page-break-inside: avoid !important;
        }
        #iu-inplace-print-mount .pdf-keep-with-next {
          break-after: avoid !important;
          page-break-after: avoid !important;
        }
        #iu-inplace-print-mount .inline-extracted-table th,
        #iu-inplace-print-mount .inline-extracted-table td { font-size: 8.5pt !important; }
        #iu-inplace-print-mount .inline-extracted-table :is(th, td) :not(img):not(svg):not(svg *) { font-size: inherit !important; }
        #iu-inplace-print-mount .pdf-table-wide th,
        #iu-inplace-print-mount .pdf-table-wide td { font-size: 7.5pt !important; padding: 3pt 3.5pt !important; }
        #iu-inplace-print-mount .pdf-table-xwide th,
        #iu-inplace-print-mount .pdf-table-xwide td { font-size: 6.5pt !important; padding: 2.5pt 2.5pt !important; }
        #iu-inplace-print-mount table {
          display: table !important;
          width: 100% !important;
          border-collapse: collapse !important;
          margin: 8pt 0 !important;
          font-size: 8.5pt !important;
          background-color: #ffffff !important;
        }
        #iu-inplace-print-mount thead { display: table-header-group !important; }
        #iu-inplace-print-mount tr { break-inside: avoid !important; page-break-inside: avoid !important; }
        #iu-inplace-print-mount th, #iu-inplace-print-mount td {
          border: 1px solid #d4d4e2 !important;
          padding: 4.5pt 6pt !important;
          vertical-align: top !important;
          text-align: left !important;
          background-color: #ffffff !important;
        }
        #iu-inplace-print-mount th {
          background-color: #efeff6 !important;
          font-weight: 700 !important;
        }
        #iu-inplace-print-mount tbody tr:nth-child(even) td {
          background-color: #fafafd !important;
        }

        #iu-inplace-print-mount [class*="gradient" i],
        #iu-inplace-print-mount [class*="fade" i],
        #iu-inplace-print-mount [class*="blur" i] {
          display: none !important;
        }
      }
    `;

    const styleEl = document.createElement('style');
    styleEl.id = 'iu-inplace-print-style';
    styleEl.textContent = printCSS;
    document.head.appendChild(styleEl);
    document.body.appendChild(printMount);

    const mountImgs = Array.from(printMount.querySelectorAll('img'));
    statusText.textContent = 'Rasterizing images for print...';
    await Promise.all(
      mountImgs.map(img =>
        Promise.race([
          (async () => {
            await waitForImgReady(img, 5000);
            if (img.decode) await img.decode().catch(() => {});
          })(),
          sleep(6000)
        ])
      )
    );
    await sleep(200);

    const originalTitle = document.title;
    document.title = buildCourseFilename(chaptersArray);

    const cleanupAfterPrint = () => {
      document.title = originalTitle;
      printMount.remove();
      styleEl.remove();
      window.removeEventListener('afterprint', cleanupAfterPrint);
      statusText.textContent = 'Export complete!';
    };

    window.addEventListener('afterprint', cleanupAfterPrint);
    window.print();
  }

  async function startFullBookCrawl(btnAutoBook, btnSingleView, btnStopExport, statusText) {
    isCrawling = true;
    collectedChapters = [];
    btnAutoBook.style.display = 'none';
    btnSingleView.style.display = 'none';
    btnStopExport.style.display = 'inline-block';
    let problem = '';

    try {
      while (isCrawling) {
        // The title/URL can change before the new section is rendered; wait
        // for the content to stop changing so the old section is not captured
        // under the new signature.
        const contentRoot = document.querySelector('#platform-content') || document.querySelector('#app');
        if (contentRoot) await waitForDomSettled(contentRoot);

        const currentSig = getSectionSignature();
        statusText.textContent = `Scanning: ${getCleanTitle()}...`;

        const chapter = await extractCurrentChapter(statusText);
        if (chapter && !collectedChapters.some(c => c.signature === chapter.signature)) {
          collectedChapters.push(chapter);
          statusText.textContent = `Captured (${collectedChapters.length}): ${chapter.title}`;
        }

        const nextBtn = findNextButton();
        if (!nextBtn) break;

        nextBtn.click();
        let waited = 0;
        while (waited < 6000 && getSectionSignature() === currentSig && isCrawling) {
          await sleep(120);
          waited += 120;
        }
        if (getSectionSignature() === currentSig) {
          if (isCrawling) problem = 'Next section did not load within 6 s - PDF may be incomplete.';
          break;
        }
      }
    } catch (e) {
      console.error('[IU PDF Exporter] Crawl failed:', e);
      problem = 'Crawl failed (see console) - saving what was captured.';
    } finally {
      isCrawling = false;
      btnAutoBook.style.display = 'inline-block';
      btnSingleView.style.display = 'inline-block';
      btnStopExport.style.display = 'none';
    }

    if (problem) {
      statusText.textContent = problem;
      console.warn('[IU PDF Exporter]', problem);
      await sleep(2000);
    }
    if (collectedChapters.length) await printInPlace(collectedChapters, statusText, true);
  }

  injectPanel();
  const panelGuardObserver = new MutationObserver(() => {
    if (!document.getElementById('iu-pdf-exporter-panel')) injectPanel();
  });
  panelGuardObserver.observe(document.body || document.documentElement, { childList: true });
})();
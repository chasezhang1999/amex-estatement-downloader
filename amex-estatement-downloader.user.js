// ==UserScript==
// @name         美国运通电子结单批量下载
// @namespace    chase.amex-estatement-downloader
// @version      0.1.1
// @description  在美国运通（American Express）「PDF 月结单」页面批量串行下载 PDF 结单，支持自动展开过往月结单全量下载、一键下载最新结单，并按卡片与日期自动命名。
// @license      MIT
// @match        https://global.americanexpress.com/*
// @run-at       document-idle
// @grant        none
// @homepageURL  https://github.com/chasezhang1999/amex-estatement-downloader
// @supportURL   https://github.com/chasezhang1999/amex-estatement-downloader/issues
// @updateURL    https://raw.githubusercontent.com/chasezhang1999/amex-estatement-downloader/main/amex-estatement-downloader.user.js
// @downloadURL  https://raw.githubusercontent.com/chasezhang1999/amex-estatement-downloader/main/amex-estatement-downloader.user.js
// ==/UserScript==

(() => {
  'use strict';

  const DOWNLOAD_DELAY_MS = 1200;
  const CAPTURE_TIMEOUT_MS = 10000;
  const REVOKE_DELAY_MS = 15000;
  const MAX_CONSECUTIVE_ERRORS = 2;
  const STYLE_ID = 'amex-dl-style';
  const BAR_ID = 'amex-dl-bar';

  const EN_MONTHS = {
    jan: '01', january: '01',
    feb: '02', february: '02',
    mar: '03', march: '03',
    apr: '04', april: '04',
    may: '05',
    jun: '06', june: '06',
    jul: '07', july: '07',
    aug: '08', august: '08',
    sep: '09', sept: '09', september: '09',
    oct: '10', october: '10',
    nov: '11', november: '11',
    dec: '12', december: '12',
  };

  function cleanText(text) {
    return String(text || '')
      .replace(/[\u00a0\s]+/g, ' ')
      .trim();
  }

  function sanitizeFilenamePart(text, maxLen = 100) {
    return cleanText(text)
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s-]+|[.\s-]+$/g, '')
      .slice(0, maxLen)
      .trim();
  }

  function extractDateFromTestId(testId) {
    if (!testId) return '';
    const m = String(testId).match(/\/(20\d{2}-\d{2}-\d{2})\/(?:download-button|date)$/);
    return m ? m[1] : '';
  }

  function parseDateLabel(rawDate) {
    const text = cleanText(rawDate);
    if (!text) return '';

    // 2026年11月02日
    let m = text.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日號号]?/);
    if (m) {
      return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }

    // YYYY-MM-DD / YYYY/MM/DD
    m = text.match(/(20\d{2})[\/.\-](\d{1,2})[\/.\-](\d{1,2})/);
    if (m) {
      return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }

    // Nov 2, 2026 / November 02, 2026
    m = text.match(/([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(20\d{2})/);
    if (m && EN_MONTHS[m[1].toLowerCase()]) {
      return `${m[3]}-${EN_MONTHS[m[1].toLowerCase()]}-${m[2].padStart(2, '0')}`;
    }

    // 02 Nov 2026
    m = text.match(/(\d{1,2})\s+([A-Za-z]{3,9})\s+(20\d{2})/);
    if (m && EN_MONTHS[m[2].toLowerCase()]) {
      return `${m[3]}-${EN_MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`;
    }

    return sanitizeFilenamePart(text, 30);
  }

  function formatCardPrefix(cardTitle, switcherText) {
    const rawDigits = cleanText(switcherText).replace(/^[\-–—]+/, '').trim();
    const digits = sanitizeFilenamePart(rawDigits, 24);
    let title = sanitizeFilenamePart(cardTitle, 60);
    if (/^(card art|card image|selected card|icon|logo|american express card)$/i.test(title)) {
      title = '';
    }
    if (title && digits) {
      return title.includes(digits) ? title : `${title}_${digits}`;
    }
    if (title) return title;
    if (digits) return `Amex_${digits}`;
    return 'Amex_Statement';
  }

  function createFilenameAllocator(sharedCounts = new Map()) {
    return (prefix, dateStr) => {
      const safePrefix = sanitizeFilenamePart(prefix, 90) || 'Amex_Statement';
      const safeDate = sanitizeFilenamePart(dateStr, 24) || 'statement';
      const base = `${safePrefix}_${safeDate}`;
      const count = (sharedCounts.get(base) || 0) + 1;
      sharedCounts.set(base, count);
      return count === 1 ? `${base}.pdf` : `${base}_${count}.pdf`;
    };
  }

  function isPdfBuffer(buffer) {
    if (!buffer || buffer.byteLength < 5) return false;
    const limit = Math.min(buffer.byteLength, 2048);
    const bytes = new Uint8Array(buffer, 0, limit);
    for (let i = 0; i <= bytes.length - 5; i++) {
      if (
        bytes[i] === 0x25 &&     // %
        bytes[i + 1] === 0x50 && // P
        bytes[i + 2] === 0x44 && // D
        bytes[i + 3] === 0x46 && // F
        bytes[i + 4] === 0x2d    // -
      ) {
        return true;
      }
    }
    return false;
  }

  function isStatementDownloadUrl(url) {
    if (!url) return false;
    return /\/documents\/statements\//i.test(String(url)) || /statement.*\.pdf/i.test(String(url));
  }

  // Export pure helpers for Node.js unit tests without affecting browser runtime.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      cleanText,
      sanitizeFilenamePart,
      extractDateFromTestId,
      parseDateLabel,
      formatCardPrefix,
      createFilenameAllocator,
      isPdfBuffer,
      isStatementDownloadUrl,
    };
    return;
  }

  // ---------------------------------------------------------------------------
  // Runtime hook: capture dynamically clicked statement <a href> ONLY while
  // our batch downloader is actively downloading a row.
  // ---------------------------------------------------------------------------
  const runtime = {
    origAnchorClick: HTMLAnchorElement.prototype.click,
    origWindowOpen: window.open.bind(window),
    activeCapture: null,
  };

  function installRuntimeHooks() {
    if (window.__amexDlHooksInstalled) return;
    window.__amexDlHooksInstalled = true;

    HTMLAnchorElement.prototype.click = function () {
      if (runtime.activeCapture && isStatementDownloadUrl(this.href)) {
        runtime.activeCapture.resolve({ url: this.href, anchor: this });
        return;
      }
      return runtime.origAnchorClick.apply(this, arguments);
    };

    window.open = function (url) {
      if (runtime.activeCapture && isStatementDownloadUrl(url)) {
        runtime.activeCapture.resolve({ url: String(url), anchor: null });
        return { closed: true, focus() {}, close() {} };
      }
      return runtime.origWindowOpen.apply(window, arguments);
    };
  }

  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function triggerBlobDownload(buffer, filename) {
    const blob = new Blob([buffer], { type: 'application/pdf' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    runtime.origAnchorClick.call(a);
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_DELAY_MS);
  }

  function findFormatModal() {
    const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog[open]')].filter(
      (el) => el.offsetParent !== null
    );
    for (const dlg of dialogs) {
      if (dlg.querySelector('input[type="radio"]') || /PDF|CSV|Excel/i.test(dlg.textContent)) {
        return dlg;
      }
    }
    // Fallback if modal portal does not set role="dialog".
    const radios = [...document.querySelectorAll('input[type="radio"]')].filter((r) => r.offsetParent !== null);
    for (const radio of radios) {
      const box = radio.closest('[class*="modal" i], [class*="dialog" i], form') || radio.parentElement?.parentElement?.parentElement;
      if (box && /PDF/i.test(box.textContent) && /CSV|Excel/i.test(box.textContent)) {
        return box;
      }
    }
    return null;
  }

  function clickModalPdfDownload(dialog) {
    // Ensure PDF radio option is selected.
    const radios = [...dialog.querySelectorAll('input[type="radio"]')].filter((r) => r.offsetParent !== null);
    const pdfRadio = radios.find((r) => {
      const label = r.closest('label') || (r.id && dialog.querySelector(`label[for="${CSS.escape(r.id)}"]`)) || r.parentElement;
      return /PDF/i.test(label?.textContent || '') || /pdf/i.test(r.value || '');
    }) || radios[0];
    if (pdfRadio && !pdfRadio.checked) {
      pdfRadio.click();
    }

    const buttons = [...dialog.querySelectorAll('button')].filter(
      (b) => b.offsetParent !== null && !b.disabled
    );
    const confirmBtn = buttons.find((b) => /^(下載|下载|Download)$/i.test(cleanText(b.textContent)))
      || buttons.find((b) => /(下載|下载|Download)/i.test(cleanText(b.textContent)) && !/(取消|Cancel|關閉|关闭|Close)/i.test(cleanText(b.textContent)));

    if (!confirmBtn) return false;
    confirmBtn.click();
    return true;
  }

  function closeFormatModalIfOpen() {
    const dialog = findFormatModal();
    if (!dialog) return;
    const buttons = [...dialog.querySelectorAll('button')].filter((b) => b.offsetParent !== null);
    const closeBtn = buttons.find((b) =>
      /^(取消|Cancel|關閉|关闭|Close)$/i.test(cleanText(b.textContent)) ||
      /close|取消|關閉/i.test(b.getAttribute('aria-label') || '')
    );
    if (closeBtn) closeBtn.click();
  }

  function captureDownloadUrl(buttonEl, signal) {
    if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));

    return new Promise((resolve, reject) => {
      let settled = false;
      let modalClicked = false;

      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(modalPoll);
        signal?.removeEventListener('abort', onAbort);
        if (runtime.activeCapture === capture) {
          runtime.activeCapture = null;
        }
        if (err) reject(err);
        else resolve(val);
      };

      const capture = {
        resolve: (val) => finish(null, val),
      };
      const onAbort = () => finish(new DOMException('Aborted', 'AbortError'));
      const timer = setTimeout(() => finish(new Error('未捕获到下载链接')), CAPTURE_TIMEOUT_MS);

      // Watch for Amex's format-picker modal (PDF / CSV / Excel) and auto-confirm PDF download.
      const modalPoll = setInterval(() => {
        if (settled || modalClicked) return;
        const dialog = findFormatModal();
        if (dialog && clickModalPdfDownload(dialog)) {
          modalClicked = true;
        }
      }, 90);

      signal?.addEventListener('abort', onAbort, { once: true });
      runtime.activeCapture = capture;

      try {
        buttonEl.click();
      } catch (err) {
        finish(err);
      }
    });
  }

  async function downloadStatementItem(item, filename, signal) {
    const { url, anchor } = await captureDownloadUrl(item.button, signal);

    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      // Fallback to browser-native download if fetch hits a cross-origin/CORS boundary.
      if (anchor) {
        runtime.origAnchorClick.call(anchor);
        return { fallback: true };
      }
      throw new Error('网络请求失败');
    }

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }

    const buffer = await res.arrayBuffer();
    if (!isPdfBuffer(buffer)) {
      const preview = new TextDecoder('utf-8', { fatal: false })
        .decode(buffer.slice(0, 400))
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const hint = /log\s*in|登[入錄]|session|timeout|超[時时]/i.test(preview)
        ? '会话可能已超时'
        : '返回的不是 PDF';
      throw new Error(hint);
    }

    triggerBlobDownload(buffer, filename);
    setTimeout(closeFormatModalIfOpen, 150);
    return { fallback: false };
  }

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${BAR_ID} {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 6px;
        margin: 0 0 12px;
        padding: 8px 12px;
        background: #f7f8f9;
        border: 1px solid #d9dfe5;
        border-radius: 4px;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
        font-size: 12px;
        color: #2c2c2c;
        line-height: 1.4;
      }
      #${BAR_ID} .amex-dl-btn {
        appearance: none;
        border: 1px solid #006fcf;
        background: #006fcf;
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        padding: 5px 11px;
        border-radius: 3px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${BAR_ID} .amex-dl-btn:hover:not(:disabled) {
        background: #0059a8;
        border-color: #0059a8;
      }
      #${BAR_ID} .amex-dl-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      #${BAR_ID} .amex-dl-link {
        appearance: none;
        border: 1px solid #c9d1d9;
        background: #fff;
        color: #2c2c2c;
        font-size: 12px;
        padding: 5px 9px;
        border-radius: 3px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${BAR_ID} .amex-dl-link:hover:not(:disabled) {
        background: #eef3f8;
      }
      #${BAR_ID} .amex-dl-link:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      #${BAR_ID} .amex-dl-btn.is-stop,
      #${BAR_ID} .amex-dl-link.is-stop {
        background: #4b4b4b;
        border-color: #4b4b4b;
        color: #fff;
        font-weight: 500;
      }
      #${BAR_ID} .amex-dl-btn.is-stop:hover,
      #${BAR_ID} .amex-dl-link.is-stop:hover {
        background: #333;
        border-color: #333;
      }
      #${BAR_ID} .amex-dl-sep {
        width: 1px;
        height: 14px;
        background: #d0d7de;
      }
      #${BAR_ID} .amex-dl-status {
        margin-left: auto;
        color: #555;
        font-variant-numeric: tabular-nums;
      }
      #${BAR_ID} .amex-dl-status.is-error { color: #b42318; }
      #${BAR_ID} .amex-dl-status.is-done { color: #157347; }
      .amex-dl-cb {
        vertical-align: middle;
        width: 14px;
        height: 14px;
        margin: 0 10px 0 0;
        cursor: pointer;
        accent-color: #006fcf;
      }
      .amex-dl-tag {
        display: inline-block;
        margin-left: 10px;
        font-size: 11px;
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", Arial, sans-serif;
        font-variant-numeric: tabular-nums;
      }
      .amex-dl-tag.is-loading { color: #666; }
      .amex-dl-tag.is-ok { color: #157347; }
      .amex-dl-tag.is-err { color: #b42318; }
    `;
    document.head.appendChild(style);
  }

  function isOnStatementsPage() {
    return (
      location.pathname.includes('/activity/statements') ||
      Boolean(document.querySelector('button[data-test-id^="axp-pdf-statements/"][data-test-id$="/download-button"]'))
    );
  }

  function getCardPrefix() {
    const switcher = [...document.querySelectorAll('button[class*="accountSwitcher__togglerButton"]')].find(
      (el) => el.offsetParent !== null
    );
    const switcherText = switcher?.querySelector('.card-name')?.textContent || switcher?.textContent || '';
    const imgAlt = switcher?.querySelector('img')?.getAttribute('alt') || '';
    return formatCardPrefix(imgAlt, switcherText);
  }

  function getAccordionPanels() {
    return [...document.querySelectorAll('button[class*="_panel_"]')].filter(
      (btn) => btn.hasAttribute('aria-expanded') && btn.offsetParent !== null
    );
  }

  function readStatementItems() {
    const buttons = [...document.querySelectorAll('button[data-test-id^="axp-pdf-statements/"][data-test-id$="/download-button"]')];
    const items = [];

    for (const btn of buttons) {
      const tr = btn.closest('tr');
      if (!tr) continue;
      const dateTd = tr.querySelector('td[data-test-id$="/date"]') || tr.cells?.[0];
      if (!dateTd) continue;

      const testId = btn.getAttribute('data-test-id') || '';
      const rawDateText = cleanText(
        [...dateTd.childNodes]
          .filter((n) => n.nodeType === Node.TEXT_NODE)
          .map((n) => n.textContent)
          .join(' ') || dateTd.textContent
      );
      const dateStr = extractDateFromTestId(testId) || parseDateLabel(rawDateText) || 'statement';
      const visible = btn.offsetParent !== null;

      items.push({
        testId,
        tr,
        dateTd,
        button: btn,
        dateStr,
        visible,
        checkbox: dateTd.querySelector(':scope > .amex-dl-cb'),
        statusEl: dateTd.querySelector(':scope > .amex-dl-tag'),
      });
    }

    return items;
  }

  function setRowStatus(item, state, text, title = '') {
    const tag = item?.dateTd?.querySelector(':scope > .amex-dl-tag');
    if (!tag) return;
    tag.className = 'amex-dl-tag' + (state ? ` is-${state}` : '');
    tag.textContent = text;
    tag.title = title;
  }

  async function expandCollapsedPanels(signal) {
    const collapsed = getAccordionPanels().filter((b) => b.getAttribute('aria-expanded') === 'false');
    for (const panelBtn of collapsed) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      panelBtn.click();
      await sleep(220, signal);
    }
    return collapsed.length;
  }

  // ---------------------------------------------------------------------------
  // Toolbar & UI controller
  // ---------------------------------------------------------------------------
  let activeTask = null; // 'selected' | 'all' | 'latest' | null
  let abortController = null;
  let ui = null;

  function buildToolbar() {
    injectStyles();
    const bar = document.createElement('div');
    bar.id = BAR_ID;

    const btnSelected = document.createElement('button');
    btnSelected.type = 'button';
    btnSelected.className = 'amex-dl-btn';

    const btnAllStatements = document.createElement('button');
    btnAllStatements.type = 'button';
    btnAllStatements.className = 'amex-dl-link';

    const btnLatest = document.createElement('button');
    btnLatest.type = 'button';
    btnLatest.className = 'amex-dl-link';

    const sep = document.createElement('span');
    sep.className = 'amex-dl-sep';

    const btnAll = document.createElement('button');
    btnAll.type = 'button';
    btnAll.className = 'amex-dl-link';
    btnAll.textContent = '全选';

    const btnNone = document.createElement('button');
    btnNone.type = 'button';
    btnNone.className = 'amex-dl-link';
    btnNone.textContent = '清空';

    const btnRetry = document.createElement('button');
    btnRetry.type = 'button';
    btnRetry.className = 'amex-dl-link';
    btnRetry.textContent = '仅选失败项';
    btnRetry.style.display = 'none';

    const statusText = document.createElement('span');
    statusText.className = 'amex-dl-status';

    bar.append(
      btnSelected,
      btnAllStatements,
      btnLatest,
      sep,
      btnAll,
      btnNone,
      btnRetry,
      statusText
    );

    const actionButtons = [
      { key: 'selected', el: btnSelected },
      { key: 'all', el: btnAllStatements },
      { key: 'latest', el: btnLatest },
    ];

    ui = {
      bar,
      btnSelected,
      btnAllStatements,
      btnLatest,
      btnAll,
      btnNone,
      btnRetry,
      statusText,
      actionButtons,
    };

    btnAll.addEventListener('click', () => {
      for (const it of readStatementItems()) {
        if (it.visible && it.checkbox) it.checkbox.checked = true;
      }
      syncUI();
    });

    btnNone.addEventListener('click', () => {
      for (const it of readStatementItems()) {
        if (it.visible && it.checkbox) it.checkbox.checked = false;
      }
      syncUI();
    });

    btnRetry.addEventListener('click', () => {
      for (const it of readStatementItems()) {
        if (it.checkbox) it.checkbox.checked = it.tr.dataset.amexDlFailed === '1';
      }
      syncUI();
    });

    btnSelected.addEventListener('click', handleDownloadSelected);
    btnAllStatements.addEventListener('click', handleDownloadAll);
    btnLatest.addEventListener('click', handleDownloadLatest);

    return ui;
  }

  function decorateRows() {
    const prefix = getCardPrefix();
    const alloc = createFilenameAllocator();
    const items = readStatementItems();

    for (const it of items) {
      const filename = alloc(prefix, it.dateStr);
      it.tr.dataset.amexDlFilename = filename;

      if (!it.checkbox) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = true;
        cb.className = 'amex-dl-cb';
        cb.title = filename;
        cb.addEventListener('click', (e) => e.stopPropagation());
        cb.addEventListener('change', syncUI);
        it.dateTd.prepend(cb);
      } else {
        it.checkbox.title = filename;
      }

      if (!it.statusEl) {
        const tag = document.createElement('span');
        tag.className = 'amex-dl-tag';
        it.dateTd.append(tag);
      }
    }
  }

  function syncUI() {
    if (!ui) return;
    const running = activeTask !== null;
    const allItems = readStatementItems();
    const visibleItems = allItems.filter((it) => it.visible);
    const selectedVisible = visibleItems.filter((it) => it.checkbox?.checked);
    const failedItems = allItems.filter((it) => it.tr.dataset.amexDlFailed === '1');
    const hasCollapsed = getAccordionPanels().some((b) => b.getAttribute('aria-expanded') === 'false');
    const latestLabel = allItems.length > 0 ? `下载最新 (${allItems[0].dateStr})` : '下载最新';

    ui.btnSelected.textContent = activeTask === 'selected' ? '停止' : `批量下载 (${selectedVisible.length})`;
    ui.btnAllStatements.textContent = activeTask === 'all'
      ? '停止'
      : (hasCollapsed ? `展开并下载全部 (${allItems.length})` : `下载全部 (${allItems.length})`);
    ui.btnAllStatements.style.display = (activeTask === 'all' || hasCollapsed || allItems.length > visibleItems.length) ? '' : 'none';
    ui.btnLatest.textContent = activeTask === 'latest' ? '停止' : latestLabel;
    ui.btnLatest.title = allItems.length > 0
      ? `一键下载最新 1 份：${allItems[0].tr.dataset.amexDlFilename || ''}`
      : '';

    for (const { key, el } of ui.actionButtons) {
      const isCurrent = activeTask === key;
      el.classList.toggle('is-stop', isCurrent);
      if (running) {
        el.disabled = !isCurrent;
      } else {
        if (key === 'selected') el.disabled = selectedVisible.length === 0;
        else if (key === 'latest') el.disabled = allItems.length === 0;
        else el.disabled = allItems.length === 0;
      }
    }

    ui.btnAll.disabled = running || visibleItems.length === 0;
    ui.btnNone.disabled = running || visibleItems.length === 0;
    ui.btnRetry.disabled = running;
    ui.btnRetry.style.display = failedItems.length > 0 ? '' : 'none';

    for (const it of allItems) {
      if (it.checkbox) it.checkbox.disabled = running;
    }
  }

  function findMountTarget() {
    const panels = getAccordionPanels();
    if (panels.length > 0) {
      return panels[0].parentElement || panels[0];
    }
    const firstBtn = document.querySelector('button[data-test-id^="axp-pdf-statements/"][data-test-id$="/download-button"]');
    return firstBtn?.closest('table') || null;
  }

  function mountIfNeeded() {
    if (!isOnStatementsPage()) {
      if (ui && ui.bar.isConnected && !activeTask) {
        ui.bar.remove();
      }
      return;
    }

    const target = findMountTarget();
    if (!target || !target.parentElement) return;

    if (!ui) buildToolbar();

    if (!ui.bar.isConnected) {
      target.before(ui.bar);
    }

    if (!activeTask) {
      decorateRows();
    }
    syncUI();
  }

  async function runTask(taskKey, executor) {
    if (activeTask === taskKey) {
      abortController?.abort();
      return;
    }
    if (activeTask !== null) return;

    activeTask = taskKey;
    abortController = new AbortController();
    const { signal } = abortController;
    ui.statusText.className = 'amex-dl-status';
    syncUI();

    try {
      await executor(signal);
    } finally {
      activeTask = null;
      abortController = null;
      decorateRows();
      syncUI();
    }
  }

  async function runBatchQueue(queue, signal) {
    const prefix = getCardPrefix();
    const alloc = createFilenameAllocator();
    let doneCount = 0;
    let failCount = 0;
    let consecutiveErrors = 0;
    let stoppedEarlyReason = '';

    for (let i = 0; i < queue.length; i++) {
      if (signal.aborted) break;
      const item = queue[i];
      const filename = item.tr.dataset.amexDlFilename || alloc(prefix, item.dateStr);
      item.tr.dataset.amexDlFailed = '0';
      setRowStatus(item, 'loading', '下载中…');
      ui.statusText.textContent = `${i + 1}/${queue.length} · ${item.dateStr}`;

      try {
        await downloadStatementItem(item, filename, signal);
        doneCount++;
        consecutiveErrors = 0;
        if (item.checkbox) item.checkbox.checked = false;
        setRowStatus(item, 'ok', '已保存', filename);
      } catch (err) {
        if (err.name === 'AbortError') {
          setRowStatus(item, '', '');
          break;
        }
        failCount++;
        consecutiveErrors++;
        item.tr.dataset.amexDlFailed = '1';
        const reason = err?.message || '下载失败';
        setRowStatus(item, 'err', `失败：${reason}`, reason);
        if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          stoppedEarlyReason = `连续失败 ${consecutiveErrors} 次（${reason}），已暂停`;
          break;
        }
      }

      if (i < queue.length - 1 && !signal.aborted) {
        try {
          await sleep(DOWNLOAD_DELAY_MS, signal);
        } catch (err) {
          if (err.name === 'AbortError') break;
        }
      }
    }

    if (stoppedEarlyReason) {
      ui.statusText.className = 'amex-dl-status is-error';
      ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount}）`;
    } else if (signal.aborted) {
      ui.statusText.className = 'amex-dl-status';
      ui.statusText.textContent = `已停止（已保存 ${doneCount}/${queue.length}）`;
    } else if (failCount > 0) {
      ui.statusText.className = 'amex-dl-status is-error';
      ui.statusText.textContent = `完成 ${doneCount}/${queue.length}，失败 ${failCount}`;
    } else {
      ui.statusText.className = 'amex-dl-status is-done';
      ui.statusText.textContent = `全部完成 ${doneCount}/${queue.length}`;
    }
  }

  function handleDownloadSelected() {
    const queue = readStatementItems().filter((it) => it.visible && it.checkbox?.checked);
    if (activeTask === null && queue.length === 0) return;
    runTask('selected', (signal) => runBatchQueue(queue, signal));
  }

  function handleDownloadAll() {
    runTask('all', async (signal) => {
      ui.statusText.textContent = '展开全部结单分组…';
      await expandCollapsedPanels(signal);
      decorateRows();
      const queue = readStatementItems();
      if (queue.length === 0) {
        ui.statusText.className = 'amex-dl-status is-error';
        ui.statusText.textContent = '未找到可下载的月结单';
        return;
      }
      await runBatchQueue(queue, signal);
    });
  }

  function handleDownloadLatest() {
    const allItems = readStatementItems();
    if (activeTask === null && allItems.length === 0) return;

    runTask('latest', async (signal) => {
      const latest = readStatementItems()[0];
      if (!latest) return;

      const filename = latest.tr.dataset.amexDlFilename
        || createFilenameAllocator()(getCardPrefix(), latest.dateStr);
      latest.tr.dataset.amexDlFailed = '0';
      setRowStatus(latest, 'loading', '下载中…');
      ui.statusText.textContent = `下载最新 ${latest.dateStr}…`;

      try {
        await downloadStatementItem(latest, filename, signal);
        setRowStatus(latest, 'ok', '已保存', filename);
        ui.statusText.className = 'amex-dl-status is-done';
        ui.statusText.textContent = `已保存最新 ${latest.dateStr}`;
      } catch (err) {
        if (err.name === 'AbortError') {
          setRowStatus(latest, '', '');
          ui.statusText.textContent = '已停止';
        } else {
          const reason = err?.message || '下载失败';
          latest.tr.dataset.amexDlFailed = '1';
          setRowStatus(latest, 'err', `失败：${reason}`, reason);
          ui.statusText.className = 'amex-dl-status is-error';
          ui.statusText.textContent = `下载最新失败：${reason}`;
        }
      }
    });
  }

  // ---------------------------------------------------------------------------
  // SPA lifecycle bootstrap (supports React Router pushState / popstate)
  // ---------------------------------------------------------------------------
  installRuntimeHooks();

  let mountTimer = null;
  function scheduleMount() {
    clearTimeout(mountTimer);
    mountTimer = setTimeout(mountIfNeeded, 150);
  }

  const origPushState = history.pushState;
  history.pushState = function () {
    const res = origPushState.apply(this, arguments);
    scheduleMount();
    return res;
  };
  const origReplaceState = history.replaceState;
  history.replaceState = function () {
    const res = origReplaceState.apply(this, arguments);
    scheduleMount();
    return res;
  };

  const observer = new MutationObserver(scheduleMount);
  observer.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['aria-expanded'],
  });
  window.addEventListener('popstate', scheduleMount);
  scheduleMount();
})();

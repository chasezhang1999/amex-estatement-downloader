// ==UserScript==
// @name         美国运通电子结单批量下载
// @namespace    chase.amex-estatement-downloader
// @version      0.3.0
// @description  在美国运通（American Express）「PDF 月结单」页面批量串行下载 PDF 结单，支持自动展开过往月结单全量下载、一键下载最新结单、登录后直达 PDF 结单页，以及关联个人账单站自动标重与下载后自动推送入库。
// @license      MIT
// @match        https://global.americanexpress.com/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      *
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
  const FLOAT_ID = 'amex-dl-float';
  const STORAGE_AUTO_JUMP = 'amex_dl_auto_jump';
  const SESSION_AUTO_JUMPED = 'amex_dl_auto_jumped';
  const GM_CARDS_SITE_URL = 'cardsSiteUrl';
  const GM_CARDS_AUTO_PUSH = 'cardsAutoPush';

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

  function extractLast4Digits(text) {
    const matches = String(text || '').match(/\d{4,}/g);
    if (!matches || matches.length === 0) return '';
    return matches[matches.length - 1].slice(-4);
  }

  function normalizeCardsSiteUrl(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const u = new URL(withProto);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      return u.origin;
    } catch (_) {
      return '';
    }
  }

  function buildUploadedIndex(statementsObj) {
    const exactKeys = new Set();
    const ymKeys = new Set();
    const digitsSet = new Set();
    let count = 0;
    for (const st of Object.values(statementsObj || {})) {
      if (!st || st.x) continue;
      const digits = extractLast4Digits(st.digits);
      const dm = String(st.statementDate || '').match(/(20\d{2}-\d{2})(?:-(\d{2}))?/);
      if (!digits || !dm) continue;
      const ym = dm[1];
      digitsSet.add(digits);
      ymKeys.add(`${digits}|${ym}`);
      if (dm[2]) exactKeys.add(`${digits}|${ym}-${dm[2]}`);
      count++;
    }
    return { exactKeys, ymKeys, digitsSet, count };
  }

  function isUploadedInIndex(index, cardLabel, dateStr) {
    if (!index || index.count === 0) return false;
    const digits = extractLast4Digits(cardLabel);
    if (!digits) return false;
    const m = String(dateStr || '').match(/(20\d{2}-\d{2})(?:-(\d{2}))?/);
    if (!m) return false;
    const ym = m[1];
    if (m[2] && index.exactKeys.has(`${digits}|${ym}-${m[2]}`)) return true;
    return index.ymKeys.has(`${digits}|${ym}`);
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
      extractLast4Digits,
      normalizeCardsSiteUrl,
      buildUploadedIndex,
      isUploadedInIndex,
    };
    return;
  }

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  function gmGet(key, fallback = '') {
    try {
      return typeof GM_getValue === 'function' ? GM_getValue(key, fallback) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(key, value);
    } catch (_) {}
  }

  function isAutoPushEnabled() {
    return gmGet(GM_CARDS_AUTO_PUSH, true) !== false;
  }

  function setAutoPushEnabled(enabled) {
    gmSet(GM_CARDS_AUTO_PUSH, Boolean(enabled));
  }

  async function toBase64(data) {
    const buf = data instanceof ArrayBuffer
      ? data
      : (typeof data?.arrayBuffer === 'function' ? await data.arrayBuffer() : data);
    const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const chunk = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function pushPdfToCardsSite(data, filename) {
    return new Promise((resolve) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl || !isAutoPushEnabled() || typeof GM_xmlhttpRequest !== 'function') {
        resolve({ skipped: true });
        return;
      }
      Promise.resolve(toBase64(data)).then((pdfBase64) => {
        GM_xmlhttpRequest({
          method: 'POST',
          url: `${siteUrl}/api/statement/import`,
          headers: { 'Content-Type': 'application/json' },
          data: JSON.stringify({ filename, pdfBase64, source: 'userscript' }),
          anonymous: false,
          timeout: 30000,
          onload(res) {
            if (res.status === 401 || res.status === 403) {
              resolve({ ok: false, authRequired: true, message: '账单站未登录' });
              return;
            }
            let parsed = null;
            try { parsed = JSON.parse(res.responseText); } catch (_) {}
            if (res.status < 200 || res.status >= 300 || !parsed?.ok) {
              resolve({ ok: false, message: parsed?.error || `HTTP ${res.status}` });
              return;
            }
            resolve({
              ok: true,
              imported: Number(parsed.imported || 0),
              updated: Number(parsed.updated || 0),
              alreadyExists: !parsed.unsupported && Number(parsed.imported || 0) === 0 && Number(parsed.updated || 0) === 0 && Number(parsed.skipped || 0) > 0,
              unsupported: Boolean(parsed.unsupported),
              resolvedPending: Number(parsed.resolvedPending || 0),
            });
          },
          onerror() { resolve({ ok: false, message: '连接失败' }); },
          ontimeout() { resolve({ ok: false, message: '超时' }); },
        });
      }).catch((e) => resolve({ ok: false, message: e?.message || '编码失败' }));
    });
  }

  function formatPushRowStatus(pushRes, filename) {
    if (!pushRes || pushRes.skipped) return { state: 'ok', text: '已保存', title: filename };
    if (pushRes.ok) {
      if (pushRes.imported > 0) return { state: 'ok', text: '已推送入库', title: `${filename}（已自动入库账单站）` };
      if (pushRes.updated > 0) return { state: 'ok', text: '已推送更新', title: `${filename}（已更新账单站记录）` };
      if (pushRes.alreadyExists) return { state: 'uploaded', text: '已保存·站内已有', title: `${filename}（账单站中已存在）` };
      if (pushRes.unsupported) return { state: 'ok', text: '已保存(非信用卡)', title: `${filename}（非信用卡结单，仅本地保存）` };
      return { state: 'ok', text: '已保存', title: filename };
    }
    if (pushRes.authRequired) return { state: 'ok', text: '已保存(未登录)', title: `${filename}（账单站未登录，点按钮登录后重试）` };
    return { state: 'ok', text: '已保存(推送失败)', title: `${filename}（推送失败：${pushRes.message || '未知错误'}）` };
  }

  function appendPushSummary(baseText, stats) {
    if (!stats) return baseText;
    const parts = [];
    if (stats.imported > 0) parts.push(`推送入库 ${stats.imported}`);
    if (stats.updated > 0) parts.push(`更新 ${stats.updated}`);
    if (stats.authRequired) parts.push('账单站未登录未推送');
    else if (stats.failed > 0) parts.push(`推送失败 ${stats.failed}`);
    return parts.length > 0 ? `${baseText} · ${parts.join('，')}` : baseText;
  }

  function fetchCardsUploadedIndex(siteUrl) {
    return new Promise((resolve) => {
      if (!siteUrl || typeof GM_xmlhttpRequest !== 'function') {
        resolve({ ok: false, reason: 'unconfigured' });
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET',
        url: `${siteUrl}/api/state`,
        anonymous: false,
        timeout: 10000,
        onload(res) {
          if (res.status === 401 || res.status === 403) {
            resolve({ ok: false, authRequired: true });
            return;
          }
          if (res.status < 200 || res.status >= 300) {
            resolve({ ok: false, reason: `HTTP ${res.status}` });
            return;
          }
          try {
            const parsed = JSON.parse(res.responseText);
            resolve({ ok: true, index: buildUploadedIndex(parsed?.data?.statements || {}) });
          } catch (_) {
            resolve({ ok: false, reason: '解析失败' });
          }
        },
        onerror() { resolve({ ok: false, reason: '连接失败' }); },
        ontimeout() { resolve({ ok: false, reason: '超时' }); },
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Runtime hook: capture dynamically clicked statement <a href> ONLY while
  // our batch downloader is actively downloading a row.
  // ---------------------------------------------------------------------------
  const runtime = {
    origAnchorClick: pageWin.HTMLAnchorElement.prototype.click,
    origWindowOpen: pageWin.open.bind(pageWin),
    activeCapture: null,
  };

  function installRuntimeHooks() {
    if (pageWin.__amexDlHooksInstalled) return;
    pageWin.__amexDlHooksInstalled = true;

    pageWin.HTMLAnchorElement.prototype.click = function () {
      if (runtime.activeCapture && isStatementDownloadUrl(this.href)) {
        runtime.activeCapture.resolve({ url: this.href, anchor: this });
        return;
      }
      return runtime.origAnchorClick.apply(this, arguments);
    };

    pageWin.open = function (url) {
      if (runtime.activeCapture && isStatementDownloadUrl(url)) {
        runtime.activeCapture.resolve({ url: String(url), anchor: null });
        return { closed: true, focus() {}, close() {} };
      }
      return runtime.origWindowOpen.apply(pageWin, arguments);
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
      res = await pageWin.fetch(url, {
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
    const pushRes = await recordPushResult(await pushPdfToCardsSite(buffer, filename));
    return { fallback: false, pushRes };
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
      .amex-dl-tag.is-uploaded { color: #0f766e; }
      .amex-dl-tag.is-err { color: #b42318; }
      #${BAR_ID} .amex-dl-link.is-warn {
        border-color: #d97706;
        color: #b45309;
      }
      #${BAR_ID} .amex-dl-opt {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        color: #555;
        cursor: pointer;
        user-select: none;
        white-space: nowrap;
      }
      #${BAR_ID} .amex-dl-opt input {
        margin: 0;
        cursor: pointer;
        accent-color: #006fcf;
      }
      #${FLOAT_ID} {
        position: fixed;
        right: 20px;
        bottom: 20px;
        z-index: 9999;
        display: flex;
        align-items: center;
        padding: 4px 6px;
        background: #fff;
        border: 1px solid #d9dfe5;
        border-radius: 999px;
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.14);
        font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
      }
      #${FLOAT_ID} button {
        appearance: none;
        border: 1px solid #006fcf;
        background: #006fcf;
        color: #fff;
        font-size: 12px;
        font-weight: 500;
        padding: 4px 10px;
        border-radius: 999px;
        cursor: pointer;
        white-space: nowrap;
      }
      #${FLOAT_ID} button:hover {
        background: #0059a8;
        border-color: #0059a8;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ---------------------------------------------------------------------------
  // Post-login auto-navigation to PDF Statements page
  // ---------------------------------------------------------------------------
  let autoJumpInFlight = false;
  let floatShortcutEl = null;

  function isAutoJumpEnabled() {
    try {
      return localStorage.getItem(STORAGE_AUTO_JUMP) !== '0';
    } catch (_) {
      return true;
    }
  }

  function setAutoJumpEnabled(val) {
    try {
      localStorage.setItem(STORAGE_AUTO_JUMP, val ? '1' : '0');
    } catch (_) {}
    if (ui?.autoJumpCb) ui.autoJumpCb.checked = val;
  }

  function isOnLoginPage() {
    if (/\/(login|logon)\b/i.test(location.pathname)) return true;
    return Boolean(document.querySelector('#eliloPassword, #eliloUserID, input[type="password"]'));
  }

  function isLoggedInShellVisible() {
    if (isOnLoginPage()) return false;
    const switcher = [...document.querySelectorAll('button[class*="accountSwitcher__togglerButton"]')].find(
      (el) => el.offsetParent !== null
    );
    if (switcher) return true;
    const stmtLink = document.querySelector('a[href*="/activity/statements"]');
    if (stmtLink) return true;
    return Boolean(
      document.querySelector('a[href*="logout" i], button[data-testid*="logout" i], a[data-testid*="logout" i]')
    );
  }

  async function goToStatementsPage() {
    if (isOnStatementsPage()) return true;
    const links = [...document.querySelectorAll('a[href*="/activity/statements"]')];
    const visibleLink = links.find((a) => a.offsetParent !== null);
    if (visibleLink) {
      visibleLink.click();
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (isOnStatementsPage()) return true;
      }
    }
    const withKey = links.find((a) => /account_key=/i.test(a.href)) || links[0];
    if (withKey?.href) {
      pageWin.location.assign(withKey.href);
      return true;
    }
    const sp = new URLSearchParams(location.search);
    const ak = sp.get('account_key');
    const target = ak
      ? `/activity/statements?account_key=${encodeURIComponent(ak)}`
      : '/activity/statements';
    pageWin.location.assign(target);
    return true;
  }

  function syncQuickShortcut() {
    if (isOnLoginPage()) {
      try {
        sessionStorage.removeItem(SESSION_AUTO_JUMPED);
      } catch (_) {}
      if (floatShortcutEl?.isConnected) floatShortcutEl.remove();
      return;
    }

    if (isOnStatementsPage() || !isLoggedInShellVisible()) {
      if (floatShortcutEl?.isConnected) floatShortcutEl.remove();
      return;
    }

    injectStyles();
    if (!floatShortcutEl) {
      floatShortcutEl = document.createElement('div');
      floatShortcutEl.id = FLOAT_ID;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = '直达 PDF 结单';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = '跳转中…';
        try {
          await goToStatementsPage();
        } finally {
          btn.disabled = false;
          btn.textContent = '直达 PDF 结单';
        }
      });
      floatShortcutEl.append(btn);
    }
    if (!floatShortcutEl.isConnected && document.body) {
      document.body.appendChild(floatShortcutEl);
    }

    if (isAutoJumpEnabled() && !autoJumpInFlight) {
      let alreadyJumped = false;
      try {
        alreadyJumped = sessionStorage.getItem(SESSION_AUTO_JUMPED) === '1';
      } catch (_) {}
      if (!alreadyJumped) {
        autoJumpInFlight = true;
        try {
          sessionStorage.setItem(SESSION_AUTO_JUMPED, '1');
        } catch (_) {}
        goToStatementsPage().finally(() => {
          autoJumpInFlight = false;
        });
      }
    }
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
  let uploadedIndex = null;
  let cardsSyncState = 'idle'; // 'idle' | 'syncing' | 'ok' | 'auth' | 'error'
  let cardsInitialSyncDone = false;
  let currentPushStats = null;

  async function recordPushResult(pushRes) {
    if (!pushRes || pushRes.skipped) return pushRes;
    if (currentPushStats) {
      if (pushRes.ok) {
        currentPushStats.imported += pushRes.imported || 0;
        currentPushStats.updated += pushRes.updated || 0;
      } else if (pushRes.authRequired) {
        currentPushStats.authRequired = true;
      } else {
        currentPushStats.failed += 1;
      }
    }
    if (pushRes.authRequired) {
      cardsSyncState = 'auth';
      updateCardsButton();
    }
    return pushRes;
  }

  function updateCardsButton() {
    if (!ui?.btnCards) return;
    const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
    if (ui.autoPushLabel) {
      ui.autoPushLabel.style.display = siteUrl ? '' : 'none';
      if (ui.autoPushCb) ui.autoPushCb.checked = isAutoPushEnabled();
    }
    ui.btnCards.classList.remove('is-warn');
    if (!siteUrl) {
      ui.btnCards.textContent = '关联账单站';
      ui.btnCards.title = '配置个人账单站地址，自动标出已入库结单并只勾选未上传项';
      return;
    }
    if (cardsSyncState === 'syncing') {
      ui.btnCards.textContent = '同步中…';
      ui.btnCards.title = `正在读取 ${siteUrl}`;
    } else if (cardsSyncState === 'auth') {
      ui.btnCards.textContent = '账单站未登录';
      ui.btnCards.classList.add('is-warn');
      ui.btnCards.title = `点击重试同步；如仍未登录将打开 ${siteUrl}（按住 Option/Alt 点击修改地址）`;
    } else if (cardsSyncState === 'error') {
      ui.btnCards.textContent = '账单站重试';
      ui.btnCards.classList.add('is-warn');
      ui.btnCards.title = `读取 ${siteUrl} 失败，点击重试（按住 Option/Alt 点击修改地址）`;
    } else {
      const matched = readStatementItems().filter((it) => it.tr.dataset.amexDlUploaded === '1').length;
      ui.btnCards.textContent = matched > 0 ? `已入库 ${matched} ↻` : '账单站 ↻';
      ui.btnCards.title = `已关联 ${siteUrl}（点击刷新；按住 Option/Alt 点击修改地址）`;
    }
  }

  async function syncCardsSite({ manual = false, openOnAuth = false } = {}) {
    const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
    if (!siteUrl) {
      uploadedIndex = null;
      cardsSyncState = 'idle';
      updateCardsButton();
      return { ok: false, reason: 'unconfigured' };
    }
    cardsSyncState = 'syncing';
    updateCardsButton();
    const res = await fetchCardsUploadedIndex(siteUrl);
    if (res.ok) {
      uploadedIndex = res.index;
      cardsSyncState = 'ok';
      for (const it of readStatementItems()) {
        delete it.tr.dataset.amexDlUploadApplied;
      }
      decorateRows();
      syncUI();
      if (manual && ui && !activeTask) {
        const digits = extractLast4Digits(getCardPrefix());
        const matched = readStatementItems().filter((it) => it.tr.dataset.amexDlUploaded === '1').length;
        ui.statusText.className = 'amex-dl-status is-done';
        if (matched > 0) {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：本页命中 ${matched} 份已入库`;
        } else if (digits && res.index.digitsSet.has(digits)) {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：本页暂无已入库结单`;
        } else {
          ui.statusText.textContent = `已同步（站内 ${res.index.count} 份）：当前卡片不在账单站中`;
        }
      }
      return res;
    }
    if (res.authRequired) {
      uploadedIndex = null;
      cardsSyncState = 'auth';
      updateCardsButton();
      if (openOnAuth) {
        pageWin.open(`${siteUrl}/`, '_blank');
      }
      if (manual && ui && !activeTask) {
        ui.statusText.className = 'amex-dl-status is-error';
        ui.statusText.textContent = openOnAuth
          ? '账单站未登录，已打开登录页，登录后回来再点一次'
          : '账单站未登录，点按钮打开登录页';
      }
      return res;
    }
    uploadedIndex = null;
    cardsSyncState = 'error';
    updateCardsButton();
    if (manual && ui && !activeTask) {
      ui.statusText.className = 'amex-dl-status is-error';
      ui.statusText.textContent = `账单站同步失败：${res.reason || '未知错误'}`;
    }
    return res;
  }

  function promptConfigureCardsSite() {
    const current = gmGet(GM_CARDS_SITE_URL, '');
    const input = pageWin.prompt('输入你的账单站地址（如 https://cards.example.com），留空清除关联：', current);
    if (input === null) return;
    const normalized = normalizeCardsSiteUrl(input);
    if (input.trim() && !normalized) {
      if (ui) {
        ui.statusText.className = 'amex-dl-status is-error';
        ui.statusText.textContent = '网址格式无效';
      }
      return;
    }
    gmSet(GM_CARDS_SITE_URL, normalized);
    if (!normalized) {
      uploadedIndex = null;
      cardsSyncState = 'idle';
      for (const it of readStatementItems()) {
        if (it.tr.dataset.amexDlUploaded === '1') {
          it.tr.dataset.amexDlUploaded = '0';
          delete it.tr.dataset.amexDlUploadApplied;
          if (it.checkbox) it.checkbox.checked = true;
          if (it.statusEl?.classList.contains('is-uploaded')) setRowStatus(it, '', '');
        }
      }
      updateCardsButton();
      syncUI();
      return;
    }
    syncCardsSite({ manual: true });
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('设置账单站地址', promptConfigureCardsSite);
  }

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

    const sep2 = document.createElement('span');
    sep2.className = 'amex-dl-sep';

    const btnCards = document.createElement('button');
    btnCards.type = 'button';
    btnCards.className = 'amex-dl-link';

    const autoPushLabel = document.createElement('label');
    autoPushLabel.className = 'amex-dl-opt';
    autoPushLabel.title = '下载 PDF 的同时自动推送解析入库到关联的个人账单站（复用浏览器登录态）';
    const autoPushCb = document.createElement('input');
    autoPushCb.type = 'checkbox';
    autoPushCb.checked = isAutoPushEnabled();
    autoPushCb.addEventListener('change', () => setAutoPushEnabled(autoPushCb.checked));
    autoPushLabel.append(autoPushCb, document.createTextNode('自动推送'));

    const autoJumpLabel = document.createElement('label');
    autoJumpLabel.className = 'amex-dl-opt';
    autoJumpLabel.title = '每次登录美国运通后自动跳至 PDF 月结单页（单次会话仅自动跳一次）';
    const autoJumpCb = document.createElement('input');
    autoJumpCb.type = 'checkbox';
    autoJumpCb.checked = isAutoJumpEnabled();
    autoJumpCb.addEventListener('change', () => setAutoJumpEnabled(autoJumpCb.checked));
    autoJumpLabel.append(autoJumpCb, document.createTextNode('登录后直达'));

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
      sep2,
      btnCards,
      autoPushLabel,
      autoJumpLabel,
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
      btnCards,
      autoPushLabel,
      autoPushCb,
      autoJumpCb,
      statusText,
      actionButtons,
    };

    btnCards.addEventListener('click', (e) => {
      const siteUrl = normalizeCardsSiteUrl(gmGet(GM_CARDS_SITE_URL, ''));
      if (!siteUrl || e.altKey) {
        promptConfigureCardsSite();
        return;
      }
      if (cardsSyncState === 'auth') {
        syncCardsSite({ manual: true, openOnAuth: true });
        return;
      }
      syncCardsSite({ manual: true });
    });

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
      const itemKey = `${prefix}|${it.dateStr}`;
      const isReusedNode = Boolean(it.tr.dataset.amexDlItemKey && it.tr.dataset.amexDlItemKey !== itemKey);
      it.tr.dataset.amexDlItemKey = itemKey;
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
        if (isReusedNode) it.checkbox.checked = true;
      }

      if (!it.statusEl) {
        const tag = document.createElement('span');
        tag.className = 'amex-dl-tag';
        it.dateTd.append(tag);
      } else if (isReusedNode) {
        setRowStatus(it, '', '');
      }

      if (isReusedNode) {
        delete it.tr.dataset.amexDlUploadApplied;
        it.tr.dataset.amexDlUploaded = '0';
        it.tr.dataset.amexDlFailed = '0';
      }

      if (uploadedIndex) {
        const uploaded = isUploadedInIndex(uploadedIndex, prefix, it.dateStr);
        const wasUploaded = it.tr.dataset.amexDlUploaded === '1';
        it.tr.dataset.amexDlUploaded = uploaded ? '1' : '0';
        if (uploaded && it.tr.dataset.amexDlUploadApplied !== itemKey) {
          it.tr.dataset.amexDlUploadApplied = itemKey;
          const cb = it.dateTd.querySelector(':scope > .amex-dl-cb');
          if (cb) cb.checked = false;
          const tag = it.dateTd.querySelector(':scope > .amex-dl-tag');
          if (tag && (!tag.textContent || tag.classList.contains('is-uploaded'))) {
            setRowStatus(it, 'uploaded', '已入库', '账单站中已存在');
          }
        } else if (!uploaded && wasUploaded) {
          delete it.tr.dataset.amexDlUploadApplied;
          const tag = it.dateTd.querySelector(':scope > .amex-dl-tag');
          if (tag?.classList.contains('is-uploaded')) {
            setRowStatus(it, '', '');
            const cb = it.dateTd.querySelector(':scope > .amex-dl-cb');
            if (cb) cb.checked = true;
          }
        }
      }
    }
    updateCardsButton();
  }

  function syncUI() {
    if (!ui) return;
    const running = activeTask !== null;
    const allItems = readStatementItems();
    const visibleItems = allItems.filter((it) => it.visible);
    const selectedVisible = visibleItems.filter((it) => it.checkbox?.checked);
    const failedItems = allItems.filter((it) => it.tr.dataset.amexDlFailed === '1');
    const pendingAllCount = uploadedIndex
      ? allItems.filter((it) => it.tr.dataset.amexDlUploaded !== '1').length
      : allItems.length;
    const hasCollapsed = getAccordionPanels().some((b) => b.getAttribute('aria-expanded') === 'false');
    const latestLabel = allItems.length > 0 ? `下载最新 (${allItems[0].dateStr})` : '下载最新';

    ui.btnSelected.textContent = activeTask === 'selected' ? '停止' : `批量下载 (${selectedVisible.length})`;
    ui.btnAllStatements.textContent = activeTask === 'all'
      ? '停止'
      : (hasCollapsed ? `展开并下载全部 (${pendingAllCount})` : `下载全部 (${pendingAllCount})`);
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
    if (ui.btnCards) ui.btnCards.disabled = running;
    if (ui.autoPushCb) ui.autoPushCb.disabled = running;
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
    syncQuickShortcut();

    if (!isOnStatementsPage()) {
      if (ui && ui.bar.isConnected && !activeTask) {
        ui.bar.remove();
      }
      return;
    }

    const target = findMountTarget();
    if (!target || !target.parentElement) return;

    if (!ui) {
      buildToolbar();
      updateCardsButton();
    }

    if (!cardsInitialSyncDone) {
      cardsInitialSyncDone = true;
      syncCardsSite();
    }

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
    currentPushStats = { imported: 0, updated: 0, failed: 0, authRequired: false };
    ui.statusText.className = 'amex-dl-status';
    syncUI();

    try {
      await executor(signal);
    } finally {
      const pushStats = currentPushStats;
      currentPushStats = null;
      if (ui?.statusText?.textContent && pushStats) {
        ui.statusText.textContent = appendPushSummary(ui.statusText.textContent, pushStats);
      }
      activeTask = null;
      abortController = null;
      decorateRows();
      syncUI();
      if (pushStats && (pushStats.imported > 0 || pushStats.updated > 0)) {
        void syncCardsSite();
      }
    }
  }

  async function runBatchQueue(queue, signal, { skipUploaded = 0 } = {}) {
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
        const dlRes = await downloadStatementItem(item, filename, signal);
        doneCount++;
        consecutiveErrors = 0;
        if (item.checkbox) item.checkbox.checked = false;
        const stInfo = formatPushRowStatus(dlRes?.pushRes, filename);
        setRowStatus(item, stInfo.state, stInfo.text, stInfo.title);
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

    const skipTag = skipUploaded > 0 ? `，已入库跳过 ${skipUploaded}` : '';
    if (stoppedEarlyReason) {
      ui.statusText.className = 'amex-dl-status is-error';
      ui.statusText.textContent = `${stoppedEarlyReason}（已保存 ${doneCount}${skipTag}）`;
    } else if (signal.aborted) {
      ui.statusText.className = 'amex-dl-status';
      ui.statusText.textContent = `已停止（已保存 ${doneCount}/${queue.length}${skipTag}）`;
    } else if (failCount > 0) {
      ui.statusText.className = 'amex-dl-status is-error';
      ui.statusText.textContent = `完成 ${doneCount}/${queue.length}，失败 ${failCount}${skipTag}`;
    } else if (doneCount === 0 && skipUploaded > 0) {
      ui.statusText.className = 'amex-dl-status is-done';
      ui.statusText.textContent = `无需下载（共 ${skipUploaded} 份均已入库）`;
    } else {
      ui.statusText.className = 'amex-dl-status is-done';
      ui.statusText.textContent = `全部完成 ${doneCount}/${queue.length}${skipTag}`;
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
      const allItems = readStatementItems();
      if (allItems.length === 0) {
        ui.statusText.className = 'amex-dl-status is-error';
        ui.statusText.textContent = '未找到可下载的月结单';
        return;
      }
      const prefix = getCardPrefix();
      let skipUploaded = 0;
      const queue = [];
      for (const it of allItems) {
        if (uploadedIndex && isUploadedInIndex(uploadedIndex, prefix, it.dateStr)) {
          skipUploaded++;
          if (it.checkbox) it.checkbox.checked = false;
          setRowStatus(it, 'uploaded', '已入库', '账单站中已存在');
          continue;
        }
        queue.push(it);
      }
      if (queue.length === 0) {
        ui.statusText.className = 'amex-dl-status is-done';
        ui.statusText.textContent = `无需下载（共 ${skipUploaded} 份均已入库）`;
        return;
      }
      await runBatchQueue(queue, signal, { skipUploaded });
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
        const dlRes = await downloadStatementItem(latest, filename, signal);
        const stInfo = formatPushRowStatus(dlRes?.pushRes, filename);
        setRowStatus(latest, stInfo.state, stInfo.text, stInfo.title);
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

  const origPushState = pageWin.history.pushState;
  pageWin.history.pushState = function () {
    const res = origPushState.apply(this, arguments);
    scheduleMount();
    return res;
  };
  const origReplaceState = pageWin.history.replaceState;
  pageWin.history.replaceState = function () {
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
  pageWin.addEventListener('popstate', scheduleMount);
  scheduleMount();
})();

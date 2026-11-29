const assert = require('node:assert/strict');
const test = require('node:test');
const {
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
} = require('./amex-estatement-downloader.user.js');

test('extractDateFromTestId parses ISO date from Amex data-test-id', () => {
  assert.equal(
    extractDateFromTestId('axp-pdf-statements/common/Table/recent-statements/2026-11-02/download-button'),
    '2026-11-02'
  );
  assert.equal(
    extractDateFromTestId('axp-pdf-statements/common/Table/past-statements/2025-12-02/date'),
    '2025-12-02'
  );
  assert.equal(extractDateFromTestId('other-test-id'), '');
});

test('parseDateLabel handles Chinese and English Amex dates', () => {
  assert.equal(parseDateLabel('2026年11月02日'), '2026-11-02');
  assert.equal(parseDateLabel('2026年9月2日'), '2026-09-02');
  assert.equal(parseDateLabel('Nov 2, 2026'), '2026-11-02');
  assert.equal(parseDateLabel('02 Nov 2026'), '2026-11-02');
  assert.equal(parseDateLabel('2026-11-02'), '2026-11-02');
});

test('formatCardPrefix extracts clean card prefix from switcher text and alt', () => {
  assert.equal(formatCardPrefix('', '-12345'), 'Amex_12345');
  assert.equal(formatCardPrefix('Explorer Credit Card', '-12345'), 'Explorer Credit Card_12345');
  assert.equal(formatCardPrefix('Card Art', '-12345'), 'Amex_12345');
  assert.equal(formatCardPrefix('', ''), 'Amex_Statement');
});

test('createFilenameAllocator builds unique PDF filenames', () => {
  const next = createFilenameAllocator();
  assert.equal(next('Amex_12345', '2026-11-02'), 'Amex_12345_2026-11-02.pdf');
  assert.equal(next('Amex_12345', '2026-11-02'), 'Amex_12345_2026-11-02_2.pdf');
  assert.equal(next('Amex_12345', '2026-10-02'), 'Amex_12345_2026-10-02.pdf');
});

test('isStatementDownloadUrl recognizes Amex statement download URLs', () => {
  assert.equal(
    isStatementDownloadUrl('https://global.americanexpress.com/servicing/v1/documents/statements/abc?account_key=xyz&client_id=OneAmex'),
    true
  );
  assert.equal(isStatementDownloadUrl('https://global.americanexpress.com/dashboard'), false);
});

test('isPdfBuffer verifies %PDF- header within leading window', () => {
  const pdfBuf = Uint8Array.from(Buffer.from('%PDF-1.6\n...')).buffer;
  const htmlBuf = Uint8Array.from(Buffer.from('<html><body>Login</body></html>')).buffer;
  assert.equal(isPdfBuffer(pdfBuf), true);
  assert.equal(isPdfBuffer(htmlBuf), false);
});

test('cleanText and sanitizeFilenamePart sanitize strings', () => {
  assert.equal(cleanText(' 2026\u00a0年 '), '2026 年');
  assert.equal(sanitizeFilenamePart('Amex/Card:1*2?'), 'Amex-Card-1-2');
});

test('extractLast4Digits and normalizeCardsSiteUrl handle Amex 5-digit suffixes and origins', () => {
  assert.equal(extractLast4Digits('Amex_12345'), '2345');
  assert.equal(extractLast4Digits('Explorer Credit Card_92345'), '2345');
  assert.equal(extractLast4Digits('Amex_Statement'), '');
  assert.equal(normalizeCardsSiteUrl('cards.example.com/statements'), 'https://cards.example.com');
  assert.equal(normalizeCardsSiteUrl('javascript:void(0)'), '');
  assert.equal(normalizeCardsSiteUrl(''), '');
});

test('buildUploadedIndex and isUploadedInIndex match Amex last-4 digits and ignore tombstones', () => {
  const index = buildUploadedIndex({
    a1: { digits: '2345', statementDate: '2026-11-02' },
    a2: { digits: '92345', statementDate: '2026-10-02' },
    a3: { digits: '2345', statementDate: '2026-09-02', x: 1 },
  });
  assert.equal(index.count, 2);
  assert.equal(index.digitsSet.has('2345'), true);
  assert.equal(isUploadedInIndex(index, 'Amex_12345', '2026-11-02'), true);
  assert.equal(isUploadedInIndex(index, 'Amex_12345', '2026-10-15'), true);
  assert.equal(isUploadedInIndex(index, 'Amex_12345', '2026-09-02'), false);
  assert.equal(isUploadedInIndex(index, 'Amex_67890', '2026-11-02'), false);
});

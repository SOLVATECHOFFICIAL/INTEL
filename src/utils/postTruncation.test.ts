import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPostTextPreview,
  getPostTruncationLimits,
} from './postTruncation';

test('short posts under character and line thresholds are not truncated', () => {
  const shortText = 'Quick reminder: Faculty clearance closes by 3pm today.';
  const result = buildPostTextPreview(shortText, 'standard');

  assert.equal(result.isTruncated, false);
  assert.equal(result.previewText, shortText);
  assert.equal(result.fullText, shortText);
});

test('long standard post is truncated at word boundary with ellipsis', () => {
  const longText =
    'Attention all final-year students across the Faculty of Science and Education: ' +
    'please ensure your departmental clearance forms, library receipts, and final project ' +
    'supervision signatures are submitted before Friday afternoon so processing is not delayed.';
  const { maxChars } = getPostTruncationLimits('standard');
  const result = buildPostTextPreview(longText, 'standard');

  assert.equal(result.isTruncated, true);
  assert.ok(result.previewText.endsWith('…'));
  assert.ok(result.previewText.length <= maxChars + 2);
  assert.equal(result.fullText, longText);
});

test('posts exceeding line limit are truncated even when character count is small', () => {
  const multiline = 'Line one\nLine two\nLine three\nLine four\nLine five';
  const result = buildPostTextPreview(multiline, 'standard');

  assert.equal(result.isTruncated, true);
  assert.equal(result.previewText.split('\n').length <= 4, true);
  assert.ok(result.previewText.endsWith('…'));
  assert.equal(result.fullText, multiline);
});

test('styled, card, and compact presets enforce progressively tighter limits', () => {
  const sample =
    'Fresh hostel room space near main campus gate with steady water, clean tiled floor, ' +
    'prepaid meter, and direct access to shuttles every morning for serious students only.';

  const styled = buildPostTextPreview(sample, 'styled');
  const card = buildPostTextPreview(sample, 'card');
  const compact = buildPostTextPreview(sample, 'compact');

  assert.equal(styled.isTruncated, true);
  assert.equal(card.isTruncated, true);
  assert.equal(compact.isTruncated, true);
  assert.ok(compact.previewText.length < styled.previewText.length + 10);
  assert.ok(compact.previewText.length <= 107);
});

test('URLs crossing the truncation boundary are not sliced in half', () => {
  const textWithUrl =
    'Read the full senate calendar announcement and registration portal guide at ' +
    'https://lasued.edu.ng/announcements/2026-second-semester-registration-schedule-and-deadlines ' +
    'before portal closes tonight at midnight.';

  const result = buildPostTextPreview(textWithUrl, 'compact');
  assert.equal(result.isTruncated, true);
  assert.ok(!result.previewText.includes('https://lasued.edu.ng/announcements/2026-second'));
});

test('empty and whitespace-only captions return empty untruncated state', () => {
  const result = buildPostTextPreview('   \n\r\n  ', 'standard');
  assert.equal(result.isTruncated, false);
  assert.equal(result.previewText, '');
  assert.equal(result.fullText, '');
});

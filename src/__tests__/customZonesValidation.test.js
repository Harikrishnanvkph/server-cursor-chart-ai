import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAndSanitizeChartData, sanitizeCustomZones } from '../utils/validators.js';

function makeBaseChartResponse(extra = {}) {
  return {
    chartType: 'bar',
    title: 'Top 5 Tech Companies by Market Cap',
    subtitle: 'November 2026',
    data: {
      labels: ['Apple', 'NVIDIA', 'Alphabet', 'Microsoft', 'Amazon'],
      datasets: [
        {
          label: 'Market Cap (USD Billions)',
          data: [5140, 3680, 3620, 3600, 2790],
        },
      ],
    },
    ...extra,
  };
}

test('sanitizeCustomZones preserves exact slot keys and unwraps object text payloads', () => {
  const slots = [
    { key: 'slot_11111111', prompt: 'Give me some description about rank(1) in minimum 50 words', sourceZoneId: 'z-desc' },
    { key: 'slot_22222222', prompt: 'Give overall about chart data', sourceZoneId: 'z-overall' },
  ];

  const sanitized = sanitizeCustomZones(
    {
      slot_11111111: { text: 'Apple leads global tech valuations at $5.14T across hardware and services.' },
      SLOT_22222222: 'The top five tech giants command $18.83T combined market cap.',
    },
    slots
  );

  assert.equal(sanitized.slot_11111111, 'Apple leads global tech valuations at $5.14T across hardware and services.');
  assert.equal(sanitized.slot_22222222, 'The top five tech giants command $18.83T combined market cap.');
});

test('sanitizeCustomZones remaps prompt-text keys (with spaces) and sourceZoneId keys to canonical slot keys', () => {
  const slots = [
    { key: 'slot_aaaa1111', prompt: 'Give me some description about rank(1) in minimum 50 words', sourceZoneId: 'zone-body-1' },
    { key: 'slot_bbbb2222', prompt: 'Give overall about chart data', sourceZoneId: 'zone-body-2' },
  ];

  const sanitized = sanitizeCustomZones(
    {
      '  Give me some description about rank(1)   in minimum 50 words ': 'Apple tops the market cap chart.',
      'zone-body-2': 'Overall concentration among top five firms remains strong.',
    },
    slots
  );

  assert.equal(sanitized.slot_aaaa1111, 'Apple tops the market cap chart.');
  assert.equal(sanitized.slot_bbbb2222, 'Overall concentration among top five firms remains strong.');
});

test('sanitizeCustomZones supports array payloads and blocks prototype pollution keys', () => {
  const slots = [
    { key: 'slot_cccc3333', prompt: 'Summarize #1 leader', sourceZoneId: 'z-1' },
  ];

  const payload = JSON.parse('{"__proto__":{"polluted":true},"constructor":"bad"}');
  const sanitized = sanitizeCustomZones(
    [
      payload,
      [{ key: 'slot_cccc3333', content: 'Apple ranks #1 at $5.14T.' }],
    ],
    slots
  );

  assert.equal(sanitized.slot_cccc3333, 'Apple ranks #1 at $5.14T.');
  assert.equal(Object.prototype.hasOwnProperty.call(sanitized, 'constructor'), false);
  assert.equal(({}).polluted, undefined);
});

test('validateAndSanitizeChartData reconciles formatContent.custom_zones and contentBank.customZones', () => {
  const formatStructure = {
    customAiSlots: [
      { key: 'slot_9999aaaa', prompt: 'Give overall about chart data', sourceZoneId: 'zone-summary' },
    ],
  };

  const res = validateAndSanitizeChartData(
    makeBaseChartResponse({
      formatContent: {
        titles: { punchy: 'Tech Titans', standard: 'Top 5 Tech Companies', detailed: 'Market Cap Leaders' },
        custom_zones: {
          'Give overall about chart data': 'Apple leads NVIDIA, Alphabet, Microsoft, and Amazon.',
        },
      },
    }),
    true,
    formatStructure
  );

  assert.equal(
    res.formatContent.customZones.slot_9999aaaa,
    'Apple leads NVIDIA, Alphabet, Microsoft, and Amazon.'
  );
});

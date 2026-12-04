import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeSvgContent,
  sanitizeFormatSkeleton,
  validateCreateFormatBody,
  validateUpdateFormatBody,
  validateBulkCreateFormatsBody,
} from '../utils/formatValidation.js';

test('sanitizeSvgContent strips scripts, foreignObject, inline event handlers, and javascript hrefs', () => {
  const dirty =
    '<svg viewBox="0 0 24 24"><scr<script>ipt>evil()</script><script>alert(1)</script><foreignObject><div>hi</div></foreignObject><path d="M0 0" onload="alert(2)"/><a href="&#106;avascript:alert(3)"><circle r="5"/></a><use href="https://evil.example/a.svg#x"/></svg>';
  const clean = sanitizeSvgContent(dirty);

  assert.equal(clean.includes('<script'), false);
  assert.equal(clean.includes('<foreignObject'), false);
  assert.equal(clean.includes('onload='), false);
  assert.equal(clean.toLowerCase().includes('javascript:'), false);
  assert.equal(clean.includes('https://evil.example'), false);
  assert.ok(clean.includes('<path d="M0 0"'));
});

test('sanitizeFormatSkeleton sanitizes SVGs in zones and decorations while keeping other style fields intact', () => {
  const skeleton = {
    zones: [
      {
        id: 'd1',
        type: 'decoration',
        subtype: 'svg-icon',
        style: {
          svgColor: '#fff',
          svgContent: '<svg><path d="M1 1"/><script>alert(1)</script></svg>',
        },
      },
    ],
    decorations: [
      {
        id: 's1',
        type: 'deco-svg',
        svgContent: '<svg><rect width="10" height="10" onmouseover="alert(2)"/></svg>',
        originalSvg: '<svg><foreignObject>bad</foreignObject><rect width="10" height="10"/></svg>',
      },
    ],
  };

  const sanitized = sanitizeFormatSkeleton(skeleton);
  assert.equal(sanitized.zones[0].style.svgColor, '#fff');
  assert.equal(sanitized.zones[0].style.svgContent.includes('<script'), false);
  assert.equal(sanitized.decorations[0].svgContent.includes('onmouseover='), false);
  assert.equal(sanitized.decorations[0].originalSvg.includes('<foreignObject'), false);
});

test('format validation schemas enforce required fields/bounds while preserving custom style keys', () => {
  const validRes = validateCreateFormatBody({
    name: 'My Dark Card',
    dimensions: { width: 1080, height: 1080, aspect: '1:1' },
    skeleton: {
      zones: [{ id: 't1', type: 'text', style: { customExperimentalFlag: true } }],
      decorations: [],
    },
  });
  assert.equal(validRes.ok, true);
  assert.equal(validRes.data.skeleton.zones[0].style.customExperimentalFlag, true);

  const badDims = validateCreateFormatBody({
    name: 'Too Small',
    dimensions: { width: 50, height: 1080 },
    skeleton: { zones: [] },
  });
  assert.equal(badDims.ok, false);

  const emptyName = validateUpdateFormatBody({ name: '   ' });
  assert.equal(emptyName.ok, false);

  const invalidCategory = validateCreateFormatBody({
    name: 'Invalid Category Card',
    category: 'unknown-category',
    dimensions: { width: 1080, height: 1080 },
    skeleton: { zones: [] },
  });
  assert.equal(invalidCategory.ok, false);

  const validCategory = validateUpdateFormatBody({ category: 'presentation' });
  assert.equal(validCategory.ok, true);

  const tooManyBulk = validateBulkCreateFormatsBody({
    formats: Array.from({ length: 101 }, (_, i) => ({
      name: `F${i}`,
      dimensions: { width: 800, height: 600 },
      skeleton: {},
    })),
  });
  assert.equal(tooManyBulk.ok, false);
});

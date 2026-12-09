import { z } from 'zod';

/**
 * Strip executable vectors (<script>, <foreignObject>, inline events, dangerous hrefs)
 * from raw SVG markup. Shared by image uploads and format blueprint persistence.
 * @param {string} svgText
 * @returns {string}
 */
export function sanitizeSvgContent(svgText) {
  if (typeof svgText !== 'string') return '';

  const dangerousTagPatterns = [
    /<\s*script[\s\S]*?>[\s\S]*?<\s*\/\s*script\s*>/gi,
    /<\s*script\b[^>]*\/?\s*>/gi,
    /<\s*foreignObject[\s\S]*?>[\s\S]*?<\s*\/\s*foreignObject\s*>/gi,
    /<\s*foreignObject\b[^>]*\/?\s*>/gi,
    /<\s*(iframe|object|embed|animate|animateTransform|animateMotion|set|audio|video|handler|meta|base)\b[\s\S]*?>[\s\S]*?<\s*\/\s*\1\s*>/gi,
    /<\s*(iframe|object|embed|animate|animateTransform|animateMotion|set|audio|video|handler|meta|base)\b[^>]*\/?\s*>/gi,
  ];

  let prev;
  // Strip null bytes up front so split tag/scheme obfuscation cannot bypass regex checks
  let current = svgText.replace(/\0/g, '');
  // Loop until stable to prevent nested bypasses like <scr<script>ipt>
  do {
    prev = current;
    for (const pattern of dangerousTagPatterns) {
      current = current.replace(pattern, '');
    }
    // Strip inline event handlers (e.g., onload=..., onmouseover=..., <svg/onload=...>)
    current = current.replace(/(^|[\s/])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, (_, sep) => (sep === '/' ? ' ' : sep));
    // Strip CSS @import, expression(), behavior:, and javascript: inside <style> blocks
    current = current.replace(
      /(<\s*style\b[^>]*>)([\s\S]*?)(<\s*\/\s*style\s*>)/gi,
      (_, openTag, cssBody, closeTag) => {
        const cleanedCss = cssBody
          .replace(/@import[^;]*(?:;|$)/gi, '')
          .replace(/expression\s*\([^)]*\)/gi, '')
          .replace(/behavior\s*:[^;]*(?:;|$)/gi, '')
          .replace(/url\s*\(\s*['"]?\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^)]*\)/gi, 'none');
        return `${openTag}${cleanedCss}${closeTag}`;
      }
    );
    // Neutralize external <use href="https://..."> or <use xlink:href="...">
    current = current.replace(
      /(<\s*use\b[^>]*?)\b(?:xlink:)?href\s*=\s*(?:"\s*(?:https?:)?\/\/[^"]*"|'\s*(?:https?:)?\/\/[^']*')/gi,
      '$1'
    );
    // Decode basic numeric/named entities inside href/xlink:href/src/formaction attributes and strip executable URIs
    current = current.replace(
      /(\s*)\b(?:(?:xlink:)?href|src|formaction)\s*=\s*("([^"]*)"|'([^']*)')/gi,
      (fullMatch, leadingWs, quoted, dq, sq) => {
        const rawVal = dq !== undefined ? dq : (sq !== undefined ? sq : '');
        const decoded = rawVal
          .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
            const cp = parseInt(hex, 16);
            return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
          })
          .replace(/&#(\d+);?/g, (_, dec) => {
            const cp = parseInt(dec, 10);
            return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
          })
          .replace(/&colon;/gi, ':')
          .replace(/[\x00-\x20]/g, '');
        if (/^(?:javascript|vbscript|data\s*:\s*(?:text\/html|image\/svg\+xml))/i.test(decoded)) {
          return leadingWs ? ' ' : '';
        }
        return fullMatch;
      }
    );
  } while (current !== prev);

  return current;
}

/**
 * Sanitize embedded SVG strings inside format blueprint zones and decorations.
 * Preserves all non-SVG fields and unknown style properties.
 * @param {any} skeleton
 * @returns {any}
 */
export function sanitizeFormatSkeleton(skeleton) {
  if (!skeleton || typeof skeleton !== 'object') return skeleton;
  const next = { ...skeleton };

  if (Array.isArray(next.zones)) {
    next.zones = next.zones.map((zone) => {
      if (!zone || typeof zone !== 'object') return zone;
      if (zone.style && typeof zone.style === 'object' && typeof zone.style.svgContent === 'string') {
        return {
          ...zone,
          style: {
            ...zone.style,
            svgContent: sanitizeSvgContent(zone.style.svgContent),
          },
        };
      }
      return zone;
    });
  }

  if (Array.isArray(next.decorations)) {
    next.decorations = next.decorations.map((deco) => {
      if (!deco || typeof deco !== 'object') return deco;
      const hasSvg = typeof deco.svgContent === 'string';
      const hasOrigSvg = typeof deco.originalSvg === 'string';
      if (!hasSvg && !hasOrigSvg) return deco;
      return {
        ...deco,
        ...(hasSvg ? { svgContent: sanitizeSvgContent(deco.svgContent) } : {}),
        ...(hasOrigSvg ? { originalSvg: sanitizeSvgContent(deco.originalSvg) } : {}),
      };
    });
  }

  return next;
}

const dimensionsSchema = z
  .object({
    width: z.number().finite().min(200).max(4000),
    height: z.number().finite().min(200).max(4000),
  })
  .passthrough();

const skeletonSchema = z
  .object({
    zones: z.array(z.object({}).passthrough()).max(150).optional(),
    decorations: z.array(z.object({}).passthrough()).max(300).optional(),
  })
  .passthrough();

const ALLOWED_FORMAT_CATEGORIES = ['infographic', 'social', 'report', 'presentation', 'template'];

const createFormatSchema = z
  .object({
    name: z.string().trim().min(1, 'Format name is required').max(160),
    description: z.string().max(2000).nullish(),
    category: z.enum(ALLOWED_FORMAT_CATEGORIES).optional(),
    dimensions: dimensionsSchema,
    tags: z.array(z.string().max(64)).max(30).optional(),
    skeleton: skeletonSchema,
    thumbnailUrl: z.string().max(2048).nullish(),
    isOfficial: z.boolean().optional(),
    isPublic: z.boolean().optional(),
    sortOrder: z.number().finite().optional(),
  })
  .passthrough();

const updateFormatSchema = createFormatSchema.partial();

const bulkCreateFormatsSchema = z.object({
  formats: z.array(createFormatSchema).min(1).max(100),
});

function formatZodError(error) {
  const issue = error?.issues?.[0];
  if (!issue) return 'Invalid format payload';
  const path = issue.path?.length ? `${issue.path.join('.')}: ` : '';
  return `${path}${issue.message}`;
}

export function validateCreateFormatBody(body) {
  const parsed = createFormatSchema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, error: formatZodError(parsed.error) };
  }
  return { ok: true, data: parsed.data };
}

export function validateUpdateFormatBody(body) {
  const parsed = updateFormatSchema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, error: formatZodError(parsed.error) };
  }
  return { ok: true, data: parsed.data };
}

export function validateBulkCreateFormatsBody(body) {
  const parsed = bulkCreateFormatsSchema.safeParse(body);
  if (!parsed.success) {
    return { ok: false, error: formatZodError(parsed.error) };
  }
  return { ok: true, data: parsed.data };
}

/**
 * Recursively extracts Supabase `format-assets` storage file paths from any object or string.
 * @param {any} obj
 * @param {Set<string>} paths
 * @returns {Set<string>}
 */
export function extractStoragePaths(obj, paths = new Set()) {
  if (!obj) return paths;

  if (typeof obj === 'string') {
    const marker = '/storage/v1/object/public/format-assets/';
    let searchFrom = 0;
    while (searchFrom < obj.length) {
      const index = obj.indexOf(marker, searchFrom);
      if (index === -1) break;
      const start = index + marker.length;
      let end = obj.length;
      for (const ch of ['?', '#', '"', "'", ' ', ')', '\n', '\r', '\t']) {
        const pos = obj.indexOf(ch, start);
        if (pos !== -1 && pos < end) end = pos;
      }
      const path = obj.slice(start, end);
      if (path) {
        paths.add(path);
      }
      searchFrom = end;
    }
  } else if (Array.isArray(obj)) {
    for (const item of obj) {
      extractStoragePaths(item, paths);
    }
  } else if (typeof obj === 'object') {
    for (const key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        extractStoragePaths(obj[key], paths);
      }
    }
  }
  return paths;
}

/**
 * Filters candidate storage paths so assets still referenced by any remaining format
 * (such as a template copy created via "Save a Copy") are preserved on delete.
 */
export function filterUnreferencedStoragePaths(candidatePaths, remainingRecords) {
  if (!Array.isArray(candidatePaths) || candidatePaths.length === 0) return [];
  const stillReferenced = extractStoragePaths(remainingRecords || []);
  return candidatePaths.filter(
    (p) => typeof p === 'string' && p.length > 0 && !stillReferenced.has(p)
  );
}

import { z } from 'zod'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)

const EXTRA_BLOCKED_DOMAINS = [
  'example.com',
  'example.org',
  'example.net',
  'test.com',
  'localhost',
]

const BLOCKED_TLDS = ['.local', '.invalid', '.localhost', '.test', '.example']

// Lazy-load disposable-email-domains on first signup check to avoid cold-start overhead on signin/auth/me
let _disposableDomainSet = null
function getDisposableDomainSet() {
  if (!_disposableDomainSet) {
    const disposableDomainsList = require('disposable-email-domains')
    _disposableDomainSet = new Set([
      ...disposableDomainsList.map((d) => String(d).toLowerCase()),
      ...EXTRA_BLOCKED_DOMAINS,
    ])
  }
  return _disposableDomainSet
}

/**
 * Returns true if the email's domain (or parent domain) is a known disposable/temporary/test domain.
 */
export function isDisposableEmail(email) {
  const atIndex = String(email || '').lastIndexOf('@')
  if (atIndex === -1) return false
  const domain = email.slice(atIndex + 1).trim().toLowerCase()
  if (!domain) return false

  if (BLOCKED_TLDS.some((tld) => domain.endsWith(tld))) {
    return true
  }

  const domainSet = getDisposableDomainSet()
  // Check exact domain and parent domains (e.g. sub.mailinator.com -> mailinator.com)
  const parts = domain.split('.')
  for (let i = 0; i <= parts.length - 2; i++) {
    const candidate = parts.slice(i).join('.')
    if (domainSet.has(candidate)) {
      return true
    }
  }
  return false
}

export const emailSchema = z.string().trim().email('Invalid email format')

export const allowedEmailSchema = emailSchema.refine(
  (val) => !isDisposableEmail(val),
  'Disposable or temporary email addresses are not allowed. Please use a permanent email.'
)

export const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .regex(/^(?=.*[A-Za-z])(?=.*\d).+$/, 'Password must include a letter and a number')

export const signUpSchema = z.object({
  email: allowedEmailSchema,
  password: passwordSchema,
  fullName: z.string().trim().min(1, 'Full name is required').max(120),
})

export const signInSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required'),
})

export const sendOtpSchema = z.object({
  email: emailSchema,
  mode: z.enum(['signin', 'signup']).default('signin'),
  fullName: z.string().trim().min(1, 'Full name is required').max(120).optional(),
}).refine(
  (data) => data.mode !== 'signup' || !isDisposableEmail(data.email),
  {
    message: 'Disposable or temporary email addresses are not allowed. Please use a permanent email.',
    path: ['email'],
  }
)

export const verifyOtpSchema = z.object({
  email: emailSchema,
  token: z.string().trim().regex(/^\d{6}$/, 'Verification code must be 6 digits'),
})

/**
 * Coerce any value to a finite number
 * Handles numeric strings, strips currency symbols ('$', '€', '£', '%', ','), and handles scientific notation
 */
function coerceToFiniteNumber(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === 'string') {
    // Strip common currency symbols, commas, and percentage signs
    const cleaned = val.replace(/[$€£¥₹%,\s]/g, '').trim();
    const parsed = parseFloat(cleaned);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0; // Fallback to 0 if completely non-numeric to prevent Canvas rendering crash
}

/**
 * Sanitize a single per-point metadata entry so it stays lean, flat, and storage-safe.
 * Strips base64 data: URIs, blocks prototype-pollution keys, and caps string lengths.
 */
export function sanitizePointMetadataEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};

  const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
  const MAX_CUSTOM_KEYS = 16;
  const clean = {};
  let count = 0;

  for (const key of Object.keys(raw)) {
    if (count >= MAX_CUSTOM_KEYS) break;
    if (FORBIDDEN_KEYS.has(key)) continue;

    const val = raw[key];
    if (val === null || val === undefined || val === '') continue;

    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed || trimmed.startsWith('data:')) continue;
      if (key === 'countryCode') {
        const iso = trimmed.toLowerCase();
        if (/^[a-z]{2}$/.test(iso)) {
          clean.countryCode = iso;
          count++;
        }
        continue;
      }
      if (key === 'domain') {
        const cleanDomain = trimmed.toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
        if (cleanDomain && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(cleanDomain)) {
          clean.domain = cleanDomain.slice(0, 160);
          count++;
        }
        continue;
      }
      if (key === 'icon') {
        const isSemanticIcon = /^[a-z0-9][a-z0-9:-]{0,62}$/i.test(trimmed);
        if (isSemanticIcon || /^https?:\/\//i.test(trimmed)) {
          clean.icon = trimmed.slice(0, isSemanticIcon ? 64 : 512);
          count++;
        }
        continue;
      }
      const isUrlLike = key === 'url' || key === 'logo' || key === 'flag';
      if (isUrlLike && !/^https?:\/\//i.test(trimmed)) continue;
      clean[key] = trimmed.slice(0, isUrlLike ? 512 : 160);
      count++;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      clean[key] = val;
      count++;
    } else if (typeof val === 'boolean') {
      clean[key] = val;
      count++;
    }
  }

  return clean;
}

/**
 * Sanitize optional grounding metadata emitted by the LLM (timePeriod, sources, verifiedMetrics).
 */
export function sanitizeGrounding(rawGrounding) {
  if (!rawGrounding || typeof rawGrounding !== 'object') return null;

  const clean = {};
  if (typeof rawGrounding.timePeriod === 'string' && rawGrounding.timePeriod.trim()) {
    clean.timePeriod = rawGrounding.timePeriod.trim().slice(0, 120);
  }
  if (Array.isArray(rawGrounding.sources)) {
    const sources = rawGrounding.sources
      .map(s => String(s ?? '').trim())
      .filter(Boolean)
      .slice(0, 8)
      .map(s => s.slice(0, 240));
    if (sources.length > 0) {
      clean.sources = sources;
    }
  }
  if (Array.isArray(rawGrounding.verifiedMetrics)) {
    const metrics = rawGrounding.verifiedMetrics
      .filter(m => m && typeof m === 'object')
      .slice(0, 200)
      .map(m => {
        const entry = {};
        if (typeof m.entity === 'string' && m.entity.trim()) {
          entry.entity = m.entity.trim().slice(0, 160);
        }
        if (m.value !== undefined && m.value !== null) {
          const num = coerceToFiniteNumber(m.value);
          entry.value = num;
        }
        const metaFields = sanitizePointMetadataEntry({
          unit: m.unit,
          subtitle: m.subtitle,
          organization: m.organization,
          domain: m.domain,
          countryCode: m.countryCode,
          wikiTitle: m.wikiTitle,
          url: m.url,
          logo: m.logo,
          flag: m.flag,
        });
        return { ...entry, ...metaFields };
      })
      .filter(m => Object.keys(m).length > 0);
    if (metrics.length > 0) {
      clean.verifiedMetrics = metrics;
    }
  }

  return Object.keys(clean).length > 0 ? clean : null;
}

/**
 * Validate and sanitize chart data returned by an AI service
 * Ensures array lengths match, numbers are finite, and types are safe
 * @param {Object} chartResponse - The raw parsed JSON from AI
 * @returns {Object} - The sanitized chart response
 */
export function validateAndSanitizeChartData(chartResponse, isFormatRequest = false, formatStructure = null) {
  if (!chartResponse || typeof chartResponse !== 'object') {
    throw new Error('AI response is not a valid object');
  }

  // Ensure chartType exists
  if (!chartResponse.chartType || typeof chartResponse.chartType !== 'string') {
    chartResponse.chartType = 'bar';
  }

  // Resolve target data container (support both chartData and data)
  const dataContainer = chartResponse.chartData || chartResponse.data;
  if (!dataContainer || typeof dataContainer !== 'object') {
    throw new Error('AI response missing chart data container');
  }

  const isScatter = chartResponse.chartType === 'scatter';
  const isBubble = chartResponse.chartType === 'bubble';
  const isCoordinate = isScatter || isBubble;

  // 1. Ensure labels is an array of strings
  let labels = Array.isArray(dataContainer.labels) ? dataContainer.labels : [];
  labels = labels.map(l => String(l ?? ''));
  if (!isCoordinate && labels.length === 0) {
    labels = ['Item 1'];
  }
  dataContainer.labels = labels;

  // 2. Ensure datasets is a non-empty array
  if (!Array.isArray(dataContainer.datasets) || dataContainer.datasets.length === 0) {
    dataContainer.datasets = [{
      label: chartResponse.title || 'Dataset 1',
      data: isCoordinate ? [{ x: 10, y: 20 }] : Array(labels.length).fill(0)
    }];
  }

  // Sanitize optional grounding metadata and attach it onto dataContainer so it persists with chartData
  const sanitizedGrounding = sanitizeGrounding(chartResponse.grounding || dataContainer.grounding);
  if (sanitizedGrounding) {
    chartResponse.grounding = sanitizedGrounding;
    dataContainer.grounding = sanitizedGrounding;
  }

  // Build lookup of grounding.verifiedMetrics by normalized entity name for zero-cost pointMetadata enrichment
  const groundingByEntity = new Map();
  if (sanitizedGrounding?.verifiedMetrics) {
    for (const metric of sanitizedGrounding.verifiedMetrics) {
      if (metric.entity) {
        const key = metric.entity.toLowerCase();
        if (!groundingByEntity.has(key)) {
          groundingByEntity.set(key, metric);
        }
      }
    }
  }

  // 3. Sanitize each dataset
  dataContainer.datasets.forEach((ds, dsIndex) => {
    if (!ds || typeof ds !== 'object') {
      dataContainer.datasets[dsIndex] = {
        label: `Series ${dsIndex + 1}`,
        data: isCoordinate ? [{ x: 10, y: 20 }] : Array(labels.length).fill(0)
      };
      return;
    }

    if (!ds.label) {
      ds.label = `Series ${dsIndex + 1}`;
    }

    let rawData = Array.isArray(ds.data) ? ds.data : [];

    if (isCoordinate) {
      // Coordinate chart data: preserve { x, y } (and { x, y, r } for bubble)
      let coordinateData = rawData.map((point, ptIdx) => {
        if (point && typeof point === 'object') {
          const x = coerceToFiniteNumber(point.x);
          const y = coerceToFiniteNumber(point.y);
          if (isBubble) {
            const r = Math.max(1, coerceToFiniteNumber(point.r !== undefined ? point.r : 8));
            return { x, y, r };
          }
          return { x, y };
        }
        // Fallback if AI returned numbers instead of point objects: synthesize coordinates
        const yVal = coerceToFiniteNumber(point);
        const xVal = ptIdx + 1;
        return isBubble ? { x: xVal, y: yVal, r: 8 } : { x: xVal, y: yVal };
      });

      if (coordinateData.length === 0) {
        coordinateData = isBubble ? [{ x: 10, y: 20, r: 8 }] : [{ x: 10, y: 20 }];
      }

      ds.data = coordinateData;

      // Coordinate charts don't require labels.length alignment; align colors to coordinate count
      const coordCount = coordinateData.length;
      if (Array.isArray(ds.backgroundColor) && ds.backgroundColor.length > 0) {
        const fallbackColor = ds.backgroundColor[0] || 'rgba(54, 162, 235, 0.7)';
        while (ds.backgroundColor.length < coordCount) {
          ds.backgroundColor.push(fallbackColor);
        }
        if (ds.backgroundColor.length > coordCount) {
          ds.backgroundColor = ds.backgroundColor.slice(0, coordCount);
        }
      }

      if (Array.isArray(ds.borderColor) && ds.borderColor.length > 0) {
        const fallbackBorder = ds.borderColor[0] || 'rgba(54, 162, 235, 1)';
        while (ds.borderColor.length < coordCount) {
          ds.borderColor.push(fallbackBorder);
        }
        if (ds.borderColor.length > coordCount) {
          ds.borderColor = ds.borderColor.slice(0, coordCount);
        }
      }
    } else {
      // Categorical chart data: coerce to numbers and align with labels
      let numericData = rawData.map(v => coerceToFiniteNumber(v));

      // Pad or trim data array to match labels length
      if (numericData.length < labels.length) {
        while (numericData.length < labels.length) {
          numericData.push(0);
        }
      } else if (numericData.length > labels.length) {
        numericData = numericData.slice(0, labels.length);
      }
      ds.data = numericData;

      // Pad or trim colors if present
      if (Array.isArray(ds.backgroundColor) && ds.backgroundColor.length > 0) {
        const fallbackColor = ds.backgroundColor[0] || 'rgba(54, 162, 235, 0.7)';
        while (ds.backgroundColor.length < labels.length) {
          ds.backgroundColor.push(fallbackColor);
        }
        if (ds.backgroundColor.length > labels.length) {
          ds.backgroundColor = ds.backgroundColor.slice(0, labels.length);
        }
      }

      if (Array.isArray(ds.borderColor) && ds.borderColor.length > 0) {
        const fallbackBorder = ds.borderColor[0] || 'rgba(54, 162, 235, 1)';
        while (ds.borderColor.length < labels.length) {
          ds.borderColor.push(fallbackBorder);
        }
        if (ds.borderColor.length > labels.length) {
          ds.borderColor = ds.borderColor.slice(0, labels.length);
        }
      }
    }

    // 4. Project & sanitize lightweight per-point metadata (merging grounding, pointImageSearchQueries, and ds.pointMetadata)
    const pointCount = Array.isArray(ds.data) ? ds.data.length : 0;
    if (pointCount > 0) {
      const dsLabels = Array.isArray(ds.sliceLabels) && ds.sliceLabels.length > 0 ? ds.sliceLabels : labels;
      const builtMetadata = new Array(pointCount);
      let hasAnyMeta = false;

      for (let ptIdx = 0; ptIdx < pointCount; ptIdx++) {
        const labelStr = String(dsLabels[ptIdx] ?? '').trim().toLowerCase();
        const groundMatch =
          (labelStr && groundingByEntity.get(labelStr)) ||
          (sanitizedGrounding?.verifiedMetrics?.length === pointCount ? sanitizedGrounding.verifiedMetrics[ptIdx] : null);
        const queryMeta = Array.isArray(ds.pointImageSearchQueries) ? ds.pointImageSearchQueries[ptIdx] : null;
        const explicitMeta = Array.isArray(ds.pointMetadata) ? ds.pointMetadata[ptIdx] : null;

        const merged = sanitizePointMetadataEntry({
          ...(groundMatch
            ? {
                unit: groundMatch.unit,
                subtitle: groundMatch.subtitle,
                organization: groundMatch.organization,
                domain: groundMatch.domain,
                countryCode: groundMatch.countryCode,
                wikiTitle: groundMatch.wikiTitle,
                url: groundMatch.url,
                logo: groundMatch.logo,
                flag: groundMatch.flag,
              }
            : {}),
          ...(queryMeta && typeof queryMeta === 'object'
            ? {
                domain: queryMeta.domain,
                countryCode: queryMeta.countryCode,
                wikiTitle: queryMeta.wikiTitle,
              }
            : {}),
          ...(explicitMeta && typeof explicitMeta === 'object' ? explicitMeta : {}),
        });

        builtMetadata[ptIdx] = merged;
        if (Object.keys(merged).length > 0) {
          hasAnyMeta = true;
        }
      }

      if (hasAnyMeta) {
        ds.pointMetadata = builtMetadata;
      } else if (Array.isArray(ds.pointMetadata)) {
        delete ds.pointMetadata;
      }
    }
  });

  // Ensure both data and chartData point to the sanitized container for full compatibility
  chartResponse.data = dataContainer;
  chartResponse.chartData = dataContainer;

  // Sanitize and ensure formatContent resource bundle ONLY when format requested or formatContent returned
  if (isFormatRequest || chartResponse.formatContent || (chartResponse.contentBank && Object.keys(chartResponse.contentBank).length > 0)) {
    chartResponse.formatContent = sanitizeFormatContent(chartResponse.formatContent, chartResponse, dataContainer, formatStructure);
  } else {
    delete chartResponse.formatContent;
    delete chartResponse.contentBank;
  }

  return chartResponse;
}

/**
 * Sanitize and reconcile customZones output map against requested customAiSlots.
 * Supports object maps and arrays, unwraps { text | content | value } wrappers,
 * and remaps prompt-text or sourceZoneId keys back to canonical slot_... keys.
 */
export function sanitizeCustomZones(rawSources, customAiSlots = []) {
  const keyLookup = new Map();
  const norm = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();
  for (const slot of Array.isArray(customAiSlots) ? customAiSlots : []) {
    if (!slot?.key?.trim()) continue;
    const k = slot.key.trim();
    keyLookup.set(k.toLowerCase(), k);
    if (slot.sourceZoneId?.trim()) keyLookup.set(slot.sourceZoneId.trim().toLowerCase(), k);
    if (slot.prompt?.trim()) keyLookup.set(norm(slot.prompt), k);
  }

  const clean = {};
  let count = 0;
  const add = (rawKey, rawVal) => {
    if (count >= 40 || typeof rawKey !== 'string' || rawVal === null || rawVal === undefined) return;
    const rawTrim = rawKey.trim();
    const mapped = keyLookup.get(norm(rawKey)) || (/^[a-zA-Z0-9_-]{1,64}$/.test(rawTrim) ? rawTrim : null);
    if (!mapped || mapped === '__proto__' || mapped === 'constructor' || mapped === 'prototype') return;
    const unwrapped = typeof rawVal === 'object' && !Array.isArray(rawVal)
      ? (rawVal.text ?? rawVal.content ?? rawVal.value ?? JSON.stringify(rawVal))
      : rawVal;
    const strVal = String(unwrapped).trim().slice(0, 4000);
    if (!strVal) return;
    if (!Object.prototype.hasOwnProperty.call(clean, mapped)) count++;
    clean[mapped] = strVal;
  };

  for (const src of Array.isArray(rawSources) ? rawSources : [rawSources]) {
    if (!src || typeof src !== 'object') continue;
    if (Array.isArray(src)) {
      for (const item of src) if (item && typeof item === 'object') add(item.key ?? item.slotKey ?? item.id ?? item.prompt, item.text ?? item.value ?? item.content);
    } else {
      for (const [k, v] of Object.entries(src)) add(k, v);
    }
  }
  return count > 0 ? clean : null;
}

/**
 * Sanitize and normalize formatContent resource bundle
 * Guarantees a valid, crash-proof tiered bundle for frontend layout engines
 */
function sanitizeFormatContent(rawBundle, chartResponse, dataContainer, formatStructure = null) {
  const fallbackTitle = chartResponse.title || 'Data Insights';
  const fallbackSubtitle = chartResponse.subtitle || 'Analysis Overview';
  const bundle = (rawBundle && typeof rawBundle === 'object') ? { ...rawBundle } : {};

  // 1. Titles
  const rawTitles = bundle.titles && typeof bundle.titles === 'object' ? bundle.titles : {};
  bundle.titles = {
    punchy: String(rawTitles.punchy || fallbackTitle).substring(0, 45),
    standard: String(rawTitles.standard || bundle.title || fallbackTitle).substring(0, 80),
    detailed: String(rawTitles.detailed || rawTitles.standard || fallbackTitle).substring(0, 130)
  };

  // 2. Subtitles
  const rawSubs = bundle.subtitles && typeof bundle.subtitles === 'object' ? bundle.subtitles : {};
  bundle.subtitles = {
    short: String(rawSubs.short || bundle.subtitle || fallbackSubtitle).substring(0, 70),
    detailed: String(rawSubs.detailed || rawSubs.short || fallbackSubtitle).substring(0, 150)
  };

  // 3. Narratives
  const rawNarratives = bundle.narratives && typeof bundle.narratives === 'object' ? bundle.narratives : {};
  const bulletPoints = Array.isArray(rawNarratives.bulletPoints) && rawNarratives.bulletPoints.length > 0
    ? rawNarratives.bulletPoints.map(b => String(b))
    : [`Key metric reported: ${dataContainer.labels[0] || 'Primary'}`, `Secondary comparison across categories`];

  bundle.narratives = {
    summary: String(rawNarratives.summary || bundle.body || `Overview of ${fallbackTitle} showing key variations across categories.`),
    editorial: String(rawNarratives.editorial || bundle.body || rawNarratives.summary || `The distribution demonstrates significant trends across ${dataContainer.labels.length} categories, highlighting core drivers and comparative metrics.`),
    bulletPoints: bulletPoints
  };

  // 4. Stats
  const sanitizeSemanticIcon = (rawIcon) => {
    if (typeof rawIcon !== 'string') return undefined;
    const trimmed = rawIcon.trim();
    return /^[a-z0-9:-]{1,48}$/i.test(trimmed) ? trimmed : undefined;
  };

  let stats = Array.isArray(bundle.stats) ? bundle.stats : [];
  stats = stats
    .filter(s => s && typeof s === 'object')
    .map((s, idx) => {
      const icon = sanitizeSemanticIcon(s.icon);
      const subtext = typeof s.subtext === 'string' && s.subtext.trim()
        ? s.subtext.trim().slice(0, 80)
        : undefined;
      return {
        value: String(s.value ?? ''),
        label: String(s.label ?? `Metric ${idx + 1}`),
        trend: ['up', 'down', 'flat'].includes(s.trend) ? s.trend : 'flat',
        priority: typeof s.priority === 'number' ? s.priority : idx + 1,
        ...(icon ? { icon } : {}),
        ...(subtext ? { subtext } : {}),
      };
    });

  if (stats.length === 0) {
    const firstDs = dataContainer.datasets[0];
    const dataArr = firstDs?.data || [];
    let maxVal = -Infinity;
    let maxIdx = -1;
    for (let i = 0; i < dataArr.length; i++) {
      const entry = dataArr[i];
      const rawVal = entry && typeof entry === 'object' ? (entry.y ?? entry.x) : entry;
      if (rawVal === null || rawVal === undefined) continue;
      const num = coerceToFiniteNumber(rawVal);
      if (Number.isFinite(num) && num > maxVal) {
        maxVal = num;
        maxIdx = i;
      }
    }
    if (maxIdx !== -1) {
      stats.push({
        value: String(maxVal),
        label: dataContainer.labels[maxIdx] || 'Top Value',
        trend: 'up',
        priority: 1
      });
    }
  }
  bundle.stats = stats;

  // 5. Callouts
  const rawCallouts = bundle.callouts && typeof bundle.callouts === 'object' ? bundle.callouts : {};
  const calloutIcon = sanitizeSemanticIcon(rawCallouts.icon);
  bundle.callouts = {
    keyInsight: String(rawCallouts.keyInsight || bundle.callout || 'Notable variation observed across primary indicators.'),
    takeaway: String(rawCallouts.takeaway || 'Strategic focus recommended for high-performing segments.'),
    ...(calloutIcon ? { icon: calloutIcon } : {}),
  };

  // 6. Source, Footnote, Unit Metadata & Visual Keywords
  bundle.source = String(bundle.source || chartResponse.grounding?.sources?.[0] || 'Verified Data Report');
  bundle.footnote = typeof bundle.footnote === 'string'
    ? bundle.footnote.trim().slice(0, 220)
    : '';
  if (bundle.unitMeta && typeof bundle.unitMeta === 'object' && !Array.isArray(bundle.unitMeta)) {
    const rawUnit = bundle.unitMeta;
    bundle.unitMeta = {
      prefix: String(rawUnit.prefix ?? '').slice(0, 12),
      suffix: String(rawUnit.suffix ?? '').slice(0, 24),
      ...(typeof rawUnit.isAdditive === 'boolean' ? { isAdditive: rawUnit.isAdditive } : {}),
      collectiveNoun: String(rawUnit.collectiveNoun ?? '').slice(0, 60),
    };
  }
  bundle.visualKeywords = Array.isArray(bundle.visualKeywords)
    ? bundle.visualKeywords.map(k => String(k))
    : Array.isArray(bundle.keywords) ? bundle.keywords.map(k => String(k)) : [fallbackTitle];

  // 6b. Custom AI-bound slot outputs (formatContent.customZones)
  const cleanCustomZones = sanitizeCustomZones(
    [
      bundle.customZones,
      bundle.custom_zones,
      chartResponse.customZones,
      chartResponse.custom_zones,
      bundle.contentBank?.customZones,
    ],
    formatStructure?.customAiSlots
  );
  if (cleanCustomZones) {
    bundle.customZones = cleanCustomZones;
  }

  // 7. Backward compatibility fields
  bundle.title = bundle.titles.standard;
  bundle.subtitle = bundle.subtitles.short;
  bundle.body = bundle.narratives.editorial || bundle.narratives.summary;
  bundle.callout = bundle.callouts.keyInsight;

  // 8. Content Bank (8 Categorized Text Blocks, 3 Titles, 3 Subtitles, 3 Catchy Phrases, General Images, Sources)
  const rawBank = (chartResponse.contentBank && typeof chartResponse.contentBank === 'object')
    ? chartResponse.contentBank
    : (bundle.contentBank && typeof bundle.contentBank === 'object')
    ? bundle.contentBank
    : {};

  // 8a. 3 Titles — ensure distinctness
  const bankTitles = Array.isArray(rawBank.titles) && rawBank.titles.length >= 3
    ? rawBank.titles.slice(0, 3).map((t, idx) => ({
        id: `t${idx + 1}`,
        style: t.style || (idx === 0 ? 'punchy' : idx === 1 ? 'analytical' : 'provocative'),
        text: String(t.text || (idx === 0 ? bundle.titles.punchy : idx === 1 ? bundle.titles.standard : bundle.titles.detailed))
      }))
    : [
        { id: 't1', style: 'punchy', text: bundle.titles.punchy },
        { id: 't2', style: 'analytical', text: bundle.titles.standard },
        { id: 't3', style: 'provocative', text: `${bundle.titles.punchy}: Critical Analysis` }
      ];

  // 8b. 3 Subtitles — ensure distinctness
  const bankSubtitles = Array.isArray(rawBank.subtitles) && rawBank.subtitles.length >= 3
    ? rawBank.subtitles.slice(0, 3).map((s, idx) => ({
        id: `s${idx + 1}`,
        style: s.style || (idx === 0 ? 'short' : idx === 1 ? 'standard' : 'detailed'),
        text: String(s.text || (idx === 0 ? bundle.subtitles.short : idx === 1 ? fallbackSubtitle : bundle.subtitles.detailed))
      }))
    : [
        { id: 's1', style: 'short', text: bundle.subtitles.short },
        { id: 's2', style: 'standard', text: `${fallbackSubtitle} across primary segments` },
        { id: 's3', style: 'detailed', text: bundle.subtitles.detailed }
      ];

  // 8c. 3 Catchy Phrases — ensure distinctness
  const bankPhrases = Array.isArray(rawBank.catchyPhrases) && rawBank.catchyPhrases.length >= 3
    ? rawBank.catchyPhrases.slice(0, 3).map((cp, idx) => ({
        id: `cp${idx + 1}`,
        phrase: String(cp.phrase || cp.text || (idx === 0 ? bundle.callouts.keyInsight : idx === 1 ? bundle.callouts.takeaway : bundle.narratives.summary))
      }))
    : [
        { id: 'cp1', phrase: bundle.callouts.keyInsight },
        { id: 'cp2', phrase: bundle.callouts.takeaway },
        { id: 'cp3', phrase: `Leading the trend: ${dataContainer.labels[0] || 'Top segment'} surges ahead.` }
      ];

  // 8d. 8 Categorized Text Blocks (word count tiers: 500w, 300w, 200w, 2×100w, 2×50w, 1 bullet list)
  const topLabels = dataContainer.labels.slice(0, 3).join(', ') || 'key segments';
  const leadEntity = dataContainer.labels[0] || 'The leading segment';
  const DEFAULT_CATEGORIES = [
    { name: 'Deep Dive Analysis', length: 'extra-long', minWords: 500, fallback: `${fallbackTitle} represents a significant area of focus across global markets. ${leadEntity} leads the current standings, reflecting sustained competitive advantage through strategic investments, operational excellence, and market positioning. The landscape has evolved considerably over recent cycles, with established leaders consolidating their positions while emerging challengers introduce disruptive approaches. Key drivers include technological innovation, regulatory shifts, and evolving consumer preferences that collectively reshape competitive dynamics across ${topLabels} and beyond. Historical patterns demonstrate that market leadership in this domain correlates strongly with early adoption of transformative strategies and disciplined execution. Looking forward, the interplay between macroeconomic conditions, sector-specific tailwinds, and individual entity strategies will determine whether current leaders maintain their positions or face displacement from agile competitors. The data reveals nuanced patterns when examined at the segment level, with each category exhibiting distinct growth trajectories influenced by geographic expansion, demographic shifts, and capital allocation decisions. Industry analysts note that the gap between top performers and the rest of the field has widened over the past several periods, suggesting a winner-take-most dynamic that may intensify further. Cross-sector implications extend beyond direct competitors, affecting supply chains, talent markets, and adjacent industries that depend on the primary players for partnership, investment, and innovation spillovers. Stakeholders across the ecosystem must calibrate their strategies in response to these structural shifts, balancing short-term operational priorities against long-term positioning requirements. Risk factors include regulatory intervention, geopolitical disruption, and technological obsolescence, each of which could materially alter the competitive landscape within a single cycle.` },
    { name: 'Comprehensive Overview', length: 'long', minWords: 300, fallback: `The current distribution across ${topLabels} reflects broader structural trends in the market. ${leadEntity} maintains the strongest position with demonstrable advantages in scale, brand recognition, and strategic resource allocation. Secondary players continue to close the gap through targeted investments and operational improvements, though the margin between first and second place remains significant. The underlying drivers of this competitive order include sustained capital deployment, favorable market timing, and strategic positioning relative to emerging opportunities. Cross-comparisons reveal that while absolute figures vary substantially, the growth trajectories of mid-tier participants suggest potential for meaningful repositioning over the coming periods. Industry observers note that the most successful entities share common characteristics: disciplined financial management, proactive risk mitigation, and an ability to capitalize on inflection points that restructure competitive boundaries. The implications extend across sectors, with ripple effects observed in talent acquisition, supply chain dynamics, and investor sentiment.` },
    { name: 'Detailed Breakdown', length: 'medium-long', minWords: 200, fallback: `A closer examination of the data reveals important distinctions between the top-performing entities across ${topLabels}. While surface-level comparisons highlight absolute differences in scale, the underlying growth rates and strategic trajectories tell a more nuanced story. ${leadEntity} has consistently leveraged its position through a combination of organic expansion and strategic acquisitions, establishing barriers to entry that secondary competitors find increasingly difficult to overcome. The sector-specific dynamics suggest that future leadership positions will depend heavily on the ability to adapt to shifting regulatory frameworks, evolving consumer expectations, and the accelerating pace of technological change that reshapes operational models across the competitive landscape.` },
    { name: 'Key Comparison', length: 'medium', minWords: 100, fallback: `${leadEntity} commands the highest share, significantly outperforming secondary peers across ${topLabels}. The gap between the top two positions reveals structural advantages in market positioning, capital efficiency, and strategic execution that have compounded over multiple periods. Mid-tier participants demonstrate competitive strengths in specific niches but face scaling challenges that limit their ability to challenge overall leadership.` },
    { name: 'Strategic Insight', length: 'medium', minWords: 100, fallback: `Forward-looking analysis suggests that current market positions are likely to persist in the near term, with ${leadEntity} maintaining its advantage through continued investment and strategic discipline. However, emerging disruptors and shifting regulatory landscapes introduce meaningful uncertainty beyond the immediate horizon. Organizations positioned to capitalize on these transitions will require agile strategic frameworks and robust risk management capabilities.` },
    { name: 'Quick Summary', length: 'short', minWords: 50, fallback: `${leadEntity} leads the current rankings across ${topLabels}, reflecting sustained competitive advantages in scale and execution. The data highlights significant variation between top and mid-tier performers, with implications for strategic positioning.` },
    { name: 'Notable Highlight', length: 'short', minWords: 50, fallback: `A standout finding is the widening gap between ${leadEntity} and the nearest competitor — a spread that has grown consistently over recent periods, signaling deepening structural advantages rather than cyclical fluctuations.` },
    { name: 'Bullet Points', length: 'list', minWords: 0, fallback: 'Key takeaways and highlights:', isBullets: true }
  ];

  let rawBlocks = Array.isArray(rawBank.textBlocks) ? rawBank.textBlocks : [];
  const bankBlocks = DEFAULT_CATEGORIES.map((def, idx) => {
    const raw = rawBlocks[idx] || {};
    const textVal = String(raw.text || def.fallback);
    const block = {
      id: `b${idx + 1}`,
      category: raw.category || def.name,
      length: raw.length || def.length,
      text: textVal
    };
    if (def.isBullets || Array.isArray(raw.bullets)) {
      block.bullets = Array.isArray(raw.bullets) && raw.bullets.length > 0
        ? raw.bullets.map(b => String(b))
        : bundle.narratives.bulletPoints;
    }
    return block;
  });

  // 8e. Sources
  const bankSources = Array.isArray(rawBank.sources) && rawBank.sources.length > 0
    ? rawBank.sources.map(s => String(s))
    : [bundle.source];

  // 8f. General Image Queries & Images — entity-specific, not generic
  const bankImageQueries = Array.isArray(rawBank.generalImageQueries) && rawBank.generalImageQueries.length >= 3
    ? rawBank.generalImageQueries.slice(0, 3).map(q => String(q))
    : bundle.visualKeywords.length >= 3
    ? bundle.visualKeywords.slice(0, 3)
    : [`${dataContainer.labels[0] || fallbackTitle} official`, `${dataContainer.labels[1] || fallbackTitle} logo`, `${fallbackTitle} portrait photo`];

  const contentBank = {
    titles: bankTitles,
    subtitles: bankSubtitles,
    catchyPhrases: bankPhrases,
    textBlocks: bankBlocks,
    sources: bankSources,
    generalImageQueries: bankImageQueries,
    generalImages: Array.isArray(rawBank.generalImages) ? rawBank.generalImages : [],
    sliceImages: Array.isArray(rawBank.sliceImages) ? rawBank.sliceImages : []
  };

  bundle.contentBank = contentBank;
  chartResponse.contentBank = contentBank;

  return bundle;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Validate standard UUID format before interpolating IDs into PostgREST `.or()` filters.
 */
export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

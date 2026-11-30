// Print pricing set by each shop. Rates are in rupees per printed side,
// all maths is done in integer paise to avoid rounding errors.
import { badRequest } from './http.mjs';
import { ALL_PAPER_SIZES } from './plans.mjs';

export const DEFAULT_PRICING = {
  A4: { bw: 2, color: 10, bwDuplex: 1.5, colorDuplex: 8 },
  A3: { bw: 5, color: 25, bwDuplex: 4, colorDuplex: 20 },
  Letter: { bw: 2, color: 10, bwDuplex: 1.5, colorDuplex: 8 },
  Legal: { bw: 3, color: 12, bwDuplex: 2.5, colorDuplex: 10 },
};

export const ALLOWED_CONTENT_TYPES = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
};

export const MAX_FILES_PER_JOB = 10;
export const MAX_FILE_BYTES = 30 * 1024 * 1024; // 30 MB
export const MAX_PAGES_PER_FILE = 1000;
export const MAX_COPIES = 100;

/** Validate a pricing object coming from the owner; returns a clean copy. */
export function sanitizePricing(input) {
  if (!input || typeof input !== 'object') throw badRequest('invalid_pricing', 'pricing must be an object');
  const out = {};
  for (const size of ALL_PAPER_SIZES) {
    const src = input[size] ?? DEFAULT_PRICING[size];
    out[size] = {};
    for (const key of ['bw', 'color', 'bwDuplex', 'colorDuplex']) {
      const v = Number(src?.[key] ?? DEFAULT_PRICING[size][key]);
      if (!Number.isFinite(v) || v < 0 || v > 1000) {
        throw badRequest('invalid_pricing', `${size}.${key} must be between 0 and 1000`);
      }
      out[size][key] = Math.round(v * 100) / 100;
    }
  }
  return out;
}

/**
 * Count pages selected by a range string like "1-3,5,8-10" within totalPages.
 * Empty / "all" means every page. Returns the sorted unique page count.
 */
export function countSelectedPages(range, totalPages) {
  if (!Number.isInteger(totalPages) || totalPages < 1) throw badRequest('invalid_pages', 'pageCount must be at least 1');
  if (range === undefined || range === null || String(range).trim() === '' || String(range).trim().toLowerCase() === 'all') {
    return totalPages;
  }
  const selected = new Set();
  for (const part of String(range).split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/^(\d+)\s*(?:-\s*(\d*))?$/);
    if (!m) throw badRequest('invalid_page_range', `Invalid page range "${p}"`);
    const from = Number(m[1]);
    const to = m[2] === undefined ? from : m[2] === '' ? totalPages : Number(m[2]);
    if (from < 1 || to < from || to > totalPages) {
      throw badRequest('invalid_page_range', `Page range "${p}" is outside 1-${totalPages}`);
    }
    for (let i = from; i <= to; i++) selected.add(i);
  }
  if (selected.size === 0) throw badRequest('invalid_page_range', 'No pages selected');
  return selected.size;
}

/** Normalise one file's print options sent by the customer. */
export function normalizeItem(item, allowedPaperSizes) {
  const contentType = item.contentType;
  if (!ALLOWED_CONTENT_TYPES[contentType]) {
    throw badRequest('invalid_file_type', 'Only PDF, JPG and PNG files are supported');
  }
  const isImage = contentType !== 'application/pdf';
  const pageCount = isImage ? 1 : Number(item.pageCount);
  if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > MAX_PAGES_PER_FILE) {
    throw badRequest('invalid_pages', `pageCount must be 1-${MAX_PAGES_PER_FILE}`);
  }
  const copies = item.copies === undefined ? 1 : Number(item.copies);
  if (!Number.isInteger(copies) || copies < 1 || copies > MAX_COPIES) {
    throw badRequest('invalid_copies', `copies must be 1-${MAX_COPIES}`);
  }
  const color = item.color === 'color' ? 'color' : 'bw';
  const duplex = Boolean(item.duplex) && !isImage;
  const paperSize = item.paperSize || 'A4';
  if (!ALL_PAPER_SIZES.includes(paperSize)) throw badRequest('invalid_paper_size', `Unknown paper size ${paperSize}`);
  if (allowedPaperSizes && !allowedPaperSizes.includes(paperSize)) {
    throw badRequest('paper_size_not_available', `${paperSize} printing is not available at this shop`);
  }
  const pageRange = isImage ? '' : String(item.pageRange ?? '').trim();
  const selectedPages = countSelectedPages(pageRange, pageCount);
  const orientation = item.orientation === 'landscape' ? 'landscape' : 'portrait';
  return { contentType, pageCount, pageRange, selectedPages, copies, color, duplex, paperSize, orientation };
}

/** Price one normalised item. */
export function priceItem(item, pricing = DEFAULT_PRICING) {
  const table = pricing[item.paperSize] || DEFAULT_PRICING[item.paperSize];
  const key = item.color === 'color' ? (item.duplex ? 'colorDuplex' : 'color') : item.duplex ? 'bwDuplex' : 'bw';
  const ratePaise = Math.round(Number(table[key]) * 100);
  const sides = item.selectedPages * item.copies;
  const sheets = (item.duplex ? Math.ceil(item.selectedPages / 2) : item.selectedPages) * item.copies;
  return { sides, sheets, ratePaise, amountPaise: ratePaise * sides };
}

/** Quote a whole job. Returns per-item prices and totals. */
export function quoteJob(rawItems, pricing, allowedPaperSizes) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw badRequest('no_files', 'Add at least one file');
  if (rawItems.length > MAX_FILES_PER_JOB) throw badRequest('too_many_files', `Maximum ${MAX_FILES_PER_JOB} files per order`);
  const items = rawItems.map((raw) => {
    const item = normalizeItem(raw, allowedPaperSizes);
    return { ...item, ...priceItem(item, pricing) };
  });
  return {
    items,
    totalPages: items.reduce((s, i) => s + i.sides, 0),
    totalSheets: items.reduce((s, i) => s + i.sheets, 0),
    totalPaise: items.reduce((s, i) => s + i.amountPaise, 0),
  };
}

export const rupees = (paise) => (paise / 100).toFixed(2);

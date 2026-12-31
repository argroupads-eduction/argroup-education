/**
 * Restructure exported MBBS Abroad WP HTML for premium layout.
 * Duplicate Elementor blocks are removed; remaining sections get layout classes.
 */

import { fixAbroadWpContent } from '@/lib/fixAbroadWpContent';

function stripText(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function classifyTopSection(inner: string): string {
  const text = stripText(inner);
  const imgs = (inner.match(/<img\b/gi) || []).length;
  const mbbsIn = (inner.match(/MBBS\s+IN|Mbbs\s+in/gi) || []).length;

  if (/^Study\s+MBBS\s+ABROAD$/i.test(text) || inner.includes('>Study MBBS ABROAD<')) {
    return 'abroad-wp-suppress abroad-wp-countries-heading';
  }

  if (
    inner.includes('elementor-col-25') &&
    imgs >= 2 &&
    (mbbsIn >= 2 || inner.includes('MBBS in'))
  ) {
    return 'abroad-wp-suppress abroad-wp-countries';
  }

  if (/documents required/i.test(text) && /study\s+mbbs/i.test(text)) {
    return 'abroad-wp-suppress abroad-wp-documents';
  }

  if (/benefits of study mbbs/i.test(text)) {
    return 'abroad-wp-benefits-list';
  }

  if (/airport diaries/i.test(text)) {
    return 'abroad-wp-suppress abroad-wp-airport-diaries';
  }

  if (/academic requirements/i.test(text)) {
    return 'abroad-wp-suppress abroad-wp-duplicate-block';
  }

  if (/admission procedure/i.test(text) && inner.includes('elementor-icon-box')) {
    return 'abroad-wp-suppress abroad-wp-duplicate-block';
  }

  if (
    /partner universities|top mbbs abroad universities/i.test(text) &&
    imgs >= 3
  ) {
    return 'abroad-wp-suppress abroad-wp-partner-logos';
  }

  if (imgs >= 6 && mbbsIn < 2 && /university|medical college|partner|kursk|dhaka/i.test(text)) {
    return 'abroad-wp-suppress abroad-wp-partner-logos';
  }

  if (
    inner.includes('elementor-icon-box') &&
    /birth certificate|neet score|passport|bank statement/i.test(text)
  ) {
    return 'abroad-wp-suppress abroad-wp-documents';
  }

  // Document checklist tiles are split across their own Elementor sections.
  if (
    inner.includes('elementor-col-20') &&
    /marksheet|neet score|birth certificate|passport|photographs|bank statement|sponsorship|medical test/i.test(
      text
    )
  ) {
    return 'abroad-wp-suppress abroad-wp-documents';
  }

  // Logo carousel has no Elementor slider CSS here, so logos stack and stretch.
  if (inner.includes('elementor-widget-image-carousel') && imgs >= 4) {
    return 'abroad-wp-suppress abroad-wp-partner-logos';
  }

  if (!text && imgs === 0) {
    return 'abroad-wp-suppress abroad-wp-duplicate-block';
  }

  return 'abroad-wp-section';
}

function classifyInnerSection(inner: string): string {
  const text = stripText(inner);
  const hasDocLabel =
    /x\s*&\s*xii\s*marksheet|neet\s*score\s*card|birth\s*certificate|bank\s*statement|english\s*certificate|medical\s*test|photographs|sponsorship\s*affidavit|minor\s*certificate|passport/i.test(
      text
    );

  if (hasDocLabel && (inner.includes('elementor-widget-heading') || inner.includes('<h3'))) {
    return 'abroad-wp-suppress abroad-wp-documents-inner';
  }

  if (
    inner.includes('elementor-col-20') &&
    (inner.match(/<img\b/gi) || []).length >= 1 &&
    hasDocLabel
  ) {
    return 'abroad-wp-suppress abroad-wp-documents-inner';
  }

  if (
    /^x\s*&\s*xii\s*marksheet$/i.test(text) &&
    inner.includes('elementor-icon-box') &&
    (inner.match(/<img\b/gi) || []).length <= 2
  ) {
    return 'abroad-wp-suppress abroad-wp-doc-orphan';
  }

  if (
    inner.includes('elementor-icon-box') &&
    /research and selection|submission of application|receiving of admission letter|visa application|departure and enrollment/i.test(
      text
    )
  ) {
    return 'abroad-wp-suppress abroad-wp-admission-grid';
  }

  return '';
}

function injectClassIntoSectionTag(openTag: string, extraClass: string): string {
  if (!extraClass) return openTag;
  if (/\bclass="/i.test(openTag)) {
    return openTag.replace(/\bclass="([^"]*)"/i, (_, classes) => {
      if (classes.includes(extraClass)) return `class="${classes}"`;
      return `class="${classes} ${extraClass}"`;
    });
  }
  return openTag.replace(/<section\b/i, `<section class="${extraClass}"`);
}

function findSectionClose(html: string, contentStart: number): number {
  const re = /<\/?section\b[^>]*>/gi;
  re.lastIndex = contentStart;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    if (match[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return match.index;
    } else if (!/\/>$/.test(match[0])) {
      depth += 1;
    }
  }
  return -1;
}

/**
 * Walk balanced <section> tags. Nested wp-lazy-section blocks made the old
 * non-greedy regex stop too early, so duplicate country grids were never marked.
 */
function mapBalancedSections(
  html: string,
  marker: RegExp,
  classify: (inner: string) => string
): string {
  let out = '';
  let cursor = 0;
  const openRe = /<section\b([^>]*)>/gi;
  let match: RegExpExecArray | null;

  while ((match = openRe.exec(html))) {
    if (match.index < cursor) continue;
    const attrs = match[1] ?? '';
    if (!marker.test(attrs)) continue;

    const contentStart = match.index + match[0].length;
    const closeAt = findSectionClose(html, contentStart);
    if (closeAt < 0) continue;

    const inner = html.slice(contentStart, closeAt);
    const closeEnd = html.indexOf('>', closeAt) + 1;
    const extra = classify(inner);

    out += html.slice(cursor, match.index);
    if (extra.includes('abroad-wp-suppress')) {
      // Drop duplicate WP blocks (country cards, documents, partner logos).
      // Modern hub sections already render this content with working images.
    } else {
      const openTag = injectClassIntoSectionTag(`<section${attrs}>`, extra);
      out += `${openTag}${mapBalancedSections(inner, marker, classify)}</section>`;
    }
    cursor = closeEnd;
    openRe.lastIndex = closeEnd;
  }

  return out + html.slice(cursor);
}

/** Mark Elementor sections for abroad hub premium CSS and drop broken duplicates. */
export function prepareAbroadHubHtml(html: string): string {
  let out = fixAbroadWpContent(html);
  out = mapBalancedSections(out, /\belementor-top-section\b/i, classifyTopSection);
  out = mapBalancedSections(out, /\belementor-inner-section\b/i, classifyInnerSection);
  // Headings that Elementor left outside their section after the duplicate block is removed.
  out = out.replace(
    /<h2\b[^>]*>\s*MBBS in\s+Abroad Course Highlights\s*(?:<br\s*\/?>)?\s*<\/h2>/gi,
    ''
  );
  return fixAbroadWpContent(out);
}

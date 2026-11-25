import { escapeHtml } from './report-html.renderer';
import type { PageFooter } from './report-print.types';

/*
 * X3: per-page footer helpers for the browser based PDF engines.
 *
 * The print HTML already repeats the footer on every printed page by
 * itself (a fixed element + a repeating table footer that reserves the
 * space), which is what the system-browser CLI engine and "Save as PDF"
 * from the browser use. Engines that can pass a Chromium `footerTemplate`
 * (playwright / puppeteer) remove that in-page footer first, so the footer
 * never prints twice, and give the same three lines to Chromium instead.
 */

/* Chromium bottom margin when footerTemplate is used (room for 4 lines) */
export const FOOTER_TEMPLATE_BOTTOM_MARGIN = '26mm';

export function stripInPageFooter(html: string): string {
  return html
    .replace(/<!--PGFOOT-->[\s\S]*?<!--\/PGFOOT-->/g, '')
    .replace(/<!--PGSP-->[\s\S]*?<!--\/PGSP-->/g, '')
    .replace(/\/\*PGCSS\*\/[\s\S]*?\/\*END_PGCSS\*\//g, '');
}

export function buildFooterTemplate(footer: PageFooter): string {
  const dir = footer.rtl ? 'rtl' : 'ltr';
  const counter = `${escapeHtml(footer.pageWord)} <span class="pageNumber"></span> ${escapeHtml(footer.ofWord)} <span class="totalPages"></span>`;

  return (
    `<div dir="${dir}" style="width:100%;margin:0 12mm;padding:0;text-align:center;color:#444;` +
    `font-family:'Noto Sans Arabic','Cairo',Tahoma,Arial,sans-serif;font-size:8px;line-height:1.5;">` +
    `<div style="color:#777;font-size:7px;">${counter}</div>` +
    `<div>${escapeHtml(footer.copyright)}</div>` +
    `<div>${escapeHtml(footer.issued)}</div>` +
    (footer.year ? `<div>${escapeHtml(footer.year)}</div>` : '') +
    '</div>'
  );
}

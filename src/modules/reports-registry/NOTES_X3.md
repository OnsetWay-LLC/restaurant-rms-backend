# X3 - Report footer on EVERY page

Required footer, in this order, on every page of every report/print: `onsetwayLLC` / issue date-time / `@ 2026`. A page counter ("صفحة n من N") is an extra line ABOVE these three.

## Source of the three lines (`buildPageFooter` in print/report-html.renderer.ts)
1. `copyright_text` of the print branding (branch -> company -> default). Default is now `onsetwayLLC`. A leading "(c)" is removed; empty / the legacy seed values `ONSET WAY` / `ONSET WAY 2026` count as "not set" -> `onsetwayLLC` (so no data migration is needed).
2. Issue date/time = `formatLongDate(printedAt, branding.timezone, lang)`, the same function and format as the "printed by" line of the header.
3. `@ <year of issue in the branding timezone>`.

## Per format
| Output | How |
|---|---|
| HTML / print / browser "Save as PDF" / Chromium CLI engine | Footer element is `position:fixed` in print (repeats on each page) + a repeating `<tfoot>` spacer (22 mm) so the table never runs under it. On screen it shows once at the end. Wrapper `<table class="pgwrap">` around the page. |
| PDF via playwright / puppeteer | `stripInPageFooter()` removes the in-page footer (marker comments `PGFOOT`, `PGSP`, `/*PGCSS*/`), then `displayHeaderFooter` + `footerTemplate` (print/page-footer.ts), bottom margin 26 mm. Gets `footer` through the new optional `PdfRenderOptions.footer`. |
| PDF pure-JS engine (pdf-pure.ts) | Footer drawn in the page loop on every page (rule, page n of N, 3 lines); FOOTER_SPACE 40 -> 58 pt. The old last-page-only copyright flow line was removed. |
| DOCX | Real section footer (already per page): generated-by line, page n of N, then the 3 lines. Bottom margin 800 -> 1500 twips. |
| XLSX | Every sheet gets `pageMargins`, `pageSetup` and `headerFooter/oddFooter` (centered, 3 lines). `XlsxOptions.printFooterLines` / `printLandscape` added (additive) in system-tools/common/xlsx-writer.ts. The "info" sheet copyright row uses the same text. |
| CSV | unchanged |

The old "(c) text. All rights reserved." line at the end of HTML/DOCX/PDF was removed (replaced by the per-page footer). Tax return output and all other documents already go through `ReportOutputService.render` / `ReportPrintService.render`, so they are covered.

## Edited files
See /tmp/orig_X3/EDITED_FILES.txt. New: print/page-footer.ts.

## Verified / not verified
- Type-checked with tsc (strict, noUnusedLocals) on a stub harness: OK. Executed the HTML renderer, strip helper, XLSX and DOCX builders: footer lines correct and in order.
- NOT verified (no Chromium here): real multi-page PDF from the Chromium CLI/HTML path (fixed footer + tfoot spacer), and footerTemplate font rendering. footerTemplate cannot embed the report font: the server needs an Arabic font installed (Noto Sans Arabic) for the Arabic month name in line 2. Pure-JS PDF uses the embedded font. Run the multi-page test in briefs/X3_TESTPLAN.md.
- If a browser ignores the fixed footer (very old), the footer shows only at the end of the HTML.

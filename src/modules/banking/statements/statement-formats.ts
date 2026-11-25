import { detectXmlOrOfx, parseCamt053, parseOfx } from './ofx-camt-parsers';
import { detectFormat, parseStatement } from './statement-parsers';
import type { ParsedStatement } from './statement-parsers';

export type StatementFormat = 'csv' | 'mt940' | 'ofx' | 'camt';

/*
 * N8_MISC - one entry point for all statement formats: CSV and MT940
 * (existing parsers) plus OFX and CAMT.053.
 */
export function detectAnyFormat(
  fileName: string,
  content: string,
): StatementFormat {
  const xml = detectXmlOrOfx(fileName, content);

  if (xml) return xml;

  return detectFormat(fileName, content);
}

export function parseAnyStatement(
  format: StatementFormat,
  content: string,
): ParsedStatement {
  if (format === 'ofx') return parseOfx(content);
  if (format === 'camt') return parseCamt053(content);

  return parseStatement(format, content);
}

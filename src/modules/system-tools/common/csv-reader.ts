/*
 * CSV reader for imports: BOM, quotes, CRLF/LF, delimiter `,` `;` or tab
 * (Excel in Arabic locales saves with `;`).
 */
export function parseCsv(input: Buffer | string): string[][] {
  let text = typeof input === 'string' ? input : input.toString('utf8');

  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const delimiter = detectDelimiter(firstLine);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;

  const endRow = (): void => {
    row.push(field);
    field = '';

    if (row.length > 1 || (row[0] ?? '').trim() !== '') {
      rows.push(row);
    }

    row = [];
  };

  while (i < text.length) {
    const ch = text.charAt(i);

    if (quoted) {
      if (ch === '"') {
        if (text.charAt(i + 1) === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text.charAt(i + 1) === '\n') {
        i += 1;
      }

      endRow();
    } else if (ch === '\n') {
      endRow();
    } else {
      field += ch;
    }

    i += 1;
  }

  if (field !== '' || row.length > 0) {
    endRow();
  }

  return rows;
}

function detectDelimiter(line: string): string {
  const counts: [string, number][] = [
    [',', line.split(',').length],
    [';', line.split(';').length],
    ['\t', line.split('\t').length],
  ];

  counts.sort((a, b) => b[1] - a[1]);

  return counts[0][1] > 1 ? counts[0][0] : ',';
}

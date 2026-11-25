import { buildCsv } from './csv-writer';
import { parseCsv } from './csv-reader';
import { readXlsx } from './xlsx-reader';
import { buildXlsx, columnLetter, safeSheetName } from './xlsx-writer';
import { crc32, createZip, readZip } from './zip';

describe('zip', () => {
  it('computes the standard CRC-32', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('round-trips entries (deflate and store)', () => {
    const big = Buffer.from('abc'.repeat(1000), 'utf8');
    const tiny = Buffer.from('x', 'utf8');
    const zip = createZip([
      { name: 'a/big.txt', data: big },
      { name: 'tiny.txt', data: tiny },
      { name: 'عربي.txt', data: Buffer.from('مرحبا', 'utf8') },
    ]);
    const files = readZip(zip);

    expect(files.get('a/big.txt')?.equals(big)).toBe(true);
    expect(files.get('tiny.txt')?.toString('utf8')).toBe('x');
    expect(files.get('عربي.txt')?.toString('utf8')).toBe('مرحبا');
    expect(zip.readUInt32LE(0)).toBe(0x04034b50);
  });

  it('rejects garbage', () => {
    expect(() =>
      readZip(Buffer.from('not a zip file at all, really not')),
    ).toThrow();
  });
});

describe('xlsx writer', () => {
  const buffer = buildXlsx(
    [
      {
        name: 'Items',
        columns: [
          { header: 'SKU' },
          { header: 'Name' },
          { header: 'Price', type: 'money' },
          { header: 'Day', type: 'date' },
          { header: 'Active' },
        ],
        rows: [
          ['A-1', 'Tomato & <Basil>', '12.3400', '2026-11-01', true],
          ['A-2', 'مكرونة', 5, '2026-11-02', false],
        ],
      },
      { name: 'Bad/Name:?', columns: [{ header: 'X' }], rows: [['1']] },
    ],
    { rtl: true },
  );

  it('contains every required part', () => {
    const files = readZip(buffer);

    expect([...files.keys()].sort()).toEqual(
      [
        '[Content_Types].xml',
        '_rels/.rels',
        'xl/_rels/workbook.xml.rels',
        'xl/styles.xml',
        'xl/workbook.xml',
        'xl/worksheets/sheet1.xml',
        'xl/worksheets/sheet2.xml',
      ].sort(),
    );
    expect(files.get('[Content_Types].xml')?.toString()).toContain(
      '/xl/worksheets/sheet2.xml',
    );
  });

  it('writes freeze pane, RTL, widths, filter and escaped inline strings', () => {
    const sheet =
      readZip(buffer).get('xl/worksheets/sheet1.xml')?.toString() ?? '';

    expect(sheet).toContain('state="frozen"');
    expect(sheet).toContain('rightToLeft="1"');
    expect(sheet).toContain('<cols>');
    expect(sheet).toContain('<autoFilter ref="A1:E3"/>');
    expect(sheet).toContain('Tomato &amp; &lt;Basil&gt;');
    expect(sheet).toContain('<c r="C2" s="2"><v>12.34</v></c>');
    expect(sheet).toContain('t="b"');
  });

  it('cleans sheet names', () => {
    const workbook = readZip(buffer).get('xl/workbook.xml')?.toString() ?? '';

    expect(workbook).toContain('name="Items"');
    expect(workbook).toContain('name="Bad Name"');
  });

  it('is read back by the reader', () => {
    const data = readXlsx(buffer);

    expect(data.name).toBe('Items');
    expect(data.rows[0]).toEqual(['SKU', 'Name', 'Price', 'Day', 'Active']);
    expect(data.rows[1]).toEqual([
      'A-1',
      'Tomato & <Basil>',
      '12.34',
      '2026-11-01',
      'true',
    ]);
    expect(data.rows[2][1]).toBe('مكرونة');
    expect(readXlsx(buffer, 'bad name').rows[1]).toEqual(['1']);
  });

  it('helpers', () => {
    expect(columnLetter(0)).toBe('A');
    expect(columnLetter(25)).toBe('Z');
    expect(columnLetter(26)).toBe('AA');
    const used = new Set<string>();

    expect(safeSheetName('A', used)).toBe('A');
    expect(safeSheetName('a', used)).toBe('a (2)');
  });
});

describe('csv', () => {
  it('writes BOM, quotes and guards formulas', () => {
    const out = buildCsv(
      ['a', 'b'],
      [
        ['x,y', 'say "hi"'],
        ['=1+1', '-5.50'],
      ],
    ).toString('utf8');

    expect(out.charCodeAt(0)).toBe(0xfeff);
    expect(out).toContain('"x,y","say ""hi"""');
    expect(out).toContain("'=1+1,-5.50");
    expect(out.endsWith('\r\n')).toBe(true);
  });

  it('parses what it writes, with ; and BOM', () => {
    const rows = parseCsv(buildCsv(['a', 'b'], [['x,y', 'line\nbreak']]));

    expect(rows).toEqual([
      ['a', 'b'],
      ['x,y', 'line\nbreak'],
    ]);
    expect(parseCsv('a;b\r\n1;2\r\n')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ]);
  });
});

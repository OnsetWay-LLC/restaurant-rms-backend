import { HttpException, UnprocessableEntityException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';

/*
 * FR-PUR-004 — supplier attachments: PDF, JPG/PNG, XLSX/XLS/CSV, DOCX up
 * to 10 MB. The real type comes from the file's content, not from the
 * name or the declared type. Stored under a random name; never served
 * statically.
 */
export const MAX_RFQ_FILE_SIZE = 10 * 1024 * 1024;
export const MAX_RFQ_FILES_PER_SUPPLIER = 5;

export type RfqFileKind =
  'pdf' | 'jpg' | 'png' | 'xlsx' | 'xls' | 'csv' | 'docx';

const KINDS: Record<
  RfqFileKind,
  { ext: string; names: string[]; mime: string }
> = {
  pdf: { ext: '.pdf', names: ['.pdf'], mime: 'application/pdf' },
  jpg: { ext: '.jpg', names: ['.jpg', '.jpeg'], mime: 'image/jpeg' },
  png: { ext: '.png', names: ['.png'], mime: 'image/png' },
  xlsx: {
    ext: '.xlsx',
    names: ['.xlsx'],
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  },
  xls: { ext: '.xls', names: ['.xls'], mime: 'application/vnd.ms-excel' },
  csv: { ext: '.csv', names: ['.csv'], mime: 'text/csv' },
  docx: {
    ext: '.docx',
    names: ['.docx'],
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
};

export interface UploadedRfqFile {
  originalname: string;
  buffer: Buffer;
  size: number;
}

function startsWith(buffer: Buffer, bytes: number[]): boolean {
  return bytes.every((byte, index) => buffer[index] === byte);
}

/* the file type from the first bytes / structure */
export function detectKind(buffer: Buffer): RfqFileKind | null {
  if (startsWith(buffer, [0x25, 0x50, 0x44, 0x46])) return 'pdf';
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return 'jpg';
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47])) return 'png';
  if (startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    return 'xls';
  }

  if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04])) {
    if (buffer.includes('xl/workbook.xml')) return 'xlsx';
    if (buffer.includes('word/document.xml')) return 'docx';

    return null;
  }

  /* CSV: plain text — no binary bytes, not markup */
  const head = buffer.subarray(0, 8192);

  if (head.length === 0 || head.includes(0)) return null;

  const text = head.toString('utf8').trimStart();

  if (text.startsWith('<') || text.startsWith('%PDF')) return null;

  return 'csv';
}

export function checkRfqFile(file: UploadedRfqFile): {
  kind: RfqFileKind;
  name: string;
} {
  if (file.size > MAX_RFQ_FILE_SIZE) {
    throw new HttpException(
      { code: 'FILE_TOO_LARGE', message: 'The file is larger than 10 MB.' },
      413,
    );
  }

  /* multer (busboy) reads the multipart name as latin1 */
  const name = Buffer.from(file.originalname, 'latin1').toString('utf8');
  const kind = detectKind(file.buffer);
  const ext = extname(name).toLowerCase();

  if (!kind || (ext && !KINDS[kind].names.includes(ext))) {
    throw new HttpException(
      {
        code: 'FILE_TYPE_NOT_ALLOWED',
        message: 'Allowed files: PDF, JPG, PNG, XLSX, XLS, CSV, DOCX.',
      },
      415,
    );
  }

  if (file.size === 0) {
    throw new UnprocessableEntityException({
      code: 'FILE_EMPTY',
      message: 'The file is empty.',
    });
  }

  return { kind, name: (ext ? name : `${name}${KINDS[kind].ext}`).slice(-255) };
}

export async function saveRfqFile(
  storageRoot: string,
  rfqId: string,
  kind: RfqFileKind,
  buffer: Buffer,
): Promise<{ path: string; mime: string }> {
  const relativePath = join(
    'rfq-attachments',
    rfqId,
    `${randomUUID()}${KINDS[kind].ext}`,
  );
  const absolutePath = join(storageRoot, relativePath);

  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, buffer);

  return {
    path: relativePath.split('\\').join('/'),
    mime: KINDS[kind].mime,
  };
}

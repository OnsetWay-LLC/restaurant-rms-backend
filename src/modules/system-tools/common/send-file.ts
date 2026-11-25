import type { Readable } from 'node:stream';

import type { Response } from 'express';

export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8';

export interface SendFileOptions {
  filename: string;
  contentType: string;
  data: Buffer | Readable;
  /* known size of a stream (Content-Length) */
  size?: number;
  extraHeaders?: Record<string, string>;
}

/* ASCII fallback for the plain filename= parameter */
function asciiName(name: string): string {
  const cleaned = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_');

  return cleaned.trim() === '' ? 'download' : cleaned;
}

export function contentDisposition(filename: string): string {
  const encoded = encodeURIComponent(filename).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

  return `attachment; filename="${asciiName(filename)}"; filename*=UTF-8''${encoded}`;
}

/*
 * One download helper for xlsx, csv and backup files: right headers,
 * a buffer is written at once, a stream is piped (large backups).
 */
export function sendFile(res: Response, options: SendFileOptions): void {
  res.setHeader('Content-Type', options.contentType);
  res.setHeader('Content-Disposition', contentDisposition(options.filename));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  const exposed = ['Content-Disposition'];

  for (const [name, value] of Object.entries(options.extraHeaders ?? {})) {
    res.setHeader(name, value);
    exposed.push(name);
  }

  res.setHeader('Access-Control-Expose-Headers', exposed.join(', '));

  if (Buffer.isBuffer(options.data)) {
    res.setHeader('Content-Length', String(options.data.length));
    res.end(options.data);

    return;
  }

  if (options.size !== undefined) {
    res.setHeader('Content-Length', String(options.size));
  }

  options.data.on('error', () => {
    res.destroy();
  });
  options.data.pipe(res);
}

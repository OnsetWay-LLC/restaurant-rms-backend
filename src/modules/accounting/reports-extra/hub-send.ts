import type { Response } from 'express';

import type { OutputFile } from '../../reports-registry/output/output.types';
import { contentDisposition } from '../../system-tools/common/send-file';

/* writes an N3 output file with the same headers as GET /reports/output/* */
export function sendOutputFile(res: Response, file: OutputFile): void {
  const inline = file.format === 'html';
  const disposition = contentDisposition(file.filename);

  res.setHeader('Content-Type', file.contentType);
  res.setHeader(
    'Content-Disposition',
    inline ? disposition.replace('attachment;', 'inline;') : disposition,
  );
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Report-Export-Id', file.id);
  res.setHeader('X-Report-Sha256', file.sha256);
  res.setHeader('X-Report-Engine', file.engine);
  res.setHeader('X-Report-Format', file.format);
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Content-Disposition, X-Report-Export-Id, X-Report-Sha256, X-Report-Engine, X-Report-Format',
  );
  res.setHeader('Content-Length', String(file.data.length));
  res.end(file.data);
}

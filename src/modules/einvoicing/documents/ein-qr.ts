import {
  QR_PLACEHOLDER_PREFIX,
  QR_PLACEHOLDER_SEPARATOR,
} from '../einvoicing.constants';
import type { DocumentStatus } from '../einvoicing.constants';

/*
 * QR text of a printed invoice. Pure functions.
 *
 *   final         the authority accepted the document, or the adapter marked
 *                 the QR it computed before submission as final
 *   placeholder   everything else: PENDING-EINV|<country>|<number>|<uuid or id>
 *                 (deterministic, obviously not a legal QR)
 */

export interface QrDocumentInfo {
  status: DocumentStatus;
  uuid: string;
  qr_payload: string | null;
  qr_is_final: boolean;
}

export interface QrState {
  is_placeholder: boolean;
  qr_payload: string;
}

/* the separator must not appear inside a field */
function clean(value: string): string {
  return value.split(QR_PLACEHOLDER_SEPARATOR).join('_').replace(/\s+/g, '_');
}

export function placeholderQr(
  countryCode: string,
  localNumber: string,
  reference: string,
): string {
  return [
    QR_PLACEHOLDER_PREFIX,
    clean(countryCode),
    clean(localNumber),
    clean(reference),
  ].join(QR_PLACEHOLDER_SEPARATOR);
}

export function isPlaceholderQr(text: string): boolean {
  return text.startsWith(`${QR_PLACEHOLDER_PREFIX}${QR_PLACEHOLDER_SEPARATOR}`);
}

export function resolveQr(input: {
  country_code: string;
  local_number: string;
  source_id: string;
  document: QrDocumentInfo | null;
}): QrState {
  const doc = input.document;

  if (doc) {
    const hasQr = doc.qr_payload !== null && doc.qr_payload.length > 0;

    /* rows accepted before qr_is_final existed count as final */
    if (hasQr && (doc.qr_is_final || doc.status === 'accepted')) {
      return { is_placeholder: false, qr_payload: doc.qr_payload ?? '' };
    }

    /* an authority without a QR: print nothing rather than a fake code */
    if (doc.status === 'accepted')
      return { is_placeholder: false, qr_payload: '' };
  }

  return {
    is_placeholder: true,
    qr_payload: placeholderQr(
      input.country_code,
      input.local_number,
      doc ? doc.uuid : input.source_id,
    ),
  };
}

/* did the QR just turn from placeholder into the real one? */
export function becameFinal(
  before: { qr_is_final: boolean; status: DocumentStatus },
  after: { qr_is_final: boolean; status: DocumentStatus },
): boolean {
  const wasFinal = before.qr_is_final || before.status === 'accepted';
  const isFinal = after.qr_is_final || after.status === 'accepted';

  return !wasFinal && isFinal;
}

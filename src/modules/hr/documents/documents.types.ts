export const DOCUMENT_TYPES = [
  'national_id',
  'passport',
  'residency',
  'work_permit',
  'health_certificate',
  'driving_license',
  'certificate',
  'other',
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export type DocumentStatus = 'active' | 'archived';

/*
 * FR-HRM-002 — alerts at 30 / 15 / 7 days: warning up to 30 days,
 * critical at 7 days or less, expired after the date.
 */
export type ExpiryStatus = 'valid' | 'warning' | 'critical' | 'expired';

export interface HrEmployeeDocument {
  id: string;
  employee_id: string;
  document_type: string;
  document_number: string | null;
  issue_date: string | Date | null;
  expiry_date: string | Date | null;
  notes: string | null;
  file_path: string | null;
  file_name: string | null;
  file_mime: string | null;
  file_size: number | null;
  status: DocumentStatus;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

/*
 * API shape: file_path is internal and never returned.
 */
export interface HrEmployeeDocumentView {
  id: string;
  employee_id: string;
  document_type: string;
  document_number: string | null;
  issue_date: string | null;
  expiry_date: string | null;
  notes: string | null;
  has_file: boolean;
  file_name: string | null;
  file_mime: string | null;
  file_size: number | null;
  status: DocumentStatus;
  days_to_expiry: number | null;
  expiry_status: ExpiryStatus | null;
  created_by: string | null;
  updated_by: string | null;
  created_at: Date;
  updated_at: Date | null;
}

export interface DocumentRowWithDays extends HrEmployeeDocument {
  days_to_expiry: number | null;
}

export interface ExpiringDocumentRow extends DocumentRowWithDays {
  employee_code: string;
  employee_full_name: string;
  branch_id: string;
}

export interface ExpiringDocumentView extends HrEmployeeDocumentView {
  employee_code: string;
  employee_full_name: string;
  branch_id: string;
}

export interface CreateDocumentRecord {
  employee_id: string;
  document_type: string;
  document_number: string | null;
  issue_date: string | null;
  expiry_date: string | null;
  notes: string | null;
  file_path: string | null;
  file_name: string | null;
  file_mime: string | null;
  file_size: number | null;
  created_by: string;
}

export interface UpdateDocumentRecord {
  document_type?: string;
  document_number?: string | null;
  issue_date?: string | null;
  expiry_date?: string | null;
  notes?: string | null;
  file_path?: string | null;
  file_name?: string | null;
  file_mime?: string | null;
  file_size?: number | null;
  status?: DocumentStatus;
  updated_by?: string;
  updated_at?: Date;
}

export interface DocumentEmployeeRow {
  id: string;
  branch_id: string;
  employment_status: string;
}

/*
 * Multer file (memory storage). Declared here to avoid a dependency
 * on @types/multer.
 */
export interface UploadedHrFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

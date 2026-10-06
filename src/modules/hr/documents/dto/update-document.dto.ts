import {
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

import { DOCUMENT_TYPES } from '../documents.types';
import type { DocumentType } from '../documents.types';

/*
 * PATCH /hr/documents/:id (JSON). null clears the optional fields.
 * The file is replaced through POST /hr/documents/:id/file.
 */
export class UpdateDocumentDto {
  @IsOptional()
  @IsIn(DOCUMENT_TYPES)
  document_type?: DocumentType;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  document_number?: string | null;

  @IsOptional()
  @IsDateString({ strict: true })
  issue_date?: string | null;

  @IsOptional()
  @IsDateString({ strict: true })
  expiry_date?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string | null;
}

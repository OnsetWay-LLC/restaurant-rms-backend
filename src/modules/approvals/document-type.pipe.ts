import { BadRequestException, Injectable } from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';

import { APPROVAL_DOCUMENT_TYPES } from './approvals.types';
import type { ApprovalDocumentType } from './approvals.types';

@Injectable()
export class DocumentTypePipe implements PipeTransform<
  string,
  ApprovalDocumentType
> {
  transform(value: string): ApprovalDocumentType {
    if (!(APPROVAL_DOCUMENT_TYPES as readonly string[]).includes(value)) {
      throw new BadRequestException({
        code: 'UNKNOWN_DOCUMENT_TYPE',
        message: `type must be one of: ${APPROVAL_DOCUMENT_TYPES.join(', ')}.`,
      });
    }

    return value as ApprovalDocumentType;
  }
}

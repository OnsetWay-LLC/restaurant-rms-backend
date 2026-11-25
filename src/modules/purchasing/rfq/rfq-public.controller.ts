import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UploadedFile,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';

import { PublicRfqQuoteDto } from './dto/public-rfq-quote.dto';
import { MAX_RFQ_FILE_SIZE } from './rfq-file-storage';
import type { UploadedRfqFile } from './rfq-file-storage';
import { RfqAttachmentsService } from './rfq-attachments.service';
import { RfqInvitationsService } from './rfq-invitations.service';
import { RfqUploadFilter } from './rfq-upload.filter';
import type { RfqAttachmentView } from './rfqs.types';

/*
 * PUBLIC (no JWT): the supplier opens the personal link from the email.
 * The token is the credential; it expires and is stored only as a hash.
 */
@Controller('public/rfq-responses')
export class RfqPublicController {
  constructor(
    private readonly invitations: RfqInvitationsService,
    private readonly attachments: RfqAttachmentsService,
  ) {}

  @Get(':token')
  view(@Param('token') token: string): Promise<Record<string, unknown>> {
    return this.invitations.publicView(token);
  }

  @Post(':token')
  @HttpCode(HttpStatus.OK)
  respond(
    @Param('token') token: string,
    @Body() dto: PublicRfqQuoteDto,
  ): Promise<{ ok: true }> {
    return this.invitations.publicRespond(token, dto);
  }

  /* a file with the answer (multipart, field "file") */
  @Post(':token/attachments')
  @HttpCode(HttpStatus.CREATED)
  @UseFilters(RfqUploadFilter)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_RFQ_FILE_SIZE, files: 1 },
    }),
  )
  upload(
    @Param('token') token: string,
    @UploadedFile() file: UploadedRfqFile | undefined,
  ): Promise<RfqAttachmentView> {
    return this.attachments.upload(token, file);
  }

  @Delete(':token/attachments/:id')
  remove(
    @Param('token') token: string,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<{ ok: true }> {
    return this.attachments.remove(token, id);
  }
}

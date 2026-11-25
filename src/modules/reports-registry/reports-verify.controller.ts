import { Controller, Get, Ip, Param, Query } from '@nestjs/common';

import { CertifiedReportsService } from './certified-reports.service';
import type { VerifyResult } from './certified-reports.service';
import { VerifyQueryDto } from './dto/reports-registry.dto';

/*
 * PUBLIC (no login): the target of the QR code printed on a certified
 * report. Rate limited per IP. Shows no financial figure and no issuer.
 */
@Controller('reports')
export class ReportsVerifyController {
  constructor(private readonly certified: CertifiedReportsService) {}

  @Get('verify/:code')
  verify(
    @Param('code') code: string,
    @Query() query: VerifyQueryDto,
    @Ip() ip: string,
  ): Promise<VerifyResult> {
    return this.certified.verify(code, query.h, ip);
  }
}

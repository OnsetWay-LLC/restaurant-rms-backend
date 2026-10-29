import {
  Controller,
  Get,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';

import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { RequirePermission } from '../../../auth/decorators/require-permission.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { PermissionGuard } from '../../../auth/guards/permission.guard';

import {
  PartyBalancesQueryDto,
  PartyStatementQueryDto,
} from './dto/party-ledger-query.dto';
import { PartyLedgerService } from './party-ledger.service';
import { PARTY_LEDGER_TYPES } from './party-ledger.types';
import type {
  PartyBalancesView,
  PartyLedgerType,
  PartyStatement,
} from './party-ledger.types';

/*
 * Checklist item #7 — party statements and aging (suppliers, delivery
 * companies). The book is checked in the service (ACC-ENT).
 */
@Controller('accounting/parties')
@UseGuards(JwtAuthGuard, PermissionGuard)
export class PartyLedgerController {
  constructor(private readonly partyLedger: PartyLedgerService) {}

  @Get(':partyType/balances')
  @RequirePermission('acc.general-ledger.view', { scope: 'any' })
  getBalances(
    @Param('partyType', new ParseEnumPipe(PARTY_LEDGER_TYPES))
    partyType: PartyLedgerType,
    @Query() query: PartyBalancesQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<PartyBalancesView> {
    return this.partyLedger.getBalances(partyType, query, currentUser);
  }

  @Get(':partyType/:partyId/statement')
  @RequirePermission('acc.general-ledger.view', { scope: 'any' })
  getStatement(
    @Param('partyType', new ParseEnumPipe(PARTY_LEDGER_TYPES))
    partyType: PartyLedgerType,
    @Param('partyId', ParseUUIDPipe) partyId: string,
    @Query() query: PartyStatementQueryDto,
    @CurrentUser() currentUser: AuthenticatedUserContext,
  ): Promise<PartyStatement> {
    return this.partyLedger.getStatement(
      partyType,
      partyId,
      query,
      currentUser,
    );
  }
}

import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';

import type { AuthenticatedUserContext } from '../../../auth/authenticated-user.types';
import { CurrentUser } from '../../../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';

import { CreateWarehouseSupplyLinkDto } from './dto/create-warehouse-supply-link.dto';
import { WarehouseSupplyLinksService } from './warehouse-supply-links.service';
import type { WarehouseSupplyLink } from './warehouse-supply-links.types';

@Controller('inventory/warehouse-supply-links')
@UseGuards(JwtAuthGuard)
export class WarehouseSupplyLinksController {
  constructor(
    private readonly warehouseSupplyLinksService: WarehouseSupplyLinksService,
  ) {}

  @Post()
  createSupplyLink(
    @Body()
    createSupplyLinkDto: CreateWarehouseSupplyLinkDto,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLink> {
    return this.warehouseSupplyLinksService.createSupplyLink(
      createSupplyLinkDto,
      currentUser,
    );
  }

  @Get()
  getAllSupplyLinks(
    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLink[]> {
    return this.warehouseSupplyLinksService.getAllSupplyLinks(currentUser);
  }

  @Get(':id')
  getSupplyLinkById(
    @Param('id', ParseUUIDPipe)
    id: string,

    @CurrentUser()
    currentUser: AuthenticatedUserContext,
  ): Promise<WarehouseSupplyLink> {
    return this.warehouseSupplyLinksService.getSupplyLinkById(id, currentUser);
  }
}

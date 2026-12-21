import {
  Controller, Get, Post, Patch, Delete, Body, Query, Param, UseGuards, HttpCode, HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import {
  JwtAuthGuard, CurrentTenant, TenantScope, PermissionGuard, RequiresPermission, requireFields,
} from '@lib/common';
import { CatalogueService } from './catalogue.service';

@ApiTags('catalogue')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionGuard)
@RequiresPermission('conversations.view')
@Controller('catalogue')
export class CatalogueController {
  constructor(private readonly svc: CatalogueService) {}

  @Get()
  @ApiOperation({ summary: 'Which catalogue each number is connected to' })
  status(@CurrentTenant() scope: TenantScope) {
    return this.svc.status(scope);
  }

  @Get('products')
  @ApiOperation({ summary: 'Products in the connected catalogue' })
  products(
    @CurrentTenant() scope: TenantScope,
    @Query('integrationId') integrationId?: string,
    @Query('search') search?: string,
    @Query('after') after?: string,
  ) {
    return this.svc.products(scope, { integrationId, search, after });
  }

  @Get('available')
  @ApiOperation({ summary: 'Catalogues on this number\'s WhatsApp account' })
  available(
    @CurrentTenant() scope: TenantScope,
    @Query('integrationId') integrationId?: string,
  ) {
    return this.svc.available(scope, integrationId);
  }

  @Post('connect')
  @RequiresPermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Point a number at a Meta Commerce catalogue' })
  connect(
    @CurrentTenant() scope: TenantScope,
    @Body() body: { catalogId?: string; integrationId?: string },
  ) {
    // No id means "the one this number's account already has" — see connect(). Asking a
    // business owner to find a Catalogue ID in Commerce Manager is asking most of them to
    // give up, so it is optional rather than required.
    return this.svc.connect(scope, body ?? {});
  }

  @Delete('connect')
  @RequiresPermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disconnect the catalogue from a number' })
  disconnect(@CurrentTenant() scope: TenantScope, @Query('integrationId') integrationId?: string) {
    return this.svc.disconnect(scope, integrationId);
  }

  @Post('products')
  @RequiresPermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Add a product to the connected catalogue' })
  createProduct(
    @CurrentTenant() scope: TenantScope,
    @Body() body: { integrationId?: string; name?: string; price?: string | number; currency?: string; imageUrl?: string; url?: string; description?: string; availability?: string; retailerId?: string },
  ) {
    return this.svc.createProduct(scope, body ?? {}, body?.integrationId);
  }

  @Patch('products/:productId')
  @RequiresPermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Edit a product in the connected catalogue' })
  updateProduct(
    @CurrentTenant() scope: TenantScope,
    @Param('productId') productId: string,
    @Body() body: { integrationId?: string; name?: string; price?: string | number; currency?: string; imageUrl?: string; url?: string; description?: string; availability?: string },
  ) {
    return this.svc.updateProduct(scope, productId, body ?? {}, body?.integrationId);
  }

  @Post('send')
  @RequiresPermission('messages.send')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Send one or more products into a conversation' })
  send(
    @CurrentTenant() scope: TenantScope,
    @Body() body: { conversationId?: string; retailerIds?: string[]; bodyText?: string; footerText?: string },
  ) {
    requireFields(body, ['conversationId', 'retailerIds']);
    return this.svc.sendProducts(
      scope,
      body as { conversationId: string; retailerIds: string[]; bodyText?: string; footerText?: string },
    );
  }
}

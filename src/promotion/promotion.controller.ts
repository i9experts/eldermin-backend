import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Request } from '@nestjs/common';
import { IsArray, IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { PromotionService, PromotionCtx } from './promotion.service';
import { Roles } from '../auth/decorators';
import { MODULES_ADMIN_ROLES } from '../auth/role-sets';

class CommitDto {
  @IsString() @MaxLength(20) fromYear: string;
  @IsString() @MaxLength(20) toYear: string;
  @IsArray() decisions: any[];
  @IsOptional() @IsString() @MaxLength(40) batchId?: string;
}

class FinishDto {
  @IsOptional() @IsIn(['alphabetical', 'keep', 'clear']) rollNumbers?: string;
  @IsOptional() @IsBoolean() makeCurrent?: boolean;
}

/**
 * Year-end promotion: move every class into the next academic year in one
 * reviewed pass (promote / keep back / graduate), with undo. Admins only.
 */
@Controller('promotion')
@Roles(...MODULES_ADMIN_ROLES)
export class PromotionController {
  constructor(private readonly promotion: PromotionService) {}

  private ctx(req: any): PromotionCtx {
    const schoolSlug = req?.user?.schoolSlug || req?.headers?.['x-school-slug'];
    if (!schoolSlug) throw new BadRequestException('School context is missing');
    return { schoolSlug, userName: req?.user?.name || req?.user?.email || 'Admin' };
  }

  @Get('plan')
  plan(@Query('fromYear') fromYear: string, @Query('toYear') toYear: string, @Request() req: any) {
    return this.promotion.plan(this.ctx(req).schoolSlug, fromYear, toYear);
  }

  @Post('commit')
  @HttpCode(HttpStatus.OK)
  commit(@Body() dto: CommitDto, @Request() req: any) {
    return this.promotion.commit(this.ctx(req), dto.fromYear, dto.toYear, dto.decisions, dto.batchId);
  }

  @Post('batches/:id/finish')
  @HttpCode(HttpStatus.OK)
  finish(@Param('id') id: string, @Body() dto: FinishDto, @Request() req: any) {
    return this.promotion.finish(this.ctx(req), id, dto);
  }

  @Get('batches')
  batches(@Request() req: any) {
    return this.promotion.listBatches(this.ctx(req).schoolSlug);
  }

  @Post('batches/:id/undo')
  @HttpCode(HttpStatus.OK)
  undo(@Param('id') id: string, @Request() req: any) {
    return this.promotion.undo(this.ctx(req), id);
  }
}

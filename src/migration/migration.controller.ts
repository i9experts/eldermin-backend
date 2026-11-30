import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Request } from '@nestjs/common';
import { IsArray, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { MigrationService, ImportContext } from './migration.service';
import { Roles } from '../auth/decorators';
import { MODULES_ADMIN_ROLES } from '../auth/role-sets';
import { resolveAcademicYearFallback } from '../common/utils/academic-year.util';

class ImportRowsDto {
  @IsArray() rows: any[];
  @IsOptional() @IsObject() options?: Record<string, any>;
  @IsOptional() @IsString() @MaxLength(40) batchId?: string;
  @IsOptional() @IsString() @MaxLength(200) fileName?: string;
}

/**
 * Data migration: bring a school's records over from Fedena or Excel.
 * The browser reads the spreadsheet and maps its columns; rows arrive here
 * as JSON, are previewed, then committed in chunks under one batch that
 * can be undone. Admins only - imports touch fees, staff and marks.
 */
@Controller('migration')
@Roles(...MODULES_ADMIN_ROLES)
export class MigrationController {
  constructor(private readonly migration: MigrationService) {}

  private ctx(req: any): ImportContext {
    const schoolSlug = req?.user?.schoolSlug || req?.headers?.['x-school-slug'];
    if (!schoolSlug) throw new BadRequestException('School context is missing');
    return {
      schoolSlug,
      academicYear: req?.user?.academicYear || req?.headers?.['x-academic-year'] || resolveAcademicYearFallback(),
      userName: req?.user?.name || req?.user?.email || 'Admin',
      tenantId: req?.user?.tenantId,
    };
  }

  @Get('batches')
  batches(@Request() req: any) {
    return this.migration.listBatches(this.ctx(req).schoolSlug);
  }

  @Post('batches/:id/undo')
  @HttpCode(HttpStatus.OK)
  undo(@Param('id') id: string, @Request() req: any) {
    return this.migration.undo(id, this.ctx(req));
  }

  @Post(':type/preview')
  @HttpCode(HttpStatus.OK)
  preview(@Param('type') type: string, @Body() dto: ImportRowsDto, @Request() req: any) {
    return this.migration.preview(type, this.ctx(req), dto.rows, dto.options);
  }

  @Post(':type/commit')
  @HttpCode(HttpStatus.OK)
  commit(@Param('type') type: string, @Body() dto: ImportRowsDto, @Request() req: any) {
    return this.migration.commit(type, this.ctx(req), dto.rows, dto.options, dto.batchId, dto.fileName);
  }
}

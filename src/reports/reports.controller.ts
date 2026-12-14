import { BadRequestException, Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Request, Res } from '@nestjs/common';
import { ReportsService, ReportUser, EXPORT_LIMIT, PREVIEW_LIMIT } from './reports.service';
import { REPORT_BUILDER_ROLES } from './report-datasets';
import { Roles } from '../auth/decorators';

/**
 * Custom report builder: pick a dataset, columns, filters and grouping
 * from a fixed catalogue; preview, export to Excel, save, share and
 * schedule by email. What each role can see is decided per dataset and
 * field in report-datasets.ts.
 */
@Controller('reports')
@Roles(...REPORT_BUILDER_ROLES)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  private user(req: any): ReportUser {
    const u = req?.user || {};
    const schoolSlug = u.schoolSlug || req?.headers?.['x-school-slug'];
    if (!schoolSlug) throw new BadRequestException('School context is missing');
    return { userId: u.userId || u.sub, name: u.name || u.email, role: u.role || u.primaryRole, campusId: u.campusId, tenantId: u.tenantId, schoolSlug };
  }

  @Get('catalogue')
  catalogue(@Request() req: any) {
    return this.reports.catalogue(this.user(req).role);
  }

  @Get('values/:dataset/:field')
  values(@Param('dataset') dataset: string, @Param('field') field: string, @Request() req: any) {
    return this.reports.distinctValues(dataset, field, this.user(req));
  }

  @Post('run')
  @HttpCode(HttpStatus.OK)
  run(@Body() body: any, @Request() req: any) {
    return this.reports.run(body?.config, this.user(req), body?.export ? EXPORT_LIMIT : PREVIEW_LIMIT);
  }

  /** Same as run, as an .xlsx download - used for exports and emailing. */
  @Post('export')
  @HttpCode(HttpStatus.OK)
  async export(@Body() body: any, @Request() req: any, @Res() res: any) {
    const result = await this.reports.run(body?.config, this.user(req), EXPORT_LIMIT);
    const name = String(body?.name || 'Report').replace(/[^\w\- ]+/g, '').trim().slice(0, 80) || 'Report';
    const buf = this.reports.toWorkbook(name, result);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
    res.setHeader('X-Report-Rows', String(result.total));
    res.setHeader('X-Report-Truncated', String(result.truncated));
    res.send(buf);
  }

  @Get('saved')
  listSaved(@Request() req: any) {
    return this.reports.listSaved(this.user(req));
  }

  @Post('saved')
  createSaved(@Body() body: any, @Request() req: any) {
    return this.reports.createSaved(this.user(req), body);
  }

  @Patch('saved/:id')
  updateSaved(@Param('id') id: string, @Body() body: any, @Request() req: any) {
    return this.reports.updateSaved(id, this.user(req), body);
  }

  @Delete('saved/:id')
  deleteSaved(@Param('id') id: string, @Request() req: any) {
    return this.reports.deleteSaved(id, this.user(req));
  }

  @Get('saved/:id/run')
  runSaved(@Param('id') id: string, @Query('export') exp: string, @Request() req: any) {
    return this.reports.runSaved(id, this.user(req), exp === 'true' ? EXPORT_LIMIT : PREVIEW_LIMIT);
  }
}

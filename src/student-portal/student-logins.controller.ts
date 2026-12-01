import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Request } from '@nestjs/common';
import { IsArray, IsBoolean } from 'class-validator';
import { StudentLoginsService, StaffCtx } from './student-logins.service';
import { Roles } from '../auth/decorators';
import { STUDENTS_WRITE_ROLES } from '../auth/admin-role-sets';

class CreateLoginsDto { @IsArray() studentIds: string[]; }
class SetActiveDto { @IsBoolean() active: boolean; }

/** School-side management of students' own portal logins. */
@Controller('student-logins')
@Roles(...STUDENTS_WRITE_ROLES)
export class StudentLoginsController {
  constructor(private readonly logins: StudentLoginsService) {}

  private ctx(req: any): StaffCtx {
    const schoolSlug = req?.user?.schoolSlug || req?.headers?.['x-school-slug'];
    if (!schoolSlug) throw new BadRequestException('School context is missing');
    return { schoolSlug, tenantId: req?.user?.tenantId, institutionId: req?.user?.institutionId, user: req?.user };
  }

  @Get()
  list(@Query('grade') grade: string, @Query('section') section: string, @Request() req: any) {
    return this.logins.list(this.ctx(req), { grade, section });
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Body() dto: CreateLoginsDto, @Request() req: any) {
    return this.logins.create(this.ctx(req), dto.studentIds);
  }

  @Post(':studentId/reset-password')
  @HttpCode(HttpStatus.OK)
  reset(@Param('studentId') studentId: string, @Request() req: any) {
    return this.logins.resetPassword(this.ctx(req), studentId);
  }

  @Post(':studentId/active')
  @HttpCode(HttpStatus.OK)
  setActive(@Param('studentId') studentId: string, @Body() dto: SetActiveDto, @Request() req: any) {
    return this.logins.setActive(this.ctx(req), studentId, dto.active);
  }
}

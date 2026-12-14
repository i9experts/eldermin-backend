import {
  Controller, Get, Post, Put, Patch, Delete,
  Body, Param, Query, Request, HttpCode, HttpStatus,
  Res, UseInterceptors, UploadedFile, BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import type { Response } from 'express';
import { SyllabusService } from './syllabus.service';
import { ForumService } from './forum.service';
import {
  CreateSyllabusDto, UpdateSyllabusDto, MarkTopicDto, MarkSubTopicDto, ApproveSyllabusDto, CreateSloTemplateDto, SyllabusQueryDto,
  CreateLessonDto, UpdateLessonDto, DeleteLessonDto, SetPublishedDto,
  SetEnrollmentModeDto, EnrollStudentsDto,
  CreateForumThreadDto, CreateForumReplyDto, SetThreadModerationDto,
} from './dto/syllabus.dto';
import { STAFF_WRITE_ROLES, TEACHING_ADMIN_ROLES } from '../auth/role-sets';
import { RolesOrModuleManage } from '../roles/decorators/roles-or-module-manage.decorator';

@Controller('syllabus')
export class SyllabusController {
  constructor(private readonly service: SyllabusService, private readonly forumService: ForumService) {}

  @Get('dashboard')
  getDashboard(@Request() req: any, @Query('academicYear') academicYear?: string) {
    return this.service.getDashboard(req.user.tenantId, academicYear);
  }

  @Get('report/coverage')
  getCoverageReport(@Request() req: any, @Query() query: SyllabusQueryDto) {
    return this.service.getCoverageReport(req.user.tenantId, query);
  }

  /** GET /api/v1/syllabus/weekly-planner?teacherId=... - a teacher's real
   * "what am I teaching this week" view across every subject/class they're
   * assigned to, computed against the school's actual academic calendar. */
  @Get('weekly-planner')
  getTeacherWeeklyPlanner(@Request() req: any, @Query('teacherId') teacherId: string) {
    return this.service.getTeacherWeeklyPlanner(req.user.tenantId, req.user.schoolSlug, teacherId, req.user);
  }

  /** SLO Templates - reusable, sourced curriculum content applied to
   * *start* a new syllabus, never auto-applied silently. */
  @Get('slo-templates')
  listSloTemplates(@Request() req: any, @Query('subjectName') subjectName?: string, @Query('gradeLevel') gradeLevel?: string, @Query('framework') framework?: string) {
    return this.service.listSloTemplates(req.user.schoolSlug, subjectName, gradeLevel, framework);
  }

  /** GET /api/v1/syllabus/slo-templates/download-template - a blank
   * fill-in workbook, not a specific template's own id, so this must be
   * declared before the :id wildcard route below or it would be
   * swallowed as if "download-template" were an id. */
  @Get('slo-templates/download-template')
  downloadSloTemplateFillIn(@Res() res: Response) {
    const buffer = this.service.generateSloTemplateDownload();
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="slo-template-fill-in.xlsx"',
      'Content-Length': buffer.length,
    });
    res.status(HttpStatus.OK).end(buffer);
  }

  /** POST /api/v1/syllabus/slo-templates/parse-upload - parses a filled-in
   * workbook into units/topics, returns a preview only. Never saves
   * anything - the coordinator reviews the parsed result in the create
   * form before it becomes a real template. */
  @Post('slo-templates/parse-upload')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage() }))
  parseSloTemplateUpload(@UploadedFile() file: any) {
    if (!file) throw new BadRequestException('No file uploaded');
    return { units: this.service.parseSloTemplateUpload(file.buffer) };
  }

  @Get('slo-templates/:id')
  getSloTemplate(@Request() req: any, @Param('id') id: string) {
    return this.service.getSloTemplate(req.user.schoolSlug, id);
  }

  @Post('slo-templates')
  createSloTemplate(@Request() req: any, @Body() dto: CreateSloTemplateDto) {
    return this.service.createSloTemplate(req.user.schoolSlug, dto);
  }

  @Put('slo-templates/:id')
  updateSloTemplate(@Request() req: any, @Param('id') id: string, @Body() dto: Partial<CreateSloTemplateDto>) {
    return this.service.updateSloTemplate(req.user.schoolSlug, id, dto);
  }

  @Delete('slo-templates/:id')
  deleteSloTemplate(@Request() req: any, @Param('id') id: string) {
    return this.service.deleteSloTemplate(req.user.schoolSlug, id);
  }

  /** Real, mathematical week distribution of existing topics/sub-topics
   * across the term's actual available weeks - never invents content. */
  @Post(':id/generate-pacing-guide')
  generatePacingGuide(@Request() req: any, @Param('id') id: string) {
    return this.service.generatePacingGuide(req.user.tenantId, id);
  }

  /** AI-recommended assessment breakdown - a real recommendation, never
   * auto-applied, the coordinator reviews and can override before saving. */
  @Get('recommend-assessment-breakdown')
  recommendAssessmentBreakdown(@Query('subjectName') subjectName: string, @Query('gradeLevel') gradeLevel: string, @Query('framework') framework: string) {
    return this.service.recommendAssessmentBreakdown(subjectName, gradeLevel, framework);
  }

  @Get()
  findAll(@Request() req: any, @Query() query: SyllabusQueryDto) {
    return this.service.findAll(req.user.tenantId, query, req.user);
  }

  @Get(':id')
  findOne(@Request() req: any, @Param('id') id: string) {
    return this.service.findOne(req.user.tenantId, id, req.user);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(@Request() req: any, @Body() dto: CreateSyllabusDto) {
    return this.service.create(req.user.tenantId, req.user.institutionId, req.user.userId, req.user.name, dto, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Put(':id')
  update(@Request() req: any, @Param('id') id: string, @Body() dto: UpdateSyllabusDto) {
    return this.service.update(req.user.tenantId, id, dto, req.user);
  }

  @RolesOrModuleManage('academics', TEACHING_ADMIN_ROLES)
  @Delete(':id')
  remove(@Request() req: any, @Param('id') id: string) {
    return this.service.remove(req.user.tenantId, id);
  }

  @RolesOrModuleManage('academics', TEACHING_ADMIN_ROLES)
  @Patch(':id/approve')
  approve(@Request() req: any, @Param('id') id: string, @Body() dto: ApproveSyllabusDto) {
    return this.service.approve(req.user.tenantId, id, dto.approverName);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Patch(':id/mark-topic')
  markTopic(@Request() req: any, @Param('id') id: string, @Body() dto: MarkTopicDto) {
    return this.service.markTopic(req.user.tenantId, id, dto, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Patch(':id/mark-sub-topic')
  markSubTopic(@Request() req: any, @Param('id') id: string, @Body() dto: MarkSubTopicDto) {
    return this.service.markSubTopic(req.user.tenantId, id, dto, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Patch(':id/behind-schedule')
  setBehindSchedule(@Request() req: any, @Param('id') id: string, @Body('behind') behind: boolean) {
    return this.service.setBehindSchedule(req.user.tenantId, id, behind, req.user);
  }

  // ── LMS: lessons + publish ──────────────────────────────────
  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Post(':id/lessons')
  @HttpCode(HttpStatus.CREATED)
  addLesson(@Request() req: any, @Param('id') id: string, @Body() dto: CreateLessonDto) {
    return this.service.addLesson(req.user.tenantId, id, dto, req.user.name, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Patch(':id/lessons')
  updateLesson(@Request() req: any, @Param('id') id: string, @Body() dto: UpdateLessonDto) {
    return this.service.updateLesson(req.user.tenantId, id, dto, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Delete(':id/lessons')
  deleteLesson(@Request() req: any, @Param('id') id: string, @Body() dto: DeleteLessonDto) {
    return this.service.deleteLesson(req.user.tenantId, id, dto, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Patch(':id/publish')
  setPublished(@Request() req: any, @Param('id') id: string, @Body() dto: SetPublishedDto) {
    return this.service.setPublished(req.user.tenantId, id, dto.published, req.user.name, req.user);
  }

  // ── LMS Phase 1: explicit enrollment ────────────────────────────
  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Patch(':id/enrollment-mode')
  setEnrollmentMode(@Request() req: any, @Param('id') id: string, @Body() dto: SetEnrollmentModeDto) {
    return this.service.setEnrollmentMode(req.user.tenantId, id, dto.enrollmentMode, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Get(':id/enrollments')
  listEnrollments(@Request() req: any, @Param('id') id: string) {
    return this.service.listEnrollments(req.user.tenantId, id, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Post(':id/enrollments')
  @HttpCode(HttpStatus.CREATED)
  enrollStudents(@Request() req: any, @Param('id') id: string, @Body() dto: EnrollStudentsDto) {
    return this.service.enrollStudents(req.user.tenantId, req.user.schoolSlug, id, dto.studentIds, req.user.name, req.user);
  }

  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Delete(':id/enrollments/:studentId')
  unenrollStudent(@Request() req: any, @Param('id') id: string, @Param('studentId') studentId: string) {
    return this.service.unenrollStudent(req.user.tenantId, id, studentId, req.user);
  }

  // ── LMS Phase 4: course discussion forum (staff side) ───────────────
  // Read/post open to any staff role (same "broad-permissive backend
  // access" convention as the rest of this controller's reads) - the
  // thread/reply itself is scoped to this one syllabus already.
  @Get(':id/forum/threads')
  listForumThreads(@Request() req: any, @Param('id') id: string) {
    return this.forumService.listThreads(req.user.tenantId, id);
  }

  @Get('forum/threads/:threadId')
  getForumThread(@Request() req: any, @Param('threadId') threadId: string) {
    return this.forumService.getThread(req.user.tenantId, threadId);
  }

  @Post(':id/forum/threads')
  @HttpCode(HttpStatus.CREATED)
  createForumThread(@Request() req: any, @Param('id') id: string, @Body() dto: CreateForumThreadDto) {
    return this.forumService.createThread(
      req.user.tenantId, req.user.schoolSlug, id,
      { type: 'staff', id: req.user.userId, name: req.user.name }, dto.title, dto.body,
    );
  }

  @Post('forum/threads/:threadId/replies')
  @HttpCode(HttpStatus.CREATED)
  createForumReply(@Request() req: any, @Param('threadId') threadId: string, @Body() dto: CreateForumReplyDto) {
    return this.forumService.createReply(
      req.user.tenantId, req.user.schoolSlug, threadId,
      { type: 'staff', id: req.user.userId, name: req.user.name }, dto.body,
    );
  }

  // Moderation (pin/lock) is staff-only, scoped to the course's own
  // teacher or any other staff role - never a plain "any authenticated
  // user", hence @RolesOrModuleManage here but not on the read/post routes above.
  @RolesOrModuleManage('academics', STAFF_WRITE_ROLES, { allowModuleWide: true })
  @Patch('forum/threads/:threadId/moderate')
  setForumThreadModeration(@Request() req: any, @Param('threadId') threadId: string, @Body() dto: SetThreadModerationDto) {
    return this.forumService.setThreadModeration(req.user.tenantId, threadId, dto, req.user);
  }

  @Delete('forum/threads/:threadId')
  deleteForumThread(@Request() req: any, @Param('threadId') threadId: string) {
    return this.forumService.deleteThread(req.user.tenantId, threadId, {
      staff: req.user, author: { type: 'staff', id: req.user.userId, name: req.user.name },
    });
  }

  @Delete('forum/replies/:replyId')
  deleteForumReply(@Request() req: any, @Param('replyId') replyId: string) {
    return this.forumService.deleteReply(req.user.tenantId, replyId, {
      staff: req.user, author: { type: 'staff', id: req.user.userId, name: req.user.name },
    });
  }
}

import { Body, Controller, ForbiddenException, Get, HttpCode, HttpStatus, Param, Post, Query, Request, Res, UseInterceptors } from '@nestjs/common';
import type { Response } from 'express';
import { AllowNonStaff, Roles } from '../auth/decorators';
import { UserRole } from '../auth/roles.enum';
import { GuardianRefreshInterceptor } from '../parent-portal/guardian-refresh.interceptor';
import { ParentPortalService } from '../parent-portal/parent-portal.service';
import { StudentLoginsService } from './student-logins.service';

/**
 * The student portal: a student signed in with their own login sees their
 * own timetable, homework, results, quizzes, courses, attendance and school
 * notices. Every route reuses the parent-portal logic, fixed to the
 * signed-in student's own record (assertStudentAccess checks it again in
 * the service). Fees, medical, behaviour, PTM, consent and leave stay
 * parent-only.
 */
@AllowNonStaff()
@Roles(UserRole.STUDENT)
@Controller('student-portal')
@UseInterceptors(GuardianRefreshInterceptor)
export class StudentPortalController {
  constructor(private readonly service: ParentPortalService, private readonly logins: StudentLoginsService) {}

  private ctx(req: any) {
    const user = req?.user || {};
    const studentId = String(user.linkedStudentId || '');
    if (!studentId) throw new ForbiddenException('This login is not linked to a student');
    return { user, studentId, schoolSlug: user.schoolSlug, tenantId: user.tenantId, name: user.name || 'Student' };
  }

  @Get('me')
  me(@Request() req: any) { return this.logins.me(this.ctx(req).user); }

  @Get('timetable')
  timetable(@Request() req: any) { const c = this.ctx(req); return this.service.getTimetable(c.studentId, c.user, c.tenantId, c.schoolSlug); }

  @Get('datesheet')
  datesheet(@Request() req: any) { const c = this.ctx(req); return this.service.getDatesheet(c.studentId, c.user, c.schoolSlug); }

  @Get('homework')
  homework(@Request() req: any) { const c = this.ctx(req); return this.service.getHomework(c.studentId, c.user, c.tenantId, c.schoolSlug); }

  @Post('homework/:assignmentId/submit')
  @HttpCode(HttpStatus.CREATED)
  submitHomework(@Param('assignmentId') assignmentId: string, @Body() dto: { textResponse?: string; attachmentS3Keys?: string[] }, @Request() req: any) {
    const c = this.ctx(req);
    return this.service.submitHomework(c.studentId, assignmentId, c.user, c.tenantId, c.schoolSlug, { textResponse: dto?.textResponse, attachmentS3Keys: dto?.attachmentS3Keys });
  }

  @Get('class-diary')
  classDiary(@Request() req: any) { const c = this.ctx(req); return this.service.getClassDiary(c.studentId, c.user, c.tenantId, c.schoolSlug); }

  @Get('learning-resources')
  resources(@Request() req: any) { const c = this.ctx(req); return this.service.getLearningResources(c.studentId, c.user, c.tenantId, c.schoolSlug); }

  @Get('my-learning')
  myLearning(@Request() req: any) { const c = this.ctx(req); return this.service.getMyLearning(c.studentId, c.user, c.tenantId, c.schoolSlug); }

  @Get('syllabus')
  syllabus(@Request() req: any) { const c = this.ctx(req); return this.service.getSyllabus(c.studentId, c.user, c.tenantId, c.schoolSlug); }

  @Get('courses')
  courses(@Request() req: any) { const c = this.ctx(req); return this.service.getMyCourses(c.studentId, c.user, c.tenantId, c.schoolSlug); }

  @Post('lessons/progress')
  @HttpCode(HttpStatus.OK)
  lessonProgress(@Body() dto: { syllabusId: string; unitNo: number; topicNo: number; lessonNo: number; status: string }, @Request() req: any) {
    const c = this.ctx(req); return this.service.markLessonProgress(c.studentId, c.user, c.tenantId, c.schoolSlug, dto);
  }

  @Get('courses/:syllabusId/forum/threads')
  forumThreads(@Param('syllabusId') syllabusId: string, @Request() req: any) {
    const c = this.ctx(req); return this.service.listCourseForumThreads(c.studentId, c.user, c.tenantId, c.schoolSlug, syllabusId);
  }

  @Get('courses/:syllabusId/forum/threads/:threadId')
  forumThread(@Param('syllabusId') syllabusId: string, @Param('threadId') threadId: string, @Request() req: any) {
    const c = this.ctx(req); return this.service.getCourseForumThread(c.studentId, c.user, c.tenantId, c.schoolSlug, syllabusId, threadId);
  }

  @Post('courses/:syllabusId/forum/threads')
  @HttpCode(HttpStatus.CREATED)
  createThread(@Param('syllabusId') syllabusId: string, @Body() dto: any, @Request() req: any) {
    const c = this.ctx(req); return this.service.createCourseForumThread(c.studentId, c.user, c.tenantId, c.schoolSlug, syllabusId, dto);
  }

  @Post('courses/:syllabusId/forum/threads/:threadId/replies')
  @HttpCode(HttpStatus.CREATED)
  reply(@Param('syllabusId') syllabusId: string, @Param('threadId') threadId: string, @Body() dto: any, @Request() req: any) {
    const c = this.ctx(req); return this.service.createCourseForumReply(c.studentId, c.user, c.tenantId, c.schoolSlug, syllabusId, threadId, dto);
  }

  @Get('quizzes')
  quizzes(@Request() req: any) { const c = this.ctx(req); return this.service.listMyQuizzes(c.studentId, c.user, c.schoolSlug); }

  @Post('quizzes/start')
  @HttpCode(HttpStatus.CREATED)
  startQuiz(@Body() dto: { assessmentId: string; subject: string }, @Request() req: any) {
    const c = this.ctx(req); return this.service.startQuiz(c.studentId, c.user, c.schoolSlug, dto);
  }

  @Post('quizzes/:attemptId/submit')
  @HttpCode(HttpStatus.OK)
  submitQuiz(@Param('attemptId') attemptId: string, @Body() dto: { answers: any[] }, @Request() req: any) {
    const c = this.ctx(req); return this.service.submitQuiz(c.studentId, c.user, c.schoolSlug, attemptId, dto?.answers || []);
  }

  @Get('results')
  results(@Request() req: any) { const c = this.ctx(req); return this.service.getResults(c.studentId, c.user, c.schoolSlug); }

  @Get('term-report-cards')
  termReports(@Request() req: any) { const c = this.ctx(req); return this.service.getTermReportCards(c.studentId, c.user, c.schoolSlug); }

  @Get('results/:reportCardId/pdf')
  async resultPdf(@Param('reportCardId') reportCardId: string, @Request() req: any, @Res() res: Response) {
    const c = this.ctx(req);
    const access = await this.service.checkFeatureSuspended(c.schoolSlug, c.user, c.studentId, 'academic_progress_report');
    if (access.suspended) { res.status(HttpStatus.OK).json({ suspended: true, feature: 'academic_progress_report', reason: access.reason || null }); return; }
    const pdf = await this.service.downloadResultPdf(c.studentId, reportCardId, c.user, c.schoolSlug);
    res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="result-${reportCardId}.pdf"`, 'Content-Length': pdf.length });
    res.end(pdf);
  }

  @Get('attendance')
  attendance(@Query() query: any, @Request() req: any) { const c = this.ctx(req); return this.service.getAttendance(c.studentId, c.user, c.schoolSlug, query); }

  @Get('library')
  library(@Request() req: any) { const c = this.ctx(req); return this.service.getLibrary(c.studentId, c.user, c.tenantId); }

  @Get('circulars')
  circulars(@Request() req: any) { const c = this.ctx(req); return this.service.getCirculars(c.schoolSlug, c.user); }

  @Post('circulars/:id/acknowledge')
  @HttpCode(HttpStatus.OK)
  acknowledge(@Param('id') id: string, @Request() req: any) { const c = this.ctx(req); return this.service.acknowledgeCircular(id, c.user, c.schoolSlug, c.name); }

  @Get('events')
  events(@Query() query: any, @Request() req: any) { const c = this.ctx(req); return this.service.getEvents(c.schoolSlug, query, c.user); }

  @Get('gamification/summary')
  gamification(@Request() req: any) { const c = this.ctx(req); return this.service.getMyGamificationSummary(c.studentId, c.user, c.schoolSlug); }
}

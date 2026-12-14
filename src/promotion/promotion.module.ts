import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { PromotionController } from './promotion.controller';
import { PromotionService } from './promotion.service';
import { PromotionBatch, PromotionBatchSchema } from './promotion-batch.schema';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { AcademicHistoryRecord, AcademicHistoryRecordSchema } from '../students/schemas/academic-history-record.schema';
import { AcademicYear, AcademicYearSchema, Campus, CampusSchema, Grade, GradeSchema } from '../organization/schemas/organization.schema';
import { ReportCard, ReportCardSchema } from '../assessments/schemas/assessment.schema';
import { TermReportCard, TermReportCardSchema } from '../assessments/schemas/term-report-card.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: PromotionBatch.name, schema: PromotionBatchSchema },
      { name: Student.name, schema: StudentSchema },
      { name: AcademicHistoryRecord.name, schema: AcademicHistoryRecordSchema },
      { name: AcademicYear.name, schema: AcademicYearSchema },
      { name: Grade.name, schema: GradeSchema },
      { name: Campus.name, schema: CampusSchema },
      { name: ReportCard.name, schema: ReportCardSchema },
      { name: TermReportCard.name, schema: TermReportCardSchema },
    ]),
  ],
  controllers: [PromotionController],
  providers: [PromotionService],
})
export class PromotionModule {}

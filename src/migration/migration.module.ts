import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { MigrationController } from './migration.controller';
import { MigrationService } from './migration.service';
import { ImportBatch, ImportBatchSchema } from './import-batch.schema';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { Invoice, InvoiceSchema, Payment, PaymentSchema } from '../finance/schemas/finance.schema';
import { AcademicYear, AcademicYearSchema, Campus, CampusSchema } from '../organization/schemas/organization.schema';
import { Staff, StaffSchema } from '../modules/hr/schemas/staff.schema';
import { Assessment, AssessmentSchema, MarkEntry, MarkEntrySchema } from '../assessments/schemas/assessment.schema';
import { FinanceModule } from '../finance/finance.module';
import { HrModule } from '../modules/hr/hr.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ImportBatch.name, schema: ImportBatchSchema },
      { name: Student.name, schema: StudentSchema },
      { name: Invoice.name, schema: InvoiceSchema },
      { name: Payment.name, schema: PaymentSchema },
      { name: AcademicYear.name, schema: AcademicYearSchema },
      { name: Campus.name, schema: CampusSchema },
      { name: Staff.name, schema: StaffSchema },
      { name: Assessment.name, schema: AssessmentSchema },
      { name: MarkEntry.name, schema: MarkEntrySchema },
    ]),
    FinanceModule,
    HrModule,
  ],
  controllers: [MigrationController],
  providers: [MigrationService],
})
export class MigrationModule {}

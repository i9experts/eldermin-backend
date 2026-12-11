import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { SavedReport, SavedReportSchema } from './saved-report.schema';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { StudentAttendance, StudentAttendanceSchema } from '../students/schemas/student-supporting.schema';
import { Staff, StaffSchema } from '../modules/hr/schemas/staff.schema';
import { Invoice, InvoiceSchema, Payment, PaymentSchema } from '../finance/schemas/finance.schema';
import { MarkEntry, MarkEntrySchema } from '../assessments/schemas/assessment.schema';
import { Applicant, ApplicantSchema } from '../admissions/schemas/applicant.schema';
import { Campus, CampusSchema } from '../organization/schemas/organization.schema';
import { Tenant, TenantSchema } from '../modules/organization/schemas/tenant.schema';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: SavedReport.name, schema: SavedReportSchema },
      { name: Student.name, schema: StudentSchema },
      { name: StudentAttendance.name, schema: StudentAttendanceSchema },
      { name: Staff.name, schema: StaffSchema },
      { name: Invoice.name, schema: InvoiceSchema },
      { name: Payment.name, schema: PaymentSchema },
      { name: MarkEntry.name, schema: MarkEntrySchema },
      { name: Applicant.name, schema: ApplicantSchema },
      { name: Campus.name, schema: CampusSchema },
      { name: Tenant.name, schema: TenantSchema },
    ]),
    EmailModule,
  ],
  controllers: [ReportsController],
  providers: [ReportsService],
})
export class ReportsModule {}

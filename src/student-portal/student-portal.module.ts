import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { StudentPortalController } from './student-portal.controller';
import { StudentLoginsController } from './student-logins.controller';
import { StudentLoginsService } from './student-logins.service';
import { ParentPortalModule } from '../parent-portal/parent-portal.module';
import { GuardianRefreshInterceptor } from '../parent-portal/guardian-refresh.interceptor';
import { Student, StudentSchema } from '../students/schemas/student.schema';
import { User, UserSchema } from '../modules/organization/schemas/user.schema';
import { Tenant, TenantSchema } from '../modules/organization/schemas/tenant.schema';

@Module({
  imports: [
    ParentPortalModule,
    MongooseModule.forFeature([
      { name: Student.name, schema: StudentSchema },
      { name: User.name, schema: UserSchema },
      { name: Tenant.name, schema: TenantSchema },
    ]),
  ],
  controllers: [StudentPortalController, StudentLoginsController],
  providers: [StudentLoginsService, GuardianRefreshInterceptor],
})
export class StudentPortalModule {}

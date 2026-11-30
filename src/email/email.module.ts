import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { EmailController } from './email.controller';
import { EmailService } from './email.service';
import { WhatsAppService } from './whatsapp.service';
import { SmsService } from './sms.service';
import { SmsController } from './sms.controller';
import { SmsLog, SmsLogSchema, SmsSettings, SmsSettingsSchema } from './schemas/sms.schema';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: SmsLog.name, schema: SmsLogSchema },
      { name: SmsSettings.name, schema: SmsSettingsSchema },
    ]),
  ],
  controllers: [EmailController, SmsController],
  providers: [EmailService, WhatsAppService, SmsService],
  exports: [EmailService, WhatsAppService, SmsService],
})
export class EmailModule {}

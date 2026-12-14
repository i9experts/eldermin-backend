import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

// Every SMS attempt, sent or not, so a school can see what actually went
// out (and why something didn't) instead of guessing.
export type SmsLogDocument = SmsLog & Document;

@Schema({ timestamps: true, collection: 'sms_logs' })
export class SmsLog {
  @Prop({ index: true }) schoolSlug?: string;
  @Prop({ required: true }) to: string;
  @Prop({ required: true }) message: string;
  @Prop({ required: true, enum: ['sent', 'failed'] }) status: string;
  @Prop() provider?: string;
  @Prop() providerMessageId?: string;
  @Prop() error?: string;
  // What triggered it, e.g. 'fee_reminder', 'test', or
  // 'absence:<studentId>:<yyyy-mm-dd>' (also used to avoid duplicates).
  @Prop({ index: true }) context?: string;
}
export const SmsLogSchema = SchemaFactory.createForClass(SmsLog);
SmsLogSchema.index({ schoolSlug: 1, createdAt: -1 });

// Per-school opt-in for automatic SMS (each message costs money).
export type SmsSettingsDocument = SmsSettings & Document;

@Schema({ timestamps: true, collection: 'sms_settings' })
export class SmsSettings {
  @Prop({ required: true, unique: true }) schoolSlug: string;
  @Prop({ default: false }) absenceAlerts: boolean;
  @Prop({ default: false }) lateAlerts: boolean;
}
export const SmsSettingsSchema = SchemaFactory.createForClass(SmsSettings);

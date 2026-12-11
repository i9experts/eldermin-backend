import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export type SavedReportDocument = SavedReport & Document;

/** A custom report built in the Report Builder, optionally emailed on a schedule. */
@Schema({ timestamps: true, collection: 'saved_reports' })
export class SavedReport {
  @Prop({ required: true, index: true }) schoolSlug: string;
  @Prop({ required: true, maxlength: 120 }) name: string;
  @Prop({ maxlength: 500 }) description: string;
  @Prop({ required: true }) dataset: string;
  /** The ReportConfig (columns, filters, sort, grouping) - validated on every run. */
  @Prop({ type: Object, required: true }) config: Record<string, any>;
  /** Visible to everyone who can use this dataset; otherwise only to its owner. */
  @Prop({ default: false }) shared: boolean;
  @Prop({ required: true }) ownerId: string;
  @Prop() ownerName: string;
  /**
   * The owner's access when they last saved it. Scheduled runs use this,
   * so an emailed report never shows more than its owner could see.
   */
  @Prop({ type: Object, default: {} }) ownerScope: { role?: string; campusId?: string; tenantId?: string };
  @Prop({
    type: {
      _id: false,
      enabled: { type: Boolean, default: false },
      frequency: { type: String, enum: ['daily', 'weekly', 'monthly'] },
      dayOfWeek: Number, // 0 = Sunday
      dayOfMonth: Number, // 1-28
      hour: Number, // 0-23, school-local
      recipients: [String],
      nextRunAt: Date,
      lastRunAt: Date,
      lastStatus: String,
    },
    default: { enabled: false },
  })
  schedule: {
    enabled: boolean; frequency?: 'daily' | 'weekly' | 'monthly'; dayOfWeek?: number; dayOfMonth?: number; hour?: number;
    recipients?: string[]; nextRunAt?: Date; lastRunAt?: Date; lastStatus?: string;
  };
}
export const SavedReportSchema = SchemaFactory.createForClass(SavedReport);
SavedReportSchema.index({ 'schedule.enabled': 1, 'schedule.nextRunAt': 1 });

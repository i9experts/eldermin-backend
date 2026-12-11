import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export const PROMOTION_ACTIONS = ['promote', 'retain', 'graduate'] as const;
export type PromotionAction = typeof PROMOTION_ACTIONS[number];

export interface StudentPlacement {
  grade: string;
  section: string;
  rollNumber: string;
  academicYear: string;
  status: string;
}

export type PromotionBatchDocument = PromotionBatch & Document;

/**
 * One year-end promotion run (e.g. 2025-26 → 2026-27). Keeps every
 * student's placement before and after, so the run can be undone for
 * any student nobody has changed since.
 */
@Schema({ timestamps: true, collection: 'promotion_batches' })
export class PromotionBatch {
  @Prop({ required: true, index: true }) schoolSlug: string;
  @Prop({ required: true }) fromYear: string;
  @Prop({ required: true }) toYear: string;
  @Prop({ enum: ['in_progress', 'completed', 'undone'], default: 'in_progress' }) status: string;
  @Prop({ default: 0 }) promoted: number;
  @Prop({ default: 0 }) retained: number;
  @Prop({ default: 0 }) graduated: number;
  @Prop({ enum: ['alphabetical', 'keep', 'clear'] }) rollNumbers: string;
  @Prop({ default: false }) madeCurrent: boolean;
  @Prop({
    type: [{
      _id: false,
      studentId: String,
      name: String,
      action: String,
      before: Object,
      after: Object,
      historyRecordId: String,
    }],
    default: [],
  })
  changes: { studentId: string; name: string; action: PromotionAction; before: StudentPlacement; after: StudentPlacement; historyRecordId?: string }[];
  @Prop({ type: [String], default: [] }) notes: string[];
  @Prop() createdBy: string;
  @Prop() completedAt: Date;
  @Prop() undoneAt: Date;
  @Prop() undoneBy: string;
}
export const PromotionBatchSchema = SchemaFactory.createForClass(PromotionBatch);
PromotionBatchSchema.index({ schoolSlug: 1, createdAt: -1 });

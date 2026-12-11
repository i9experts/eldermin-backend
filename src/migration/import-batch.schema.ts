import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

export const IMPORT_TYPES = ['opening_dues', 'fee_history', 'staff', 'guardians', 'marks'] as const;
export type ImportType = typeof IMPORT_TYPES[number];

export type ImportBatchDocument = ImportBatch & Document;

/**
 * One data-migration import (a spreadsheet brought over from Fedena or a
 * school's own Excel records). Every record it creates carries this
 * batch's id, so the whole import can be reviewed and undone.
 */
@Schema({ timestamps: true, collection: 'import_batches' })
export class ImportBatch {
  @Prop({ required: true, index: true }) schoolSlug: string;
  @Prop({ required: true, enum: IMPORT_TYPES }) type: string;
  @Prop() fileName: string;
  @Prop({ enum: ['committed', 'undone'], default: 'committed' }) status: string;
  @Prop({ default: 0 }) created: number;
  @Prop({ default: 0 }) skipped: number;
  @Prop({ default: 0 }) failed: number;
  /** Fee imports: total amount brought in (dues, or amount collected). */
  @Prop({ default: 0 }) totalAmount: number;
  /** Running counter used to give imported invoices/receipts unique numbers. */
  @Prop({ default: 0 }) seq: number;
  @Prop({ type: Object, default: {} }) options: Record<string, any>;
  @Prop({ type: [String], default: [] }) notes: string[];
  @Prop() createdBy: string;
  @Prop() undoneAt: Date;
  @Prop() undoneBy: string;
}
export const ImportBatchSchema = SchemaFactory.createForClass(ImportBatch);
ImportBatchSchema.index({ schoolSlug: 1, createdAt: -1 });

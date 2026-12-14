import { Transform } from 'class-transformer';
import { IsMongoId, IsString, Length } from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** POST /parent-portal/threads. staffName / studentName are not accepted: the server derives them from the DB. */
export class CreateParentThreadDto {
  @IsMongoId() studentId: string;
  @IsMongoId() staffId: string;
  @Transform(trim) @IsString() @Length(1, 200) subject: string;
  @Transform(trim) @IsString() @Length(1, 5000) firstMessage: string;
}

/** POST /parent-portal/threads/:id/messages */
export class ParentThreadMessageDto {
  @Transform(trim) @IsString() @Length(1, 5000) body: string;
}

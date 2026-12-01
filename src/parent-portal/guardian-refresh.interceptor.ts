import { CallHandler, ExecutionContext, Injectable, NestInterceptor, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { authStateCheckEnabled } from '../modules/auth/auth-state.service';
import { User, UserDocument } from '../modules/organization/schemas/user.schema';

/**
 * A parent's JWT carries guardianOfStudentIds as they were at login, so a
 * newly linked child stayed invisible (and an unlinked one stayed
 * accessible) until the token expired. For parent callers this re-reads the
 * list from the user record on every request and swaps it onto req.user, so
 * every existing assertStudentAccess / getGuardianStudentIds check sees the
 * current links. Deactivated accounts are rejected immediately. Student
 * logins get the same treatment for their linked student record.
 */
@Injectable()
export class GuardianRefreshInterceptor implements NestInterceptor {
  constructor(@InjectModel(User.name) private userModel: Model<UserDocument>) {}

  async intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest();
    const user = req?.user;
    const role = user && (user.role || user.primaryRole);
    if (user && role === 'student' && user.userId) {
      // Same idea for a student's own login: the link to their student
      // record, deactivation and sign-out-everywhere take effect on the next
      // request, and a student who has left can't keep using an old token.
      const fresh: any = await this.userModel.findById(user.userId).select('linkedStudentId isActive tokenVersion').lean();
      if (!fresh || fresh.isActive === false || !fresh.linkedStudentId) throw new UnauthorizedException('This account is no longer active.');
      if (authStateCheckEnabled()) {
        const tokenTv = Number.isInteger(user.tv) ? user.tv : 0;
        const userTv = Number.isInteger(fresh.tokenVersion) ? fresh.tokenVersion : 0;
        if (tokenTv !== userTv) throw new UnauthorizedException('Your session has ended. Please sign in again.');
      }
      const student: any = await this.userModel.db.collection('students').findOne({ _id: fresh.linkedStudentId }, { projection: { status: 1 } });
      if (!student || student.status !== 'active') throw new UnauthorizedException('This student account is no longer active.');
      user.linkedStudentId = String(fresh.linkedStudentId);
    }
    if (user && role === 'parent' && user.userId) {
      const fresh: any = await this.userModel.findById(user.userId).select('guardianOfStudentIds isActive tokenVersion').lean();
      if (!fresh || fresh.isActive === false) throw new UnauthorizedException('This account is no longer active.');
      // S3: same version rule as the JWT strategy, but evaluated on this request's own fresh read
      // (no extra query, no cache lag on parent-portal routes). Kill switch applies here too.
      if (authStateCheckEnabled()) {
        const tokenTv = Number.isInteger(user.tv) ? user.tv : 0;
        const userTv = Number.isInteger(fresh.tokenVersion) ? fresh.tokenVersion : 0;
        if (tokenTv !== userTv) throw new UnauthorizedException('Your session has ended. Please sign in again.');
      }
      user.guardianOfStudentIds = (fresh.guardianOfStudentIds || []).map((id: any) => String(id));
    }
    return next.handle();
  }
}

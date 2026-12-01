import { Injectable, UnauthorizedException, ForbiddenException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { User, UserDocument } from '../organization/schemas/user.schema';
import { Tenant, TenantDocument } from '../organization/schemas/tenant.schema';
import { Staff, StaffDocument } from '../hr/schemas/staff.schema';
import { Campus, CampusDocument } from '../../organization/schemas/organization.schema';
import { TeacherProfile, TeacherProfileDocument } from '../teaching/schemas/teacher-profile.schema';
import { Reseller, ResellerDocument } from '../../resellers/schemas/reseller.schema';
import { PlatformRole, PlatformRoleDocument } from '../../super-admin/schemas/platform-role.schema';
import { UsageLog, UsageLogDocument } from '../../super-admin/schemas/super-admin.schema';
import { OnboardingSession, OnboardingSessionDocument } from '../../onboarding/schemas/onboarding-session.schema';
import { recordLoginUsage } from '../../common/utils/usage-log.util';
import { UploadService } from '../../upload/upload.service';
import { RolesService } from '../../roles/roles.service';
import { EmailService } from '../../email/email.service';
import { UserRole } from '../../auth/roles.enum';
import { idForms } from '../../common/utils/id-forms.util';
import { AuthStateService } from './auth-state.service';

// Compared against when no active account matches the e-mail, so an unknown or
// deactivated account costs the same as a wrong password (no timing oracle).
import { SCHOOL_SUSPENDED_MESSAGE, schoolSuspendedException } from '../../common/constants/school-suspended';
export { SCHOOL_SUSPENDED_MESSAGE };

const DUMMY_BCRYPT_HASH = bcrypt.hashSync('not-a-real-password-for-timing-only', 10);

@Injectable()
export class AuthService {
  constructor(
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Tenant.name) private tenantModel: Model<TenantDocument>,
    @InjectModel(Staff.name) private staffModel: Model<StaffDocument>,
    @InjectModel(Campus.name) private campusModel: Model<CampusDocument>,
    @InjectModel(TeacherProfile.name) private teacherProfileModel: Model<TeacherProfileDocument>,
    @InjectModel(Reseller.name) private resellerModel: Model<ResellerDocument>,
    @InjectModel(PlatformRole.name) private platformRoleModel: Model<PlatformRoleDocument>,
    @InjectModel(UsageLog.name) private usageLogModel: Model<UsageLogDocument>,
    @InjectModel(OnboardingSession.name) private onboardingSessionModel: Model<OnboardingSessionDocument>,
    private jwtService: JwtService,
    private uploadService: UploadService,
    private rolesService: RolesService,
    private emailService: EmailService,
    private authState: AuthStateService,
  ) {}

  /** Platform-level mirror of RolesService.getPermissionsForUser, kept as
   * a tiny local method rather than importing PlatformStaffService/
   * SuperAdminModule here to avoid coupling AuthModule to the much larger
   * Super Admin module just for this one lookup. Null for a super_admin
   * with no customPlatformRoleId (today's single account, and anyone
   * created without a restricted role) - fully unrestricted, exactly as
   * before this feature existed. */
  private async getPlatformPermissionsForUser(userId: any): Promise<string[] | undefined> {
    const user = await this.userModel.findById(userId).select('customPlatformRoleId').lean();
    if (!user?.customPlatformRoleId) return undefined;
    const role = await this.platformRoleModel.findById(user.customPlatformRoleId).select('moduleAccess').lean();
    if (!role) return undefined;
    const perms: string[] = [];
    for (const m of role.moduleAccess || []) {
      const prefix = m.subTabKey ? `${m.tabKey}:${m.subTabKey}` : m.tabKey;
      perms.push(`${prefix}:view`);
      if (m.level === 'manage') perms.push(`${prefix}:manage`);
    }
    return perms;
  }

  /** Looks up everything needed for campus/department/class-teacher
   * scoping - shared by login (embeds it into the JWT payload) and
   * getMe (so the frontend can actually see this about itself; without
   * this, campusId/department/classTeacherOfGradeName were only ever on
   * the JWT and getMe never surfaced them, leaving the frontend with no
   * way to know its own scope at all despite the backend enforcing it). */
  private async resolveScopeFieldsForUser(userId: any, schoolSlug?: string | null) {
    // A removed / deactivated Staff row (isActive=false) no longer contributes campus,
    // department, class-teacher or cluster scope: this is what strips staff scope from a
    // demoted shared account. (Matches both string and ObjectId userId storage.)
    const staffRecord = await this.staffModel.findOne({ userId: idForms(userId), isActive: { $ne: false } }).select('supervisedClusterIds isBoardLevel campusId department').lean();
    const supervisedClusterIds = staffRecord?.supervisedClusterIds?.map((id: any) => id.toString()) || undefined;
    const isBoardLevel = staffRecord?.isBoardLevel || undefined;
    let campusId = staffRecord?.campusId?.toString() || undefined;
    const department = staffRecord?.department || undefined;

    let classTeacherOfGradeId: string | undefined;
    let classTeacherOfGradeName: string | undefined;
    let classTeacherOfSectionName: string | undefined;
    // Every class-teacher section this teacher holds - a teacher can
    // legitimately be class teacher of more than one section (common in
    // Early Years, where one lead teacher often covers 2-3 small
    // sections). classTeacherOfGradeName/SectionName above stay as the
    // first one, for any caller not yet migrated to this array.
    let classTeacherAssignments: Array<{ gradeId: string; gradeName: string; sectionId: string; sectionName: string; name: string }> | undefined;
    // Not just the isClassTeacher: true lookup above was ever run - a
    // teacher's own subjectsCanTeach/gradeLevelsCanTeach (admin-assigned
    // on their Teaching Profile) were never surfaced anywhere a teacher
    // could read their own scope, so the Question Bank and Syllabus
    // forms had no way to filter the subject/grade pickers down to what
    // was actually assigned to them.
    let subjectsCanTeach: string[] | undefined;
    let gradeLevelsCanTeach: string[] | undefined;
    // Staff-portal (teacher app) identity - additive. The web ignores these.
    const staffId: string | undefined = staffRecord ? String((staffRecord as any)._id) : undefined;
    let teacherProfileId: string | undefined;
    if (staffRecord) {
      const teacherProfile = await this.teacherProfileModel
        .findOne({ staffId: (staffRecord as any)._id })
        .select('_id isClassTeacher classTeacherOfGradeId classTeacherOfGradeName classTeacherOfSectionName classTeacherAssignments subjectsCanTeach gradeLevelsCanTeach')
        .lean();
      if (teacherProfile?.isClassTeacher) {
        classTeacherOfGradeId = teacherProfile?.classTeacherOfGradeId || undefined;
        classTeacherOfGradeName = teacherProfile?.classTeacherOfGradeName || undefined;
        classTeacherOfSectionName = teacherProfile?.classTeacherOfSectionName || undefined;
        classTeacherAssignments = teacherProfile?.classTeacherAssignments?.length ? teacherProfile.classTeacherAssignments : undefined;
      }
      subjectsCanTeach = teacherProfile?.subjectsCanTeach?.length ? teacherProfile.subjectsCanTeach : undefined;
      gradeLevelsCanTeach = teacherProfile?.gradeLevelsCanTeach?.length ? teacherProfile.gradeLevelsCanTeach : undefined;
      // The class-teacher lookup above is no longer filtered, so the profile
      // id is available for every teacher (staff-portal identity, additive).
      teacherProfileId = teacherProfile ? String((teacherProfile as any)._id) : undefined;
    }

    if (!campusId && schoolSlug) {
      const campuses = await this.campusModel.find({ schoolSlug, isActive: true }).select('_id').limit(2).lean();
      if (campuses.length === 1) campusId = String(campuses[0]._id);
    }

    return {
      campusId, department, supervisedClusterIds, isBoardLevel,
      classTeacherOfGradeId, classTeacherOfGradeName, classTeacherOfSectionName, classTeacherAssignments,
      subjectsCanTeach, gradeLevelsCanTeach, staffId, teacherProfileId,
    };
  }

  async login(email: string, password: string, slug?: string) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const query: any = { email: email.toLowerCase().trim(), isActive: true };
    if (slug) query.schoolSlug = slug.toLowerCase();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user: any = await this.userModel.findOne(query).lean();
    if (!user) {
      // Unknown OR deactivated account (the query requires isActive:true): do the same
      // bcrypt work as a wrong password so neither the message nor the timing tells them apart.
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH);
      throw new UnauthorizedException('Invalid credentials');
    }

    // Support both passwordHash (new schema) and password (legacy)
    const hash = user.passwordHash || user.password;
    if (!hash) throw new UnauthorizedException('Invalid credentials');
    const valid = await bcrypt.compare(password, hash);
    if (!valid) throw new UnauthorizedException('Invalid credentials');

    return this.issueLoginSession(user, slug);
  }

  /**
   * Student sign-in: school code (the tenant slug) + Student ID (their GR
   * / admission number, however it's typed) + password. Students rarely
   * have an email, so their accounts use `username` instead; see
   * StudentLoginsService for how those accounts are created.
   */
  async loginStudent(schoolCode: string, studentLogin: string, password: string) {
    const tenant: any = await this.tenantModel.findOne({ slug: String(schoolCode || '').toLowerCase().trim() }).lean();
    const username = normalizeStudentUsername(studentLogin);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user: any = tenant && username
      ? await this.userModel.findOne({ tenantId: tenant._id, username, primaryRole: 'student', isActive: true }).lean()
      : null;
    if (!user) {
      await bcrypt.compare(password, DUMMY_BCRYPT_HASH); // same timing as a wrong password
      throw new UnauthorizedException('Invalid school code, Student ID or password');
    }
    const valid = await bcrypt.compare(password, user.passwordHash || '');
    if (!valid) throw new UnauthorizedException('Invalid school code, Student ID or password');
    // A student who has left (graduated, transferred...) can't sign in, even if nobody disabled the login.
    const student: any = user.linkedStudentId
      ? await this.userModel.db.collection('students').findOne({ _id: user.linkedStudentId }, { projection: { status: 1 } })
      : null;
    if (!student || student.status !== 'active') throw new UnauthorizedException('This student account is no longer active. Please contact the school.');
    return this.issueLoginSession(user, tenant.slug);
  }

  /**
   * Everything after the credential check: tenant resolution, scope
   * fields, permissions and the signed session. Shared by email login and
   * student (school code + Student ID) login, so both issue identical
   * sessions.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async issueLoginSession(user: any, slug?: string) {
    const role = user.primaryRole || user.role;

    // Eldermin Partner Network — Reseller Portal v1. A reseller_admin/
    // reseller_support account is platform-level, same as super_admin: it
    // has no school Tenant at all, so the normal tenant-resolution path
    // below (and everything scoped by schoolSlug/campusId) doesn't apply.
    // Short-circuit into a dedicated, much smaller response shape instead.
    if (role === UserRole.RESELLER_ADMIN || role === UserRole.RESELLER_SUPPORT) {
      if (user.isActive === false) throw new ForbiddenException('Account suspended');
      const reseller = user.resellerId
        ? await this.resellerModel.findById(user.resellerId).lean()
        : null;
      if (!reseller) throw new ForbiddenException('Your partner account is not linked to a reseller. Contact Eldermin support.');
      if (reseller.status === 'suspended' || reseller.status === 'terminated') {
        throw new ForbiddenException(`This partner account is ${reseller.status}.`);
      }

      await this.userModel.findByIdAndUpdate(user._id, { lastLoginAt: new Date() });
      const name = user.name || `${user.profile?.firstName || ''} ${user.profile?.lastName || ''}`.trim();

      const payload = {
        sub: user._id.toString(),
        role,
        name,
        resellerId: String(reseller._id),
        tv: Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0,
      };

      return {
        accessToken: this.jwtService.sign(payload),
        user: {
          id: user._id,
          name,
          email: user.email,
          role,
          avatarUrl: user.profile?.avatarUrl || null,
          resellerId: String(reseller._id),
        },
        reseller: {
          id: reseller._id,
          name: reseller.name,
          slug: reseller.slug,
          tier: reseller.tier,
          track: reseller.track,
          status: reseller.status,
        },
      };
    }

    // Try to resolve tenant — fall back gracefully if none exists yet
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let tenant: any = null;
    const slugToUse = slug || user.schoolSlug;
    if (user.tenantId) {
      tenant = await this.tenantModel.findById(user.tenantId).lean();
    } else if (slugToUse) {
      tenant = await this.tenantModel.findOne({ slug: slugToUse }).lean();
    }
    if (tenant?.status === 'suspended') throw schoolSuspendedException();

    const tenantId = tenant?._id?.toString() || user.tenantId?.toString() || slugToUse || user._id.toString();

    await this.userModel.findByIdAndUpdate(user._id, { lastLoginAt: new Date() });

    const name = user.name || `${user.profile?.firstName || ''} ${user.profile?.lastName || ''}`.trim();
    const activeModules = tenant?.activeModules || ['organization'];

    const schoolSlug = tenant?.slug || slugToUse || null;
    await recordLoginUsage(this.usageLogModel, schoolSlug);

    // Setup Wizard gating: Tenant.isSetupComplete defaults to false and is
    // only ever flipped true by the self-service wizard's own completion
    // step (OnboardingService.complete). A school Super Admin activates
    // directly (CRM "Activate Institution") never goes through that wizard
    // at all - Super Admin already does the equivalent setup work itself -
    // so isSetupComplete sits stuck at false forever for every one of
    // those schools, and the frontend would otherwise keep showing the
    // Setup Wizard link/button on an already fully-active account with no
    // real wizard step left to complete. An OnboardingSession document
    // only ever gets created by the self-service signup flow
    // (OnboardingService.register) - its absence is a reliable signal that
    // this school was never meant to see the wizard in the first place,
    // regardless of the stored flag's value.
    const isSetupComplete = tenant?.isSetupComplete === true
      || !(schoolSlug && await this.onboardingSessionModel.exists({ schoolSlug }));
    const permissions = await this.rolesService.getPermissionsForUser(user._id.toString());
    // Only ever computed for super_admin - every other role has no
    // customPlatformRoleId and this resolves to undefined for them,
    // same "absent means unaffected" convention as permissions above.
    const platformPermissions = role === UserRole.SUPER_ADMIN
      ? await this.getPlatformPermissionsForUser(user._id)
      : undefined;

    // Cluster/region scoping (large multi-campus networks only) - most
    // users have no Staff record with this set, in which case both
    // fields are simply absent from the token and every existing
    // permission check continues to work exactly as before.
    // Also carries campus/department scoping for the campus- and
    // department-level access model - the JWT strategy already reads
    // payload.campusId, but until now nothing ever put it on the
    // payload, so every logged-in user's campusId was silently
    // undefined regardless of their actual Staff assignment.
    const scopeFields = await this.resolveScopeFieldsForUser(user._id, schoolSlug);
    const {
      supervisedClusterIds, isBoardLevel, department,
      classTeacherOfGradeId, classTeacherOfGradeName, classTeacherOfSectionName, classTeacherAssignments,
      subjectsCanTeach, gradeLevelsCanTeach, staffId, teacherProfileId,
    } = scopeFields;
    const campusId = scopeFields.campusId;

    const payload = {
      sub: user._id.toString(),
      tv: Number.isInteger(user.tokenVersion) ? user.tokenVersion : 0, // S3 session version
      tenantId,
      institutionId: (user.institutionId || tenant?._id || user.tenantId)?.toString(),
      role,
      name,
      schoolSlug,
      activeModules,
      supervisedClusterIds,
      isBoardLevel,
      campusId,
      department,
      classTeacherOfGradeId,
      classTeacherOfGradeName,
      classTeacherOfSectionName,
      classTeacherAssignments,
      // The subjects/grades an admin assigned this teacher on their
      // Teaching Profile - lets subject/grade pickers (Question Bank,
      // Syllabus) scope themselves to what was actually assigned,
      // instead of showing the whole school's master list. Absent for
      // every other role, exactly as campusId/department are.
      subjectsCanTeach,
      gradeLevelsCanTeach,
      staffId,
      teacherProfileId,
      // Real parent/student ownership scoping - see assertStudentAccess
      // in scope.util.ts. Absent for every other role, exactly as
      // campusId/department are absent for roles they don't apply to.
      guardianOfStudentIds: user.guardianOfStudentIds?.map((id: any) => id.toString()) || undefined,
      linkedStudentId: user.linkedStudentId?.toString() || undefined,
    };

    return {
      accessToken: this.jwtService.sign(payload),
      user: {
        id: user._id,
        name,
        email: user.email,
        role,
        avatarUrl: user.profile?.avatarUrl || null,
        // Present only when a school-defined custom role is assigned — the
        // frontend falls back to its existing standard-role matrix when
        // this is absent, so every account without one keeps working
        // exactly as it always has.
        permissions: permissions || undefined,
        // Present only for a super_admin with a restricted PlatformRole
        // assigned (Super Admin's own "Team & Access" system) - absent
        // for every other role, and absent for an unrestricted
        // super_admin, which the frontend treats as "full access".
        platformPermissions: platformPermissions || undefined,
        // Same scope fields as the JWT payload above - the frontend's
        // standard login flow reads this response's user object
        // directly and never calls getMe, so without these being here
        // too, a freshly-logged-in user's own campus/class-teacher
        // scope would be invisible to the frontend until their next
        // page reload happened to trigger a getMe call somewhere.
        campusId,
        department,
        classTeacherOfGradeId,
        classTeacherOfGradeName,
        classTeacherOfSectionName,
        classTeacherAssignments,
        subjectsCanTeach,
        gradeLevelsCanTeach,
        staffId,
        teacherProfileId,
      },
      institution: {
        name: tenant?.displayName || slugToUse || 'Unknown',
        slug: tenant?.slug || slugToUse || null,
        plan: tenant?.plan || null,
        activeModules,
        isSetupComplete,
      },
    };
  }

  // Forgot password: always returns a generic success message regardless
  // of whether the email matched anything (never leak which emails exist
  // in the system). Stores only a HASH of the reset token - same reason
  // we never store plain passwords - so a database read alone can't be
  // used to reset someone's account.
  async forgotPassword(email: string) {
    const genericResult = { message: 'If an account exists with that email, a reset link has been sent.' };
    const user: any = await this.userModel.findOne({ email: email.toLowerCase().trim(), isActive: true });
    if (!user) return genericResult;

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await this.userModel.findByIdAndUpdate(user._id, {
      resetPasswordTokenHash: tokenHash,
      resetPasswordExpires: expires,
    });

    const resetUrl = `https://app.eldermin.com/reset-password?token=${rawToken}`;
    const name = user.name || user.profile?.firstName || 'there';
    try {
      await this.emailService.sendEmail({
        to: user.email,
        subject: 'Reset your Eldermin password',
        html: `
          <p>Hi ${name},</p>
          <p>We received a request to reset your Eldermin password. This link is valid for 1 hour:</p>
          <p><a href="${resetUrl}">${resetUrl}</a></p>
          <p>If you didn't request this, you can safely ignore this email - your password won't change.</p>
        `,
      });
    } catch (err: any) {
      // Don't let an email-delivery failure leak whether the account
      // exists, or block the response - the token is already saved, so a
      // resend/support flow can still recover it if needed.
    }

    return genericResult;
  }

  async resetPassword(rawToken: string, newPassword: string) {
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
    const user = await this.userModel.findOne({
      resetPasswordTokenHash: tokenHash,
      resetPasswordExpires: { $gt: new Date() },
    });
    // A deactivated account cannot use a reset link issued before it was deactivated;
    // same generic answer as an invalid/expired token (account status is not revealed).
    if (!user || user.isActive === false) throw new UnauthorizedException('This reset link is invalid or has expired');

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await this.userModel.findByIdAndUpdate(user._id, {
      $set: { passwordHash },
      $inc: { tokenVersion: 1 }, // S3: a password reset ends every existing session of the account
      $unset: { resetPasswordTokenHash: '', resetPasswordExpires: '' },
    });
    this.authState.invalidate(user._id);
    return { message: 'Password updated - you can now sign in with your new password.' };
  }

  /** 'Sign out everywhere' for the caller: bumps tokenVersion so every token issued so far is rejected. */
  async logoutAll(userId: string) {
    await this.userModel.updateOne({ _id: userId }, { $inc: { tokenVersion: 1 } });
    this.authState.invalidate(userId);
    return { message: 'Signed out of all sessions.' };
  }

  /**
   * Self-service password change for a logged-in user - distinct from
   * forgotPassword/resetPassword (the no-session, email-link flow). Until
   * now there was no authenticated way for anyone to change their own
   * password short of asking Eldermin support, including school admins
   * who may not even have inbox access set up for the reset-link flow.
   * Does not bump tokenVersion: unlike a forgot-password reset, the caller
   * is already proving who they are with a live session, so there's no
   * need to end it (or every other device's) just for changing it here.
   */
  async changePassword(userId: string, currentPassword: string, newPassword: string) {
    const user: any = await this.userModel.findById(userId);
    if (!user || user.isActive === false) throw new UnauthorizedException('User not found');

    const hash = user.passwordHash || user.password;
    if (!hash) throw new UnauthorizedException('Invalid credentials');
    const valid = await bcrypt.compare(currentPassword, hash);
    if (!valid) throw new UnauthorizedException('Current password is incorrect');

    const passwordHash = await bcrypt.hash(newPassword, 10);
    await this.userModel.findByIdAndUpdate(user._id, { $set: { passwordHash } });
    return { message: 'Password updated.' };
  }

  async getMe(userId: string, tenantId: string) {
    const user: any = await this.userModel
      .findOne({ _id: userId, tenantId, isActive: true })
      // Internal secrets never leave the server (reset-token hash/expiry too).
      .select('-passwordHash -resetPasswordTokenHash -resetPasswordExpires').lean();
    if (!user) throw new UnauthorizedException('User not found');
    // token+slug login (the web stores the token and calls /auth/me): a suspended school is refused here too
    if (tenantId) {
      const tenant: any = await this.tenantModel.findOne({ _id: idForms(tenantId) }).select('status').lean();
      if (tenant?.status === 'suspended') throw schoolSuspendedException();
    }
    const permissions = await this.rolesService.getPermissionsForUser(userId);
    // Self-healing single-campus fallback isn't critical here (unlike
    // login) - getMe only runs after a successful login, by which point
    // campusId should already be correctly set from their Staff record.
    // User has no schoolSlug field to look this up by anyway.
    const scopeFields = await this.resolveScopeFieldsForUser(userId, undefined);
    return { ...user, permissions: permissions || undefined, ...scopeFields };
  }

  async uploadAvatar(userId: string, tenantId: string, file: Express.Multer.File) {
    const { url } = await this.uploadService.uploadFile(file, 'avatars', tenantId);
    const user = await this.userModel.findOneAndUpdate(
      { _id: userId, tenantId },
      { $set: { 'profile.avatarUrl': url } },
      { new: true },
    ).select('-passwordHash');
    if (!user) throw new UnauthorizedException('User not found');
    return { avatarUrl: url };
  }

  // "Show Me Around" product tour. scope 'global' marks the one-time
  // sidebar/topbar orientation tour (finished or skipped - either way the
  // frontend won't auto-start it again); a module key (e.g. 'finance')
  // records that module's own mini-tour as seen, independent of every
  // other module's tour state.
  async updateTourState(userId: string, tenantId: string, scope: string) {
    const update = scope === 'global'
      ? { $set: { globalTourCompleted: true, globalTourCompletedAt: new Date() } }
      : { $addToSet: { moduleToursSeen: scope } };
    const user = await this.userModel.findOneAndUpdate(
      { _id: userId, tenantId }, update, { new: true },
    ).select('globalTourCompleted globalTourCompletedAt moduleToursSeen');
    if (!user) throw new UnauthorizedException('User not found');
    return user;
  }
}

/** Student IDs match however they're typed: "GR-0012", "gr 0012" and "gr0012" are the same login. */
export function normalizeStudentUsername(raw: any): string {
  return String(raw ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 40);
}

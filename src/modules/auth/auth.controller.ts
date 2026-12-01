import { Controller, Post, Patch, Get, Body, Request, HttpCode, HttpStatus, UseInterceptors, UploadedFile } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AuthService } from './auth.service';
import { IsEmail, IsString, IsOptional, MinLength, MaxLength } from 'class-validator';
import { Public, AllowNonStaff } from '../../auth/decorators';

class LoginDto {
  @IsEmail() email: string;
  @IsString() @MinLength(6) password: string;
  @IsOptional()
  @IsString()
  slug?: string;
}

class StudentLoginDto {
  @IsString() @MinLength(2) @MaxLength(60) schoolCode: string;
  @IsString() @MinLength(1) @MaxLength(60) studentId: string;
  @IsString() @MinLength(6) @MaxLength(100) password: string;
}

class ForgotPasswordDto {
  @IsEmail() email: string;
}

class ResetPasswordDto {
  @IsString() token: string;
  @IsString() @MinLength(6) newPassword: string;
}

class ChangePasswordDto {
  @IsString() currentPassword: string;
  @IsString() @MinLength(6) newPassword: string;
}

class UpdateTourStateDto {
  // 'global' = the one-time sidebar/topbar orientation tour; anything else
  // is a module key (e.g. 'finance') for that module's own mini-tour.
  @IsString() scope: string;
}

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  login(@Body() dto: LoginDto) {
    return this.authService.login(dto.email, dto.password, dto.slug);
  }

  /** Students sign in with school code + Student ID (GR / admission no.) instead of an email. */
  @Public()
  @Post('student-login')
  @HttpCode(HttpStatus.OK)
  studentLogin(@Body() dto: StudentLoginDto) {
    return this.authService.loginStudent(dto.schoolCode, dto.studentId, dto.password);
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto.token, dto.newPassword);
  }

  @AllowNonStaff()
  @Get('me')
  getMe(@Request() req) {
    return this.authService.getMe(req.user.userId, req.user.tenantId);
  }

  /** Self-service: change your own password while logged in (requires the current one). */
  @AllowNonStaff()
  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  changePassword(@Request() req, @Body() dto: ChangePasswordDto) {
    return this.authService.changePassword(req.user.userId, dto.currentPassword, dto.newPassword);
  }

  @Post('me/avatar')
  @UseInterceptors(FileInterceptor('avatar'))
  uploadAvatar(@Request() req, @UploadedFile() avatar: Express.Multer.File) {
    return this.authService.uploadAvatar(req.user.userId, req.user.tenantId, avatar);
  }

  /** "Show Me Around" tour: mark the global tour, or a given module's mini-tour, as seen. */
  @AllowNonStaff()
  @Patch('me/tour')
  updateTourState(@Request() req, @Body() dto: UpdateTourStateDto) {
    return this.authService.updateTourState(req.user.userId, req.user.tenantId, dto.scope);
  }

  /** Authenticated: ends ALL sessions of the caller (tokenVersion bump). The old @Public logout stays a no-op. */
  @AllowNonStaff()
  @Post('logout-all')
  @HttpCode(HttpStatus.OK)
  logoutAll(@Request() req) {
    return this.authService.logoutAll(req.user.userId);
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  logout() {
    return { message: 'Logged out successfully' };
  }
}

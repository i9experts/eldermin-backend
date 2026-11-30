import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Post, Put, Query, Request } from '@nestjs/common';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { SmsService } from './sms.service';
import { Roles } from '../auth/decorators';
import { MODULES_ADMIN_ROLES } from '../auth/role-sets';

class SendTestSmsDto {
  @IsString() @MaxLength(30) to: string;
}

class UpdateSmsSettingsDto {
  @IsOptional() @IsBoolean() absenceAlerts?: boolean;
  @IsOptional() @IsBoolean() lateAlerts?: boolean;
}

// School-admin SMS screen: is SMS connected, send a test, choose which
// automatic alerts go out, and see the delivery log.
@Controller('sms')
@Roles(...MODULES_ADMIN_ROLES)
export class SmsController {
  constructor(private readonly sms: SmsService) {}

  private slug(req: any): string {
    const s = req?.user?.schoolSlug || req?.headers?.['x-school-slug'];
    if (!s) throw new BadRequestException('School context is missing');
    return s;
  }

  @Get('status')
  status() {
    return this.sms.getStatus();
  }

  @Post('test')
  @HttpCode(HttpStatus.OK)
  sendTest(@Body() dto: SendTestSmsDto, @Request() req: any) {
    return this.sms.sendSms(dto.to, 'Eldermin test message: SMS is working for your school.', { schoolSlug: this.slug(req), context: 'test' });
  }

  @Get('settings')
  getSettings(@Request() req: any) {
    return this.sms.getSettings(this.slug(req));
  }

  @Put('settings')
  updateSettings(@Body() dto: UpdateSmsSettingsDto, @Request() req: any) {
    return this.sms.updateSettings(this.slug(req), dto);
  }

  @Get('logs')
  logs(@Request() req: any, @Query('limit') limit?: string) {
    return this.sms.listLogs(this.slug(req), Number(limit) || 100);
  }
}

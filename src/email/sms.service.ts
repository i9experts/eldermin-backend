import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { SmsLog, SmsLogDocument, SmsSettings, SmsSettingsDocument } from './schemas/sms.schema';

export interface SmsResult {
  sent: boolean;
  reason?: string;
  providerMessageId?: string;
}

export interface SmsMeta {
  schoolSlug?: string;
  context?: string;
}

// Hard cap so one bad template can't send a 20-part message (each part
// is billed). 459 characters = 3 GSM-7 segments.
const MAX_LENGTH = 459;
const TIMEOUT_MS = 15000;

/**
 * Sends SMS through the provider chosen by SMS_PROVIDER:
 *
 *  - 'twilio': TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, SMS_SENDER_ID.
 *  - 'http': any HTTP SMS gateway (most Pakistani aggregators work this
 *    way). SMS_HTTP_URL is a template; optional SMS_HTTP_METHOD (GET|POST,
 *    default GET), SMS_HTTP_BODY (template), SMS_HTTP_CONTENT_TYPE (default
 *    application/x-www-form-urlencoded), SMS_HTTP_HEADERS (JSON object,
 *    values may use placeholders), SMS_HTTP_SUCCESS_MATCH (text that must
 *    appear in the response for it to count as sent). Credentials come
 *    from SMS_GATEWAY_API_KEY and SMS_SENDER_ID (or SMS_GATEWAY_SENDER_ID).
 *    Placeholders: {to} (923001234567), {to_e164} (+923001234567),
 *    {to_local} (03001234567), {message}, {sender}, {apiKey}.
 *
 * Numbers are normalised to Pakistan by default (SMS_DEFAULT_COUNTRY_CODE,
 * default 92). Every attempt is written to sms_logs.
 */
@Injectable()
export class SmsService {
  private logger = new Logger('SmsService');

  constructor(
    @Optional() @InjectModel(SmsLog.name) private logModel?: Model<SmsLogDocument>,
    @Optional() @InjectModel(SmsSettings.name) private settingsModel?: Model<SmsSettingsDocument>,
  ) {}

  private provider(): 'twilio' | 'http' | null {
    const p = (process.env.SMS_PROVIDER || '').trim().toLowerCase();
    return p === 'twilio' || p === 'http' ? p : null;
  }

  private sender(): string {
    return process.env.SMS_SENDER_ID || process.env.SMS_GATEWAY_SENDER_ID || '';
  }

  /** Why SMS can't be sent right now, or null when it can. */
  private configProblem(): string | null {
    const p = this.provider();
    if (!p) return 'SMS is not set up yet: set SMS_PROVIDER to "twilio" or "http" and add the provider credentials.';
    if (p === 'twilio') {
      if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN) return 'Twilio is selected but TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are missing.';
      if (!this.sender()) return 'Twilio is selected but SMS_SENDER_ID (the "From" number or sender name) is missing.';
    }
    if (p === 'http' && !process.env.SMS_HTTP_URL) return 'The HTTP gateway is selected but SMS_HTTP_URL is missing.';
    return null;
  }

  getStatus() {
    const problem = this.configProblem();
    return { configured: !problem, provider: this.provider(), sender: this.sender() || null, reason: problem || undefined };
  }

  /** E.164 (+923001234567), or null if it can't be a real number. */
  normalizePhone(raw: string | undefined | null): string | null {
    if (!raw) return null;
    const cc = (process.env.SMS_DEFAULT_COUNTRY_CODE || '92').replace(/\D/g, '');
    const s = String(raw).trim();
    let digits = s.replace(/\D/g, '');
    if (!digits) return null;
    if (s.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
    if (digits.startsWith('00')) digits = digits.slice(2);
    else if (digits.startsWith('0')) digits = cc + digits.slice(1);
    else if (!digits.startsWith(cc) && digits.length === 10) digits = cc + digits; // 3001234567
    return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : null;
  }

  async sendSms(to: string, message: string, meta: SmsMeta = {}): Promise<SmsResult> {
    const text = message.length > MAX_LENGTH ? `${message.slice(0, MAX_LENGTH - 1)}…` : message;
    const phone = this.normalizePhone(to);
    let result: SmsResult;
    const problem = this.configProblem();
    if (problem) {
      this.logger.warn(`SMS not sent: ${problem}`);
      result = { sent: false, reason: problem };
    } else if (!phone) {
      result = { sent: false, reason: `"${to}" is not a valid phone number` };
    } else {
      try {
        result = this.provider() === 'twilio' ? await this.sendTwilio(phone, text) : await this.sendHttp(phone, text);
      } catch (err: any) {
        result = { sent: false, reason: err?.name === 'AbortError' ? 'The SMS provider did not respond in time' : (err?.message || 'SMS send failed') };
      }
    }
    if (!result.sent) this.logger.warn(`SMS to ${phone || to} failed: ${result.reason}`);
    await this.log(phone || String(to), text, result, meta);
    return result;
  }

  private async fetchWithTimeout(url: string, init: RequestInit) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendTwilio(phone: string, text: string): Promise<SmsResult> {
    const sid = process.env.TWILIO_ACCOUNT_SID!;
    const auth = Buffer.from(`${sid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const res = await this.fetchWithTimeout(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
      method: 'POST',
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ To: phone, From: this.sender(), Body: text }).toString(),
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) return { sent: false, reason: `Twilio error ${res.status}: ${data?.message || res.statusText}` };
    return { sent: true, providerMessageId: data?.sid };
  }

  private fill(template: string, phone: string, text: string, encode: (v: string) => string) {
    const digits = phone.replace(/\D/g, '');
    const cc = (process.env.SMS_DEFAULT_COUNTRY_CODE || '92').replace(/\D/g, '');
    const values: Record<string, string> = {
      to: digits,
      to_e164: phone,
      to_local: digits.startsWith(cc) ? `0${digits.slice(cc.length)}` : digits,
      message: text,
      sender: this.sender(),
      apiKey: process.env.SMS_GATEWAY_API_KEY || '',
    };
    return template.replace(/\{(to_e164|to_local|to|message|sender|apiKey)\}/g, (_m, k) => encode(values[k]));
  }

  private async sendHttp(phone: string, text: string): Promise<SmsResult> {
    const method = (process.env.SMS_HTTP_METHOD || 'GET').toUpperCase();
    const contentType = process.env.SMS_HTTP_CONTENT_TYPE || 'application/x-www-form-urlencoded';
    const isJson = contentType.includes('json');
    const url = this.fill(process.env.SMS_HTTP_URL!, phone, text, encodeURIComponent);
    const headers: Record<string, string> = {};
    if (process.env.SMS_HTTP_HEADERS) {
      try {
        for (const [k, v] of Object.entries(JSON.parse(process.env.SMS_HTTP_HEADERS))) headers[k] = this.fill(String(v), phone, text, (x) => x);
      } catch {
        return { sent: false, reason: 'SMS_HTTP_HEADERS is not valid JSON' };
      }
    }
    let body: string | undefined;
    if (method !== 'GET' && process.env.SMS_HTTP_BODY) {
      body = this.fill(process.env.SMS_HTTP_BODY, phone, text, isJson ? (v) => JSON.stringify(v).slice(1, -1) : encodeURIComponent);
      headers['Content-Type'] = contentType;
    }
    const res = await this.fetchWithTimeout(url, { method, headers, body });
    const raw = await res.text().catch(() => '');
    if (!res.ok) return { sent: false, reason: `Gateway error ${res.status}: ${raw.slice(0, 200) || res.statusText}` };
    const match = process.env.SMS_HTTP_SUCCESS_MATCH;
    if (match && !raw.toLowerCase().includes(match.toLowerCase())) {
      return { sent: false, reason: `Gateway did not confirm sending: ${raw.slice(0, 200)}` };
    }
    let id: string | undefined;
    try {
      const data = JSON.parse(raw);
      id = data?.id ?? data?.messageId ?? data?.message_id ?? data?.data?.id;
      if (id != null) id = String(id);
    } catch { /* plain-text gateway response */ }
    return { sent: true, providerMessageId: id };
  }

  private async log(to: string, message: string, result: SmsResult, meta: SmsMeta) {
    if (!this.logModel) return;
    try {
      await this.logModel.create({
        schoolSlug: meta.schoolSlug, to, message, context: meta.context,
        status: result.sent ? 'sent' : 'failed', provider: this.provider() || undefined,
        providerMessageId: result.providerMessageId, error: result.sent ? undefined : result.reason,
      });
    } catch (err: any) {
      this.logger.warn(`Could not write SMS log: ${err?.message}`);
    }
  }

  async listLogs(schoolSlug: string, limit = 100) {
    if (!this.logModel) return [];
    return this.logModel.find({ schoolSlug }).sort({ createdAt: -1 }).limit(Math.min(Math.max(limit, 1), 500)).lean();
  }

  async getSettings(schoolSlug: string) {
    const s: any = this.settingsModel ? await this.settingsModel.findOne({ schoolSlug }).lean() : null;
    return { absenceAlerts: !!s?.absenceAlerts, lateAlerts: !!s?.lateAlerts };
  }

  async updateSettings(schoolSlug: string, patch: { absenceAlerts?: boolean; lateAlerts?: boolean }) {
    if (!this.settingsModel) return this.getSettings(schoolSlug);
    const set: any = {};
    if (typeof patch.absenceAlerts === 'boolean') set.absenceAlerts = patch.absenceAlerts;
    if (typeof patch.lateAlerts === 'boolean') set.lateAlerts = patch.lateAlerts;
    await this.settingsModel.updateOne({ schoolSlug }, { $set: set, $setOnInsert: { schoolSlug } }, { upsert: true });
    return this.getSettings(schoolSlug);
  }

  /**
   * Texts the guardian when a student is marked absent/late, if the school
   * opted in. At most one SMS per student per day per status, so re-saving
   * attendance never texts a parent twice.
   */
  async sendAttendanceAlerts(
    schoolSlug: string,
    schoolName: string | undefined,
    items: Array<{ studentId: string; studentName: string; phone?: string; status: string; date: Date }>,
  ) {
    const relevant = items.filter((i) => i.status === 'absent' || i.status === 'late');
    if (!relevant.length || this.configProblem()) return;
    const settings = await this.getSettings(schoolSlug);
    for (const i of relevant) {
      if (i.status === 'absent' && !settings.absenceAlerts) continue;
      if (i.status === 'late' && !settings.lateAlerts) continue;
      if (!i.phone) continue;
      const day = i.date.toISOString().slice(0, 10);
      const context = `${i.status}:${i.studentId}:${day}`;
      if (this.logModel && await this.logModel.exists({ schoolSlug, context, status: 'sent' })) continue;
      const when = i.date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
      const prefix = schoolName ? `${schoolName}: ` : '';
      const msg = i.status === 'absent'
        ? `${prefix}${i.studentName} was marked absent on ${when}. Please contact the school if this is unexpected.`
        : `${prefix}${i.studentName} was marked late on ${when}.`;
      await this.sendSms(i.phone, msg, { schoolSlug, context });
    }
  }
}

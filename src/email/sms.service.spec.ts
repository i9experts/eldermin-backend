import { SmsService } from './sms.service';

const ENV_KEYS = [
  'SMS_PROVIDER', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'SMS_SENDER_ID', 'SMS_GATEWAY_SENDER_ID', 'SMS_GATEWAY_API_KEY',
  'SMS_HTTP_URL', 'SMS_HTTP_METHOD', 'SMS_HTTP_BODY', 'SMS_HTTP_CONTENT_TYPE', 'SMS_HTTP_HEADERS', 'SMS_HTTP_SUCCESS_MATCH', 'SMS_DEFAULT_COUNTRY_CODE',
];
const saved: Record<string, string | undefined> = {};
const realFetch = global.fetch;
beforeEach(() => { for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } global.fetch = realFetch; });

function build(opts: { alreadySent?: boolean; settings?: any } = {}) {
  const logs: any[] = [];
  const logModel: any = {
    create: jest.fn(async (d: any) => { logs.push(d); return d; }),
    exists: jest.fn(async () => (opts.alreadySent ? { _id: 'x' } : null)),
  };
  const settingsModel: any = { findOne: () => ({ lean: async () => opts.settings ?? null }), updateOne: jest.fn() };
  return { svc: new SmsService(logModel, settingsModel), logs, logModel };
}

const ok = (body: any = {}, status = 200) => ({ ok: status < 400, status, statusText: 'x', json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });

describe('SmsService.normalizePhone (Pakistan default)', () => {
  const { svc } = build();
  it.each([
    ['0300-1234567', '+923001234567'],
    ['03001234567', '+923001234567'],
    ['923001234567', '+923001234567'],
    ['3001234567', '+923001234567'],
    ['+92 300 1234567', '+923001234567'],
    ['0092 300 1234567', '+923001234567'],
    ['+44 7700 900123', '+447700900123'],
  ])('%s -> %s', (raw, out) => expect(svc.normalizePhone(raw)).toBe(out));
  it.each(['', 'abc', '123'])('rejects %p', (raw) => expect(svc.normalizePhone(raw)).toBeNull());
});

describe('SmsService.sendSms', () => {
  it('not configured: reports why, sends nothing, still logs the attempt', async () => {
    global.fetch = jest.fn() as any;
    const { svc, logs } = build();
    const r = await svc.sendSms('03001234567', 'hi', { schoolSlug: 's', context: 'test' });
    expect(r.sent).toBe(false);
    expect(r.reason).toMatch(/SMS_PROVIDER/);
    expect(global.fetch).not.toHaveBeenCalled();
    expect(logs[0]).toMatchObject({ schoolSlug: 's', status: 'failed', context: 'test' });
  });

  it('Twilio: posts to the Messages API with basic auth and records the message id', async () => {
    Object.assign(process.env, { SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', SMS_SENDER_ID: '+15550001111' });
    global.fetch = jest.fn(async () => ok({ sid: 'SM123' })) as any;
    const { svc, logs } = build();
    const r = await svc.sendSms('0300 1234567', 'Hello', { schoolSlug: 's' });
    expect(r).toEqual({ sent: true, providerMessageId: 'SM123' });
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from('AC1:tok').toString('base64')}`);
    expect(new URLSearchParams(init.body).get('To')).toBe('+923001234567');
    expect(new URLSearchParams(init.body).get('Body')).toBe('Hello');
    expect(logs[0]).toMatchObject({ status: 'sent', provider: 'twilio', providerMessageId: 'SM123' });
  });

  it('Twilio error is reported, not swallowed', async () => {
    Object.assign(process.env, { SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', SMS_SENDER_ID: 'X' });
    global.fetch = jest.fn(async () => ok({ message: 'The number is unverified' }, 400)) as any;
    const r = await build().svc.sendSms('03001234567', 'Hello');
    expect(r.sent).toBe(false);
    expect(r.reason).toMatch(/unverified/);
  });

  it('HTTP gateway (GET): fills and URL-encodes the template placeholders', async () => {
    Object.assign(process.env, {
      SMS_PROVIDER: 'http', SMS_GATEWAY_API_KEY: 'k&1', SMS_SENDER_ID: 'SCHOOL',
      SMS_HTTP_URL: 'https://gw.example/api?key={apiKey}&to={to}&local={to_local}&from={sender}&text={message}',
    });
    global.fetch = jest.fn(async () => ok('OK: queued')) as any;
    const r = await build().svc.sendSms('03001234567', 'Fee due & unpaid');
    expect(r.sent).toBe(true);
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(
      'https://gw.example/api?key=k%261&to=923001234567&local=03001234567&from=SCHOOL&text=Fee%20due%20%26%20unpaid',
    );
  });

  it('HTTP gateway (POST JSON): escapes the message safely inside the JSON body', async () => {
    Object.assign(process.env, {
      SMS_PROVIDER: 'http', SMS_HTTP_URL: 'https://gw.example/send', SMS_HTTP_METHOD: 'POST',
      SMS_HTTP_CONTENT_TYPE: 'application/json', SMS_HTTP_BODY: '{"to":"{to_e164}","text":"{message}"}',
      SMS_HTTP_HEADERS: '{"Authorization":"Bearer {apiKey}"}', SMS_GATEWAY_API_KEY: 'abc',
    });
    global.fetch = jest.fn(async () => ok({ messageId: 77 })) as any;
    const r = await build().svc.sendSms('03001234567', 'He said "hi"\nbye');
    expect(r).toEqual({ sent: true, providerMessageId: '77' });
    const init = (global.fetch as jest.Mock).mock.calls[0][1];
    expect(JSON.parse(init.body)).toEqual({ to: '+923001234567', text: 'He said "hi"\nbye' });
    expect(init.headers.Authorization).toBe('Bearer abc');
  });

  it('HTTP gateway: a 200 without the expected success text counts as failed', async () => {
    Object.assign(process.env, { SMS_PROVIDER: 'http', SMS_HTTP_URL: 'https://gw.example/?to={to}', SMS_HTTP_SUCCESS_MATCH: 'success' });
    global.fetch = jest.fn(async () => ok('Error: invalid API key')) as any;
    const r = await build().svc.sendSms('03001234567', 'x');
    expect(r.sent).toBe(false);
    expect(r.reason).toMatch(/invalid API key/);
  });

  it('a provider that hangs is reported as a timeout', async () => {
    Object.assign(process.env, { SMS_PROVIDER: 'http', SMS_HTTP_URL: 'https://gw.example/?to={to}' });
    global.fetch = jest.fn(async () => { const e: any = new Error('aborted'); e.name = 'AbortError'; throw e; }) as any;
    const r = await build().svc.sendSms('03001234567', 'x');
    expect(r).toEqual({ sent: false, reason: 'The SMS provider did not respond in time' });
  });

  it('invalid number is not sent to the provider', async () => {
    Object.assign(process.env, { SMS_PROVIDER: 'http', SMS_HTTP_URL: 'https://gw.example/?to={to}' });
    global.fetch = jest.fn() as any;
    const r = await build().svc.sendSms('12', 'x');
    expect(r.sent).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('caps very long messages so one message cannot cost 20 parts', async () => {
    Object.assign(process.env, { SMS_PROVIDER: 'http', SMS_HTTP_URL: 'https://gw.example/?t={message}' });
    global.fetch = jest.fn(async () => ok('ok')) as any;
    const { svc, logs } = build();
    await svc.sendSms('03001234567', 'x'.repeat(2000));
    expect(logs[0].message.length).toBe(459);
  });
});

describe('SmsService.sendAttendanceAlerts', () => {
  const item = (status: string) => ({ studentId: 's1', studentName: 'Ali Khan', phone: '03001234567', status, date: new Date('2026-11-30T00:00:00Z') });
  beforeEach(() => { Object.assign(process.env, { SMS_PROVIDER: 'http', SMS_HTTP_URL: 'https://gw.example/?to={to}&t={message}' }); });

  it('sends nothing unless the school opted in', async () => {
    global.fetch = jest.fn(async () => ok('ok')) as any;
    await build({ settings: null }).svc.sendAttendanceAlerts('s', 'Deenway', [item('absent')]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('sends an absence SMS with the school name and date when opted in', async () => {
    global.fetch = jest.fn(async () => ok('ok')) as any;
    const { svc, logs } = build({ settings: { absenceAlerts: true } });
    await svc.sendAttendanceAlerts('s', 'Deenway', [item('absent'), item('present')]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(logs[0].message).toMatch(/^Deenway: Ali Khan was marked absent on Mon 30 Nov/);
    expect(logs[0].context).toBe('absent:s1:2026-11-30');
  });

  it('late alerts follow their own switch', async () => {
    global.fetch = jest.fn(async () => ok('ok')) as any;
    await build({ settings: { absenceAlerts: true, lateAlerts: false } }).svc.sendAttendanceAlerts('s', 'D', [item('late')]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('never texts the same parent twice for the same day (attendance re-saved)', async () => {
    global.fetch = jest.fn(async () => ok('ok')) as any;
    await build({ settings: { absenceAlerts: true }, alreadySent: true }).svc.sendAttendanceAlerts('s', 'D', [item('absent')]);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// apps/api/test/email-transport.test.js
//
// services/email/transport.js's console fallback (no RESEND_API_KEY in
// apps/api/.env, so this is every send in dev and CI) must never print a
// live 6-digit supplier code — see services/email/templates.js#supplierCode,
// where the code sits alone in the HTML body. A code sitting in terminal
// scrollback or aggregated logs is a bearer credential for a negotiation.
// PROCUREBOT_DEV_SHOW_CODES=1 is the one escape hatch, for a developer who
// deliberately wants to see the digits while testing the code-entry flow
// by hand.

import { describe, test, expect, vi, afterEach } from 'vitest';

async function freshSendEmail() {
  vi.resetModules();
  const mod = await import('../services/email/transport.js');
  return mod.sendEmail;
}

describe('console email transport masks 6-digit codes', () => {
  const originalKey = process.env.RESEND_API_KEY;
  const originalShow = process.env.PROCUREBOT_DEV_SHOW_CODES;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = originalKey;
    if (originalShow === undefined) delete process.env.PROCUREBOT_DEV_SHOW_CODES;
    else process.env.PROCUREBOT_DEV_SHOW_CODES = originalShow;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test('a code in the body is replaced with asterisks in the printed preview', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.PROCUREBOT_DEV_SHOW_CODES;
    const sendEmail = await freshSendEmail();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await sendEmail({
      to: 'supplier@example.invalid',
      from: 'Buyer Co <notify@procurebot.app>',
      subject: 'Buyer Co: your verification code',
      html: '<p>Here is your code: <strong>574655</strong></p>',
      text: 'Your code: 574655',
    });

    expect(logSpy).toHaveBeenCalledTimes(1);
    const line = logSpy.mock.calls[0][0];
    expect(line).not.toContain('574655');
    expect(line).toContain('******');
  });

  test('PROCUREBOT_DEV_SHOW_CODES=1 opts back into the real digits', async () => {
    delete process.env.RESEND_API_KEY;
    process.env.PROCUREBOT_DEV_SHOW_CODES = '1';
    const sendEmail = await freshSendEmail();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await sendEmail({
      to: 'supplier@example.invalid',
      from: 'Buyer Co <notify@procurebot.app>',
      subject: 'Buyer Co: your verification code',
      html: '<p>Here is your code: <strong>574655</strong></p>',
      text: 'Your code: 574655',
    });

    const line = logSpy.mock.calls[0][0];
    expect(line).toContain('574655');
  });

  test('the returned providerMessageId matches the id printed in the log line, so a masked line is still traceable', async () => {
    delete process.env.RESEND_API_KEY;
    delete process.env.PROCUREBOT_DEV_SHOW_CODES;
    const sendEmail = await freshSendEmail();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await sendEmail({
      to: 'buyer@example.invalid',
      from: 'ProcureBot <notifications@procurebot.app>',
      subject: 'Verify your email address',
      html: '<p>Confirm your email: <a href="https://app.example/verify?t=abc">link</a></p>',
      text: 'Confirm: https://app.example/verify?t=abc',
    });

    const line = logSpy.mock.calls[0][0];
    expect(line).toContain(result.providerMessageId);
  });

  test('only shows localhost links when development output is enabled', async () => {
    vi.stubEnv('RESEND_API_KEY', undefined);
    vi.stubEnv('PROCUREBOT_DEV_SHOW_CODES', '1');
    const sendEmail = await freshSendEmail();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const message = {
      subject: 'Verify your email',
      html: '<p>Enter code <strong>574655</strong>.</p>',
      devUrl: 'http://localhost:5173/verify-email?token=local-demo',
    };

    await sendEmail(message);
    expect(logSpy.mock.lastCall[0]).toContain(message.devUrl);

    const hostedUrl = 'https://app.example.test/verify-email?token=hosted-demo';
    await sendEmail({ ...message, devUrl: hostedUrl });
    expect(logSpy.mock.lastCall[0]).not.toContain(hostedUrl);

    vi.stubEnv('NODE_ENV', 'production');
    await sendEmail(message);
    expect(logSpy.mock.lastCall[0]).not.toContain(message.devUrl);
    expect(logSpy.mock.lastCall[0]).not.toContain('574655');
  });
});

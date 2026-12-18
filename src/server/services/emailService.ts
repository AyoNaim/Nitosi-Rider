import { Resend } from 'resend';
import { getResendConfig } from '../config/env';
import { ServiceUnavailableError } from '../middleware/errorHandler';
import { emitStructuredLog } from '../middleware/requestLogger';

export interface OutboundEmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  purpose: 'EMAIL_VERIFY' | 'PASSWORD_RESET' | 'OAUTH_NOTICE';
  otpCodeForTestOnly?: string;
}

export type EmailTransportFn = (msg: OutboundEmailMessage) => Promise<{ id?: string | null }>;

let testEmailTransportOverride: EmailTransportFn | null = null;

/**
 * Installs a deterministic capture/mock transport strictly inside automated Vitest runs.
 * Ignored/rejected in non-test environments.
 */
export function setTestEmailTransport(fn: EmailTransportFn | null): void {
  if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
    throw new Error('Test email transport overrides may only be used in test mode.');
  }
  testEmailTransportOverride = fn;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderBrandedOtpEmailHtml(params: {
  heading: string;
  recipientName: string;
  intro: string;
  code: string;
  expiresMinutes: number;
  securityNote: string;
  footerNote: string;
}): string {
  const safeName = escapeHtml(params.recipientName || 'there');
  const safeHeading = escapeHtml(params.heading);
  const safeIntro = escapeHtml(params.intro);
  const safeSecurity = escapeHtml(params.securityNote);
  const safeFooter = escapeHtml(params.footerNote);
  const spacedCode = params.code.split('').join(' ');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${safeHeading}</title>
  </head>
  <body style="margin:0;padding:0;background-color:#EDE9DF;color:#22221F;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#EDE9DF;padding:32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#F5F2EA;border:1px solid rgba(34,34,31,0.16);">
            <tr>
              <td style="background-color:#22221F;padding:20px 28px;color:#EDE9DF;">
                <span style="font-size:18px;font-weight:700;letter-spacing:0.06em;">NÍTÒSÍ</span>
                <span style="display:block;font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#B86B49;margin-top:4px;">Osogbo Local Commerce &amp; Delivery</span>
              </td>
            </tr>
            <tr>
              <td style="padding:28px;">
                <h1 style="margin:0 0 12px 0;font-size:22px;line-height:1.25;font-weight:600;color:#22221F;">${safeHeading}</h1>
                <p style="margin:0 0 16px 0;font-size:15px;line-height:1.55;color:#45443F;">Hello ${safeName},</p>
                <p style="margin:0 0 22px 0;font-size:15px;line-height:1.55;color:#45443F;">${safeIntro}</p>
                <div style="background-color:#EDE9DF;border:1px solid #22221F;padding:18px 20px;text-align:center;margin:0 0 22px 0;">
                  <span style="display:block;font-size:11px;text-transform:uppercase;letter-spacing:0.12em;color:#45443F;margin-bottom:6px;">One-Time Security Code</span>
                  <span style="font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:30px;font-weight:700;letter-spacing:0.18em;color:#22221F;">${spacedCode}</span>
                </div>
                <p style="margin:0 0 12px 0;font-size:13px;line-height:1.5;color:#22221F;"><strong>Valid for ${params.expiresMinutes} minutes.</strong> ${safeSecurity}</p>
                <p style="margin:0;font-size:13px;line-height:1.5;color:#6E6D66;">${safeFooter}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:16px 28px;border-top:1px solid rgba(34,34,31,0.12);font-size:11px;color:#6E6D66;">
                Nítòsí Osogbo · Verified local pharmacies, kitchens &amp; riders · <a href="https://nitosi.ng" style="color:#B86B49;text-decoration:none;">nitosi.ng</a>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

async function dispatchOutboundEmail(msg: OutboundEmailMessage, requestId?: string): Promise<void> {
  if ((process.env.VITEST || process.env.NODE_ENV === 'test') && testEmailTransportOverride) {
    try {
      const res = await testEmailTransportOverride(msg);
      emitStructuredLog('info', 'email_otp_dispatched', {
        requestId,
        purpose: msg.purpose,
        provider: 'test_transport',
        messageId: res?.id || null,
      });
      return;
    } catch (err) {
      emitStructuredLog('error', 'email_provider_error', {
        requestId,
        purpose: msg.purpose,
        provider: 'test_transport',
        message: err instanceof Error ? err.message : 'Test email transport error',
      });
      throw new ServiceUnavailableError(
        'EMAIL_DELIVERY_FAILED',
        'We could not deliver your verification email right now. Please try again shortly.',
      );
    }
  }

  const cfg = getResendConfig();
  if (!cfg.configured || !cfg.apiKey) {
    emitStructuredLog('error', 'email_service_not_configured', {
      requestId,
      purpose: msg.purpose,
    });
    throw new ServiceUnavailableError(
      'EMAIL_SERVICE_NOT_CONFIGURED',
      'Email delivery service is not configured on the server (RESEND_API_KEY missing). Please contact support.',
    );
  }

  try {
    const resend = new Resend(cfg.apiKey);
    const { data, error } = await resend.emails.send({
      from: cfg.fromEmail,
      to: [msg.to],
      subject: msg.subject,
      html: msg.html,
      text: msg.text,
    });

    if (error) {
      emitStructuredLog('error', 'resend_api_error', {
        requestId,
        purpose: msg.purpose,
        errorName: error.name,
        message: error.message,
      });
      throw new ServiceUnavailableError(
        'EMAIL_DELIVERY_FAILED',
        'We could not send your verification email right now. Please try again in a moment.',
      );
    }

    emitStructuredLog('info', 'email_otp_dispatched', {
      requestId,
      purpose: msg.purpose,
      provider: 'resend',
      messageId: data?.id || null,
    });
  } catch (err) {
    if (err instanceof ServiceUnavailableError) throw err;
    emitStructuredLog('error', 'resend_network_exception', {
      requestId,
      purpose: msg.purpose,
      message: err instanceof Error ? err.message : String(err),
    });
    throw new ServiceUnavailableError(
      'EMAIL_DELIVERY_FAILED',
      'Unable to reach the email delivery service right now. Please try again shortly.',
    );
  }
}

export async function sendEmailVerificationOtp(params: {
  to: string;
  fullName: string;
  code: string;
  accountTypeLabel: string;
  expiresMinutes: number;
  requestId?: string;
}): Promise<void> {
  const html = renderBrandedOtpEmailHtml({
    heading: 'Verify your Nítòsí email address',
    recipientName: params.fullName,
    intro: `Enter the 6-digit code below to finish setting up your ${params.accountTypeLabel} on Nítòsí Osogbo.`,
    code: params.code,
    expiresMinutes: params.expiresMinutes,
    securityNote: 'Never share this code with anyone - Nítòsí staff or riders will never ask for it.',
    footerNote: 'If you did not create a Nítòsí account, you can safely ignore this message.',
  });
  const text = `Hello ${params.fullName},\n\nYour Nítòsí email verification code is: ${params.code}\nValid for ${params.expiresMinutes} minutes. Never share this code with anyone.\nIf you did not sign up for Nítòsí, you can ignore this message.`;

  await dispatchOutboundEmail(
    {
      to: params.to,
      subject: `${params.code} is your Nítòsí verification code`,
      html,
      text,
      purpose: 'EMAIL_VERIFY',
      otpCodeForTestOnly: process.env.VITEST ? params.code : undefined,
    },
    params.requestId,
  );
}

export async function sendPasswordResetOtp(params: {
  to: string;
  fullName: string;
  code: string;
  accountTypeLabel: string;
  expiresMinutes: number;
  requestId?: string;
}): Promise<void> {
  const html = renderBrandedOtpEmailHtml({
    heading: 'Reset your Nítòsí password',
    recipientName: params.fullName,
    intro: `We received a request to reset the password for your ${params.accountTypeLabel}. Use the 6-digit code below to verify your identity.`,
    code: params.code,
    expiresMinutes: params.expiresMinutes,
    securityNote: 'Completing this reset will sign out all previously active sessions for this account.',
    footerNote: 'If you did not request a password reset, no changes have been made and you can safely ignore this email.',
  });
  const text = `Hello ${params.fullName},\n\nYour Nítòsí password reset code is: ${params.code}\nValid for ${params.expiresMinutes} minutes.\nIf you did not request a password reset, ignore this email.`;

  await dispatchOutboundEmail(
    {
      to: params.to,
      subject: `Reset your Nítòsí password - ${params.code}`,
      html,
      text,
      purpose: 'PASSWORD_RESET',
      otpCodeForTestOnly: process.env.VITEST ? params.code : undefined,
    },
    params.requestId,
  );
}

export async function sendGoogleOAuthResetNotice(params: {
  to: string;
  fullName: string;
  requestId?: string;
}): Promise<void> {
  const safeName = escapeHtml(params.fullName || 'there');
  const html = `<!doctype html><html lang="en"><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#EDE9DF;color:#22221F;padding:24px;"><div style="max-width:520px;margin:0 auto;background:#F5F2EA;border:1px solid rgba(34,34,31,0.16);padding:24px;"><h2 style="margin:0 0 12px 0;">Sign in to Nítòsí with Google</h2><p style="color:#45443F;font-size:15px;line-height:1.55;">Hello ${safeName},</p><p style="color:#45443F;font-size:15px;line-height:1.55;">A password reset was requested for this email address, but your Nítòsí account signs in using Google OAuth without a separate password.</p><p style="color:#6E6D66;font-size:13px;">Return to Nítòsí and choose <strong>Continue with Google</strong> to access your account.</p></div></body></html>`;
  const text = `Hello ${params.fullName},\n\nYour Nítòsí account uses Google Sign-In and does not have a password configured. Return to Nítòsí and choose "Continue with Google".`;

  await dispatchOutboundEmail(
    {
      to: params.to,
      subject: 'Your Nítòsí account uses Google Sign-In',
      html,
      text,
      purpose: 'OAUTH_NOTICE',
    },
    params.requestId,
  );
}

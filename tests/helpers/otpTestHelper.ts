import { setTestEmailTransport } from '../../src/server/services/emailService';

const latestOtpByEmail = new Map<string, string>();

export function installTestOtpCapture(): () => void {
  latestOtpByEmail.clear();
  setTestEmailTransport(async (msg) => {
    if (msg.otpCodeForTestOnly && msg.purpose === 'EMAIL_VERIFY') {
      latestOtpByEmail.set(msg.to.trim().toLowerCase(), msg.otpCodeForTestOnly);
    }
    return { id: `test-otp-${Date.now()}` };
  });
  return () => {
    latestOtpByEmail.clear();
    setTestEmailTransport(null);
  };
}

export function getCapturedVerifyOtp(email: string): string {
  const code = latestOtpByEmail.get(email.trim().toLowerCase());
  if (!code) {
    throw new Error(`No EMAIL_VERIFY OTP captured for ${email}`);
  }
  return code;
}

export async function verifyTestEmailOtp(
  baseUrl: string,
  email: string,
): Promise<{ token: string; user: { id: string; role: string; email: string } }> {
  const code = getCapturedVerifyOtp(email);
  const res = await fetch(`${baseUrl}/api/auth/verify-email-otp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code }),
  });
  const data = (await res.json()) as { token?: string; user?: { id: string; role: string; email: string } };
  if (!res.ok || !data.token || !data.user) {
    throw new Error(`OTP verify failed for ${email}: HTTP ${res.status} ${JSON.stringify(data)}`);
  }
  return { token: data.token, user: data.user };
}

export async function fetchRiderMeForTest(
  baseUrl: string,
  token: string,
): Promise<{ rider: { id: string; fullName: string; phone: string; plateNumber: string; vehicleType: string; verificationStatus: string } }> {
  const res = await fetch(`${baseUrl}/api/rider/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`/api/rider/me failed: HTTP ${res.status}`);
  }
  return (await res.json()) as {
    rider: { id: string; fullName: string; phone: string; plateNumber: string; vehicleType: string; verificationStatus: string };
  };
}

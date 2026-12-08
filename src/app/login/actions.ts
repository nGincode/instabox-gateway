'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import {
  createSessionToken,
  getAdminPassword,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_OPTIONS,
  timingSafeEqualStr,
} from '@/lib/auth';

export interface LoginState {
  error?: string;
}

export async function loginAction(
  _prevState: LoginState,
  formData: FormData
): Promise<LoginState> {
  const password = String(formData.get('password') ?? '');
  const expected = getAdminPassword();

  // Delay kecil (300ms) untuk memperlambat brute-force
  await new Promise((r) => setTimeout(r, 300));

  if (!timingSafeEqualStr(password, expected)) {
    return { error: 'Password salah. Silakan coba lagi.' };
  }

  const token = await createSessionToken();
  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE_NAME, token, SESSION_COOKIE_OPTIONS);

  redirect('/');
}

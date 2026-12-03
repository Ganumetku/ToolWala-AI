import { createServerClient } from '@supabase/ssr';
import { createClient as createSupabaseJsClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { getSupabaseAdmin } from '@/lib/supabase-admin';

export async function createClient() {
  const cookieStore = await cookies();

  return createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // Called from Server Component — safe to ignore
          }
        },
      },
    }
  );
}

/**
 * Service-role client for admin API routes — never expose to browser.
 * Returns null if SUPABASE_SERVICE_ROLE_KEY is missing in the runtime environment.
 * @deprecated Prefer `supabaseAdmin` from `@/lib/supabase-admin`.
 */
export function createServiceClient() {
  try {
    return getSupabaseAdmin();
  } catch {
    return null;
  }
}

/**
 * Public anon Supabase client for RLS-authorized inserts (e.g. analytics tracking)
 * when SUPABASE_SERVICE_ROLE_KEY is unavailable in edge/worker runtimes.
 */
export function createPublicSupabaseClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) return null;

  return createSupabaseJsClient(url, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export function getBearerToken(request?: Request): string | null {
  const authHeader = request?.headers.get('authorization');
  return authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
}

export function createTokenSupabaseClient(token: string): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey || !token) return null;

  return createSupabaseJsClient(url, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    },
  });
}

/**
 * Resolves a Supabase client scoped to the caller's authenticated session
 * (Bearer token first, then HTTP cookies).
 */
export async function createRequestSupabaseClient(request?: Request): Promise<SupabaseClient | null> {
  const token = getBearerToken(request);
  if (token) {
    const tokenClient = createTokenSupabaseClient(token);
    if (tokenClient) return tokenClient;
  }
  try {
    return await createClient();
  } catch {
    return null;
  }
}

export { supabaseAdmin, createAdminClient, getSupabaseAdmin } from '@/lib/supabase-admin';

async function getUserFromBearerToken(request: Request): Promise<User | null> {
  const token = getBearerToken(request);
  if (!token) return null;

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  if (!url || !anonKey) return null;

  const authClient = createSupabaseJsClient(url, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data, error } = await authClient.auth.getUser(token);
  return error ? null : data.user;
}

export async function getAuthUser(request?: Request): Promise<User | null> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (user) return user;

  if (request) {
    return getUserFromBearerToken(request);
  }

  return null;
}

export async function getSession() {
  return getAuthUser();
}

async function checkAdminProfile(userId: string, request?: Request): Promise<boolean> {
  try {
    const admin = getSupabaseAdmin();
    const { data: profile } = await admin
      .from('profiles')
      .select('role, status')
      .eq('id', userId)
      .maybeSingle();

    return profile?.role === 'admin' && profile?.status === 'active';
  } catch {
    const supabase = await createRequestSupabaseClient(request);
    if (!supabase) return false;
    const { data: profile } = await supabase
      .from('profiles')
      .select('role, status')
      .eq('id', userId)
      .maybeSingle();

    return profile?.role === 'admin' && profile?.status === 'active';
  }
}

export async function isAdmin(request?: Request): Promise<boolean> {
  const user = await getAuthUser(request);
  if (!user) return false;
  return checkAdminProfile(user.id, request);
}

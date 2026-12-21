import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@supabase/supabase-js';
import { AppState, Platform } from 'react-native';

// Values come from env (EXPO_PUBLIC_* are inlined at build time).
// Set them in expo-app/.env (see .env.example). The anon key is publishable
// and safe to ship in the client; RLS enforces access server-side.
const url = process.env.EXPO_PUBLIC_SUPABASE_URL?.trim();
const anon = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY?.trim();

export const isSupabaseConfigured = Boolean(url && anon);
export const supabaseUrl = url ?? '';

export function assertSupabaseConfigured() {
  if (!isSupabaseConfigured) {
    throw new Error('Supabase is not configured. Set EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY. See expo-app/DEPLOY.md.');
  }
}

// Defer a missing-config error until render so ErrorBoundary can display it.
// Direct client access also fails before any request can be sent.
export const supabase = url && anon ? createClient(url, anon, {
  auth: {
    storage: AsyncStorage,
    autoRefreshToken: true,
    persistSession: true,
    flowType: 'pkce',
    // Web: parse the OAuth code from the redirect URL after SSO round-trips.
    // Native: the deep-link callback is handled manually in session.ts.
    detectSessionInUrl: Platform.OS === 'web',
  },
}) : new Proxy({} as ReturnType<typeof createClient>, {
  get() { assertSupabaseConfigured(); },
});

// A phone stops timers in the background, so the token can expire unnoticed and
// the first request after coming back fails. Browsers are handled by the client.
if (isSupabaseConfigured && Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => {
    if (state === 'active') void supabase.auth.startAutoRefresh();
    else void supabase.auth.stopAutoRefresh();
  });
}

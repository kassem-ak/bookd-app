import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  BrandIcon, BrandName, Button, Field, Icon, Row, SectionHeading, VoltButton,
} from '../components/ui';
import {
  resetPassword, signInEmail, signInWithProvider, signUpEmail, SSO_LABELS, SSO_PROVIDERS, SsoProvider,
} from '../lib/session';
import { analyticsErrorCode, track } from '../lib/analytics';
import { useTheme } from '../theme';

export const SSO_ICONS: Record<SsoProvider, BrandName> = {
  facebook: 'facebook', google: 'google', azure: 'windows', apple: 'apple',
};

// Shared email/password + SSO form. Used by the AuthLanding gate, which is the
// only way into the app. Calls onDone() after a successful sign-in.
//
// It only makes the account. What kind of account -- coach or trainee, what
// they do, where -- is asked on CompleteRegistration once they are in, the same
// form for every method. It used to be asked here too, which meant email
// sign-ups answered it twice and single-sign-on never answered it at all.
export function AuthForm({ onDone, initialEmail = '', initialMode = 'in' }: { onDone: () => void; initialEmail?: string; initialMode?: 'in' | 'up' | 'reset' }) {
  const { c, t } = useTheme();
  const [mode, setMode] = useState<'in' | 'up' | 'reset'>(initialMode);
  const [name, setName] = useState('');
  const [email, setEmail] = useState(initialEmail);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmSent, setConfirmSent] = useState(false);
  const [resetSent, setResetSent] = useState(false);

  const canSubmit =
    !busy &&
    email.trim().includes('@') &&
    // The length is a rule for a new password. An old one is whatever it is.
    (mode === 'reset' || (mode === 'in' ? password.length > 0 : password.length >= 8 && name.trim().length > 1));
  const missing = !email.trim().includes('@') ? 'Enter your email'
    : mode === 'up' && name.trim().length < 2 ? 'Enter your name'
    : mode === 'in' ? 'Enter your password' : 'Use at least 8 characters';

  const submit = async () => {
    if (!canSubmit || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === 'reset') {
        await resetPassword(email.trim());
        setResetSent(true);
      } else if (mode === 'in') {
        await signInEmail(email.trim(), password);
        onDone();
      } else {
        const needsConfirm = await signUpEmail(name.trim(), email.trim(), password);
        if (needsConfirm) setConfirmSent(true);
        else onDone();
      }
    } catch (e) {
      track('write_failed', { error_code: analyticsErrorCode(e) });
      setError(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setBusy(false);
    }
  };

  const sso = async (provider: SsoProvider) => {
    setBusy(true);
    setError(null);
    try {
      const signedIn = await signInWithProvider(provider);
      // Web redirects away; native resolves here once the deep link returns.
      if (signedIn) onDone();
    } catch (e) {
      const raw = e instanceof Error ? e.message : '';
      // Until the provider is turned on in Supabase Auth, GoTrue answers
      // "Unsupported provider: provider is not enabled" — not something to
      // show a person.
      setError(
        /provider is not enabled|unsupported provider/i.test(raw)
          ? `${SSO_LABELS[provider]} sign-in is not set up yet. Use your email and password for now.`
          : raw || 'Sign-in failed',
      );
    } finally {
      setBusy(false);
    }
  };

  if (resetSent) {
    return (
      <View style={{ alignItems: 'center', paddingTop: 40 }}>
        <View style={{ width: 74, height: 74, borderRadius: 999, backgroundColor: c.volt, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="mail" size={32} color={c.ink} />
        </View>
        <Text style={[t.overlayTitle, { fontSize: 24, color: c.txt, marginTop: 18 }]}>Check your email</Text>
        <Text style={[t.bodyLg, { color: c.txt2, marginTop: 8, textAlign: 'center' }]}>
          If {email.trim()} has an account, a link is on its way. Open it on this device to choose a new password.
        </Text>
        <Button label="Back to sign in" icon="arrow-left" style={{ marginTop: 18 }}
          onPress={() => { setResetSent(false); setMode('in'); }} />
      </View>
    );
  }

  if (confirmSent) {
    return (
      <View style={{ alignItems: 'center', paddingTop: 40 }}>
        <View style={{ width: 74, height: 74, borderRadius: 999, backgroundColor: c.volt, alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="mail" size={32} color={c.ink} />
        </View>
        <Text style={[t.overlayTitle, { fontSize: 24, color: c.txt, marginTop: 18 }]}>Confirm your email</Text>
        <Text style={[t.bodyLg, { color: c.txt2, marginTop: 8, textAlign: 'center' }]}>
          We sent a confirmation link to {email.trim()}. Open it, then sign in here.
        </Text>
        <Button label="Back to sign in" icon="arrow-left" style={{ marginTop: 18 }}
          onPress={() => { setConfirmSent(false); setMode('in'); }} />
      </View>
    );
  }

  return (
    <View>
      {mode === 'up' && (
        <Text style={[t.bodySm, { color: c.txt2, marginBottom: 24 }]}>
          Free for coaches and members. Choose how to sign up — with any of these, your details are filled in for you on the next screen.
        </Text>
      )}
      {mode === 'reset' && (
        <Text style={[t.bodySm, { color: c.txt2, marginBottom: 24 }]}>
          Enter your email and we'll send you a link to reset your password.
        </Text>
      )}
      {/* SSO — two to a row. */}
      {mode !== 'reset' && (
        <>
          <Row gap={12} style={{ flexWrap: 'wrap' }}>
            {SSO_PROVIDERS.map((provider) => (
              <SsoButton key={provider} provider={provider} icon={SSO_ICONS[provider]} onPress={sso} disabled={busy} />
            ))}
          </Row>

          <Row style={{ marginVertical: 20 }} gap={12}>
            <View style={{ flex: 1, height: 1, backgroundColor: c.line }} />
            <Text style={[t.caption, { color: c.txt3 }]}>or with email</Text>
            <View style={{ flex: 1, height: 1, backgroundColor: c.line }} />
          </Row>
        </>
      )}

      {mode === 'up' && (
        <>
          <SectionHeading style={{ marginBottom: 11 }}>Name</SectionHeading>
          <Field value={name} onChange={setName} placeholder="Your name" />
          <View style={{ height: 20 }} />
        </>
      )}
      <SectionHeading style={{ marginBottom: 11 }}>Email</SectionHeading>
      <Field value={email} onChange={setEmail} placeholder="you@email.com" keyboardType="email-address" icon="at-sign" />
      {mode !== 'reset' && (
        <>
          <View style={{ height: 20 }} />
          <SectionHeading style={{ marginBottom: 11 }}>Password</SectionHeading>
          <Field value={password} onChange={setPassword} placeholder="8+ characters" secure icon="lock" onSubmit={() => void submit()} />
        </>
      )}

      {error && (
        <Text accessibilityRole="alert" accessibilityLiveRegion="assertive"
          style={[t.bodySm, { color: c.danger, marginTop: 14 }]}>{error}</Text>
      )}

      <View style={{ height: 22 }} />
      <VoltButton
        label={!canSubmit && !busy ? missing : mode === 'reset' ? 'Send reset link' : mode === 'in' ? 'Sign in' : 'Create account'}
        icon={mode === 'reset' ? 'mail' : mode === 'in' ? 'log-in' : 'user-plus'}
        busy={busy}
        busyLabel="Please wait…"
        enabled={canSubmit}
        onPress={submit}
      />

      {mode === 'in' && (
        <Pressable
          onPress={() => { setMode('reset'); setError(null); }}
          accessibilityRole="button"
          style={{ alignSelf: 'center', marginTop: 14, minHeight: 44, justifyContent: 'center' }}
        >
          <Text style={[t.bodySm, { color: c.txt2 }]}>Forgot password?</Text>
        </Pressable>
      )}

      <Button
        label={mode === 'reset' ? 'Back to sign in' : mode === 'in' ? 'New here? Create an account' : 'Already have an account? Sign in'}
        icon={mode === 'reset' ? 'arrow-left' : mode === 'in' ? 'user-plus' : 'log-in'}
        accessibilityLabel={mode === 'reset' ? 'Back to sign in' : mode === 'in' ? 'Create an account' : 'Sign in to an existing account'}
        enabled={!busy}
        full
        style={{ marginTop: mode === 'in' ? 4 : 18 }}
        onPress={() => {
          setMode(mode === 'in' ? 'up' : 'in');
          setError(null);
        }}
      />
    </View>
  );
}

function SsoButton({
  provider,
  icon,
  onPress,
  disabled,
}: {
  provider: SsoProvider;
  icon: BrandName;
  onPress: (p: SsoProvider) => void;
  disabled: boolean;
}) {
  const { c, t } = useTheme();
  const label = SSO_LABELS[provider];
  return (
    <Pressable
      onPress={disabled ? undefined : () => onPress(provider)}
      accessibilityRole="button"
      accessibilityLabel={`Continue with ${label}`}
      accessibilityState={{ disabled }}
      style={{
        flexGrow: 1,
        flexBasis: '40%',
        height: 52,
        borderRadius: 15,
        backgroundColor: c.surface,
        borderColor: c.line,
        borderWidth: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        paddingHorizontal: 10,
        opacity: disabled ? 0.6 : 1,
      }}
    >
      <BrandIcon name={icon} size={18} color={c.txt} />
      {/* flexShrink:0 + trailing pad: Android clips custom-font labels laid
          out in a row when it measures them a hair too narrow. */}
      {/* No line clamp: clamping made Android ellipsize these short labels. */}
      <Text style={[t.label, { color: c.txt, flexShrink: 0, paddingRight: 2 }]}>{label}</Text>
    </Pressable>
  );
}

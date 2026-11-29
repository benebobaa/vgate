import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { InstanceRole, Locale, User } from '../../api/types.ts';
import { isInstanceAdmin, useSignedIn } from '../../auth.tsx';
import { CopyField } from '../../components/CopyField.tsx';
import { ConfirmDialog, Dialog } from '../../components/Dialog.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  ErrorState,
  Field,
  Input,
  Notice,
  PageHeader,
  Section,
  Select,
  SkeletonRows,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { LOCALE_NAMES, LOCALES } from '../../i18n/locale.ts';
import { initials } from '../../layout/AppShell.tsx';
import { generatePassword } from '../../lib/password.ts';

function CreateUser({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<InstanceRole>('member');
  const [userLocale, setUserLocale] = useState<Locale>(locale);
  const [touched, setTouched] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      api.createUser({
        name: name.trim(),
        email: email.trim(),
        role,
        locale: userLocale,
        ...(password ? { password } : {}),
      }),
    onSuccess: (user) => {
      toast(t.admin.created(user.name));
      void client.invalidateQueries({ queryKey: keys.users });
      setName('');
      setEmail('');
      setPassword('');
      setTouched(false);
      onClose();
    },
  });
  const pwError = password && password.length < 12 ? t.auth.passwordTooShort : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!name.trim() || !email.trim() || pwError) return;
    create.mutate();
  };
  return (
    <Dialog open={open} onClose={onClose} title={t.admin.createTitle}>
      <form className="stack" onSubmit={submit} noValidate>
        {create.isError && <Notice tone="failed">{errorMessage(create.error, t)}</Notice>}
        <Field label={t.auth.name} error={touched && !name.trim() ? t.upload.required : null}>
          {(props) => <Input {...props} value={name} onChange={(e) => setName(e.target.value)} autoFocus />}
        </Field>
        <Field label={t.auth.email} error={touched && !email.trim() ? t.upload.required : null}>
          {(props) => <Input {...props} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}
        </Field>
        <Field label={t.auth.password} optional hint={t.admin.passwordOptional} error={pwError}>
          {(props) => (
            <Input
              {...props}
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          )}
        </Field>
        <div className="form-pair">
          <Field label={t.admin.role}>
            {(props) => (
              <Select {...props} value={role} onChange={(e) => setRole(e.target.value as InstanceRole)}>
                <option value="member">{t.roles.member}</option>
                <option value="admin">{t.roles.instanceAdmin}</option>
              </Select>
            )}
          </Field>
          <Field label={t.prefs.language}>
            {(props) => (
              <Select {...props} value={userLocale} onChange={(e) => setUserLocale(e.target.value as Locale)}>
                {LOCALES.map((l) => (
                  <option key={l} value={l}>
                    {LOCALE_NAMES[l]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
        <div className="form-actions">
          <Button onClick={onClose}>{t.app.cancel}</Button>
          <Button type="submit" variant="primary" busy={create.isPending}>
            {t.admin.create}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * An instance admin gives someone a new temporary password (typed, or generated here): every session of theirs ends
 * and they must choose their own at their next sign-in. The password is shown once, to hand over.
 */
function ResetPassword({ user, onClose }: { user: User | null; onClose: () => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [password, setPassword] = useState('');
  const [touched, setTouched] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const reset = useMutation({
    mutationFn: () => api.resetPassword(user?.id ?? '', { password }),
    onSuccess: () => {
      setDone(password);
      void client.invalidateQueries({ queryKey: keys.users });
    },
  });
  const close = () => {
    setPassword('');
    setTouched(false);
    setDone(null);
    reset.reset();
    onClose();
  };
  const error = password.length < 12 ? t.auth.passwordTooShort : null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!error) reset.mutate();
  };
  return (
    <Dialog
      open={!!user}
      onClose={close}
      title={user ? t.admin.resetTitle(user.name) : ''}
      footer={
        done ? (
          <Button variant="primary" onClick={close}>
            {t.runners.done}
          </Button>
        ) : undefined
      }
    >
      {done && user ? (
        <div className="stack">
          <Notice tone="attention" icon="key">
            {t.admin.resetDone(user.name)}
          </Notice>
          <CopyField value={done} label={t.admin.resetTemporary} secret />
        </div>
      ) : (
        <form className="stack" onSubmit={submit} noValidate>
          <p>{t.admin.resetLead}</p>
          {reset.isError && <Notice tone="failed">{errorMessage(reset.error, t)}</Notice>}
          <div className="inline-form">
            <Field
              label={t.admin.resetTemporary}
              hint={t.auth.passwordHint}
              error={touched ? error : null}
              className="grow"
            >
              {(props) => (
                <Input
                  {...props}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  className="mono-input"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              )}
            </Field>
            <Button icon="key" onClick={() => setPassword(generatePassword())}>
              {t.admin.generate}
            </Button>
          </div>
          <div className="form-actions">
            <Button onClick={close}>{t.app.cancel}</Button>
            <Button type="submit" variant="danger" busy={reset.isPending}>
              {t.admin.resetPassword}
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

export function AdminUsers() {
  const { t, fmt } = useI18n();
  const me = useSignedIn();
  const client = useQueryClient();
  const toast = useToast();
  const [creating, setCreating] = useState(false);
  const [disabling, setDisabling] = useState<User | null>(null);
  const [resetting, setResetting] = useState<User | null>(null);
  const users = useQuery({ queryKey: keys.users, queryFn: api.users, enabled: isInstanceAdmin(me) });
  const update = useMutation({
    mutationFn: ({ id, body }: { id: string; body: { role?: InstanceRole; disabled?: boolean } }) =>
      api.updateUser(id, body),
    onSuccess: () => {
      setDisabling(null);
      void client.invalidateQueries({ queryKey: keys.users });
    },
    onError: (error) => {
      setDisabling(null);
      toast(errorMessage(error, t), 'failed');
    },
  });

  if (!isInstanceAdmin(me))
    return (
      <div className="page">
        <PageHeader title={t.admin.usersTitle} />
        <Notice tone="info">{t.admin.onlyAdmins}</Notice>
      </div>
    );

  return (
    <div className="page">
      <PageHeader
        title={t.admin.usersTitle}
        lead={t.admin.usersLead}
        actions={
          <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
            {t.admin.create}
          </Button>
        }
      />
      <Section flush>
        {users.isPending ? (
          <SkeletonRows rows={4} />
        ) : users.isError ? (
          <ErrorState error={users.error} onRetry={() => void users.refetch()} />
        ) : (
          <ul className="people">
            {users.data.items.map((u) => {
              const self = u.id === me.user.id;
              return (
                <li key={u.id} className={`person${u.disabled ? ' person--disabled' : ''}`}>
                  <span className="me__avatar" aria-hidden="true">
                    {initials(u.name)}
                  </span>
                  <div className="person__text">
                    <p className="person__name">
                      {u.name}
                      {self && <span className="tag">{t.members.you}</span>}
                      {!u.hasPassword && <span className="tag">{t.admin.sso}</span>}
                      {u.disabled && <span className="tag tag--failed">{t.admin.disabled}</span>}
                    </p>
                    <p className="muted">{u.email}</p>
                  </div>
                  <p className="person__help muted">{fmt.date(u.createdAt)}</p>
                  <div className="person__actions">
                    <Select
                      value={u.role}
                      disabled={self || update.isPending}
                      title={self ? t.admin.self : undefined}
                      aria-label={`${t.admin.role}: ${u.name}`}
                      onChange={(e) => update.mutate({ id: u.id, body: { role: e.target.value as InstanceRole } })}
                    >
                      <option value="member">{t.roles.member}</option>
                      <option value="admin">{t.roles.instanceAdmin}</option>
                    </Select>
                    {u.hasPassword && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={self}
                        title={self ? t.admin.resetSelf : undefined}
                        onClick={() => setResetting(u)}
                      >
                        {t.admin.resetPassword}
                        <span className="visually-hidden"> {u.name}</span>
                      </Button>
                    )}
                    {u.disabled ? (
                      <Button size="sm" onClick={() => update.mutate({ id: u.id, body: { disabled: false } })}>
                        {t.admin.enable}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={self}
                        title={self ? t.admin.self : undefined}
                        onClick={() => setDisabling(u)}
                      >
                        {t.admin.disable}
                        <span className="visually-hidden"> {u.name}</span>
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
      <CreateUser open={creating} onClose={() => setCreating(false)} />
      <ResetPassword user={resetting} onClose={() => setResetting(null)} />
      <ConfirmDialog
        open={!!disabling}
        onClose={() => setDisabling(null)}
        onConfirm={() => disabling && update.mutate({ id: disabling.id, body: { disabled: true } })}
        title={t.admin.disable}
        confirmLabel={t.admin.disable}
        busy={update.isPending}
      >
        <p>{disabling && t.admin.disableConfirm(disabling.name)}</p>
      </ConfirmDialog>
    </div>
  );
}

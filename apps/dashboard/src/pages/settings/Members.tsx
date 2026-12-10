import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { isApiError } from '../../api/client.ts';
import { api, keys } from '../../api/endpoints.ts';
import type { Member, ProjectRole, User } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { ConfirmDialog } from '../../components/Dialog.tsx';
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
import { initials } from '../../layout/AppShell.tsx';

const ROLES: ProjectRole[] = ['admin', 'qa_lead', 'engineer', 'stakeholder', 'auditor'];

function RoleSelect({
  value,
  onChange,
  disabled,
  label,
}: {
  value: ProjectRole;
  onChange: (role: ProjectRole) => void;
  disabled?: boolean;
  label: string;
}) {
  const { t } = useI18n();
  return (
    <Select
      value={value}
      onChange={(e) => onChange(e.target.value as ProjectRole)}
      disabled={disabled}
      aria-label={label}
    >
      {ROLES.map((r) => (
        <option key={r} value={r}>
          {t.roles[r]}
        </option>
      ))}
    </Select>
  );
}

function AddMember({ slug, existing }: { slug: string; existing: Member[] }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [found, setFound] = useState<User | null | undefined>(undefined);
  const [role, setRole] = useState<ProjectRole>('engineer');
  const lookup = useMutation({
    mutationFn: () => api.userByEmail(email.trim()),
    onSuccess: (result) => setFound(result.items[0] ?? null),
  });
  const add = useMutation({
    mutationFn: (user: User) => api.setMember(slug, user.id, role),
    onSuccess: (member) => {
      toast(t.members.added(member.user.name));
      setEmail('');
      setFound(undefined);
      void client.invalidateQueries({ queryKey: keys.members(slug) });
    },
  });
  const already = found && existing.some((m) => m.user.id === found.id);
  return (
    <div className="stack">
      <form
        className="inline-form"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (email.trim()) lookup.mutate();
        }}
      >
        <Field label={t.auth.email} hint={t.members.addLead} className="grow">
          {(props) => (
            <Input
              {...props}
              type="email"
              value={email}
              onChange={(e) => {
                setEmail(e.target.value);
                setFound(undefined);
              }}
              placeholder="siti@tokokopi.example"
            />
          )}
        </Field>
        <Button type="submit" icon="search" busy={lookup.isPending} disabled={!email.trim()}>
          {t.members.find}
        </Button>
      </form>
      {lookup.isError && <Notice tone="failed">{errorMessage(lookup.error, t)}</Notice>}
      {found === null && <Notice tone="info">{t.members.notFound}</Notice>}
      {found && (
        <div className="found">
          <span className="me__avatar" aria-hidden="true">
            {initials(found.name)}
          </span>
          <div className="found__text">
            <p className="found__name">{found.name}</p>
            <p className="muted">{found.email}</p>
          </div>
          {already ? (
            <span className="muted">{t.roles[existing.find((m) => m.user.id === found.id)?.role ?? 'engineer']}</span>
          ) : (
            <div className="found__add">
              <RoleSelect value={role} onChange={setRole} label={t.members.found(found.name)} />
              <Button variant="primary" icon="plus" busy={add.isPending} onClick={() => add.mutate(found)}>
                {t.members.add}
              </Button>
            </div>
          )}
        </div>
      )}
      {add.isError && <Notice tone="failed">{errorMessage(add.error, t)}</Notice>}
    </div>
  );
}

export function Members() {
  const { t, fmt } = useI18n();
  const { slug, me, manage } = useProjectContext();
  const client = useQueryClient();
  const toast = useToast();
  const members = useQuery({ queryKey: keys.members(slug), queryFn: () => api.members(slug) });
  const [removing, setRemoving] = useState<Member | null>(null);
  const admin = can.manageMembers(manage);

  const change = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: ProjectRole }) => api.setMember(slug, userId, role),
    onSuccess: () => {
      toast(t.members.changed);
      void client.invalidateQueries({ queryKey: keys.members(slug) });
      void client.invalidateQueries({ queryKey: keys.me });
    },
    onError: (error) =>
      toast(isApiError(error) && error.status === 409 ? t.members.lastAdmin : errorMessage(error, t), 'failed'),
  });
  const remove = useMutation({
    mutationFn: (userId: string) => api.removeMember(slug, userId),
    onSuccess: () => {
      toast(t.members.removed);
      setRemoving(null);
      void client.invalidateQueries({ queryKey: keys.members(slug) });
    },
    onError: (error) => {
      setRemoving(null);
      toast(isApiError(error) && error.status === 409 ? t.members.lastAdmin : errorMessage(error, t), 'failed');
    },
  });

  return (
    <div className="page">
      <PageHeader title={t.members.title} lead={t.members.lead} />
      {admin && (
        <Section title={t.members.add}>
          <AddMember slug={slug} existing={members.data?.items ?? []} />
        </Section>
      )}
      <Section flush>
        {members.isPending ? (
          <SkeletonRows rows={4} />
        ) : members.isError ? (
          <ErrorState error={members.error} onRetry={() => void members.refetch()} />
        ) : (
          <ul className="people">
            {members.data.items.map((m) => {
              const self = m.user.id === me.user.id;
              return (
                <li key={m.user.id} className="person">
                  <span className="me__avatar" aria-hidden="true">
                    {initials(m.user.name)}
                  </span>
                  <div className="person__text">
                    <p className="person__name">
                      {m.user.name}
                      {self && <span className="tag">{t.members.you}</span>}
                    </p>
                    <p className="muted">{m.user.email}</p>
                  </div>
                  <p className="person__help muted">{t.members.roleHelp[m.role]}</p>
                  <div className="person__actions">
                    {admin ? (
                      <>
                        <RoleSelect
                          value={m.role}
                          onChange={(role) => change.mutate({ userId: m.user.id, role })}
                          disabled={change.isPending}
                          label={`${t.members.role}: ${m.user.name}`}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="trash"
                          onClick={() => setRemoving(m)}
                          aria-label={`${t.app.remove} ${m.user.name}`}
                        />
                      </>
                    ) : (
                      <span className="chip">{t.roles[m.role]}</span>
                    )}
                  </div>
                  <p className="person__since muted">
                    {t.members.since} {fmt.date(m.addedAt)}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
      <ConfirmDialog
        open={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={() => removing && remove.mutate(removing.user.id)}
        title={t.app.remove}
        confirmLabel={t.app.remove}
        busy={remove.isPending}
      >
        <p>{removing && t.members.removeConfirm(removing.user.name)}</p>
      </ConfirmDialog>
    </div>
  );
}

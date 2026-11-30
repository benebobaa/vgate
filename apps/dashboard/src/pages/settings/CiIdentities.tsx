/**
 * Project settings → CI identities (docs/stages.md): which pipelines may prove who they are with their own OIDC
 * token, by exact claims, and what each may do (push to which stages, create releases, promote to which stages).
 * Project admins only: the server answers 403 to anyone else, so nobody else sees the list.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { CiIdentity } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { Chip } from '../../components/Badges.tsx';
import { ConfirmDialog, Dialog } from '../../components/Dialog.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Mono,
  Notice,
  PageHeader,
  RelativeTime,
  Section,
  SkeletonRows,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import {
  DEFAULT_ISSUERS,
  ciIdentityInput,
  ciIdentityProblems,
  emptyCiDraft,
  type CiDraft,
  type CiProblem,
  pushStageOptions,
} from '../../lib/stages.ts';

function StageChecks({
  legend,
  stages,
  selected,
  onChange,
  error,
}: {
  legend: string;
  stages: string[];
  selected: string[];
  onChange: (next: string[]) => void;
  error?: string | null;
}) {
  return (
    <fieldset className="stage-row__roles">
      <legend className="field__label">{legend}</legend>
      <div className="stage-row__checks">
        {stages.map((stage) => (
          <label key={stage} className="check">
            <input
              type="checkbox"
              checked={selected.includes(stage)}
              onChange={(e) => onChange(e.target.checked ? [...selected, stage] : selected.filter((s) => s !== stage))}
            />
            {stage}
          </label>
        ))}
      </div>
      {error && <p className="field__error">{error}</p>}
    </fieldset>
  );
}

function NewIdentity({ slug, stages, onDone }: { slug: string; stages: string[]; onDone: () => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<CiDraft>(emptyCiDraft);
  const [touched, setTouched] = useState(false);
  const checks = ciIdentityProblems(draft, stages);
  const create = useMutation({
    mutationFn: () => api.createCiIdentity(slug, ciIdentityInput(draft)),
    onSuccess: () => {
      toast(t.ciIdentities.created, 'passed');
      void client.invalidateQueries({ queryKey: keys.ciIdentities(slug) });
      onDone();
    },
  });
  const set = (patch: Partial<CiDraft>) => {
    setTouched(true);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const message = (p: CiProblem | null) => (touched && p ? t.ciIdentities.problem[p] : null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (checks.ok) create.mutate();
  };
  const text = (key: 'name' | 'issuer' | 'repository' | 'ref' | 'workflowRef' | 'environment') => ({
    value: draft[key],
    autoComplete: 'off',
    spellCheck: false,
    onChange: (e: { target: { value: string } }) => set({ [key]: e.target.value }),
  });
  return (
    <form className="stack" onSubmit={submit} noValidate>
      {create.isError && <Notice tone="failed">{errorMessage(create.error, t)}</Notice>}
      {stages.length === 0 && <Notice tone="info">{t.ciIdentities.noLadderHint}</Notice>}
      <Field label={t.ciIdentities.name} error={message(checks.name)}>
        {(props) => <Input {...props} {...text('name')} maxLength={120} />}
      </Field>
      <Field label={t.ciIdentities.issuer} hint={t.ciIdentities.issuerHint} error={message(checks.issuer)}>
        {(props) => (
          <>
            <Input {...props} {...text('issuer')} inputMode="url" list="ci-issuers" />
            <datalist id="ci-issuers">
              {DEFAULT_ISSUERS.map((issuer) => (
                <option key={issuer} value={issuer} />
              ))}
            </datalist>
          </>
        )}
      </Field>
      <fieldset className="stack">
        <legend className="sub-title">{t.ciIdentities.claims}</legend>
        <Field
          label={t.ciIdentities.repository}
          hint={t.ciIdentities.repositoryHint}
          error={message(checks.repository)}
        >
          {(props) => <Input {...props} {...text('repository')} maxLength={220} />}
        </Field>
        <div className="form-pair">
          <Field label={t.ciIdentities.ref} hint={t.ciIdentities.refHint} optional error={message(checks.ref)}>
            {(props) => <Input {...props} {...text('ref')} maxLength={280} />}
          </Field>
          <Field
            label={t.ciIdentities.environment}
            hint={t.ciIdentities.environmentHint}
            optional
            error={message(checks.environment)}
          >
            {(props) => <Input {...props} {...text('environment')} maxLength={120} />}
          </Field>
        </div>
        <Field
          label={t.ciIdentities.workflowRef}
          hint={t.ciIdentities.workflowRefHint}
          optional
          error={message(checks.workflowRef)}
        >
          {(props) => <Input {...props} {...text('workflowRef')} maxLength={420} />}
        </Field>
      </fieldset>
      <fieldset className="stack">
        <legend className="sub-title">{t.ciIdentities.mayDo}</legend>
        <StageChecks
          legend={t.ciIdentities.pushStages}
          stages={pushStageOptions(stages)}
          selected={draft.pushStages}
          onChange={(pushStages) => set({ pushStages })}
          error={message(checks.pushStages)}
        />
        <label className="check">
          <input
            type="checkbox"
            checked={draft.canCreateReleases}
            onChange={(e) => set({ canCreateReleases: e.target.checked })}
          />
          {t.ciIdentities.canCreateReleases}
        </label>
        <StageChecks
          legend={t.ciIdentities.canPromote}
          stages={stages}
          selected={draft.canPromote}
          onChange={(canPromote) => set({ canPromote })}
          error={message(checks.canPromote)}
        />
      </fieldset>
      <div className="form-actions">
        <Button onClick={onDone}>{t.app.cancel}</Button>
        <Button type="submit" variant="primary" icon="plus" busy={create.isPending}>
          {t.ciIdentities.create}
        </Button>
      </div>
    </form>
  );
}

function Stages({ list, empty }: { list: string[]; empty: string }) {
  return list.length === 0 ? (
    <span className="muted">{empty}</span>
  ) : (
    <span className="chips">
      {list.map((s) => (
        <Chip key={s}>{s}</Chip>
      ))}
    </span>
  );
}

function ClaimList({ identity }: { identity: CiIdentity }) {
  const { t } = useI18n();
  const c = identity.claims;
  const rows: Array<[string, string | undefined]> = [
    [t.ciIdentities.repository, c.repository],
    [t.ciIdentities.ref, c.ref],
    [t.ciIdentities.workflowRef, c.workflowRef],
    [t.ciIdentities.environment, c.environment],
  ];
  return (
    <dl className="claims">
      {rows
        .filter(([, v]) => v)
        .map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>
              <Mono>{v}</Mono>
            </dd>
          </div>
        ))}
    </dl>
  );
}

export function CiIdentities() {
  const { t } = useI18n();
  const { slug, manage } = useProjectContext();
  const client = useQueryClient();
  const toast = useToast();
  const allowed = can.manageCi(manage);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<CiIdentity | null>(null);
  const identities = useQuery({
    queryKey: keys.ciIdentities(slug),
    queryFn: () => api.ciIdentities(slug),
    enabled: allowed,
  });
  const ladder = useQuery({ queryKey: keys.stages(slug), queryFn: () => api.stages(slug), enabled: allowed });
  const remove = useMutation({
    mutationFn: (identity: CiIdentity) => api.deleteCiIdentity(slug, identity.id),
    onSuccess: (_, identity) => {
      toast(t.ciIdentities.deleted(identity.name));
      setDeleting(null);
      void client.invalidateQueries({ queryKey: keys.ciIdentities(slug) });
    },
    onError: (error) => {
      setDeleting(null);
      toast(errorMessage(error, t), 'failed');
    },
  });
  const stageNames = ladder.data?.stages.map((s) => s.name) ?? [];
  const add = allowed ? (
    <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
      {t.ciIdentities.new}
    </Button>
  ) : undefined;

  return (
    <div className="page">
      <PageHeader title={t.ciIdentities.title} lead={t.ciIdentities.lead} actions={add} />
      {!allowed && <Notice tone="info">{t.ciIdentities.notAllowed}</Notice>}
      {allowed && (
        <Section flush>
          {identities.isPending ? (
            <SkeletonRows rows={3} />
          ) : identities.isError ? (
            <ErrorState error={identities.error} onRetry={() => void identities.refetch()} />
          ) : identities.data.length === 0 ? (
            <EmptyState icon="terminal" title={t.ciIdentities.empty} action={add}>
              <p>{t.ciIdentities.emptyHint}</p>
            </EmptyState>
          ) : (
            <div className="table-wrap" tabIndex={0}>
              <table className="table">
                <caption className="visually-hidden">{t.ciIdentities.title}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t.ciIdentities.name}</th>
                    <th scope="col">{t.ciIdentities.claims}</th>
                    <th scope="col">{t.ciIdentities.mayDo}</th>
                    <th scope="col">{t.ciIdentities.lastExchanged}</th>
                    <th scope="col">
                      <span className="visually-hidden">{t.ciIdentities.delete}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {identities.data.map((identity) => (
                    <tr key={identity.id}>
                      <th scope="row">
                        <span className="ci-name">{identity.name}</span>
                        <span className="ci-issuer muted">{identity.issuer}</span>
                        <span className="ci-issuer muted">
                          {t.ciIdentities.createdBy}: {identity.createdBy}
                        </span>
                      </th>
                      <td>
                        <ClaimList identity={identity} />
                      </td>
                      <td>
                        <dl className="claims">
                          <div>
                            <dt>{t.ciIdentities.pushesTo}</dt>
                            <dd>
                              <Stages list={identity.pushStages} empty={t.ciIdentities.none} />
                            </dd>
                          </div>
                          <div>
                            <dt>{t.ciIdentities.canReleases}</dt>
                            <dd>{identity.canCreateReleases ? t.app.yes : t.app.no}</dd>
                          </div>
                          <div>
                            <dt>{t.ciIdentities.canPromoteShort}</dt>
                            <dd>
                              <Stages list={identity.canPromote} empty={t.ciIdentities.none} />
                            </dd>
                          </div>
                        </dl>
                      </td>
                      <td>
                        {identity.lastExchangedAt ? (
                          <RelativeTime iso={identity.lastExchangedAt} />
                        ) : (
                          <span className="muted">{t.ciIdentities.never}</span>
                        )}
                      </td>
                      <td className="cell-actions">
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="trash"
                          onClick={() => setDeleting(identity)}
                          aria-label={t.ciIdentities.deleteLabel(identity.name)}
                        >
                          {t.ciIdentities.delete}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      )}
      <Dialog open={creating} onClose={() => setCreating(false)} title={t.ciIdentities.newTitle} size="lg">
        <NewIdentity slug={slug} stages={stageNames} onDone={() => setCreating(false)} />
      </Dialog>
      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
        title={t.ciIdentities.deleteTitle}
        confirmLabel={t.ciIdentities.delete}
        busy={remove.isPending}
      >
        <p>{deleting && t.ciIdentities.deleteConfirm(deleting.name)}</p>
      </ConfirmDialog>
    </div>
  );
}

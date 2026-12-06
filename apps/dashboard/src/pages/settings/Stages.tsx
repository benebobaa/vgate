/**
 * Project settings → Stage ladder (docs/stages.md): the stages a release climbs, in order, and the sign-off policy of
 * each. Project admins edit it; everyone else reads it. The ladder lives on the server, never in vgate.yaml.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { SignOffRole, StageLadder } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { Icon } from '../../components/Icon.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  Input,
  Notice,
  PageHeader,
  Section,
  Select,
  Skeleton,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { DEFAULT_BRANCH } from '../../lib/journeys.ts';
import {
  LADDER_LIMITS,
  SIGN_OFF_ROLES,
  draftsOf,
  ladderInput,
  ladderProblems,
  moveStage,
  type StageDraft,
} from '../../lib/stages.ts';
import { RequiredJourneys } from './RequiredJourneys.tsx';

let rowKey = 0;
const newKey = () => `stage-${++rowKey}`;

const REQUIRED_CHOICES = Array.from({ length: LADDER_LIMITS.maxRequired + 1 }, (_, n) => n);

function LadderForm({ ladder, slug, editable }: { ladder: StageLadder; slug: string; editable: boolean }) {
  const { t, fmt } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [rows, setRows] = useState<StageDraft[]>(() => draftsOf(ladder.stages, newKey));
  const [touched, setTouched] = useState(false);
  // A save elsewhere refreshes the ladder: take it unless this form has edits.
  const [base, setBase] = useState(ladder);
  if (base !== ladder) {
    setBase(ladder);
    if (!touched) setRows(draftsOf(ladder.stages, newKey));
  }
  const checks = ladderProblems(rows);
  // The project's own journeys are offered as suggestions; a journey that has not run yet can still be typed.
  const journeys = useQuery({
    queryKey: keys.journeys(slug, DEFAULT_BRANCH),
    queryFn: () => api.journeys(slug, { branch: DEFAULT_BRANCH }),
    enabled: editable,
    retry: false,
  });
  const known = [...(journeys.data?.journeys.map((j) => j.journey) ?? []), ...rows.flatMap((r) => r.requireJourneys)];
  const save = useMutation({
    mutationFn: () => api.setStages(slug, ladderInput(rows)),
    onSuccess: (next) => {
      client.setQueryData(keys.stages(slug), next);
      // Eligibility is computed against the ladder as it is now: every release's strip may have changed.
      void client.invalidateQueries({ queryKey: keys.releases(slug) });
      void client.invalidateQueries({ queryKey: ['project', slug, 'release'] });
      setRows(draftsOf(next.stages, newKey));
      setBase(next);
      setTouched(false);
      toast(t.stages.saved, 'passed');
    },
  });
  const edit = (next: StageDraft[]) => {
    setTouched(true);
    setRows(next);
  };
  const change = (index: number, patch: Partial<StageDraft>) =>
    edit(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const toggleRole = (index: number, role: SignOffRole, on: boolean) => {
    const row = rows[index];
    if (!row) return;
    change(index, { roles: on ? [...row.roles, role] : row.roles.filter((r) => r !== role) });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (checks.ok) save.mutate();
  };
  const ladderMessage =
    touched && checks.ladder
      ? checks.ladder === 'empty'
        ? t.stages.problem.ladderEmpty
        : t.stages.problem.tooMany
      : null;
  const nameMessage = (i: number) => {
    const p = checks.stages[i]?.name;
    if (!touched || !p) return null;
    return p === 'required'
      ? t.stages.problem.nameRequired
      : p === 'invalid'
        ? t.stages.problem.nameInvalid
        : t.stages.problem.nameDuplicate;
  };

  return (
    <form className="stack" onSubmit={submit} noValidate>
      {!editable && <Notice tone="info">{t.stages.notAdmin}</Notice>}
      {save.isError && <Notice tone="failed">{errorMessage(save.error, t)}</Notice>}
      {rows.length === 0 ? (
        <EmptyState icon="layers" title={t.stages.empty}>
          <p>{t.stages.emptyHint}</p>
        </EmptyState>
      ) : (
        <ol className="stage-editor" aria-label={t.stages.listLabel}>
          {rows.map((row, i) => {
            const label = row.name.trim() || t.stages.unnamed;
            const problems = checks.stages[i];
            return (
              <li key={row.key}>
                <fieldset className="stage-row" disabled={!editable}>
                  <legend className="stage-row__legend">
                    {t.stages.position(i + 1, rows.length)}
                    {row.name.trim() ? `: ${row.name.trim()}` : ''}
                  </legend>
                  <div className="form-pair">
                    <Field label={t.stages.name} hint={t.stages.nameHint} error={nameMessage(i)}>
                      {(props) => (
                        <Input
                          {...props}
                          value={row.name}
                          maxLength={64}
                          autoComplete="off"
                          spellCheck={false}
                          onChange={(e) => change(i, { name: e.target.value })}
                        />
                      )}
                    </Field>
                    <Field
                      label={t.stages.required}
                      hint={t.stages.requiredHint}
                      error={touched && problems?.required ? t.stages.problem.requiredRange : null}
                    >
                      {(props) => (
                        <Select
                          {...props}
                          value={row.required}
                          onChange={(e) => change(i, { required: Number(e.target.value) })}
                        >
                          {REQUIRED_CHOICES.map((n) => (
                            <option key={n} value={n}>
                              {n}
                            </option>
                          ))}
                        </Select>
                      )}
                    </Field>
                  </div>
                  <fieldset className="stage-row__roles">
                    <legend className="field__label">{t.stages.roles}</legend>
                    <div className="stage-row__checks">
                      {SIGN_OFF_ROLES.map((role) => (
                        <label key={role} className="check">
                          <input
                            type="checkbox"
                            checked={row.roles.includes(role)}
                            onChange={(e) => toggleRole(i, role, e.target.checked)}
                          />
                          {t.roles[role]}
                        </label>
                      ))}
                    </div>
                    {touched && problems?.roles && (
                      <p className="field__error">
                        <Icon name="alert" size={14} />
                        {t.stages.problem.rolesNeeded}
                      </p>
                    )}
                  </fieldset>
                  <div className="stage-row__criteria">
                    {editable ? (
                      <label className="check">
                        <input
                          type="checkbox"
                          checked={row.requireCriteria}
                          onChange={(e) => change(i, { requireCriteria: e.target.checked })}
                        />
                        {t.stages.requireCriteria}
                      </label>
                    ) : (
                      <p className="stage-row__criteria-read">
                        <span className="field__label">{t.stages.requireCriteria}: </span>
                        <span className={`badge badge--sm ${row.requireCriteria ? 'badge--info' : 'badge--pending'}`}>
                          <Icon name={row.requireCriteria ? 'check' : 'dash'} size={14} />
                          <span>{row.requireCriteria ? t.stages.requireCriteriaOn : t.stages.requireCriteriaOff}</span>
                        </span>
                      </p>
                    )}
                    <p className="field__hint">{t.stages.requireCriteriaHint}</p>
                  </div>
                  <RequiredJourneys
                    stage={row.name.trim()}
                    names={row.requireJourneys}
                    known={known}
                    editable={editable}
                    problems={touched ? (problems?.journeys ?? null) : null}
                    onChange={(next) => change(i, { requireJourneys: next })}
                  />
                  {editable && (
                    <div className="stage-row__actions">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="chevronUp"
                        className="stage-row__up"
                        disabled={i === 0}
                        onClick={() => edit(moveStage(rows, i, -1))}
                        aria-label={t.stages.moveUp(label)}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="chevronDown"
                        className="stage-row__down"
                        disabled={i === rows.length - 1}
                        onClick={() => edit(moveStage(rows, i, 1))}
                        aria-label={t.stages.moveDown(label)}
                      />
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="trash"
                        onClick={() => edit(rows.filter((_, j) => j !== i))}
                        aria-label={t.stages.remove(label)}
                      />
                    </div>
                  )}
                </fieldset>
              </li>
            );
          })}
        </ol>
      )}
      {ladderMessage && (
        <p className="field__error" role="alert">
          <Icon name="alert" size={14} />
          {ladderMessage}
        </p>
      )}
      {editable && (
        <div className="form-actions form-actions--start">
          <Button
            icon="plus"
            disabled={rows.length >= LADDER_LIMITS.maxStages}
            onClick={() =>
              edit([
                ...rows,
                {
                  key: newKey(),
                  name: '',
                  required: 0,
                  roles: [] as SignOffRole[],
                  requireCriteria: false,
                  requireJourneys: [],
                },
              ])
            }
          >
            {t.stages.add}
          </Button>
          <Button type="submit" variant="primary" icon="check" busy={save.isPending}>
            {t.stages.save}
          </Button>
        </div>
      )}
      {ladder.updatedAt && ladder.updatedBy && (
        <p className="muted">{t.stages.updated(fmt.dateTime(ladder.updatedAt), ladder.updatedBy)}</p>
      )}
    </form>
  );
}

export function Stages() {
  const { t } = useI18n();
  // The server checks the caller's role in the project (an instance admin who is no member may not even read the
  // ladder), so the page does too: `manage`, which lets an instance admin manage, would show controls that only 403.
  const { slug, role } = useProjectContext();
  const ladder = useQuery({ queryKey: keys.stages(slug), queryFn: () => api.stages(slug) });
  return (
    <div className="page page--narrow">
      <PageHeader title={t.stages.title} lead={t.stages.lead} />
      <Notice tone="info" icon="lock">
        <p>{t.stages.ladderLive}</p>
        <p>{t.stages.existing}</p>
      </Notice>
      {ladder.isPending ? (
        <Skeleton lines={6} />
      ) : ladder.isError ? (
        <ErrorState error={ladder.error} onRetry={() => void ladder.refetch()} />
      ) : (
        <Section title={t.stages.summary(ladder.data.stages.length)}>
          <LadderForm ladder={ladder.data} slug={slug} editable={can.manageStages(role)} />
        </Section>
      )}
    </div>
  );
}

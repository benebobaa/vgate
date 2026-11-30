/**
 * Queue an agent job: verify a pull request, or reproduce a bug. Opened from the Agents page (any kind), a change
 * (verify-pr, pre-filled with its pull request and head commit) or an incident (reproduce-bug, pre-filled with its
 * title, description and service). The budget starts at the project's default for the kind and may only be lowered.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { api, keys } from '../../api/endpoints.ts';
import type { JobKind, JobRequest } from '../../api/types.ts';
import { Dialog } from '../../components/Dialog.tsx';
import { useToast } from '../../components/Toast.tsx';
import { Button, Field, Input, Notice, Textarea, errorMessage } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { INTL_TAG } from '../../i18n/locale.ts';
import { JOB_KINDS, SHA, blockedReason, budgetProblems, budgetToSend, formatMinutes } from '../../lib/agents.ts';
import { usd } from '../../lib/kpis.ts';
import { useAgentPolicy } from './parts.tsx';

export interface JobPreset {
  kind: JobKind;
  pullRequest?: number;
  headSha?: string;
  title?: string;
  report?: string;
  service?: string;
  incidentId?: string;
}

export function NewJobDialog({
  slug,
  open,
  onClose,
  preset,
  lockKind,
}: {
  slug: string;
  open: boolean;
  onClose: () => void;
  preset?: JobPreset;
  lockKind?: boolean;
}) {
  const { t } = useI18n();
  const title =
    lockKind && preset?.kind === 'verify-pr'
      ? t.agents.verifyTitle
      : lockKind && preset?.kind === 'reproduce-bug'
        ? t.agents.reproduceTitle
        : t.agents.createTitle;
  return (
    <Dialog open={open} onClose={onClose} title={title} size="lg">
      <JobForm slug={slug} onClose={onClose} preset={preset} lockKind={lockKind} />
    </Dialog>
  );
}

const trimSha = (value: string) => value.trim().toLowerCase();

function JobForm({
  slug,
  onClose,
  preset,
  lockKind,
}: {
  slug: string;
  onClose: () => void;
  preset?: JobPreset;
  lockKind?: boolean;
}) {
  const { t, locale } = useI18n();
  const tag = INTL_TAG[locale];
  const client = useQueryClient();
  const toast = useToast();
  const navigate = useNavigate();
  const policy = useAgentPolicy(slug);
  const [kind, setKind] = useState<JobKind>(preset?.kind ?? 'verify-pr');
  const [pr, setPr] = useState(preset?.pullRequest ? String(preset.pullRequest) : '');
  const [headSha, setHeadSha] = useState(preset?.headSha ?? '');
  const [baseSha, setBaseSha] = useState('');
  const [focus, setFocus] = useState('');
  const [bugTitle, setBugTitle] = useState(preset?.title ?? '');
  const [report, setReport] = useState(preset?.report ?? '');
  const [service, setService] = useState(preset?.service ?? '');
  const [commitSha, setCommitSha] = useState('');
  const [touched, setTouched] = useState(false);
  // The budget starts at the policy's default for the kind, and again whenever the kind changes.
  const [budget, setBudget] = useState<{ kind: JobKind; maxUsd: string; maxMinutes: string } | null>(null);
  const ceiling = policy.data?.defaults[kind];
  if (ceiling && budget?.kind !== kind)
    setBudget({ kind, maxUsd: String(ceiling.maxUsd), maxMinutes: String(ceiling.maxMinutes) });
  const draft = budget ?? { kind, maxUsd: '', maxMinutes: '' };

  const create = useMutation({
    mutationFn: () => {
      const body: JobRequest =
        kind === 'verify-pr'
          ? {
              kind,
              input: {
                pullRequest: Number(pr.trim()),
                headSha: trimSha(headSha),
                ...(baseSha.trim() ? { baseSha: trimSha(baseSha) } : {}),
                ...(focus.trim() ? { focus: focus.trim() } : {}),
              },
            }
          : {
              kind,
              input: {
                title: bugTitle.trim(),
                report: report.trim(),
                ...(service.trim() ? { service: service.trim() } : {}),
                ...(preset?.incidentId ? { incidentId: preset.incidentId } : {}),
                ...(commitSha.trim() ? { commitSha: trimSha(commitSha) } : {}),
              },
            };
      const lowered = ceiling ? budgetToSend(draft, ceiling) : undefined;
      return api.createJob(slug, lowered ? { ...body, budget: lowered } : body);
    },
    onSuccess: (job) => {
      toast(t.agents.queued);
      void client.invalidateQueries({ queryKey: ['project', slug, 'jobs'] });
      client.setQueryData(keys.job(job.id), job);
      onClose();
      void navigate(`/p/${slug}/agents/${job.id}`);
    },
  });

  const budgetErrors = ceiling ? budgetProblems(draft, ceiling) : { maxUsd: null, maxMinutes: null };
  const errors =
    kind === 'verify-pr'
      ? {
          pr: !/^[1-9]\d{0,9}$/.test(pr.trim()) ? t.agents.prNumberInvalid : null,
          headSha: !headSha.trim() ? t.agents.required : !SHA.test(trimSha(headSha)) ? t.agents.shaInvalid : null,
          baseSha: baseSha.trim() && !SHA.test(trimSha(baseSha)) ? t.agents.shaInvalid : null,
        }
      : {
          title: !bugTitle.trim() ? t.agents.required : null,
          report: !report.trim() ? t.agents.required : null,
          commitSha: commitSha.trim() && !SHA.test(trimSha(commitSha)) ? t.agents.shaInvalid : null,
        };
  const show = (problem: string | null) => (touched ? problem : null);
  const budgetMessage = (problem: keyof typeof t.agents.budgetProblem | null) =>
    touched && problem ? t.agents.budgetProblem[problem] : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (Object.values(errors).some(Boolean) || budgetErrors.maxUsd || budgetErrors.maxMinutes) return;
    create.mutate();
  };
  const blocked = policy.data ? blockedReason(policy.data) : null;

  return (
    <form className="stack" onSubmit={submit} noValidate>
      {lockKind && (
        <p className="dialog__lead">{kind === 'verify-pr' ? t.agents.fromChangeLead : t.agents.fromIncidentLead}</p>
      )}
      {blocked && <Notice tone="attention">{t.agents.willNotRun[blocked]}</Notice>}
      {create.isError && <Notice tone="failed">{errorMessage(create.error, t)}</Notice>}
      {!lockKind && (
        <fieldset className="kind-pick">
          <legend className="field__label">{t.agents.kindLabel}</legend>
          <div className="kind-pick__options">
            {JOB_KINDS.map((k) => (
              <label key={k} className="check kind-pick__option">
                <input
                  type="radio"
                  name="job-kind"
                  value={k}
                  checked={kind === k}
                  onChange={() => {
                    setKind(k);
                    setTouched(false);
                  }}
                />
                <span>{t.agents.kind[k]}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}
      {kind === 'verify-pr' ? (
        <>
          <div className="form-pair form-pair--narrow-first">
            <Field label={t.agents.prNumber} error={show(errors.pr ?? null)}>
              {(props) => (
                <Input
                  {...props}
                  value={pr}
                  inputMode="numeric"
                  autoComplete="off"
                  onChange={(e) => setPr(e.target.value)}
                  autoFocus={!preset?.pullRequest}
                />
              )}
            </Field>
            <Field label={t.agents.headShaLabel} hint={t.agents.headShaHint} error={show(errors.headSha ?? null)}>
              {(props) => (
                <Input
                  {...props}
                  value={headSha}
                  className="mono-input"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setHeadSha(e.target.value)}
                />
              )}
            </Field>
          </div>
          <Field
            label={t.agents.baseShaLabel}
            optional
            hint={t.agents.baseShaHint}
            error={show(errors.baseSha ?? null)}
          >
            {(props) => (
              <Input
                {...props}
                value={baseSha}
                className="mono-input"
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setBaseSha(e.target.value)}
              />
            )}
          </Field>
          <Field label={t.agents.focusLabel} optional hint={t.agents.focusHint}>
            {(props) => (
              <Textarea {...props} rows={3} maxLength={2000} value={focus} onChange={(e) => setFocus(e.target.value)} />
            )}
          </Field>
        </>
      ) : (
        <>
          <Field label={t.agents.titleLabel} error={show(errors.title ?? null)}>
            {(props) => (
              <Input
                {...props}
                value={bugTitle}
                maxLength={200}
                onChange={(e) => setBugTitle(e.target.value)}
                autoFocus={!preset?.title}
              />
            )}
          </Field>
          <Field label={t.agents.reportLabel} hint={t.agents.reportHint} error={show(errors.report ?? null)}>
            {(props) => (
              <Textarea
                {...props}
                rows={5}
                maxLength={20000}
                value={report}
                onChange={(e) => setReport(e.target.value)}
              />
            )}
          </Field>
          <div className="form-pair">
            <Field label={t.agents.serviceLabel} optional>
              {(props) => <Input {...props} value={service} onChange={(e) => setService(e.target.value)} />}
            </Field>
            <Field
              label={t.agents.commitLabel}
              optional
              hint={t.agents.commitHint}
              error={show(errors.commitSha ?? null)}
            >
              {(props) => (
                <Input
                  {...props}
                  value={commitSha}
                  className="mono-input"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setCommitSha(e.target.value)}
                />
              )}
            </Field>
          </div>
        </>
      )}
      {ceiling ? (
        <fieldset className="budget-fields">
          <legend className="sub-title">{t.agents.budgetTitle}</legend>
          <p className="field__hint">
            {t.agents.budgetHint(usd(tag, ceiling.maxUsd), formatMinutes(tag, ceiling.maxMinutes))}
          </p>
          <div className="form-pair">
            <Field label={t.agents.maxUsd} error={budgetMessage(budgetErrors.maxUsd)}>
              {(props) => (
                <Input
                  {...props}
                  value={draft.maxUsd}
                  inputMode="decimal"
                  autoComplete="off"
                  onChange={(e) => setBudget({ ...draft, kind, maxUsd: e.target.value })}
                />
              )}
            </Field>
            <Field label={t.agents.maxMinutes} error={budgetMessage(budgetErrors.maxMinutes)}>
              {(props) => (
                <Input
                  {...props}
                  value={draft.maxMinutes}
                  inputMode="numeric"
                  autoComplete="off"
                  onChange={(e) => setBudget({ ...draft, kind, maxMinutes: e.target.value })}
                />
              )}
            </Field>
          </div>
        </fieldset>
      ) : (
        policy.isError && <p className="muted">{t.agents.noPolicy}</p>
      )}
      <div className="form-actions">
        <Button onClick={onClose}>{t.app.cancel}</Button>
        <Button type="submit" variant="primary" icon="agent" busy={create.isPending}>
          {t.agents.queue}
        </Button>
      </div>
    </form>
  );
}

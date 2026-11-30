/**
 * Project settings → Agents: the stop switch (QA lead or admin, a reason both ways, audited), today's spend against
 * the daily cap, the policy (project admin), and the four rules that keep agents honest, in plain words.
 */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { AgentPolicy, AgentPolicyInput, JobKind } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { Dialog } from '../../components/Dialog.tsx';
import { Icon, type IconKey } from '../../components/Icon.tsx';
import { useToast } from '../../components/Toast.tsx';
import {
  Button,
  ErrorState,
  Field,
  Input,
  Notice,
  PageHeader,
  Section,
  Skeleton,
  Textarea,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { INTL_TAG } from '../../i18n/locale.ts';
import { BUDGET_LIMITS, JOB_KINDS, formatMinutes, parseAmount, policyProblems } from '../../lib/agents.ts';
import { usd } from '../../lib/kpis.ts';
import { SpendBar, useAgentPolicy } from '../agents/parts.tsx';

type Draft = {
  enabled: boolean;
  dailyUsdCap: string;
  defaults: Record<JobKind, { maxUsd: string; maxMinutes: string }>;
  autoVerifyPullRequests: boolean;
  autoReproduceIncidents: boolean;
};

function draftOf(policy: AgentPolicy): Draft {
  return {
    enabled: policy.enabled,
    dailyUsdCap: String(policy.dailyUsdCap),
    defaults: {
      'verify-pr': {
        maxUsd: String(policy.defaults['verify-pr'].maxUsd),
        maxMinutes: String(policy.defaults['verify-pr'].maxMinutes),
      },
      'reproduce-bug': {
        maxUsd: String(policy.defaults['reproduce-bug'].maxUsd),
        maxMinutes: String(policy.defaults['reproduce-bug'].maxMinutes),
      },
    },
    autoVerifyPullRequests: policy.autoVerifyPullRequests ?? false,
    autoReproduceIncidents: policy.autoReproduceIncidents ?? false,
  };
}

function StopSwitch({ policy, slug, allowed }: { policy: AgentPolicy; slug: string; allowed: boolean }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [touched, setTouched] = useState(false);
  const stopping = !policy.stopped;
  const toggle = useMutation({
    mutationFn: () => api.agentStop(slug, { stopped: stopping, reason: reason.trim() }),
    onSuccess: (next) => {
      client.setQueryData(keys.agentPolicy(slug), next);
      toast(
        next.stopped ? t.agentSettings.stoppedToast : t.agentSettings.resumedToast,
        next.stopped ? 'info' : 'passed',
      );
      setOpen(false);
      setReason('');
      setTouched(false);
    },
  });
  const close = () => {
    setOpen(false);
    setTouched(false);
    toggle.reset();
  };
  return (
    <section
      className={`stop-switch${policy.stopped ? ' stop-switch--stopped' : ''}`}
      aria-labelledby="stop-switch-title"
    >
      <div className="stop-switch__state">
        <span className="stop-switch__icon" aria-hidden="true">
          <Icon name={policy.stopped ? 'stop' : 'agent'} size={26} />
        </span>
        <div>
          <p className="stop-switch__eyebrow" id="stop-switch-title">
            {t.agentSettings.stopTitle}
          </p>
          <p className="stop-switch__title">{policy.stopped ? t.agentSettings.stopped : t.agentSettings.running}</p>
          <p className="stop-switch__lead">
            {policy.stopped ? t.agentSettings.stoppedLead : t.agentSettings.runningLead}
          </p>
          {policy.stopped && (policy.stoppedBy || policy.stoppedReason) && (
            <dl className="facts facts--inline stop-switch__who">
              {policy.stoppedBy && (
                <div>
                  <dt>{t.agentSettings.stoppedBy}</dt>
                  <dd>{policy.stoppedBy}</dd>
                </div>
              )}
              {policy.stoppedReason && (
                <div>
                  <dt>{t.agentSettings.reason}</dt>
                  <dd className="facts__wrap">{policy.stoppedReason}</dd>
                </div>
              )}
            </dl>
          )}
        </div>
      </div>
      {allowed ? (
        <Button
          variant={policy.stopped ? 'secondary' : 'danger'}
          icon={policy.stopped ? 'play' : 'stop'}
          className="stop-switch__btn"
          onClick={() => setOpen(true)}
        >
          {policy.stopped ? t.agentSettings.resume : t.agentSettings.stop}
        </Button>
      ) : (
        <p className="muted stop-switch__note">{t.agentSettings.notAllowedStop}</p>
      )}
      <Dialog
        open={open}
        onClose={close}
        size="sm"
        title={stopping ? t.agentSettings.stopTitleDialog : t.agentSettings.resumeTitleDialog}
        footer={
          <>
            <Button onClick={close}>{t.app.cancel}</Button>
            <Button
              variant={stopping ? 'danger' : 'primary'}
              icon={stopping ? 'stop' : 'play'}
              busy={toggle.isPending}
              onClick={() => {
                setTouched(true);
                if (reason.trim()) toggle.mutate();
              }}
            >
              {stopping ? t.agentSettings.stopConfirm : t.agentSettings.resumeConfirm}
            </Button>
          </>
        }
      >
        <div className="stack">
          <p>{stopping ? t.agentSettings.stopLead : t.agentSettings.resumeLead}</p>
          {toggle.isError && <Notice tone="failed">{errorMessage(toggle.error, t)}</Notice>}
          <Field
            label={t.agentSettings.reasonLabel}
            hint={t.agentSettings.reasonHint}
            error={touched && !reason.trim() ? t.agentSettings.reasonRequired : null}
          >
            {(props) => (
              <Textarea
                {...props}
                rows={3}
                maxLength={500}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                autoFocus
              />
            )}
          </Field>
        </div>
      </Dialog>
    </section>
  );
}

function PolicyForm({ policy, slug, editable }: { policy: AgentPolicy; slug: string; editable: boolean }) {
  const { t, locale } = useI18n();
  const tag = INTL_TAG[locale];
  const client = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<Draft>(() => draftOf(policy));
  const [touched, setTouched] = useState(false);
  // A save elsewhere (or the stop switch) refreshes the policy: take its values unless this form has edits.
  const [base, setBase] = useState(policy);
  if (base !== policy) {
    setBase(policy);
    if (!touched) setDraft(draftOf(policy));
  }
  const save = useMutation({
    mutationFn: () => {
      const number = (raw: string) => parseAmount(raw) ?? 0;
      const body: AgentPolicyInput = {
        enabled: draft.enabled,
        dailyUsdCap: number(draft.dailyUsdCap),
        defaults: {
          'verify-pr': {
            maxUsd: number(draft.defaults['verify-pr'].maxUsd),
            maxMinutes: number(draft.defaults['verify-pr'].maxMinutes),
          },
          'reproduce-bug': {
            maxUsd: number(draft.defaults['reproduce-bug'].maxUsd),
            maxMinutes: number(draft.defaults['reproduce-bug'].maxMinutes),
          },
        },
        autoVerifyPullRequests: draft.autoVerifyPullRequests,
        autoReproduceIncidents: draft.autoReproduceIncidents,
      };
      return api.setAgentPolicy(slug, body);
    },
    onSuccess: (next) => {
      client.setQueryData(keys.agentPolicy(slug), next);
      setTouched(false);
      toast(t.agentSettings.saved);
    },
  });
  const problems = policyProblems(draft);
  const message = (p: keyof typeof t.agentSettings.policyProblem | null) =>
    touched && p ? t.agentSettings.policyProblem[p] : null;
  const invalid = !!problems.dailyUsdCap || JOB_KINDS.some((k) => problems[k].maxUsd || problems[k].maxMinutes);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!invalid) save.mutate();
  };
  const edit = (next: Partial<Draft>) => {
    setTouched(true);
    setDraft((d) => ({ ...d, ...next }));
  };
  const editKind = (kind: JobKind, key: 'maxUsd' | 'maxMinutes', value: string) =>
    edit({ defaults: { ...draft.defaults, [kind]: { ...draft.defaults[kind], [key]: value } } });

  return (
    <Section title={t.agentSettings.policyTitle} lead={t.agentSettings.policyLead}>
      <form className="stack policy-form" onSubmit={submit} noValidate>
        {!editable && <Notice tone="info">{t.agentSettings.notAdmin}</Notice>}
        {save.isError && <Notice tone="failed">{errorMessage(save.error, t)}</Notice>}
        <fieldset className="policy-form__fields" disabled={!editable}>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.enabled}
              onChange={(e) => edit({ enabled: e.target.checked })}
              aria-describedby="agents-enabled-hint"
            />
            <span className="toggle__text">
              <span className="toggle__label">{t.agentSettings.enabled}</span>
              <span className="field__hint" id="agents-enabled-hint">
                {t.agentSettings.enabledHint}
              </span>
            </span>
          </label>
          <Field
            label={t.agentSettings.dailyCap}
            hint={t.agentSettings.dailyCapHint}
            error={message(problems.dailyUsdCap)}
            className="policy-form__cap"
          >
            {(props) => (
              <Input
                {...props}
                value={draft.dailyUsdCap}
                inputMode="decimal"
                autoComplete="off"
                onChange={(e) => edit({ dailyUsdCap: e.target.value })}
              />
            )}
          </Field>
          <div>
            <h3 className="sub-title">{t.agentSettings.defaults}</h3>
            <p className="field__hint">
              {t.agentSettings.defaultsLead}{' '}
              {t.agentSettings.ranges(
                `${usd(tag, BUDGET_LIMITS.minUsd)}–${usd(tag, BUDGET_LIMITS.maxUsd)}`,
                `${formatMinutes(tag, BUDGET_LIMITS.minMinutes)}–${formatMinutes(tag, BUDGET_LIMITS.maxMinutes)}`,
              )}
            </p>
            <div className="policy-kinds">
              {JOB_KINDS.map((kind) => (
                <fieldset key={kind} className="policy-kind">
                  <legend className="policy-kind__name">{t.agents.kind[kind]}</legend>
                  <div className="form-pair">
                    <Field label={t.agentSettings.maxUsd} error={message(problems[kind].maxUsd)}>
                      {(props) => (
                        <Input
                          {...props}
                          value={draft.defaults[kind].maxUsd}
                          inputMode="decimal"
                          autoComplete="off"
                          onChange={(e) => editKind(kind, 'maxUsd', e.target.value)}
                        />
                      )}
                    </Field>
                    <Field label={t.agentSettings.maxMinutes} error={message(problems[kind].maxMinutes)}>
                      {(props) => (
                        <Input
                          {...props}
                          value={draft.defaults[kind].maxMinutes}
                          inputMode="numeric"
                          autoComplete="off"
                          onChange={(e) => editKind(kind, 'maxMinutes', e.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                </fieldset>
              ))}
            </div>
          </div>
          <div>
            <h3 className="sub-title">{t.agentSettings.auto}</h3>
            <div className="stack">
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={draft.autoVerifyPullRequests}
                  onChange={(e) => edit({ autoVerifyPullRequests: e.target.checked })}
                  aria-describedby="agents-auto-verify-hint"
                />
                <span className="toggle__text">
                  <span className="toggle__label">{t.agentSettings.autoVerify}</span>
                  <span className="field__hint" id="agents-auto-verify-hint">
                    {t.agentSettings.autoVerifyHint}
                  </span>
                </span>
              </label>
              <label className="toggle">
                <input
                  type="checkbox"
                  checked={draft.autoReproduceIncidents}
                  onChange={(e) => edit({ autoReproduceIncidents: e.target.checked })}
                  aria-describedby="agents-auto-reproduce-hint"
                />
                <span className="toggle__text">
                  <span className="toggle__label">{t.agentSettings.autoReproduce}</span>
                  <span className="field__hint" id="agents-auto-reproduce-hint">
                    {t.agentSettings.autoReproduceHint}
                  </span>
                </span>
              </label>
            </div>
          </div>
        </fieldset>
        {editable && (
          <div className="form-actions form-actions--start">
            <Button type="submit" variant="primary" icon="check" busy={save.isPending}>
              {t.agentSettings.save}
            </Button>
          </div>
        )}
      </form>
    </Section>
  );
}

const RULES: Array<{ key: 'keys' | 'tests' | 'pass' | 'budgets'; icon: IconKey }> = [
  { key: 'keys', icon: 'key' },
  { key: 'tests', icon: 'seal' },
  { key: 'pass', icon: 'dash' },
  { key: 'budgets', icon: 'clock' },
];

export function AgentSettings() {
  const { t } = useI18n();
  const { slug, manage } = useProjectContext();
  const policy = useAgentPolicy(slug);
  const p = policy.data;
  return (
    <div className="page page--narrow">
      <PageHeader title={t.agentSettings.title} lead={t.agentSettings.lead} />
      {policy.isPending ? (
        <Skeleton lines={6} />
      ) : policy.isError ? (
        <ErrorState error={policy.error} onRetry={() => void policy.refetch()} />
      ) : (
        p && (
          <>
            <StopSwitch policy={p} slug={slug} allowed={can.stopAgents(manage)} />
            <Section title={t.agentSettings.todayTitle} lead={t.agentSettings.todayLead}>
              <SpendBar spent={p.spentTodayUsd} limit={p.dailyUsdCap} label={t.agents.spendToday} />
            </Section>
            <PolicyForm policy={p} slug={slug} editable={can.manageAgentPolicy(manage)} />
          </>
        )
      )}
      <Section title={t.agentSettings.rulesTitle}>
        <ul className="honesty">
          {RULES.map((rule) => (
            <li key={rule.key} className="honesty__item">
              <span className="honesty__icon" aria-hidden="true">
                <Icon name={rule.icon} size={18} />
              </span>
              <div>
                <p className="honesty__title">{t.agentSettings.rules[rule.key]}</p>
                <p className="honesty__body">{t.agentSettings.rules[`${rule.key}Body`]}</p>
              </div>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

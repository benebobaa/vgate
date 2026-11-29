import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { Locale, NotificationEvent, NotificationRule, NotificationRuleInput } from '../../api/types.ts';
import { can, useProjectContext } from '../../auth.tsx';
import { CopyField } from '../../components/CopyField.tsx';
import { ConfirmDialog, Dialog } from '../../components/Dialog.tsx';
import { Icon, type IconKey } from '../../components/Icon.tsx';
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
  SkeletonRows,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { LOCALE_NAMES, LOCALES } from '../../i18n/locale.ts';

type Channel = NotificationRuleInput['channel'];
const CHANNELS: Channel[] = ['slack', 'email', 'webhook'];
const EVENTS: NotificationEvent[] = ['run.failed', 'run.attention', 'run.passed', 'approval.recorded'];
const CHANNEL_ICON: Record<Channel, IconKey> = { slack: 'bell', email: 'user', webhook: 'external' };

function NewRule({ slug, onCreated }: { slug: string; onCreated: (rule: NotificationRule) => void }) {
  const { t, locale } = useI18n();
  const [channel, setChannel] = useState<Channel>('slack');
  const [target, setTarget] = useState('');
  const [events, setEvents] = useState<NotificationEvent[]>(['run.failed', 'run.attention']);
  const [ruleLocale, setRuleLocale] = useState<Locale>(locale);
  const [stage, setStage] = useState('');
  const [service, setService] = useState('');
  const [touched, setTouched] = useState(false);
  const create = useMutation({
    mutationFn: () => {
      const filter = {
        ...(stage.trim() ? { stage: stage.trim() } : {}),
        ...(service.trim() ? { service: service.trim() } : {}),
      };
      return api.createNotification(slug, {
        channel,
        target: target.trim(),
        events,
        locale: ruleLocale,
        ...(Object.keys(filter).length ? { filter } : {}),
      });
    },
    onSuccess: (rule) => {
      setTarget('');
      setTouched(false);
      onCreated(rule);
    },
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!target.trim() || events.length === 0) return;
    create.mutate();
  };
  return (
    <form className="stack" onSubmit={submit} noValidate>
      {create.isError && <Notice tone="failed">{errorMessage(create.error, t)}</Notice>}
      <div className="form-grid">
        <Field label={t.notifications.channel}>
          {(props) => (
            <Select {...props} value={channel} onChange={(e) => setChannel(e.target.value as Channel)}>
              {CHANNELS.map((c) => (
                <option key={c} value={c}>
                  {t.notifications.channels[c]}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          label={t.notifications.target}
          hint={t.notifications.targetHint[channel]}
          error={touched && !target.trim() ? t.upload.required : null}
        >
          {(props) => (
            <Input
              {...props}
              type={channel === 'email' ? 'email' : 'url'}
              value={target}
              onChange={(e) => setTarget(e.target.value)}
              placeholder={channel === 'email' ? 'qa@tokokopi.example' : 'https://hooks.example.com/…'}
              maxLength={1000}
            />
          )}
        </Field>
        <fieldset className="checks-field span-2">
          <legend className="field__label">{t.notifications.events}</legend>
          <div className="check-grid">
            {EVENTS.map((ev) => (
              <label key={ev} className="check">
                <input
                  type="checkbox"
                  checked={events.includes(ev)}
                  onChange={(e) =>
                    setEvents((list) => (e.target.checked ? [...list, ev] : list.filter((x) => x !== ev)))
                  }
                />
                {t.notifications.eventNames[ev]}
              </label>
            ))}
          </div>
          {touched && events.length === 0 && (
            <p className="field__error">
              <Icon name="alert" size={14} />
              {t.notifications.noEvents}
            </p>
          )}
        </fieldset>
        <Field label={t.notifications.locale}>
          {(props) => (
            <Select {...props} value={ruleLocale} onChange={(e) => setRuleLocale(e.target.value as Locale)}>
              {LOCALES.map((l) => (
                <option key={l} value={l}>
                  {LOCALE_NAMES[l]}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <div className="form-pair">
          <Field label={t.notifications.filterStage} optional>
            {(props) => (
              <Input
                {...props}
                value={stage}
                onChange={(e) => setStage(e.target.value)}
                placeholder={t.notifications.allStages}
              />
            )}
          </Field>
          <Field label={t.notifications.filterService} optional>
            {(props) => (
              <Input
                {...props}
                value={service}
                onChange={(e) => setService(e.target.value)}
                placeholder={t.notifications.allServices}
              />
            )}
          </Field>
        </div>
      </div>
      <div className="form-actions">
        <Button type="submit" variant="primary" icon="plus" busy={create.isPending}>
          {t.notifications.add}
        </Button>
      </div>
    </form>
  );
}

export function Notifications() {
  const { t } = useI18n();
  const { slug, manage } = useProjectContext();
  const client = useQueryClient();
  const toast = useToast();
  const [secret, setSecret] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<NotificationRule | null>(null);
  const allowed = can.manageNotifications(manage);
  const rules = useQuery({
    queryKey: keys.notifications(slug),
    queryFn: () => api.notifications(slug),
    enabled: allowed,
  });
  const remove = useMutation({
    mutationFn: (rule: NotificationRule) => api.deleteNotification(slug, rule.id),
    onSuccess: () => {
      toast(t.notifications.deleted);
      setDeleting(null);
      void client.invalidateQueries({ queryKey: keys.notifications(slug) });
    },
    onError: (error) => {
      setDeleting(null);
      toast(errorMessage(error, t), 'failed');
    },
  });

  if (!allowed)
    return (
      <div className="page">
        <PageHeader title={t.notifications.title} />
        <Notice tone="info">{t.notifications.notAllowed}</Notice>
      </div>
    );

  return (
    <div className="page">
      <PageHeader title={t.notifications.title} lead={t.notifications.lead} />
      <Section title={t.notifications.add}>
        <NewRule
          slug={slug}
          onCreated={(rule) => {
            toast(t.notifications.created);
            void client.invalidateQueries({ queryKey: keys.notifications(slug) });
            if (rule.secret) setSecret(rule.secret);
          }}
        />
      </Section>
      <Section flush>
        {rules.isPending ? (
          <SkeletonRows rows={2} />
        ) : rules.isError ? (
          <ErrorState error={rules.error} onRetry={() => void rules.refetch()} />
        ) : rules.data.items.length === 0 ? (
          <EmptyState icon="bell" title={t.notifications.empty} />
        ) : (
          <ul className="rules">
            {rules.data.items.map((rule) => (
              <li key={rule.id} className="rule">
                <span className="rule__icon">
                  <Icon name={CHANNEL_ICON[rule.channel]} size={16} />
                </span>
                <div className="rule__main">
                  <p className="rule__target">
                    <strong>{t.notifications.channels[rule.channel]}</strong>{' '}
                    <span className="rule__url">{rule.target}</span>
                  </p>
                  <ul className="rule__events">
                    {rule.events.map((ev) => (
                      <li key={ev} className="chip">
                        {t.notifications.eventNames[ev]}
                      </li>
                    ))}
                    {rule.locale && <li className="chip">{LOCALE_NAMES[rule.locale]}</li>}
                    {rule.filter?.stage && (
                      <li className="chip">
                        {t.notifications.filterStage}: {rule.filter.stage}
                      </li>
                    )}
                    {rule.filter?.service && (
                      <li className="chip">
                        {t.notifications.filterService}: {rule.filter.service}
                      </li>
                    )}
                    {rule.hasSecret && (
                      <li className="chip">
                        <Icon name="lock" size={12} /> {t.notifications.signed}
                      </li>
                    )}
                  </ul>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  icon="trash"
                  onClick={() => setDeleting(rule)}
                  aria-label={`${t.app.remove}: ${rule.target}`}
                />
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Dialog
        open={!!secret}
        onClose={() => setSecret(null)}
        title={t.notifications.secretTitle}
        footer={
          <Button variant="primary" onClick={() => setSecret(null)}>
            {t.runners.done}
          </Button>
        }
      >
        <div className="stack">
          <Notice tone="attention" icon="key">
            {t.notifications.secretOnce}
          </Notice>
          {secret && <CopyField value={secret} secret />}
        </div>
      </Dialog>
      <ConfirmDialog
        open={!!deleting}
        onClose={() => setDeleting(null)}
        onConfirm={() => deleting && remove.mutate(deleting)}
        title={t.app.remove}
        confirmLabel={t.app.remove}
        busy={remove.isPending}
      >
        <p>{t.notifications.deleteConfirm}</p>
      </ConfirmDialog>
    </div>
  );
}

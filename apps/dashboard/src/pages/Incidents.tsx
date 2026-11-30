/**
 * Escaped defects: bugs found after a change shipped. Record one, link the change that introduced it, resolve it, and
 * name the regression test that now guards it.
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import { api, keys } from '../api/endpoints.ts';
import type { Incident, IncidentInput, IncidentSeverity, ProjectRole } from '../api/types.ts';
import { useProjectContext } from '../auth.tsx';
import { Chip, ToneBadge } from '../components/Badges.tsx';
import { Dialog } from '../components/Dialog.tsx';
import { Icon } from '../components/Icon.tsx';
import { useToast } from '../components/Toast.tsx';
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
  Textarea,
  errorMessage,
} from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { ExternalLink, safeHttpUrl } from './run/RunHeader.tsx';
import { NewJobDialog } from './agents/NewJobDialog.tsx';

export const SEVERITIES: readonly IncidentSeverity[] = ['critical', 'high', 'medium', 'low'];
const SEVERITY_TONE = { critical: 'failed', high: 'failed', medium: 'attention', low: 'neutral' } as const;

export function canRecordIncidents(role: ProjectRole | null): boolean {
  return role === 'engineer' || role === 'qa_lead' || role === 'admin';
}

/** A link a person typed for a ticket: http(s) only, anything else is refused before it is sent. */
export function isHttpLink(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/** `<input type="datetime-local">` value for now, in the browser's own zone. */
function localNow(): string {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

function RecordIncident({ slug, open, onClose }: { slug: string; open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [title, setTitle] = useState('');
  const [severity, setSeverity] = useState<IncidentSeverity>('high');
  const [detectedAt, setDetectedAt] = useState(localNow);
  const [description, setDescription] = useState('');
  const [link, setLink] = useState('');
  const [changeId, setChangeId] = useState('');
  const [service, setService] = useState('');
  const [touched, setTouched] = useState(false);
  const changes = useQuery({
    queryKey: keys.changes(slug, 'picker'),
    queryFn: () => api.changes(slug, { limit: 200 }),
    enabled: open,
  });
  const facets = useQuery({
    queryKey: keys.facets(slug),
    queryFn: () => api.facets(slug),
    enabled: open,
    retry: false,
  });
  const create = useMutation({
    mutationFn: () => {
      const body: IncidentInput = {
        title: title.trim(),
        severity,
        detectedAt: new Date(detectedAt).toISOString(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(link.trim() ? { link: link.trim() } : {}),
        ...(changeId ? { changeId } : {}),
        ...(service.trim() ? { service: service.trim() } : {}),
      };
      return api.createIncident(slug, body);
    },
    onSuccess: () => {
      toast(t.incidents.recorded);
      void client.invalidateQueries({ queryKey: keys.incidents(slug) });
      void client.invalidateQueries({ queryKey: ['project', slug] });
      setTitle('');
      setDescription('');
      setLink('');
      setChangeId('');
      setTouched(false);
      onClose();
    },
  });
  const errors = {
    title: !title.trim() ? t.upload.required : null,
    detectedAt: !detectedAt || Number.isNaN(new Date(detectedAt).getTime()) ? t.upload.required : null,
    link: link.trim() && !isHttpLink(link) ? t.incidents.linkInvalid : null,
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (errors.title || errors.detectedAt || errors.link) return;
    create.mutate();
  };
  return (
    <Dialog open={open} onClose={onClose} title={t.incidents.record} size="lg">
      <form className="stack" onSubmit={submit} noValidate>
        {create.isError && <Notice tone="failed">{errorMessage(create.error, t)}</Notice>}
        <Field label={t.incidents.titleLabel} error={touched ? errors.title : null}>
          {(props) => (
            <Input
              {...props}
              value={title}
              maxLength={200}
              placeholder={t.incidents.titlePlaceholder}
              onChange={(e) => setTitle(e.target.value)}
              autoFocus
            />
          )}
        </Field>
        <div className="form-pair">
          <Field label={t.incidents.severity}>
            {(props) => (
              <Select {...props} value={severity} onChange={(e) => setSeverity(e.target.value as IncidentSeverity)}>
                {SEVERITIES.map((s) => (
                  <option key={s} value={s}>
                    {t.incidents.severities[s]}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={t.incidents.detectedAt} error={touched ? errors.detectedAt : null}>
            {(props) => (
              <Input
                {...props}
                type="datetime-local"
                value={detectedAt}
                onChange={(e) => setDetectedAt(e.target.value)}
              />
            )}
          </Field>
        </div>
        <div className="form-pair">
          <Field label={t.incidents.change} optional>
            {(props) => (
              <Select {...props} value={changeId} onChange={(e) => setChangeId(e.target.value)}>
                <option value="">{t.incidents.changeUnknown}</option>
                {(changes.data?.items ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.pullRequest?.number ? `#${c.pullRequest.number} ` : ''}
                    {c.title}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={t.incidents.service} optional>
            {(props) => (
              <>
                <Input
                  {...props}
                  value={service}
                  list="incident-services"
                  onChange={(e) => setService(e.target.value)}
                />
                <datalist id="incident-services">
                  {(facets.data?.services ?? []).map((s) => (
                    <option key={s} value={s} />
                  ))}
                </datalist>
              </>
            )}
          </Field>
        </div>
        <Field label={t.incidents.description} optional>
          {(props) => (
            <Textarea
              {...props}
              rows={4}
              maxLength={8000}
              value={description}
              placeholder={t.incidents.descriptionPlaceholder}
              onChange={(e) => setDescription(e.target.value)}
            />
          )}
        </Field>
        <Field label={t.incidents.link} optional hint={t.incidents.linkHint} error={touched ? errors.link : null}>
          {(props) => (
            <Input
              {...props}
              type="url"
              value={link}
              placeholder="https://tickets.tokokopi.example/SHOP-512"
              onChange={(e) => setLink(e.target.value)}
            />
          )}
        </Field>
        <div className="form-actions">
          <Button onClick={onClose}>{t.app.cancel}</Button>
          <Button type="submit" variant="primary" busy={create.isPending}>
            {t.incidents.record}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function IncidentItem({ incident, slug, canEdit }: { incident: Incident; slug: string; canEdit: boolean }) {
  const { t, fmt } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [test, setTest] = useState(incident.regressionTest ?? '');
  const update = useMutation({
    mutationFn: (body: Parameters<typeof api.updateIncident>[2]) => api.updateIncident(slug, incident.id, body),
    onSuccess: (_, body) => {
      toast(
        body.status === 'resolved'
          ? t.incidents.resolvedToast
          : body.status === 'open'
            ? t.incidents.reopenedToast
            : t.incidents.testSaved,
      );
      void client.invalidateQueries({ queryKey: keys.incidents(slug) });
      void client.invalidateQueries({ queryKey: ['project', slug] });
    },
    onError: (error) => toast(errorMessage(error, t), 'failed'),
  });
  const [reproducing, setReproducing] = useState(false);
  const link = safeHttpUrl(incident.link);
  const resolved = incident.status === 'resolved';
  return (
    <li className={`incident${resolved ? ' incident--resolved' : ''}`}>
      <div className="incident__head">
        <ToneBadge tone={SEVERITY_TONE[incident.severity]} size="sm">
          {t.incidents.severities[incident.severity]}
        </ToneBadge>
        <ToneBadge tone={resolved ? 'passed' : 'attention'} size="sm">
          {t.incidents.status[incident.status]}
        </ToneBadge>
        {incident.service && <Chip>{incident.service}</Chip>}
      </div>
      <h3 className="incident__title">{incident.title}</h3>
      {incident.description && <p className="incident__desc">{incident.description}</p>}
      <p className="incident__meta">
        <span>{t.incidents.detected(fmt.dateTime(incident.detectedAt))}</span>
        <span>{t.incidents.reportedBy(incident.reportedBy.name)}</span>
        {incident.changeId && (
          <Link className="link" to={`/p/${slug}/changes/${encodeURIComponent(incident.changeId)}`}>
            <Icon name="pr" size={13} />
            {t.incidents.openChange}
          </Link>
        )}
        {link && <ExternalLink href={link}>{t.incidents.link}</ExternalLink>}
      </p>
      <div className="incident__guard">
        {canEdit ? (
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              update.mutate({ regressionTest: test.trim() || null });
            }}
          >
            <Field label={t.incidents.regressionTest} hint={t.incidents.regressionHint} className="grow">
              {(props) => (
                <Input
                  {...props}
                  value={test}
                  maxLength={200}
                  placeholder={t.incidents.regressionPlaceholder}
                  onChange={(e) => setTest(e.target.value)}
                />
              )}
            </Field>
            <Button type="submit" busy={update.isPending && update.variables?.regressionTest !== undefined}>
              {t.incidents.saveTest}
            </Button>
          </form>
        ) : (
          <p className="muted">
            {t.incidents.regressionTest}: {incident.regressionTest ?? t.incidents.noTest}
          </p>
        )}
        {canEdit && (
          <div className="incident__actions">
            <Button
              size="sm"
              variant={resolved ? 'ghost' : 'secondary'}
              icon={resolved ? undefined : 'check'}
              onClick={() => update.mutate({ status: resolved ? 'open' : 'resolved' })}
            >
              {resolved ? t.incidents.reopen : t.incidents.resolve}
              <span className="visually-hidden"> {incident.title}</span>
            </Button>
            {!resolved && (
              <Button size="sm" icon="agent" onClick={() => setReproducing(true)}>
                {t.agents.reproduceTitle}
                <span className="visually-hidden"> {incident.title}</span>
              </Button>
            )}
          </div>
        )}
        {canEdit && !resolved && (
          <NewJobDialog
            slug={slug}
            open={reproducing}
            onClose={() => setReproducing(false)}
            preset={{
              kind: 'reproduce-bug',
              title: incident.title,
              report: incident.description?.trim() || incident.title,
              service: incident.service,
              incidentId: incident.id,
            }}
            lockKind
          />
        )}
      </div>
    </li>
  );
}

export function Incidents() {
  const { t } = useI18n();
  const { slug, role, manage } = useProjectContext();
  const [recording, setRecording] = useState(false);
  const canEdit = canRecordIncidents(role ?? manage);
  const incidents = useInfiniteQuery({
    queryKey: keys.incidents(slug),
    queryFn: ({ pageParam }) => api.incidents(slug, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = incidents.data?.pages.flatMap((p) => p.items) ?? [];
  const action = canEdit ? (
    <Button variant="primary" icon="plus" onClick={() => setRecording(true)}>
      {t.incidents.record}
    </Button>
  ) : undefined;
  return (
    <div className="page">
      <PageHeader title={t.incidents.title} lead={t.incidents.lead} actions={action} />
      {!canEdit && <Notice tone="info">{t.incidents.notAllowed}</Notice>}
      {incidents.isPending ? (
        <SkeletonRows rows={3} />
      ) : incidents.isError ? (
        <ErrorState error={incidents.error} onRetry={() => void incidents.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState icon="check" title={t.incidents.empty} action={action}>
          <p>{t.incidents.emptyHint}</p>
        </EmptyState>
      ) : (
        <Section flush>
          <ul className="incidents">
            {items.map((incident) => (
              <IncidentItem key={incident.id} incident={incident} slug={slug} canEdit={canEdit} />
            ))}
          </ul>
          {incidents.hasNextPage && (
            <div className="list-foot">
              <Button onClick={() => void incidents.fetchNextPage()} busy={incidents.isFetchingNextPage}>
                {t.app.loadMore}
              </Button>
            </div>
          )}
        </Section>
      )}
      <RecordIncident slug={slug} open={recording} onClose={() => setRecording(false)} />
    </div>
  );
}

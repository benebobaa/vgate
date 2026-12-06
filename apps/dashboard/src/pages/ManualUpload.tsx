/**
 * A manual result: the form, files dropped or chosen, each file's SHA-256 computed here, then the same three-step
 * upload a runner uses (manifest, missing blobs with progress, complete) and on to the new run.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type DragEvent, type FormEvent } from 'react';
import { useNavigate } from 'react-router';
import { BLOB_ATTEMPTS, isRetryable, putBlobWithRetry } from '../api/client.ts';
import type { BundleManifest } from '../api/types.ts';
import { api, keys } from '../api/endpoints.ts';
import { can, useProjectContext } from '../auth.tsx';
import { Icon } from '../components/Icon.tsx';
import {
  Button,
  Field,
  Input,
  Notice,
  PageHeader,
  Section,
  Select,
  Textarea,
  errorMessage,
} from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import {
  COMMIT_PATTERN,
  isBuildDigest,
  MANUAL_LIMITS,
  MANUAL_OUTCOMES,
  ManifestError,
  SLUG_PATTERN,
  STAGE_PATTERN,
  buildManualManifest,
  sha256OfBlob,
  type ManualOutcome,
} from '../lib/manifest.ts';
import { TONE_ICON } from '../lib/outcome.ts';
import {
  DEFAULT_BRANCH,
  MAX_MANUAL_CRITERIA,
  manifestCriteria,
  manualCriterionIds,
  parseCriterionIds,
} from '../lib/criteria.ts';

interface Item {
  key: number;
  file: File;
  sha256?: string;
  test: string;
  loaded: number;
  /** queued → hashing → ready (or hash-error, which can be retried) → uploading → done; stored: the server had it. */
  state: 'queued' | 'hashing' | 'hash-error' | 'ready' | 'uploading' | 'done' | 'stored';
  error?: string;
  preview?: string;
}

type Phase = 'idle' | 'manifest' | 'upload' | 'complete' | 'done';

let nextKey = 1;

export function ManualUpload() {
  const { t, fmt } = useI18n();
  const { slug, role } = useProjectContext();
  const navigate = useNavigate();
  const client = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [service, setService] = useState('');
  const [stage, setStage] = useState('uat');
  const [title, setTitle] = useState('');
  const [outcome, setOutcome] = useState<ManualOutcome>('passed');
  const [summary, setSummary] = useState('');
  const [commit, setCommit] = useState('');
  const [branch, setBranch] = useState('');
  const [changeId, setChangeId] = useState('');
  const changes = useQuery({
    queryKey: keys.changes(slug, 'picker'),
    queryFn: () => api.changes(slug, { limit: 200 }),
    retry: false,
  });
  const [releaseVersion, setReleaseVersion] = useState('');
  const [digest, setDigest] = useState('');
  const releases = useQuery({
    queryKey: keys.releases(slug),
    queryFn: () => api.releases(slug, { limit: 100 }),
    retry: false,
  });
  const [pickedCriteria, setPickedCriteria] = useState<string[]>([]);
  const [typedCriteria, setTypedCriteria] = useState('');
  // The manual criteria the project knows (its main branch's newest gate run): the list to tick from.
  const knownCriteria = useQuery({
    queryKey: keys.criteria(slug, DEFAULT_BRANCH, ''),
    queryFn: () => api.criteria(slug, { branch: DEFAULT_BRANCH }),
    retry: false,
  });
  // Only the chosen service's manual criteria are offered: evidence counts for the service and build it names.
  const manualIds = manualCriterionIds(knownCriteria.data?.services ?? [], service.trim());
  const pickedNow = pickedCriteria.filter((id) => manualIds.includes(id));
  const typed = parseCriterionIds(typedCriteria);
  const namedCriteria = manifestCriteria(pickedNow, typed.ids) ?? [];
  const releaseItems = releases.data?.items ?? [];
  const buildOf = (version: string, name: string) =>
    releaseItems.find((r) => r.version === version)?.builds.find((b) => b.service === name)?.digest;
  const chooseRelease = (version: string) => {
    setReleaseVersion(version);
    const found = buildOf(version, service.trim());
    if (found) setDigest(found);
  };
  const chooseService = (name: string) => {
    setService(name);
    const found = buildOf(releaseVersion, name.trim());
    if (found) setDigest(found);
  };
  const [items, setItems] = useState<Item[]>([]);
  const [dragging, setDragging] = useState(false);
  const [touched, setTouched] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const hashQueue = useRef<Promise<void>>(Promise.resolve());
  const removed = useRef(new Set<number>());
  const lastManifest = useRef<{ key: string; manifest: BundleManifest } | null>(null);
  const [retrying, setRetrying] = useState<number | null>(null);

  if (role === 'stakeholder')
    return (
      <div className="page">
        <PageHeader title={t.upload.title} />
        <Notice tone="info">{t.upload.stakeholderOnly}</Notice>
      </div>
    );

  const errors = {
    service:
      service.trim() && !SLUG_PATTERN.test(service.trim())
        ? t.upload.serviceInvalid
        : namedCriteria.length > 0 && !service.trim()
          ? t.upload.serviceForCriteria
          : null,
    digest: digest.trim() && !isBuildDigest(digest.trim()) ? t.upload.digestInvalid : null,
    stage: !stage.trim() ? t.upload.required : !STAGE_PATTERN.test(stage.trim()) ? t.upload.stageInvalid : null,
    title: !title.trim() ? t.upload.required : null,
    commit: commit.trim() && !COMMIT_PATTERN.test(commit.trim().toLowerCase()) ? t.upload.commitInvalid : null,
    files: items.length === 0 ? t.upload.noFiles : null,
    criteria:
      typed.invalid.length > 0
        ? t.upload.criteriaInvalid(typed.invalid.join(', '))
        : namedCriteria.length > MAX_MANUAL_CRITERIA
          ? t.upload.criteriaTooMany
          : null,
  };
  const valid = Object.values(errors).every((e) => e === null);
  const busy = phase !== 'idle';

  const addFiles = (list: FileList | File[]) => {
    const problems: string[] = [];
    const incoming: Item[] = [];
    for (const file of Array.from(list)) {
      if (file.size > MANUAL_LIMITS.maxFileBytes) {
        problems.push(t.upload.fileTooLarge(file.name, fmt.bytes(MANUAL_LIMITS.maxFileBytes)));
        continue;
      }
      if (items.some((i) => i.file.name === file.name && i.file.size === file.size)) {
        problems.push(t.upload.duplicate(file.name));
        continue;
      }
      incoming.push({
        key: nextKey++,
        file,
        test: '',
        loaded: 0,
        state: 'queued',
        preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
      });
    }
    if (items.length + incoming.length > MANUAL_LIMITS.maxFiles) {
      problems.push(t.upload.tooMany);
      incoming.length = Math.max(0, MANUAL_LIMITS.maxFiles - items.length);
    }
    setNotes(problems);
    setItems((current) => [...current, ...incoming]);
    for (const item of incoming) enqueueHash(item);
  };

  // Files are fingerprinted one at a time, so only one file's bytes are in memory at once (up to the 512 MiB limit).
  const update = (key: number, patch: Partial<Item>) =>
    setItems((current) => current.map((i) => (i.key === key ? { ...i, ...patch } : i)));
  const enqueueHash = (item: Item) => {
    update(item.key, { state: 'queued', error: undefined });
    hashQueue.current = hashQueue.current.then(async () => {
      if (removed.current.has(item.key)) return;
      update(item.key, { state: 'hashing' });
      try {
        const sha256 = await sha256OfBlob(item.file);
        update(item.key, { sha256, state: 'ready' });
      } catch (e) {
        update(item.key, { state: 'hash-error', error: e instanceof Error ? e.message : String(e) });
      }
    });
  };

  const remove = (key: number) =>
    setItems((current) => {
      removed.current.add(key);
      const gone = current.find((i) => i.key === key);
      if (gone?.preview) URL.revokeObjectURL(gone.preview);
      return current.filter((i) => i.key !== key);
    });

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    if (!busy && event.dataTransfer.files.length) addFiles(event.dataTransfer.files);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    setError(null);
    if (!valid || busy || items.some((i) => !i.sha256)) {
      if (!valid) setError(t.upload.invalid);
      else if (items.some((i) => i.state === 'hash-error')) setError(t.upload.fixFiles);
      return;
    }
    try {
      setPhase('manifest');
      const form = {
        project: slug,
        service: service.trim() || undefined,
        stage: stage.trim(),
        title,
        outcome,
        summary,
        commitSha: commit.trim() || undefined,
        branch: branch.trim() || undefined,
        changeId: changeId || undefined,
        // Omitted when nothing is named: the server reads an absent field as "no criteria", never as an empty list.
        criteria: manifestCriteria(pickedNow, typed.ids),
        buildDigest: digest.trim() || undefined,
      };
      const files = items.map((i) => ({
        name: i.file.name,
        size: i.file.size,
        type: i.file.type,
        sha256: i.sha256 as string,
        test: i.test,
      }));
      // Trying again after a failed upload re-sends the same manifest (same id and times): the server resumes the
      // pending bundle and asks only for the blobs it still lacks. Anything edited in between makes a new bundle.
      const key = JSON.stringify({ form, files });
      if (lastManifest.current?.key !== key) lastManifest.current = { key, manifest: buildManualManifest(form, files) };
      const manifest = lastManifest.current.manifest;
      const state = await api.createManualBundle(slug, manifest);
      const missing = new Set(state.missing);
      setItems((current) =>
        current.map((i) => (i.sha256 && !missing.has(i.sha256) ? { ...i, state: 'stored', loaded: i.file.size } : i)),
      );
      setPhase('upload');
      const sent = new Set<string>();
      for (const item of items) {
        const sha = item.sha256 as string;
        if (!missing.has(sha) || sent.has(sha)) continue;
        sent.add(sha);
        setItems((current) => current.map((i) => (i.key === item.key ? { ...i, state: 'uploading' } : i)));
        await putBlobWithRetry(
          state.bundleId,
          sha,
          item.file,
          (loaded) => setItems((current) => current.map((i) => (i.key === item.key ? { ...i, loaded } : i))),
          (_attempt, waitMs) => setRetrying(Math.ceil(waitMs / 1000)),
        );
        setRetrying(null);
        setItems((current) =>
          current.map((i) => (i.sha256 === sha ? { ...i, state: 'done', loaded: i.file.size } : i)),
        );
      }
      setPhase('complete');
      const done = await api.completeBundle(state.bundleId);
      setPhase('done');
      void client.invalidateQueries({ queryKey: ['project', slug] });
      if (done.runId) void navigate(`/p/${slug}/runs/${done.runId}`);
      else void navigate(`/p/${slug}/runs`);
    } catch (e) {
      setPhase('idle');
      setRetrying(null);
      setItems((current) => current.map((i) => (i.state === 'uploading' ? { ...i, state: 'ready', loaded: 0 } : i)));
      setError(
        e instanceof ManifestError
          ? e.problems.join(' ')
          : isRetryable(e)
            ? t.upload.serverBusy(BLOB_ATTEMPTS)
            : errorMessage(e, t),
      );
    }
  };

  const total = items.reduce((sum, i) => sum + i.file.size, 0);
  const loaded = items.reduce((sum, i) => sum + i.loaded, 0);
  const finished = items.filter((i) => i.state === 'done' || i.state === 'stored').length;

  return (
    <div className="page">
      <PageHeader title={t.upload.title} lead={t.upload.lead} />
      {!can.upload(role) && role !== null && <Notice tone="info">{t.upload.stakeholderOnly}</Notice>}
      <form className="upload" onSubmit={(e) => void submit(e)} noValidate>
        <Section>
          <div className="form-grid">
            <Field label={t.upload.title_} error={touched ? errors.title : null} className="span-2">
              {(props) => (
                <Input
                  {...props}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t.upload.titlePlaceholder}
                  maxLength={200}
                  disabled={busy}
                />
              )}
            </Field>
            <fieldset className="outcome-pick span-2" disabled={busy}>
              <legend className="field__label">{t.upload.outcome}</legend>
              <div className="outcome-pick__opts">
                {MANUAL_OUTCOMES.map((o) => (
                  <label key={o} className={`outcome-pick__opt outcome-pick__opt--${o}`}>
                    <input
                      type="radio"
                      name="outcome"
                      value={o}
                      checked={outcome === o}
                      onChange={() => setOutcome(o)}
                    />
                    <Icon name={TONE_ICON[o]} size={16} />
                    {t.outcome[o]}
                  </label>
                ))}
              </div>
            </fieldset>
            <Field label={t.upload.service} optional error={touched ? errors.service : null}>
              {(props) => (
                <Input
                  {...props}
                  value={service}
                  onChange={(e) => chooseService(e.target.value)}
                  placeholder={t.upload.servicePlaceholder}
                  spellCheck={false}
                  list="release-services"
                  disabled={busy}
                />
              )}
            </Field>
            <datalist id="release-services">
              {(releaseItems.find((r) => r.version === releaseVersion)?.builds ?? []).map((b) => (
                <option key={b.service} value={b.service} />
              ))}
            </datalist>
            <Field label={t.upload.stage} error={touched ? errors.stage : null}>
              {(props) => (
                <Input
                  {...props}
                  value={stage}
                  onChange={(e) => setStage(e.target.value)}
                  list="stages"
                  spellCheck={false}
                  disabled={busy}
                />
              )}
            </Field>
            <datalist id="stages">
              {['pr', 'sit', 'uat', 'production'].map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
            <Field label={t.upload.release} optional hint={t.upload.releaseHint}>
              {(props) => (
                <Select
                  {...props}
                  value={releaseVersion}
                  onChange={(e) => chooseRelease(e.target.value)}
                  disabled={busy}
                >
                  <option value="">{t.upload.releaseNone}</option>
                  {releaseItems.map((r) => (
                    <option key={r.version} value={r.version}>
                      {r.version}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label={t.upload.digest} optional hint={t.upload.digestHint} error={touched ? errors.digest : null}>
              {(props) => (
                <Input
                  {...props}
                  value={digest}
                  onChange={(e) => setDigest(e.target.value)}
                  className="mono-input"
                  placeholder="sha256:…"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={busy}
                />
              )}
            </Field>
            <Field label={t.upload.summary} className="span-2" optional>
              {(props) => (
                <Textarea
                  {...props}
                  rows={4}
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                  placeholder={t.upload.summaryPlaceholder}
                  maxLength={4000}
                  disabled={busy}
                />
              )}
            </Field>
            <Field label={t.upload.commit} optional error={touched ? errors.commit : null}>
              {(props) => (
                <Input
                  {...props}
                  value={commit}
                  onChange={(e) => setCommit(e.target.value)}
                  className="mono-input"
                  spellCheck={false}
                  disabled={busy}
                />
              )}
            </Field>
            <Field label={t.upload.branch} optional>
              {(props) => (
                <Input
                  {...props}
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  spellCheck={false}
                  disabled={busy}
                />
              )}
            </Field>
            <Field label={t.upload.change} optional hint={t.upload.changeHint} className="span-2">
              {(props) => (
                <Select {...props} value={changeId} onChange={(e) => setChangeId(e.target.value)} disabled={busy}>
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
          </div>
        </Section>

        <Section title={t.upload.criteria} lead={t.upload.criteriaHint}>
          <div className="stack">
            {knownCriteria.isPending ? (
              <p className="muted">{t.upload.criteriaLoading}</p>
            ) : knownCriteria.isError ? (
              <Notice tone="attention" title={t.upload.criteriaLoadFailed} />
            ) : !service.trim() ? (
              <p className="muted">{t.upload.criteriaPickService}</p>
            ) : manualIds.length > 0 ? (
              <fieldset className="crit-pick" disabled={busy}>
                <legend className="field__label">{t.upload.criteriaPickFor(service.trim())}</legend>
                <div className="crit-pick__list">
                  {manualIds.map((id) => (
                    <label key={id} className="check">
                      <input
                        type="checkbox"
                        checked={pickedNow.includes(id)}
                        onChange={(e) =>
                          setPickedCriteria((current) =>
                            e.target.checked ? [...current, id] : current.filter((x) => x !== id),
                          )
                        }
                      />
                      <code className="mono">{id}</code>
                    </label>
                  ))}
                </div>
              </fieldset>
            ) : (
              <p className="muted">{t.upload.criteriaNoneFor(service.trim())}</p>
            )}
            {namedCriteria.length > 0 && !digest.trim() && (
              <Notice tone="attention" title={t.upload.criteriaNoDigest} />
            )}
            <Field label={t.upload.criteriaTyped} optional hint={t.upload.criteriaTypedHint} error={errors.criteria}>
              {(props) => (
                <Input
                  {...props}
                  value={typedCriteria}
                  onChange={(e) => setTypedCriteria(e.target.value)}
                  className="mono-input"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={busy}
                />
              )}
            </Field>
          </div>
        </Section>

        <Section title={t.upload.files}>
          <div
            className={`dropzone${dragging ? ' dropzone--active' : ''}${touched && errors.files ? ' dropzone--error' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              if (!busy) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            <Icon name="upload" size={22} />
            <p>
              {dragging ? t.upload.dropActive : t.upload.drop} {!dragging && t.upload.dropOr}{' '}
              {!dragging && (
                <button type="button" className="link-btn" onClick={() => input.current?.click()} disabled={busy}>
                  {t.upload.browse}
                </button>
              )}
            </p>
            <input
              ref={input}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = '';
              }}
            />
          </div>
          {touched && errors.files && (
            <p className="field__error">
              <Icon name="alert" size={14} />
              {errors.files}
            </p>
          )}
          {notes.length > 0 && (
            <Notice tone="attention">
              <ul className="lines">
                {notes.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            </Notice>
          )}
          {items.length > 0 && (
            <ul className="upload-files">
              {items.map((item) => {
                const pct = item.file.size ? Math.round((item.loaded / item.file.size) * 100) : 100;
                return (
                  <li key={item.key} className={`upload-file upload-file--${item.state}`}>
                    <span className="upload-file__thumb" aria-hidden="true">
                      {item.preview ? <img src={item.preview} alt="" /> : <Icon name="file" size={18} />}
                    </span>
                    <div className="upload-file__main">
                      <p className="upload-file__name">{item.file.name}</p>
                      <p className="upload-file__meta">
                        <span>{fmt.bytes(item.file.size)}</span>
                        {item.state === 'queued' ? (
                          <span>{t.upload.queued}</span>
                        ) : item.state === 'hashing' ? (
                          <span>{t.upload.hashing}</span>
                        ) : item.sha256 ? (
                          <code className="mono" title={item.sha256}>
                            sha256 {item.sha256.slice(0, 12)}
                          </code>
                        ) : null}
                        {item.state === 'stored' && <span>{t.upload.alreadyStored}</span>}
                      </p>
                      {item.state === 'hash-error' && (
                        <div className="upload-file__error" role="alert">
                          <Icon name="alert" size={14} />
                          <span>{t.upload.hashFailed(item.error ?? '')}</span>
                          <button type="button" className="link-btn" onClick={() => enqueueHash(item)} disabled={busy}>
                            {t.app.retry}
                          </button>
                        </div>
                      )}
                      <label className="upload-file__test">
                        <span className="visually-hidden">
                          {t.upload.testName}: {item.file.name}
                        </span>
                        <Input
                          value={item.test}
                          onChange={(e) =>
                            setItems((current) =>
                              current.map((i) => (i.key === item.key ? { ...i, test: e.target.value } : i)),
                            )
                          }
                          placeholder={`${t.upload.testName} (${t.app.optional}), ${t.upload.testNamePlaceholder}`}
                          disabled={busy}
                        />
                      </label>
                      {(item.state === 'uploading' || item.state === 'done' || item.state === 'stored') && (
                        <progress className="progress" max={100} value={pct} aria-label={item.file.name}>
                          {pct}%
                        </progress>
                      )}
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => remove(item.key)}
                      aria-label={t.upload.removeFile(item.file.name)}
                      disabled={busy}
                    >
                      {item.state === 'done' || item.state === 'stored' ? (
                        <Icon name="check" size={16} />
                      ) : (
                        <Icon name="trash" size={16} />
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Section>

        {error && <Notice tone="failed">{error}</Notice>}
        <div className="upload__foot">
          {busy ? (
            <div className="upload__status" role="status" aria-live="polite">
              <span className="spinner" aria-hidden="true" />
              <span>
                {phase === 'manifest'
                  ? t.upload.stepManifest
                  : phase === 'upload'
                    ? retrying !== null
                      ? t.upload.retrying(retrying)
                      : `${t.upload.stepUpload}: ${t.upload.progress(finished, items.length)}`
                    : phase === 'complete'
                      ? t.upload.stepComplete
                      : t.upload.done}
              </span>
              {phase === 'upload' && total > 0 && (
                <progress
                  className="progress progress--total"
                  max={total}
                  value={loaded}
                  aria-label={t.upload.stepUpload}
                />
              )}
            </div>
          ) : (
            <span />
          )}
          <Button
            type="submit"
            variant="primary"
            icon="upload"
            busy={busy}
            disabled={items.some((i) => i.state === 'hashing' || i.state === 'queued')}
          >
            {t.upload.submit}
          </Button>
        </div>
      </form>
    </div>
  );
}

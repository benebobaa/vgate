import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, keys } from '../api/endpoints.ts';
import { isInstanceAdmin, useSignedIn } from '../auth.tsx';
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
  SkeletonRows,
  errorMessage,
} from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';
import { SLUG_PATTERN } from '../lib/manifest.ts';

export function Projects() {
  const { t, fmt } = useI18n();
  const me = useSignedIn();
  const admin = isInstanceAdmin(me);
  const [creating, setCreating] = useState(false);
  const projects = useQuery({ queryKey: keys.projects, queryFn: api.projects });

  return (
    <div className="page">
      <PageHeader
        title={t.projects.title}
        lead={t.projects.lead}
        actions={
          admin && (
            <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
              {t.projects.create}
            </Button>
          )
        }
      />
      {projects.isPending ? (
        <SkeletonRows rows={3} />
      ) : projects.isError ? (
        <ErrorState error={projects.error} onRetry={() => void projects.refetch()} />
      ) : projects.data.items.length === 0 ? (
        <EmptyState
          icon="grid"
          title={t.projects.empty}
          action={
            admin && (
              <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
                {t.projects.create}
              </Button>
            )
          }
        >
          <p>{admin ? t.projects.emptyAdmin : t.projects.emptyHint}</p>
        </EmptyState>
      ) : (
        <ul className="project-list">
          {projects.data.items.map((project) => (
            <li key={project.slug}>
              <Link to={`/p/${project.slug}`} className="project-card">
                <span className="project-card__mark" aria-hidden="true">
                  {project.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="project-card__text">
                  <span className="project-card__name">{project.name}</span>
                  <span className="project-card__meta">
                    <code className="mono">{project.slug}</code>
                    {project.repoUrl && (
                      <span className="project-card__repo">{project.repoUrl.replace(/^https?:\/\//, '')}</span>
                    )}
                  </span>
                </span>
                <span className="project-card__role">
                  {project.myRole ? t.roles[project.myRole] : t.projects.notMember}
                  <span className="project-card__since">{fmt.date(project.createdAt)}</span>
                </span>
                <Icon name="chevronRight" size={18} />
              </Link>
            </li>
          ))}
        </ul>
      )}
      <CreateProject open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}

function CreateProject({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [touched, setTouched] = useState(false);
  const create = useMutation({
    mutationFn: () =>
      api.createProject({ slug, name: name.trim(), ...(repoUrl.trim() ? { repoUrl: repoUrl.trim() } : {}) }),
    onSuccess: (project) => {
      void client.invalidateQueries({ queryKey: keys.projects });
      void client.invalidateQueries({ queryKey: keys.me });
      toast(t.projects.created);
      onClose();
      void navigate(`/p/${project.slug}`);
    },
  });
  const slugError = touched && !SLUG_PATTERN.test(slug) ? t.projects.slugInvalid : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!SLUG_PATTERN.test(slug) || !name.trim()) return;
    create.mutate();
  };
  return (
    <Dialog open={open} onClose={onClose} title={t.projects.createTitle}>
      <form onSubmit={submit} className="stack" noValidate>
        {create.isError && <Notice tone="failed">{errorMessage(create.error, t)}</Notice>}
        <Field label={t.projects.nameLabel} error={touched && !name.trim() ? t.upload.required : null}>
          {(props) => (
            <Input
              {...props}
              value={name}
              placeholder="Toko Kopi"
              onChange={(e) => {
                setName(e.target.value);
                if (!touched)
                  setSlug(
                    e.target.value
                      .toLowerCase()
                      .replace(/[^a-z0-9]+/g, '-')
                      .replace(/^-+|-+$/g, '')
                      .slice(0, 63),
                  );
              }}
              autoFocus
            />
          )}
        </Field>
        <Field label={t.projects.slug} hint={t.projects.slugHint} error={slugError}>
          {(props) => (
            <Input {...props} value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} spellCheck={false} />
          )}
        </Field>
        <Field label={t.projects.repoUrl} optional>
          {(props) => (
            <Input
              {...props}
              type="url"
              value={repoUrl}
              placeholder="https://git.example.com/toko-kopi/shop"
              onChange={(e) => setRepoUrl(e.target.value)}
            />
          )}
        </Field>
        <div className="form-actions">
          <Button onClick={onClose}>{t.app.cancel}</Button>
          <Button type="submit" variant="primary" busy={create.isPending}>
            {t.projects.create}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

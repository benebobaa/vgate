import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { Me, ProjectRole, RunDetail } from '../../api/types.ts';
import { can } from '../../auth.tsx';
import { Icon } from '../../components/Icon.tsx';
import { useToast } from '../../components/Toast.tsx';
import { Button, Field, Notice, RelativeTime, Textarea, errorMessage } from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';

type Decision = 'approve' | 'reject';

/** Why this person cannot sign off this run, or null when they can. The server enforces the same rules. */
export function signOffBlock(
  me: Me,
  role: ProjectRole | null,
  run: RunDetail,
  t: ReturnType<typeof useI18n>['t'],
): string | null {
  if (role === null) return t.signoff.notMember;
  if (!can.signOff(role)) return t.signoff.roleNotAllowed(t.roles[role]);
  // The server is the authority (403); this only explains it before anyone tries. Runs stored before the contract
  // carried the uploader's id fall back to the name.
  if (run.origin.type === 'manual') {
    const own = run.origin.userId
      ? run.origin.userId === me.user.id
      : !!run.origin.user && run.origin.user === me.user.name;
    if (own) return t.signoff.ownUpload;
  }
  return null;
}

export function SignOff({ run, me, role }: { run: RunDetail; me: Me; role: ProjectRole | null }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const toast = useToast();
  const [decision, setDecision] = useState<Decision | null>(null);
  const [comment, setComment] = useState('');
  const [touched, setTouched] = useState(false);
  const blocked = signOffBlock(me, role, run, t);
  // Approving a failed agent verification overrules the agent's finding: a QA lead or admin only, with a comment (the
  // server enforces the same, docs/agents.md).
  const overrule = run.kind === 'verification' && run.outcome === 'failed';
  const mayOverrule = role === 'qa_lead' || role === 'admin';
  const history = [...run.approvals].sort((a, b) => b.at.localeCompare(a.at));

  const record = useMutation({
    mutationFn: (d: Decision) =>
      api.approve(run.id, { decision: d, ...(comment.trim() ? { comment: comment.trim() } : {}) }),
    onSuccess: (approval) => {
      toast(t.signoff.recorded[approval.decision], approval.decision === 'approve' ? 'passed' : 'failed');
      setDecision(null);
      setComment('');
      setTouched(false);
      void client.invalidateQueries({ queryKey: keys.run(run.id) });
      void client.invalidateQueries({ queryKey: ['project', run.project] });
    },
  });

  const commentRequired = decision === 'reject' || (overrule && decision === 'approve');
  const needComment = commentRequired && !comment.trim();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!decision || needComment) return;
    record.mutate(decision);
  };

  return (
    <section className="signoff" aria-labelledby="signoff-title">
      <div className="signoff__head">
        <h2 id="signoff-title">{t.signoff.title}</h2>
        <p className="panel__lead">{t.signoff.lead}</p>
      </div>
      {blocked ? (
        <p className="signoff__blocked">
          <Icon name="lock" size={16} />
          <span>{blocked}</span>
        </p>
      ) : (
        <form onSubmit={submit} className="stack">
          {run.origin.type === 'manual' && <Notice tone="manual">{t.signoff.manualWarning}</Notice>}
          {overrule && !mayOverrule && <Notice tone="attention">{t.signoff.overruleRole}</Notice>}
          {run.outcome === 'failed' && decision === 'approve' && (
            <Notice tone="attention">{overrule ? t.signoff.overruleWarning : t.signoff.failedWarning}</Notice>
          )}
          <div className="decide" role="radiogroup" aria-label={t.signoff.title}>
            <button
              type="button"
              role="radio"
              aria-checked={decision === 'approve'}
              className="decide__opt decide__opt--approve"
              disabled={overrule && !mayOverrule}
              onClick={() => setDecision('approve')}
            >
              <Icon name="check" size={18} />
              {t.signoff.approve}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={decision === 'reject'}
              className="decide__opt decide__opt--reject"
              onClick={() => setDecision('reject')}
            >
              <Icon name="cross" size={18} />
              {t.signoff.reject}
            </button>
          </div>
          {decision && (
            <>
              <Field
                label={t.signoff.comment}
                hint={t.signoff.commentHint}
                optional={!commentRequired}
                error={
                  touched && needComment
                    ? decision === 'approve'
                      ? t.signoff.overruleCommentRequired
                      : t.signoff.commentRequired
                    : null
                }
              >
                {(props) => (
                  <Textarea
                    {...props}
                    rows={3}
                    maxLength={4000}
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                  />
                )}
              </Field>
              {record.isError && <Notice tone="failed">{errorMessage(record.error, t)}</Notice>}
              <Button
                type="submit"
                variant={decision === 'approve' ? 'approve' : 'danger'}
                busy={record.isPending}
                className="btn--block"
              >
                {decision === 'approve' ? t.signoff.submitApprove : t.signoff.submitReject}
              </Button>
            </>
          )}
        </form>
      )}
      <div className="signoff__history">
        <h3>{t.signoff.history}</h3>
        {history.length === 0 ? (
          <p className="muted">{t.signoff.noHistory}</p>
        ) : (
          <ol className="history">
            {history.map((a) => (
              <li key={a.id} className={`history__item history__item--${a.decision}`}>
                <span className="history__icon">
                  <Icon name={a.decision === 'approve' ? 'check' : 'cross'} size={14} />
                </span>
                <div>
                  <p className="history__who">
                    {a.decision === 'approve' ? t.signoff.approvedBy(a.user.name) : t.signoff.rejectedBy(a.user.name)}
                    {a.role && <span className="history__role">{t.roles[a.role]}</span>}
                    {a.acknowledgesMissing && (
                      <span className="history__role history__role--ack" title={t.signoff.acknowledgedMissingHint}>
                        {t.signoff.acknowledgedMissing}
                      </span>
                    )}
                  </p>
                  <p className="history__when">
                    <RelativeTime iso={a.at} />
                  </p>
                  {a.comment && <p className="history__comment">{a.comment}</p>}
                </div>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}

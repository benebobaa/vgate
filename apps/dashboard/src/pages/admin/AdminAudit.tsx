/**
 * The audit chain: verify it end to end, export its head to keep outside vgate, and verify against an exported head
 * later. The chain alone shows edits; only a head kept elsewhere also shows that the newest entries were removed or
 * the whole chain rewritten.
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ClipboardEvent, type FormEvent } from 'react';
import { api, keys } from '../../api/endpoints.ts';
import type { AuditVerify, AuditVerifyQuery } from '../../api/types.ts';
import { isInstanceAdmin, useSignedIn } from '../../auth.tsx';
import { CopyField } from '../../components/CopyField.tsx';
import {
  Button,
  ErrorState,
  Field,
  Input,
  Notice,
  PageHeader,
  Section,
  Skeleton,
  errorMessage,
} from '../../components/ui.tsx';
import { useI18n } from '../../i18n/index.tsx';

const HASH = /^[0-9a-f]{64}$/;

/** An exported head as text: what the copy button gives and what the anchor form accepts pasted whole. */
export function headText(head: { seq: number; hash: string }): string {
  return JSON.stringify({ seq: head.seq, hash: head.hash });
}

export function parseHead(text: string): { seq: number; hash: string } | null {
  try {
    const value = JSON.parse(text.trim()) as { seq?: unknown; hash?: unknown };
    if (Number.isInteger(value.seq) && typeof value.hash === 'string' && HASH.test(value.hash.toLowerCase()))
      return { seq: value.seq as number, hash: value.hash.toLowerCase() };
  } catch {
    // not an exported head
  }
  return null;
}

function Result({ result, anchor, checkedAt }: { result: AuditVerify; anchor?: AuditVerifyQuery; checkedAt: string }) {
  const { t, fmt } = useI18n();
  const when = t.admin.lastChecked(fmt.dateTime(checkedAt));
  if (!result.ok && result.brokenAt !== null && result.brokenAt !== undefined)
    return (
      <Notice tone="failed" title={t.admin.verifyBroken(result.brokenAt)}>
        {when}
      </Notice>
    );
  if (anchor && result.anchorOk === false)
    return (
      <Notice tone="failed" title={t.admin.anchorFailed(anchor.seq ?? 0)}>
        {when}
      </Notice>
    );
  if (!result.ok)
    return (
      <Notice tone="failed" title={t.admin.verifyFailed}>
        {when}
      </Notice>
    );
  return (
    <Notice
      tone="passed"
      title={anchor ? t.admin.anchorOk(anchor.seq ?? 0, result.entries) : t.admin.verifyOk(result.entries)}
    >
      {when}
    </Notice>
  );
}

export function AdminAudit() {
  const { t } = useI18n();
  const me = useSignedIn();
  const admin = isInstanceAdmin(me);
  const head = useQuery({ queryKey: keys.auditHead, queryFn: api.auditHead, enabled: admin });
  const [checked, setChecked] = useState<{ at: string; anchor?: AuditVerifyQuery } | null>(null);
  const verify = useMutation({
    mutationFn: (anchor?: AuditVerifyQuery) => api.verifyAudit(anchor),
    onSuccess: (_, anchor) => setChecked({ at: new Date().toISOString(), anchor }),
  });
  const [seq, setSeq] = useState('');
  const [hash, setHash] = useState('');
  const [touched, setTouched] = useState(false);

  if (!admin)
    return (
      <div className="page">
        <PageHeader title={t.admin.auditTitle} />
        <Notice tone="info">{t.admin.onlyAdmins}</Notice>
      </div>
    );

  const seqError = !/^\d+$/.test(seq.trim()) ? t.admin.seqInvalid : null;
  const hashError = !HASH.test(hash.trim().toLowerCase()) ? t.admin.hashInvalid : null;
  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const parsed = parseHead(event.clipboardData.getData('text'));
    if (!parsed) return;
    event.preventDefault();
    setSeq(String(parsed.seq));
    setHash(parsed.hash);
  };
  const submitAnchor = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (seqError || hashError) return;
    verify.mutate({ seq: Number(seq.trim()), hash: hash.trim().toLowerCase() });
  };

  return (
    <div className="page page--narrow">
      <PageHeader title={t.admin.auditTitle} lead={t.admin.auditLead} />
      <Section title={t.admin.verifyTitle}>
        <div className="stack">
          <div>
            <Button
              variant="primary"
              icon="lock"
              busy={verify.isPending && !verify.variables}
              onClick={() => verify.mutate(undefined)}
            >
              {verify.isPending && !verify.variables ? t.admin.verifying : t.admin.verify}
            </Button>
          </div>
          {verify.isError && <Notice tone="failed">{errorMessage(verify.error, t)}</Notice>}
          {verify.data && checked && !checked.anchor && <Result result={verify.data} checkedAt={checked.at} />}
        </div>
      </Section>
      <Section title={t.admin.headTitle} lead={t.admin.headLead}>
        {head.isPending ? (
          <Skeleton lines={2} />
        ) : head.isError ? (
          <ErrorState error={head.error} onRetry={() => void head.refetch()} />
        ) : (
          <div className="stack">
            <dl className="facts facts--inline">
              <div>
                <dt>{t.admin.headSeq}</dt>
                <dd>{head.data.seq}</dd>
              </div>
              <div className="facts__wide">
                <dt>{t.admin.headHash}</dt>
                <dd className="facts__wrap mono">{head.data.hash}</dd>
              </div>
            </dl>
            <CopyField value={headText(head.data)} label={t.admin.headCopy} />
          </div>
        )}
      </Section>
      <Section title={t.admin.anchorTitle} lead={t.admin.anchorLead}>
        <form className="stack" onSubmit={submitAnchor} noValidate>
          <div className="form-pair form-pair--anchor">
            <Field label={t.admin.headSeq} error={touched ? seqError : null}>
              {(props) => (
                <Input
                  {...props}
                  inputMode="numeric"
                  value={seq}
                  onChange={(e) => setSeq(e.target.value)}
                  onPaste={onPaste}
                />
              )}
            </Field>
            <Field label={t.admin.headHash} hint={t.admin.pasteHint} error={touched ? hashError : null}>
              {(props) => (
                <Input
                  {...props}
                  className="mono-input"
                  spellCheck={false}
                  value={hash}
                  onChange={(e) => setHash(e.target.value)}
                  onPaste={onPaste}
                />
              )}
            </Field>
          </div>
          <div>
            <Button type="submit" icon="lock" busy={verify.isPending && !!verify.variables}>
              {t.admin.verifyAnchor}
            </Button>
          </div>
          {verify.data && checked?.anchor && (
            <Result result={verify.data} anchor={checked.anchor} checkedAt={checked.at} />
          )}
        </form>
      </Section>
    </div>
  );
}

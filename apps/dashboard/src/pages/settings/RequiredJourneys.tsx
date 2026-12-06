/**
 * One stage's `requireJourneys` (docs/journeys.md): the journeys that must have passed at the stage, on the release's
 * own builds, before a release may leave it. Names as chips; the project's journeys are offered as suggestions, and a
 * journey that has not run yet can still be typed. The names are checked against the contract before anything is
 * sent: journey names, unique, at most 50.
 */
import { useState, type KeyboardEvent } from 'react';
import { Field, Button, Input } from '../../components/ui.tsx';
import { Icon } from '../../components/Icon.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { MAX_REQUIRED_JOURNEYS, parseJourneyNames, suggestions, type JourneyListChecks } from '../../lib/journeys.ts';

export function RequiredJourneys({
  stage,
  names,
  known,
  editable,
  problems,
  onChange,
}: {
  /** The stage's name as it is typed so far, for the labels of the list. */
  stage: string;
  names: readonly string[];
  /** Journey names to offer: the project's own, and those other stages require. */
  known: readonly string[];
  editable: boolean;
  /** What the contract's rules find wrong with `names`, once the person has touched the form. */
  problems: Pick<JourneyListChecks, 'invalid' | 'duplicates' | 'tooMany'> | null;
  onChange: (next: string[]) => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const offered = suggestions(known, names);

  const add = (raw: string) => {
    const parsed = parseJourneyNames(raw, names);
    if (parsed.invalid.length > 0) return setMessage(t.stages.problem.journeyInvalid(parsed.invalid.join(', ')));
    if (names.length + parsed.names.length > MAX_REQUIRED_JOURNEYS) return setMessage(t.stages.problem.journeyTooMany);
    if (parsed.names.length > 0) onChange([...names, ...parsed.names]);
    setMessage(parsed.already.length > 0 ? t.stages.problem.journeyAlready(parsed.already.join(', ')) : null);
    setText('');
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter adds the name; it must not save the whole ladder.
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (text.trim()) add(text);
  };

  const chips =
    names.length === 0 ? null : (
      <ul className="jr-chips" aria-label={t.stages.journeyList(stage || t.stages.unnamed)}>
        {names.map((name) => (
          <li key={name} className="chip jr-chip">
            <span className="jr-chip__name">{name}</span>
            {editable && (
              <button
                type="button"
                className="jr-chip__remove"
                aria-label={t.stages.journeyRemove(name)}
                onClick={() => onChange(names.filter((n) => n !== name))}
              >
                <Icon name="cross" size={12} />
              </button>
            )}
          </li>
        ))}
      </ul>
    );

  if (!editable)
    return (
      <div className="stage-row__journeys">
        <div className="stage-row__criteria-read">
          <span className="field__label">{t.stages.requireJourneys}: </span>
          {chips ?? (
            <span className="badge badge--sm badge--pending">
              <Icon name="dash" size={14} />
              <span>{t.stages.journeyNone}</span>
            </span>
          )}
        </div>
        <p className="field__hint">{t.stages.requireJourneysHint}</p>
      </div>
    );

  return (
    <div className="stage-row__journeys">
      <p className="field__label">{t.stages.requireJourneys}</p>
      <p className="field__hint">{t.stages.requireJourneysHint}</p>
      {chips ?? <p className="muted">{t.stages.journeyNone}</p>}
      <div className="jr-add">
        <Field label={t.stages.journeyInput} hint={t.stages.journeyInputHint} error={message}>
          {(props) => (
            <Input
              {...props}
              value={text}
              maxLength={400}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setText(e.target.value);
                setMessage(null);
              }}
              onKeyDown={onKey}
            />
          )}
        </Field>
        <Button icon="plus" disabled={!text.trim()} onClick={() => add(text)}>
          {t.stages.journeyAdd}
        </Button>
      </div>
      {offered.length > 0 && (
        <div role="group" aria-label={t.stages.journeySuggest} className="jr-suggest">
          <span className="crit__label">{t.stages.journeySuggest}</span>
          {offered.map((name) => (
            <Button key={name} size="sm" icon="plus" onClick={() => onChange([...names, name])}>
              {t.stages.journeySuggestAdd(name)}
            </Button>
          ))}
        </div>
      )}
      {problems && (
        <p className="field__error" role="alert">
          <Icon name="alert" size={14} />
          {[
            problems.invalid.length > 0 ? t.stages.problem.journeyInvalid(problems.invalid.join(', ')) : '',
            problems.duplicates.length > 0 ? t.stages.problem.journeyDuplicate(problems.duplicates.join(', ')) : '',
            problems.tooMany ? t.stages.problem.journeyTooMany : '',
          ]
            .filter(Boolean)
            .join(' ')}
        </p>
      )}
    </div>
  );
}

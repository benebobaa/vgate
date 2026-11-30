/** Shared by the releases list and a release's page: the state of a stage and the ladder strip. */
import type { Actor, ReleaseStageStatus, StageState } from '../../api/types.ts';
import { Icon } from '../../components/Icon.tsx';
import { useI18n } from '../../i18n/index.tsx';
import { STAGE_STATE_ICON, STAGE_STATE_TONE, ladderStrip } from '../../lib/stages.ts';

/** A stage's state as a word with its own icon, so it never rests on colour. */
export function StageStateBadge({ state, size = 'sm' }: { state: StageState; size?: 'sm' | 'md' }) {
  const { t } = useI18n();
  return (
    <span
      className={`badge badge--${STAGE_STATE_TONE[state]} badge--${size} stage-state stage-state--${state}`}
      title={t.releases.stateHint[state]}
    >
      <Icon name={STAGE_STATE_ICON[state]} size={14} />
      <span>{t.releases.state[state]}</span>
    </span>
  );
}

/**
 * The ladder of one release as a row of chips, in ladder order: the stage, and its state in words and an icon. The
 * stage the release is on now is marked. Its accessible name says "stage: state" for each chip.
 */
export function LadderStrip({
  ladder,
  version,
}: {
  ladder: ReadonlyArray<Pick<ReleaseStageStatus, 'stage' | 'state'>>;
  version: string;
}) {
  const { t } = useI18n();
  const chips = ladderStrip(ladder);
  return (
    <ol className="ladder" aria-label={t.releases.ladderLabel(version)}>
      {chips.map((chip) => (
        <li
          key={chip.stage}
          className={`ladder__chip ladder__chip--${chip.state}${chip.current ? ' ladder__chip--current' : ''}`}
          aria-current={chip.current ? 'step' : undefined}
          title={t.releases.stateHint[chip.state]}
        >
          <Icon name={STAGE_STATE_ICON[chip.state]} size={14} />
          <span className="ladder__stage">{chip.stage}</span>
          <span className="visually-hidden">: </span>
          <span className="ladder__state">{t.releases.state[chip.state]}</span>
          {chip.current && <span className="ladder__now">{t.releases.current}</span>}
        </li>
      ))}
    </ol>
  );
}

/** Who did something: a name and, in words, what kind of actor it was (person, runner, CI). */
export function ActorName({ actor }: { actor: Actor }) {
  const { t } = useI18n();
  return <>{t.releases.by(actor.name, t.releases.actor[actor.type])}</>;
}

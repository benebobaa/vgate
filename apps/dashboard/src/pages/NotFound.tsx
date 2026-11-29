import { Link } from 'react-router';
import { EmptyState } from '../components/ui.tsx';
import { useI18n } from '../i18n/index.tsx';

export function NotFound() {
  const { t } = useI18n();
  return (
    <div className="page">
      <EmptyState
        icon="search"
        title={t.app.notFound}
        action={
          <Link className="btn btn--secondary btn--md" to="/">
            {t.app.goHome}
          </Link>
        }
      >
        <p>{t.app.notFoundHint}</p>
      </EmptyState>
    </div>
  );
}

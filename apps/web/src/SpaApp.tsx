import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Header } from './components/layout/Header';
import { SpaViewRouter } from './components/layout/SpaViewRouter';
import { useNotice } from './hooks/useNotice';
import { useSpaLanguage } from './hooks/useSpaLanguage';
import { resolveSessionStatus } from './lib/session';
import { currentUserClient } from './services/userService';
import type { CurrentUser } from './types';
import { NoticeBar, useCurrentUser } from '@rexezuge/web';

export default function SpaApp() {
  const { t } = useTranslation();
  const { notice, showNotice } = useNotice();
  const session = useCurrentUser<CurrentUser>(currentUserClient);
  // A language change patches the loaded account rather than re-fetching it, so
  // the shell does not flash its spinner.
  const [updatedUser, setUser] = useState<CurrentUser | null>(null);
  const user = updatedUser ?? session.user;
  const sessionStatus = resolveSessionStatus({ hasUser: user !== null, loading: session.loading, error: session.error });
  const { language, languageStatus, languagePending, handleLanguageChange } = useSpaLanguage({
    user,
    showNotice,
    setUser,
  });

  return (
    <div className="min-h-screen bg-[var(--color-surface-base)] text-[var(--color-text-primary)]">
      <Header userEmail={user?.email ?? null} />
      {notice && <NoticeBar notice={notice} statusLabels={{ success: t('common.success', 'Success'), error: t('common.error', 'Error') }} />}

      <SpaViewRouter
        user={user}
        sessionStatus={sessionStatus}
        onRetrySession={session.reload}
        showNotice={showNotice}
        language={languageStatus === 'error' ? 'unknown' : language}
        onLanguageChange={handleLanguageChange}
        languageDisabled={languagePending || languageStatus !== 'ready'}
      />
    </div>
  );
}

import { useTranslation } from 'react-i18next';
import { NoticeBar, useCurrentUser, useNotice, useSpaLanguage } from '@rexezuge/web';
import { Header } from './components/layout/Header';
import { SpaViewRouter } from './components/layout/SpaViewRouter';
import { LANGUAGE_STORAGE_KEY, SUPPORTED_LANGUAGES, spaI18n } from './i18n';
import { resolveSessionStatus } from './lib/session';
import { currentUserClient } from './services/userService';
import type { CurrentUser } from './types';

export default function SpaApp() {
  const { t } = useTranslation();
  const { notice, showNotice } = useNotice();
  const session = useCurrentUser<CurrentUser>(currentUserClient);
  const user = session.user;
  const sessionStatus = resolveSessionStatus({ hasUser: user !== null, loading: session.loading, error: session.error });
  // The language flow is the kit's: detection (localStorage, then the browser), bundle loading, `<html lang>` and local
  // persistence. The router stores no preferred language, so there is no `persist` and no backend `preferred`.
  const {
    language,
    status: languageStatus,
    pending: languagePending,
    changeLanguage,
  } = useSpaLanguage({ supported: SUPPORTED_LANGUAGES, storageKey: LANGUAGE_STORAGE_KEY, runtime: spaI18n });
  const handleLanguageChange = (tag: string) => {
    void changeLanguage(tag).then((saved) => {
      if (!saved) showNotice('error', t('errors.languageSaveFailed', 'Unable To Save Language.'));
    });
  };

  return (
    <div className="min-h-screen bg-[var(--color-surface-base)] text-[var(--color-text-primary)]">
      <Header userEmail={user?.email ?? null} />
      {notice && (
        <NoticeBar notice={notice} statusLabels={{ success: t('common.success', 'Success'), error: t('common.error', 'Error') }} />
      )}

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

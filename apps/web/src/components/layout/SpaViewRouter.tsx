import { Route, Routes } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { CurrentUser } from '../../types';
import type { SessionStatus } from '../../lib/session';
import { Button } from '../ui/Button';
import { Card } from '../ui/Card';
import { AppPage } from '@rexezuge/web';
import { LandingView } from '../../views/LandingView';
import { DashboardView } from '../../views/DashboardView';
import { NewVolumeView } from '../../views/NewVolumeView';
import { NewBackendView } from '../../views/NewBackendView';
import { VolumeView } from '../../views/VolumeView';
import { SettingsView } from '../../views/SettingsView';
import { Unauthorized } from '@rexezuge/web';

interface SpaViewRouterProps {
  user: CurrentUser | null;
  sessionStatus: SessionStatus;
  onRetrySession: () => void;
  showNotice: (kind: 'success' | 'error', message: string) => void;
  language: string;
  onLanguageChange: (lng: string) => void;
  languageDisabled?: boolean;
}

/**
 * Route switch extracted from `SpaApp` so the shell stays a thin composition
 * root. Props are the already-composed hook slices; no data fetching here.
 */
/**
`VolumeView`'s tri-state: `null` while the session is unknown, which includes
a failed `/user/me` — the volume still renders with public data.
*/
const VOLUME_AUTHORIZED: Readonly<Record<SessionStatus, boolean | null>> = {
  loading: null,
  error: null,
  signedIn: true,
  signedOut: false,
};

function SpaViewRouter({
  user,
  sessionStatus,
  onRetrySession,
  showNotice,
  language,
  onLanguageChange,
  languageDisabled,
}: SpaViewRouterProps) {
  const { t } = useTranslation();
  const authorized = VOLUME_AUTHORIZED[sessionStatus];
  // Auth is still resolving — volume routes render speculatively with public
  // data, but owner-gated routes stay on a spinner to avoid flashing
  // Landing/Unauthorized to signed-in users.
  // `/user/me` failed with something other than 401/403: we do not know who
  // this is, so owner-gated routes offer a retry instead of the sign-in prompt
  // — which would send a signed-in caller to Cloudflare Access for nothing.
  if (sessionStatus === 'error') {
    return (
      <Routes>
        <Route path="/:owner/:volume" element={<VolumeView authorized={authorized} showNotice={showNotice} />} />
        <Route
          path="*"
          element={
            <AppPage>
              <Card>
                <div role="alert">
                  <h1 className="text-lg font-semibold text-[var(--color-text-primary)]">
                    {t('errors.sessionLoadFailedTitle', 'Unable To Load Your Account')}
                  </h1>
                  <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
                    {t('errors.sessionLoadFailed', 'We Could Not Check Your Session. Please Try Again.')}
                  </p>
                  <Button variant="primary" className="mt-4" onClick={onRetrySession}>
                    {t('errors.sessionRetry', 'Retry')}
                  </Button>
                </div>
              </Card>
            </AppPage>
          }
        />
      </Routes>
    );
  }
  if (sessionStatus === 'loading') {
    return (
      <Routes>
        <Route path="/:owner/:volume" element={<VolumeView authorized={authorized} showNotice={showNotice} />} />
        <Route
          path="*"
          element={
            <div className="min-h-screen bg-[var(--color-surface-base)] flex items-center justify-center">
              <div className="h-10 w-10 rounded-full border-2 border-[var(--color-accent)] border-t-transparent animate-spin" />
            </div>
          }
        />
      </Routes>
    );
  }
  return (
    <Routes>
      <Route path="/" element={user ? <DashboardView showNotice={showNotice} /> : <LandingView />} />
      <Route
        path="/new"
        element={
          user ? (
            <NewVolumeView showNotice={showNotice} />
          ) : (
            <AppPage>
              <Unauthorized
                title={t('unauthorized.title', 'Access Required')}
                message={t('errors.signInToCreate', 'Sign In To Create Volumes.')}
                actionLabel={t('unauthorized.action', 'Sign In With Cloudflare Access')}
              />
            </AppPage>
          )
        }
      />
      <Route
        path="/backends/new"
        element={
          user ? (
            <NewBackendView showNotice={showNotice} />
          ) : (
            <AppPage>
              <Unauthorized
                title={t('unauthorized.title', 'Access Required')}
                message={t('errors.signInToManage', 'Sign In To Manage Backends.')}
                actionLabel={t('unauthorized.action', 'Sign In With Cloudflare Access')}
              />
            </AppPage>
          )
        }
      />
      <Route path="/:owner/:volume" element={<VolumeView authorized={authorized} showNotice={showNotice} />} />
      <Route
        path="/settings"
        element={
          user ? (
            <SettingsView
              user={user}
              showNotice={showNotice}
              language={language}
              onLanguageChange={onLanguageChange}
              languageDisabled={languageDisabled}
            />
          ) : (
            <AppPage>
              <Unauthorized
                title={t('unauthorized.title', 'Access Required')}
                message={t('errors.signInToManage', 'Sign In To Manage Settings.')}
                actionLabel={t('unauthorized.action', 'Sign In With Cloudflare Access')}
              />
            </AppPage>
          )
        }
      />
      <Route
        path="*"
        element={
          <AppPage>
            <Card>
              <h1 className="text-lg font-semibold text-[var(--color-text-primary)]">{t('errors.pageNotFound', 'Page Not Found')}</h1>
              <p className="mt-1 text-sm text-[var(--color-text-secondary)]">
                {t('errors.pageNotFoundDescription', 'The Page You Requested Does Not Exist.')}
              </p>
            </Card>
          </AppPage>
        }
      />
    </Routes>
  );
}

export { SpaViewRouter };
export type { SpaViewRouterProps };

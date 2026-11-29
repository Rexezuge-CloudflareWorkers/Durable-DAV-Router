// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { useCurrentUser } from '@rexezuge/web';
import { SpaViewRouter } from '../apps/web/src/components/layout/SpaViewRouter';
import { resolveSessionStatus } from '../apps/web/src/lib/session';
import { currentUserClient } from '../apps/web/src/services/userService';
import type { CurrentUser } from '../apps/web/src/types';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({
    t: (_key: string, fallback: string) => fallback,
  }),
}));

/**
The shell's gate, driven end to end: the kit's `useCurrentUser` over the real
`/user/me` client against a stubbed `fetch`, into the real router. The
regression this pins: every failure used to mean "signed out", so a 5xx or a
dropped connection rendered the sign-in prompt to a signed-in caller.
*/
function Shell() {
  const session = useCurrentUser<CurrentUser>(currentUserClient);
  const sessionStatus = resolveSessionStatus({ hasUser: session.user !== null, loading: session.loading, error: session.error });
  return (
    <SpaViewRouter
      user={session.user}
      sessionStatus={sessionStatus}
      onRetrySession={session.reload}
      showNotice={vi.fn()}
      language="en"
      onLanguageChange={vi.fn()}
    />
  );
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Shell />
    </MemoryRouter>,
  );
}

const respondWith = (status: number) => vi.fn(async () => Response.json({ error: 'Failure', message: 'Failure' }, { status }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('session gate', () => {
  it.each([401, 403])('renders the sign-in prompt for %i', async (status) => {
    vi.stubGlobal('fetch', respondWith(status));
    renderAt('/settings');
    expect(await screen.findByText('Access Required')).toBeTruthy();
    expect(screen.queryByText('Unable To Load Your Account')).toBeNull();
  });

  it.each([500, 502, 503])('does not render the sign-in prompt for %i', async (status) => {
    vi.stubGlobal('fetch', respondWith(status));
    renderAt('/settings');
    expect(await screen.findByText('Unable To Load Your Account')).toBeTruthy();
    expect(screen.queryByText('Access Required')).toBeNull();
    expect(screen.queryByText('Sign In With Cloudflare Access')).toBeNull();
  });

  it('does not render the sign-in prompt for a network failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    renderAt('/new');
    expect(await screen.findByText('Unable To Load Your Account')).toBeTruthy();
    expect(screen.queryByText('Access Required')).toBeNull();
  });

  it('retries the profile request from the error state', async () => {
    const fetchMock = respondWith(503);
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings');
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it('collapses the double mount of StrictMode into one request', async () => {
    const fetchMock = respondWith(401);
    vi.stubGlobal('fetch', fetchMock);
    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/settings']}>
          <Shell />
        </MemoryRouter>
      </StrictMode>,
    );
    await screen.findByText('Access Required');
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

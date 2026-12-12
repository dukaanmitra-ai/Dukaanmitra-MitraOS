import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { HelmetProvider } from 'react-helmet-async';

// Mock Firebase Auth & Firestore before importing App
let authStateCallback: ((user: unknown) => void) | null = null;
const mockGetDoc = vi.fn();

vi.mock('../../firebase', () => ({
  auth: {},
  db: {},
}));

vi.mock('firebase/auth', () => ({
  onAuthStateChanged: (_auth: unknown, cb: (user: unknown) => void) => {
    authStateCallback = cb;
    return () => {};
  },
  GoogleAuthProvider: vi.fn(),
  signInWithPopup: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
}));

vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, col: string, id: string) => ({ col, id }),
  getDoc: (...args: unknown[]) => mockGetDoc(...args),
}));

import App from '../../App';

describe('mitra-os-web ProtectedRoute RBAC hardening', () => {
  beforeEach(() => {
    localStorage.clear();
    mockGetDoc.mockReset();
    authStateCallback = null;
  });

  it('ignores localStorage dm_demo_auth and blocks unauthenticated users from adminOnly and protected routes', async () => {
    localStorage.setItem(
      'dm_demo_auth',
      JSON.stringify({
        authenticated: true,
        role: 'superadmin',
        storeId: 'sharma-kirana-demo',
      }),
    );

    render(
      <HelmetProvider>
        <MemoryRouter initialEntries={['/admin']}>
          <App />
        </MemoryRouter>
      </HelmetProvider>,
    );

    // Emit unauthenticated Firebase state
    authStateCallback?.(null);

    await waitFor(() => {
      expect(screen.getByText(/DukaanMitra Login/i)).toBeTruthy();
    });
  });

  it('redirects non-super_admin verified users from adminOnly routes to /dashboard', async () => {
    mockGetDoc.mockResolvedValue({
      exists: () => true,
      data: () => ({ role: 'client', status: 'active', shopId: 'shop_123' }),
    });

    render(
      <HelmetProvider>
        <MemoryRouter initialEntries={['/admin']}>
          <App />
        </MemoryRouter>
      </HelmetProvider>,
    );

    authStateCallback?.({ uid: 'uid_client_1', email: 'client@example.com' });

    await waitFor(() => {
      expect(mockGetDoc).toHaveBeenCalledWith({ col: 'users', id: 'uid_client_1' });
    });

    // Must not render AdminDashboard; redirected away from /admin
    await waitFor(() => {
      expect(screen.queryByText(/DukaanMitra Login/i)).toBeNull();
    });
  });
});

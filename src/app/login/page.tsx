'use client';

import React, { useActionState } from 'react';
import { loginAction, type LoginState } from './actions';

const initialState: LoginState = {};

export default function LoginPage(): React.JSX.Element {
  const [state, formAction, isPending] = useActionState(loginAction, initialState);

  return (
    <main
      style={{
        minHeight: '80vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <form
        action={formAction}
        style={{
          width: '100%',
          maxWidth: '380px',
          background: '#18181b',
          border: '1px solid #27272a',
          borderRadius: '10px',
          padding: '1.75rem',
        }}
      >
        <h1 style={{ fontSize: '1.25rem', marginTop: 0, marginBottom: '0.4rem' }}>
          InstaBox Gateway Login
        </h1>
        <p style={{ color: '#a1a1aa', fontSize: '0.85rem', marginBottom: '1.25rem' }}>
          Masukkan password administrator untuk mengakses monitor & web terminal.
        </p>

        <label
          htmlFor="password"
          style={{ display: 'block', fontSize: '0.8rem', marginBottom: '0.4rem', color: '#d4d4d8' }}
        >
          Password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          required
          autoFocus
          placeholder="••••••••••••"
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '0.6rem 0.75rem',
            borderRadius: '6px',
            border: '1px solid #3f3f46',
            background: '#09090b',
            color: '#fff',
            marginBottom: '1rem',
          }}
        />

        {state.error && (
          <p style={{ color: '#f87171', fontSize: '0.8rem', marginTop: 0, marginBottom: '1rem' }}>
            {state.error}
          </p>
        )}

        <button
          type="submit"
          disabled={isPending}
          style={{
            width: '100%',
            padding: '0.65rem',
            borderRadius: '6px',
            border: 'none',
            background: '#2563eb',
            color: '#fff',
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {isPending ? 'Memverifikasi...' : 'Masuk Dashboard'}
        </button>
      </form>
    </main>
  );
}

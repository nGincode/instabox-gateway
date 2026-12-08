import type { Metadata } from 'next';
import React from 'react';

export const metadata: Metadata = {
  title: 'InstaBox Gateway & Node Monitor',
  description: 'On-demand wake-up router dan analisa node InstaBox',
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <html lang="id">
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0, padding: '2rem', background: '#0a0a0a', color: '#ededed' }}>
        {children}
      </body>
    </html>
  );
}

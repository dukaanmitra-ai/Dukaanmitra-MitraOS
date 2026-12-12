import {ReactNode} from 'react';
import {MotionProvider} from '@/components/motion-provider';

type Props = {
  children: ReactNode;
};

// Since we have a localized app structure, this root layout 
// acts as a pass-through for the localized layouts.
// Next.js 13+ App Router requires a root layout.
export default function RootLayout({children}: Props) {
  return (
    <html lang="en">
      <body>
        <MotionProvider>{children}</MotionProvider>
      </body>
    </html>
  );
}

import { useCallback, useState, type ReactNode } from "react";

const NAME = "account-demo";

export type DemoTools = { accountId: string; signedIn: true; getToken: () => Promise<string>; onSignOut: () => Promise<void> };

/**
 * A pretend signed-in account for the browser tests, which answer every request
 * themselves. Never part of a production build: see `App`.
 */
export function DemoAccount({ children }: { children: (account: DemoTools) => ReactNode }) {
  const [left, setLeft] = useState(false);
  const getToken = useCallback(async () => `demo.${btoa(JSON.stringify({ sub: NAME }))}.demo`, []);
  const onSignOut = useCallback(async () => setLeft(true), []);
  return left ? <h1>Signed out</h1> : children({ accountId: NAME, signedIn: true, getToken, onSignOut });
}

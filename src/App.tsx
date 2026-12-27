import { ClerkProvider, SignIn, SignUp, useAuth, useClerk } from "@clerk/react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { accountIdFrom } from "./accountId";
import { clearOfflineAccount, lastAccount, lockEverySpace, rememberAccount } from "./offline";
import { useAmountsHidden } from "./hiddenAmounts";
import { removeAllAreas } from "./mapArea";
import { checkNotifications, turnNotificationsOff } from "./notifications";
import { signInKey } from "./signInKey";
import { StoreProvider, useStore } from "./store";
import { Layout } from "./components/Layout";
import { MovedNotice } from "./components/MovedNotice";
import { SiteFooter } from "./components/SiteFooter";
import { TripScene } from "./components/TripScene";
import { turnLockOff } from "./appLock";
import { AppLock } from "./components/AppLock";
import { UpdateNotice } from "./components/UpdateNotice";
import { POSTCARD } from "./design/look";
import { SCENE_COLOR } from "./design/scenes";
import { Dashboard } from "./pages/Dashboard";
import { HomePage } from "./pages/HomePage";
import { SharePage } from "./pages/SharePage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { PRODUCT_ROUTE_PATHS, resolveRouteTitle, type RouteTitleContext } from "./routing";
import { DemoAccount } from "./DemoAccount";
import { dropInvitation, waitingInvitation } from "./invitationLink";
import { sampleState, SAMPLE_SESSION } from "./sample";
import { today } from "./utils/dates";
import { AcceptInvitation, Welcome } from "./components/Welcome";
import { chooseSpace, chosenSpace, deviceKey, FIRST_SPACE, isSpaceId } from "./space";

const GroupsPage = lazy(() => import("./pages/GroupsPage").then((module) => ({ default: module.GroupsPage })));
const GroupPage = lazy(() => import("./pages/GroupPage").then((module) => ({ default: module.GroupPage })));
const TripPage = lazy(() => import("./pages/TripPage").then((module) => ({ default: module.TripPage })));
const FriendPage = lazy(() => import("./pages/FriendPage").then((module) => ({ default: module.FriendPage })));
const ActivityPage = lazy(() => import("./pages/ActivityPage").then((module) => ({ default: module.ActivityPage })));
const ReconciliationPage = lazy(() => import("./pages/ReconciliationPage").then((module) => ({ default: module.ReconciliationPage })));

function DocumentTitle({ context }: { context: RouteTitleContext }) {
  const { pathname } = useLocation();
  useEffect(() => {
    document.title = resolveRouteTitle(pathname, context);
  }, [context, pathname]);
  return null;
}

function RouteLoading() {
  return (
    <main className="pane route-loading" aria-busy="true" aria-live="polite">
      <span className="route-loading-line route-loading-title" />
      <span className="route-loading-line" />
      <span className="route-loading-line route-loading-short" />
      <span className="sr-only">Opening page…</span>
    </main>
  );
}

function LazyPage({ children }: { children: ReactNode }) {
  return <Suspense fallback={<RouteLoading />}>{children}</Suspense>;
}

function PrivateTitle() {
  const { state } = useStore();
  const groupNames = useMemo(
    () => new Map(state.groups.map((group) => [group.id, group.name])),
    [state.groups],
  );
  const friendNames = useMemo(
    () => new Map(state.people.map((person) => [person.id, person.name])),
    [state.people],
  );
  const context = useMemo<RouteTitleContext>(
    () => ({ authState: "signed-in", groupNames, friendNames }),
    [friendNames, groupNames],
  );
  return <DocumentTitle context={context} />;
}

function ProductRoutes() {
  return (
    <>
      <PrivateTitle />
      <AppLock />
      {/* Redraws every amount at once when they are hidden or shown. */}
      <Routes key={String(useAmountsHidden())}>
        <Route element={<Layout />}>
          <Route path="/" element={POSTCARD ? <HomePage /> : <Dashboard />} />
          <Route path="/activity" element={<LazyPage><ActivityPage /></LazyPage>} />
          <Route path="/all" element={<Navigate to="/activity?type=expense" replace />} />
          <Route path="/groups" element={<LazyPage><GroupsPage /></LazyPage>} />
          <Route path="/groups/:groupId" element={<LazyPage>{POSTCARD ? <TripPage /> : <GroupPage />}</LazyPage>} />
          <Route path="/share" element={POSTCARD ? <SharePage /> : <Navigate to="/" replace />} />
          <Route path="/friends/:friendId" element={<LazyPage><FriendPage /></LazyPage>} />
          <Route path="/settlements" element={<Navigate to="/?view=all&settle=1" replace />} />
          <Route path="/reconciliation" element={<LazyPage><ReconciliationPage /></LazyPage>} />
        </Route>
        <Route path="/join/*" element={<Navigate to="/" replace />} />
        <Route path="/invite" element={<Navigate to="/" replace />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </>
  );
}

/** Its own link to signing in would leave the invitation, so ours below replaces it. */
const NO_SIGN_IN_LINK = { elements: { footerAction: { display: "none" } } };
const NEW_PERSON = "fairshare-joining";

/**
 * Clerk's link says whether the invited address is new. New people get
 * the form to create an account straight away. Remembered for this tab, because
 * the form drops it from the address on its way through.
 */
function isNewPerson(search: string): boolean {
  const status = new URLSearchParams(search).get("__clerk_status");
  try {
    if (status) sessionStorage.setItem(NEW_PERSON, status);
    return (status ?? sessionStorage.getItem(NEW_PERSON)) === "sign_up";
  } catch {
    return status === "sign_up";
  }
}

function JoinForm() {
  const { search } = useLocation();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(() => isNewPerson(search));
  if (!creating) return <SignIn withSignUp routing="path" path="/join" />;
  return (
    <>
      <SignUp routing="path" path="/join" signInUrl="/" appearance={NO_SIGN_IN_LINK} />
      <p className="auth-switch">
        <button className="btn btn-secondary" type="button" onClick={() => {
          try { sessionStorage.removeItem(NEW_PERSON); } catch { /* Nothing was kept. */ }
          navigate("/join", { replace: true });
          setCreating(false);
        }}>I already have an account</button>
      </p>
    </>
  );
}

/** The demo ledger, for looking around. It is thrown away when the person leaves it. */
function SampleTrip({ onLeave }: { onLeave: () => void }) {
  const [state] = useState(() => sampleState(today()));
  const sample = useMemo(() => ({ state, session: SAMPLE_SESSION, leave: onLeave }), [onLeave, state]);
  return <StoreProvider accountId={SAMPLE_SESSION.accountId} sample={sample}><ProductRoutes /></StoreProvider>;
}

/** Opens and closes the sample trip, always from the first page. */
function useSample() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const show = useCallback((next: boolean) => { navigate("/", { replace: true }); setOpen(next); }, [navigate]);
  return { open, start: useCallback(() => show(true), [show]), leave: useCallback(() => show(false), [show]) };
}

const NOT_JOINING = { title: "Settle the trip, keep the friendship.", text: "Split trips and shared costs with people you know, and see who owes what. If someone invited you, open their invitation first." };
const JOINING = {
  /** Clerk's email. */
  email: { title: "You’re invited to FairShare.", text: "Sign in or create your account. Your invitation securely connects it to the person your host selected, then you’ll see the shared trips you belong to." },
  /** Someone's link or code. */
  link: { title: "You’re invited to FairShare.", text: "Sign in or create your account. Then you’ll see who invited you and what to, before you join anything." },
};

function AuthShell({ joining, onSample }: { joining?: "email" | "link"; onSample?: () => void }) {
  const { title, text } = joining ? JOINING[joining] : NOT_JOINING;
  return (
    <div className="auth-page">
      <main className="auth-shell">
        <UpdateNotice />
        {/* An invitation is finished where it was opened; the notice follows once signed in. */}
        {!joining && <MovedNotice signedIn={false} />}
        <section className="auth-intro" aria-labelledby="auth-title">
          {POSTCARD && <div className="auth-poster" style={{ backgroundColor: SCENE_COLOR.beach }}><TripScene scene="beach" /></div>}
          <p className="eyebrow">Private shared ledger</p>
          <h1 id="auth-title">{title}</h1>
          <p>{text}</p>
          {onSample && <p><button className="btn btn-secondary" type="button" onClick={onSample}>Look around a sample trip</button></p>}
          {joining && <p className="muted-copy">One account belongs to one person. The invitation expires after seven days.</p>}
        </section>
        <div>
          {/* Without withSignUp, "Sign up" leaves for Clerk's own page. */}
          {joining === "email"
            ? <JoinForm />
            : <SignIn withSignUp routing="hash" />}
          <p className="auth-legal"><a href="/privacy.html">Privacy</a><a href="/terms.html">Terms</a></p>
        </div>
      </main>
      <SiteFooter />
    </div>
  );
}

function SignedOutRoutes({ onSample }: { onSample: () => void }) {
  const titleContext = useMemo<RouteTitleContext>(() => ({ authState: "signed-out" }), []);
  return (
    <>
      <DocumentTitle context={titleContext} />
      <Routes>
        <Route path="/join/*" element={<AuthShell joining="email" />} />
        <Route path="/invite" element={<AuthShell joining="link" />} />
        {PRODUCT_ROUTE_PATHS.map((path) => <Route key={path} path={path} element={<AuthShell onSample={onSample} />} />)}
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </>
  );
}

/** How long to wait for sign-in before opening what is saved on the device. */
const SIGN_IN_WAIT_MS = 3_000;
/** With nothing saved there is nothing else to show, so a slow first visit gets longer. */
const FIRST_SIGN_IN_WAIT_MS = 20_000;
const SIGN_IN_RETRY_MS = 5_000;

/** The sign-in library gives up after one failed start. Start it again once there is internet. */
function useSignInRetry(status: string | undefined) {
  const clerk = useClerk();
  useEffect(() => {
    if (status !== "error") return;
    let timer = 0;
    let live = true;
    const next = () => { timer = window.setTimeout(retry, SIGN_IN_RETRY_MS); };
    const retry = async () => {
      if (navigator.onLine) {
        // Its loader otherwise waits on the script that already failed.
        if (!("Clerk" in window)) document.querySelector("script[data-clerk-js-script]")?.remove();
        document.querySelector("script[data-clerk-ui-script]")?.remove();
        await (clerk as { getEntryChunks?: () => Promise<void> }).getEntryChunks?.();
      }
      if (live) next();
    };
    next();
    return () => { live = false; window.clearTimeout(timer); };
  }, [clerk, status]);
}

export function AuthenticatedProduct() {
  const { isLoaded, isSignedIn, userId: clerkId, sessionClaims, sessionId, getToken, signOut } = useAuth();
  const { status } = useClerk();
  const { pathname } = useLocation();
  const previousAccount = useRef<string | null>(null);
  const signingOut = useRef<string | null>(null);
  const loadingContext = useMemo<RouteTitleContext>(() => ({ authState: "loading" }), []);
  const [gaveUp, setGaveUp] = useState(() => !navigator.onLine);
  useSignInRetry(status);
  const sample = useSample();

  // The token can be missing for a moment while it is renewed, so the answer is kept for the session.
  const identified = useRef<{ sessionId: string; accountId: string } | null>(null);
  const foundId = isLoaded && isSignedIn ? accountIdFrom(sessionClaims ?? { sub: clerkId }, signInKey()) : null;
  if (foundId && sessionId) identified.current = { sessionId, accountId: foundId };
  const userId = foundId ?? (isSignedIn && identified.current?.sessionId === sessionId ? identified.current.accountId : null);

  const signedIn = Boolean(isLoaded && isSignedIn && userId);
  // Without internet the library can say "signed out" just because it could not
  // ask. Believing that would delete the saved ledger.
  const signedOut = Boolean(isLoaded && !isSignedIn && status !== "degraded");
  const unsure = !signedIn && !signedOut;

  useEffect(() => {
    if (!unsure || gaveUp) return;
    if (status === "error" || status === "degraded") { setGaveUp(true); return; }
    const giveUp = () => setGaveUp(true);
    const timer = window.setTimeout(giveUp, lastAccount() ? SIGN_IN_WAIT_MS : FIRST_SIGN_IN_WAIT_MS);
    window.addEventListener("offline", giveUp);
    return () => { window.clearTimeout(timer); window.removeEventListener("offline", giveUp); };
  }, [gaveUp, status, unsure]);

  useEffect(() => {
    if (signedIn && userId) {
      const last = lastAccount();
      // Someone else signed in: hide the ledger that was here, keep its unsent changes.
      if (last && last !== userId) void lockEverySpace(last).catch(() => undefined);
      previousAccount.current = userId;
      if (signingOut.current !== userId) rememberAccount(userId);
      return;
    }
    if (!signedOut) return;
    const accountId = previousAccount.current ?? lastAccount();
    if (!accountId) return;
    previousAccount.current = null;
    // A session can also end by expiring. Only a sign-out chosen here may
    // delete unsent changes; otherwise they wait for this account to return.
    const forget = signingOut.current === accountId ? clearOfflineAccount : lockEverySpace;
    void forget(accountId).catch(() => undefined);
  }, [signedIn, signedOut, userId]);

  const signOutAndForget = useCallback(async (deleted = false) => {
    if (!userId) return;
    signingOut.current = userId;
    try {
      await turnNotificationsOff(getToken).catch(() => undefined);
      // A deleted account has no session left to end.
      await signOut(sessionId ? { sessionId } : undefined).catch((error: unknown) => { if (!deleted) throw error; });
      rememberAccount(null);
      turnLockOff(userId);
      await removeAllAreas().catch(() => undefined);
      await clearOfflineAccount(userId).catch(() => undefined);
      if (deleted) window.location.assign("/");
    } finally {
      signingOut.current = null;
    }
  }, [getToken, sessionId, signOut, userId]);
  const signOutHere = useCallback(() => signOutAndForget(), [signOutAndForget]);
  const accountDeleted = useCallback(() => signOutAndForget(true), [signOutAndForget]);

  const signedInRef = useRef(signedIn);
  signedInRef.current = signedIn;
  const getSessionToken = useCallback(async () => {
    // Before sign-in has started, the library would leave this waiting forever.
    if (!signedInRef.current) throw new Error("Connect to the internet to do this.");
    return getToken();
  }, [getToken]);

  useEffect(() => {
    if (signedIn && userId) void checkNotifications(userId, getSessionToken).catch(() => undefined);
  }, [getSessionToken, signedIn, userId]);

  if (signedOut) return sample.open ? <SampleTrip onLeave={sample.leave} /> : <SignedOutRoutes onSample={sample.start} />;
  // An invitation needs sign-in, so it never opens someone's saved ledger.
  const accountId = signedIn ? userId : gaveUp && !/^\/(?:join|invite)(?:\/|$)/.test(pathname) ? lastAccount() : null;
  if (!accountId) {
    return (
      <>
        <DocumentTitle context={loadingContext} />
        <main className="account-loading">
          {gaveUp ? (
            <>
              <h1>Can’t reach sign-in yet</h1>
              <p>Check your internet connection. FairShare opens without internet once you’ve signed in on this device.</p>
              <div className="account-loading-actions">
                <button className="btn btn-secondary" type="button" onClick={() => window.location.reload()}>Try again</button>
              </div>
            </>
          ) : <p>Opening FairShare…</p>}
        </main>
      </>
    );
  }
  return <AccountSpace key={accountId} accountId={accountId} signedIn={signedIn} getToken={getSessionToken} onSignOut={signOutHere} onDeleted={accountDeleted} />;
}

type AccountSpaceProps = { accountId: string; signedIn: boolean; getToken: () => Promise<string | null>; onSignOut: () => Promise<void>; onDeleted: () => Promise<void> };

/** One space at a time. Each has its own storage, so opening another starts from what was kept for that one. */
function AccountSpace({ accountId, ...account }: AccountSpaceProps) {
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const [spaceId, setSpaceId] = useState(() => chosenSpace(accountId));
  const [invitation, setInvitation] = useState(waitingInvitation);
  const sample = useSample();
  const open = useCallback((next: string | null) => {
    chooseSpace(accountId, next);
    setSpaceId(next ?? undefined);
  }, [accountId]);
  // Pages of one space mean nothing in another.
  const switchTo = useCallback((next: string | null) => { navigate("/", { replace: true }); open(next); }, [navigate, open]);
  const closeInvitation = useCallback(() => { dropInvitation(); setInvitation(null); }, []);

  // A notification says which space it is about.
  const asked = new URLSearchParams(search).get("space");
  useEffect(() => {
    if (!asked) return;
    const rest = new URLSearchParams(search);
    rest.delete("space");
    if (isSpaceId(asked)) open(asked);
    navigate({ pathname, search: rest.toString() }, { replace: true });
  }, [asked, navigate, open, pathname, search]);

  // Until then, its link would open in the wrong ledger.
  if (isSpaceId(asked) && asked !== (spaceId ?? FIRST_SPACE)) return null;
  if (sample.open) return <SampleTrip onLeave={sample.leave} />;
  if (invitation && account.signedIn) return <AcceptInvitation token={invitation} getToken={account.getToken} onClose={closeInvitation} onOpen={(next) => { closeInvitation(); switchTo(next); }} />;
  return (
    <StoreProvider
      key={deviceKey(accountId, spaceId)}
      accountId={accountId}
      spaceId={spaceId}
      onSpace={open}
      noSpace={({ getToken, unsent, requestSignOut }) => <Welcome getToken={getToken} unsent={unsent} onOpen={switchTo} onSample={sample.start} onSignOut={requestSignOut} onDeleted={account.onDeleted} />}
      {...account}
    >
      <ProductRoutes />
    </StoreProvider>
  );
}

function ClerkProduct({ publishableKey }: { publishableKey: string }) {
  const navigate = useNavigate();
  return (
    <ClerkProvider
      publishableKey={publishableKey}
      afterSignOutUrl="/"
      routerPush={(to) => navigate(to)}
      routerReplace={(to) => navigate(to, { replace: true })}
      signInFallbackRedirectUrl="/"
      signUpFallbackRedirectUrl="/"
    >
      <AuthenticatedProduct />
    </ClerkProvider>
  );
}

export default function App() {
  const { search } = useLocation();
  const [demoAccount] = useState(() => !import.meta.env.PROD && new URLSearchParams(search).has("demo-account"));
  const publishableKey = signInKey();
  if (!publishableKey) {
    if (import.meta.env.PROD) {
      return (
        <main className="account-loading" role="alert">
          <p className="eyebrow">Private ledger</p>
          <h1>Account access is not configured.</h1>
          <p>No financial data is available until the private account service is connected.</p>
        </main>
      );
    }
    if (demoAccount) {
      return <DemoAccount>{(account) => <AccountSpace {...account} onDeleted={account.onSignOut} />}</DemoAccount>;
    }
    return <StoreProvider accountId="local-owner" localOnly><ProductRoutes /></StoreProvider>;
  }
  return <ClerkProduct publishableKey={publishableKey} />;
}

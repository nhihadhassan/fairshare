import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@clerk/react", () => ({
  SignIn: () => <p>Sign in</p>,
  SignUp: () => <p>Create account</p>,
  useAuth: () => ({ isLoaded: true, isSignedIn: false }),
  useClerk: () => ({ status: "ready" }),
}));
vi.mock("./components/MovedNotice", () => ({ MovedNotice: () => null }));
import { AuthenticatedProduct } from "./App";

const kept = new Map<string, string>();
const open = (address: string) => renderToStaticMarkup(<MemoryRouter initialEntries={[address]}><AuthenticatedProduct /></MemoryRouter>);
beforeEach(() => {
  kept.clear();
  vi.stubGlobal("sessionStorage", { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) });
});
afterEach(() => vi.unstubAllGlobals());

it("lets a new person make their account here, even after the link's details leave the address", () => {
  expect(open("/join?__clerk_status=sign_up&__clerk_ticket=x")).toContain("Create account");
  expect(open("/join/continue")).toContain("Create account");
  expect(open("/join?__clerk_status=sign_in&__clerk_ticket=y")).toContain("<p>Sign in</p>");
});

it("says nothing about a space to someone who has not signed in", () => {
  const page = open("/invite");
  expect(page).toContain("before you join anything");
  expect(page).toContain("<p>Sign in</p>");
  expect(page).not.toContain("sample");
  expect(open("/")).toContain("Look around a sample trip");
});

it("starts with signing in when the link does not say the person is new", () => {
  expect(open("/")).toContain("<p>Sign in</p>");
  expect(open("/join")).not.toContain("Create account");
});

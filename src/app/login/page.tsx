import { LegalLinks } from "@/app/legal-page";
import { getSafeNextPath } from "@/lib/auth/paths";
import { getWebAuthMode } from "@/lib/auth/clerk";

export const metadata = { title: "Sign in", robots: { index: false } };

type LoginSearchParams = Promise<{
  error?: string | string[];
  next?: string | string[];
}>;

export default async function LoginPage({
  searchParams,
}: {
  searchParams: LoginSearchParams;
}) {
  const resolvedSearchParams = await searchParams;
  const error = firstValue(resolvedSearchParams.error);
  const next = getSafeNextPath(firstValue(resolvedSearchParams.next));
  const mode = getWebAuthMode();
  const isConfigured = mode === "password";
  const clerkConfigured = mode === "clerk";

  return (
    <main className="mx-auto flex min-h-screen w-full max-w-3xl flex-1 flex-col justify-center px-4 py-8 sm:px-6 lg:px-8">
      <section className="shell-panel hero-panel variant-brief space-y-6">
        <div className="space-y-3">
          <p className="eyebrow">Private Access</p>
          <h1 className="max-w-xl text-3xl font-semibold tracking-[-0.05em] text-[var(--foreground)] sm:text-4xl">
            Sign in to Give Yourself a Raise
          </h1>
          <p className="max-w-2xl text-sm leading-6 text-[var(--muted)]">
            Sign in to access your private bank connection. For Revolut credit-card access, start
            here on your phone and complete approval in the Revolut app.
          </p>
        </div>

        {clerkConfigured ? (
          <a className="button button-primary w-full sm:w-fit" href={`/auth/sign-in?next=${encodeURIComponent(next)}`}>
              Continue securely
          </a>
        ) : null}

        {!clerkConfigured && !isConfigured ? (
          <div className="callout callout-warning" role="alert">
            Sign-in is unavailable on this deployment.
          </div>
        ) : null}

        {isConfigured && error === "invalid" ? (
          <div id="password-error" className="callout callout-danger" role="alert">Password not recognised. Try again.</div>
        ) : null}

        {isConfigured ? <form action="/api/auth/login" className="grid gap-4" method="post">
          <input name="next" type="hidden" value={next} />

          <label className="grid gap-2 text-sm font-semibold text-[var(--foreground)]">
            Access password
            <input
              autoComplete="current-password"
              className="password-input"
              aria-invalid={error === "invalid"}
              aria-describedby={error === "invalid" ? "password-error" : undefined}
              name="password"
              required
              type="password"
            />
          </label>

          <button className="button button-primary w-full sm:w-fit" type="submit">
            Enter app
          </button>
        </form> : null}
        <LegalLinks />
      </section>
    </main>
  );
}

function firstValue(value: string | string[] | undefined) {
  if (Array.isArray(value)) {
    return value[0];
  }

  return value;
}

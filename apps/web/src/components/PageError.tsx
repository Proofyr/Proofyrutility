import { Link, useRouteError } from 'react-router';

/** Shown in place of a page that failed to load or render, inside the normal site frame. */
export function PageError() {
  const e = useRouteError() as Error | undefined;
  // after a release, an open tab can ask for page code that no longer exists
  const stale = /dynamically imported module|Importing a module script failed|Loading chunk/i.test(String(e?.message ?? e));
  return (
    <div className="wrap page">
      <div className="empty" role="alert">
        <h3>{stale ? 'The site was updated' : 'This page hit an error'}</h3>
        <p>{stale ? 'Reload to get the latest version.' : 'Nothing was sent from your wallet. Reload the page, and if it happens again, tell us what you clicked.'}</p>
        <div className="row-btns" style={{ justifyContent: 'center' }}>
          <button type="button" className="btn" onClick={() => window.location.reload()}>
            Reload
          </button>
          <Link to="/" className="btn ghost">Go home</Link>
        </div>
      </div>
    </div>
  );
}

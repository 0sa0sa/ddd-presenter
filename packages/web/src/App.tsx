import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { api, ApiError, describeError, UNAUTHORIZED_EVENT, type Me } from "./api.ts";
import { LoginPage } from "./pages/LoginPage.tsx";
import { HomePage } from "./pages/HomePage.tsx";
import { WorkspacePage } from "./pages/WorkspacePage.tsx";
import { DialogHost } from "./components/Modal.tsx";
import { setCurrentUser } from "./lib/currentUser.ts";

// The project and tutorial pages carry the editor, the board and the model library: loaded on first use.
const ProjectPage = lazy(() => import("./pages/ProjectPage.tsx").then((m) => ({ default: m.ProjectPage })));
const TutorialPage = lazy(() => import("./pages/TutorialPage.tsx").then((m) => ({ default: m.TutorialPage })));

export type Route = { page: "home" } | { page: "tutorial" } | { page: "workspace"; ws: string } | { page: "project"; id: string; tab?: string };

export function parseHash(hash: string): Route {
  const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  if (parts[0] === "tutorial") return { page: "tutorial" };
  if (parts[0] === "w" && parts[1]) return { page: "workspace", ws: parts[1] };
  if (parts[0] === "p" && parts[1]) return { page: "project", id: parts[1], tab: parts[2] };
  return { page: "home" };
}

export function href(route: Route): string {
  if (route.page === "tutorial") return "#/tutorial";
  if (route.page === "workspace") return `#/w/${route.ws}`;
  if (route.page === "project") return `#/p/${route.id}${route.tab ? `/${route.tab}` : ""}`;
  return "#/";
}

export function navigate(route: Route): void {
  window.location.hash = href(route);
}

export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [route, setRoute] = useState<Route>(() => parseHash(window.location.hash));

  const [connectionError, setConnectionError] = useState<string>();

  const refreshMe = useCallback(async () => {
    try {
      await api.health();
      const m = await api.me();
      setCurrentUser(m.user.id);
      setMe(m);
      setConnectionError(undefined);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        setMe(null);
        setConnectionError(undefined);
      } else {
        setConnectionError(describeError(e));
      }
    }
  }, []);

  useEffect(() => {
    void refreshMe();
    const onHash = () => setRoute(parseHash(window.location.hash));
    // Any request that finds the session gone returns to the sign-in page; the route and unsaved work stay.
    const onUnauthorized = () => setMe(null);
    window.addEventListener("hashchange", onHash);
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    };
  }, [refreshMe]);

  if (connectionError && !me) {
    return (
      <main className="page">
        <h1>DDD Presenter に接続できません</h1>
        <p className="error-banner" role="alert">
          {connectionError}
        </p>
        <div>
          <button className="primary" onClick={() => void refreshMe()}>
            再接続する
          </button>
        </div>
      </main>
    );
  }
  if (me === undefined) return <div className="page muted">読み込み中…</div>;
  if (me === null) return <LoginPage onLogin={refreshMe} />;

  const logout = async () => {
    try {
      await api.logout();
    } catch {
      // Even if the server is unreachable, leave the signed-in view; the session expires on its own.
    }
    // Unsaved work of this user must not be saved under the next one's name.
    setCurrentUser(undefined);
    setMe(null);
  };

  const page = (() => {
    switch (route.page) {
      case "tutorial":
        return <TutorialPage me={me} onLogout={logout} />;
      case "workspace":
        return <WorkspacePage me={me} ws={route.ws} onLogout={logout} onChanged={refreshMe} />;
      case "project":
        return <ProjectPage key={route.id} me={me} id={route.id} tab={route.tab} onLogout={logout} />;
      default:
        return <HomePage me={me} onLogout={logout} onChanged={refreshMe} />;
    }
  })();
  return (
    <>
      <Suspense fallback={<div className="page muted">読み込み中…</div>}>{page}</Suspense>
      <DialogHost />
    </>
  );
}

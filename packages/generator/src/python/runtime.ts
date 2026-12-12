/// <reference path="./templates/py-modules.d.ts" />
/**
 * The model-independent Python modules, emitted verbatim. Plain Pydantic v2 + stdlib (PyJWT for
 * authentication), so customers do not depend on a DDD Presenter runtime library.
 *
 * The sources are real Python files under `templates/`, linted and type-checked where they are
 * written (`bun scripts/check-python-runtime.ts`). Each is valid Python as stored; the two
 * model-specific variations below are plain substitutions on that valid source.
 */
import RUNTIME from "./templates/_runtime.py" with { type: "text" };
import ADAPTERS from "./templates/adapters.py" with { type: "text" };
import AUTHENTICATION from "./templates/authentication.py" with { type: "text" };
import CONNECT_RUNTIME from "./templates/connect_runtime.py" with { type: "text" };
import RATE_LIMIT from "./templates/rate_limit.py" with { type: "text" };

export const RUNTIME_PY: string = RUNTIME;
export const ADAPTERS_PY: string = ADAPTERS;
export const CONNECT_RUNTIME_PY: string = CONNECT_RUNTIME;

/** `templates/authentication.py` imports the generated security module of the placeholder package `__PKG__`. */
export function authenticationPy(pkg: string): string {
  return AUTHENTICATION.replace(/__PKG__/g, pkg);
}

const TENANT_KEY = ', "tenant"]';

/** `templates/rate_limit.py` lists the "tenant" key; a model without tenancy has no such key. */
export function rateLimitPy(tenancy: boolean): string {
  if (!RATE_LIMIT.includes(TENANT_KEY)) throw new Error(`templates/rate_limit.py no longer contains ${TENANT_KEY}`);
  return tenancy ? RATE_LIMIT : RATE_LIMIT.replace(TENANT_KEY, "]");
}

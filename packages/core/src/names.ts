/** Identifier case conversions shared by the validator, the edits and the generators. */

export const PASCAL = /^[A-Z][A-Za-z0-9]*$/;
export const SNAKE = /^[a-z][a-z0-9_]*$/;

/** `HTTPError` → `http_error`, `OrderLine` → `order_line`. */
export function toSnake(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toLowerCase()
    .replace(/^_+|_+$/g, "");
}

/** `place_order` → `PlaceOrder`. */
export function pascal(s: string): string {
  return s
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("");
}

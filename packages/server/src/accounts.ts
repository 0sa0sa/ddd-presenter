/** One rule for account names, shared by registration, sign-in, the admin command and proxy users (e-mail addresses included). */
export const USERNAME = /^[A-Za-z0-9_.@+-]{1,100}$/;
export const USERNAME_RULE = "username may contain letters, digits, '.', '-', '_', '@' and '+' (up to 100 characters)";

/** Sessions are stored by this hash, so a copy of the database holds no usable cookie. */
export const sessionKey = (token: string) => new Bun.CryptoHasher("sha256").update(token).digest("hex");

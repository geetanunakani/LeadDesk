# Part 3 - Bug hunt

Original code:

```js
app.post('/api/login', async (req, res) => {
  const user = await db.users.findOne({ email: req.body.email, password: req.body.password });
  if (user) {
    res.cookie('auth', user._id);
    return res.json({ ok: true, user });
  }
  res.json({ ok: false, error: 'Wrong password for ' + req.body.email });
});
```

## Bugs (one line each)
1. **NoSQL injection** - `email`/`password` can be objects like `{"$ne": null}`, which logs in without knowing a password. Fix: only accept strings.
2. **Plain-text password** compared inside the query. Fix: store a bcrypt hash and use `bcrypt.compare`.
3. **Forgeable cookie** - `auth=<user._id>` is guessable and has no flags. Fix: random session token, `httpOnly`, `secure`, `sameSite`, `maxAge`.
4. **Leaks the whole user object** (including the password) in the response. Fix: return only safe fields.
5. **Error message echoes the email** - reflected-content/XSS risk and it reveals which accounts exist. Fix: one generic message.
6. **Wrong status code** - failure returns 200. Fix: 401.
7. **No rate limit or lockout** - brute force is possible. Fix: limit attempts per IP/account.
8. **No try/catch or input validation** - a DB error crashes the handler. Fix: validate and wrap in try/catch.

## Fixed version

```js
import bcrypt from "bcrypt";
import crypto from "crypto";

app.post("/api/login", loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== "string" || typeof password !== "string") {
      return res.status(400).json({ ok: false, error: "Invalid input" });
    }
    const user = await db.users.findOne({ email: email.toLowerCase() });
    const valid = user && (await bcrypt.compare(password, user.passwordHash));
    if (!valid) return res.status(401).json({ ok: false, error: "Invalid email or password" });

    const token = crypto.randomBytes(32).toString("hex");
    await db.sessions.insertOne({ token, userId: user._id, expiresAt: new Date(Date.now() + 8 * 3600 * 1000) });

    res.cookie("session", token, { httpOnly: true, secure: true, sameSite: "strict", maxAge: 8 * 3600 * 1000 });
    return res.json({ ok: true, user: { id: user._id, email: user.email } });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ ok: false, error: "Server error" });
  }
});
```

# Sehat — telemedicine consultations

A small, self-contained telemedicine site. Patients pick a doctor, pay a
localized fee, and meet the doctor in a browser video call. An admin account
manages doctors, pricing and branding.

- **Localized pricing.** ₹70 in India is the anchor. Other countries get
  hand-picked local price points (for example $3 in the US), not live currency
  conversions. Prices can be edited per country in the admin dashboard.
- **No patient accounts.** A booking returns a private confirmation link; that
  link (and its token) is how a patient resumes the waiting room or call.
- **Staff logins.** One admin account plus a login per doctor.
- **Video calls** are peer-to-peer WebRTC. Signaling uses HTTP long-polling, so
  there is no WebSocket/firebase dependency.

## Quick start

Requires Python 3.9+ (tested with the macOS system Python 3.9).

```bash
cd PatientApp
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
./run.sh
```

Open <http://127.0.0.1:5000>.

On first run the database (`data/sehat.db`) and a session secret
(`data/secret_key`) are created. With no admin account yet, open
<http://127.0.0.1:5000/portal> and choose **Create your admin account**. You
pick the username and password; they are stored as a PBKDF2 hash.

If you do not want to create an admin by hand, you can preset one at startup:

```bash
ADMIN_USERNAME=admin ADMIN_PASSWORD='a-strong-password' ./run.sh
```

## Demo data (optional)

The site ships with **no doctors** — add real ones from the admin dashboard.
For demos and screenshots you can seed a separate database:

```bash
DB_PATH="$PWD/.demo/demo.db" python3 tools/seed_demo.py
DB_PATH="$PWD/.demo/demo.db" PORT=5055 ./run.sh
```

Demo logins created by the seeder:

| Role   | Login                | Password         |
|--------|----------------------|------------------|
| Admin  | `owner`              | `demo-pass-123`  |
| Doctor | `aisha@sehat.demo`   | `doctor-pass-123`|
| Doctor | `rohan@sehat.demo`   | `doctor-pass-123`|
| Doctor | `sara@sehat.demo`    | `doctor-pass-123`|

Other seeded doctors use the same password and are initially offline.

## How a consultation works

1. The patient opens the home page, picks a doctor and a time, enters their
   name and phone number, and pays.
2. The mock gateway confirms immediately (clearly labelled “demo mode”) and the
   patient lands in a waiting room with a resume link.
3. The doctor signs in at `/portal`, sees the paid appointment in the queue,
   and clicks **Start**.
4. Both sides join the call stage: video, mic mute, camera toggle, screen
   share, in-call chat, timer and end-call controls.
5. Ending from the doctor side marks the consultation complete; ending from the
   patient side ends the call and the doctor can complete it.

## Configuration

Copy `.env.example` to `.env` (the app loads it automatically) or export the
variables in your shell. Everything is optional; the app runs in demo mode
without any of it.

| Variable | Purpose |
|----------|---------|
| `HOST`, `PORT` | Bind address (default `127.0.0.1:5000`) |
| `DB_PATH` | SQLite file path (default `data/sehat.db`) |
| `SECRET_KEY` | Session signing key (auto-generated into `data/secret_key`) |
| `COOKIE_SECURE=1` | Mark session cookies `Secure` (use with HTTPS) |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | Create the first admin at startup |
| `PAYMENT_MODE=mock\|razorpay` | Payment gateway (default `mock`) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Razorpay credentials for real payments |
| `TURN_URL`, `TURN_USERNAME`, `TURN_PASSWORD` | TURN relay for strict networks |
| `SIGNAL_DEBUG=1` | Print signaling publish/poll lines to the server log |

### Payments

The default mock gateway marks a booking paid without moving money and the
checkout says so. To accept real payments in India, create a Razorpay account,
set `PAYMENT_MODE=razorpay` and the two key variables, and serve the site over
HTTPS. The server verifies the Razorpay signature before marking an appointment
paid. The secret key must stay on the server; never commit `.env`.

### Video reliability and TURN

Calls use STUN (Google) plus a TURN relay when configured. STUN is enough for
most home and mobile networks. When either side is behind a strict corporate or
hospital firewall, set `TURN_URL` (comma-separated `turn:`/`turns:` URLs) plus
credentials from coturn, Metered, Twilio or a similar provider.

Browsers only allow camera/microphone access on `localhost` or HTTPS. If a
patient or doctor denies the permission prompt, the call still connects in
listen-only mode and a banner explains how to allow access.

## Running in production

The built-in Flask server is for development. Use a WSGI server with threads —
the long-polling signal endpoint holds requests open, so a single worker with
several threads is the simplest safe setup:

```bash
pip install gunicorn
DB_PATH=/var/lib/sehat/sehat.db COOKIE_SECURE=1 \
  gunicorn -w 1 --threads 16 -b 0.0.0.0:8000 'app:create_app()'
```

Put HTTPS in front (Caddy, nginx, a cloud load balancer). WebRTC and browser
media permissions require a secure origin in production. The signaling broker
is in memory: run a **single** worker so all long-polls share the same room
state. If you need multiple workers, move the broker to Redis and publish
events from every worker.

For a quick public tunnel on a laptop:

```bash
cloudflared tunnel --url http://127.0.0.1:5000
```

## Tests

```bash
python3 tests/smoke_test.py
```

The smoke test starts the app against a temporary database and exercises pages,
pricing, admin setup/login, doctor creation, booking/payment, doctor
start/complete, signaling relay, chat, and pricing updates. It does not need a
camera or a browser.

## Project layout

```
app.py            Flask app, routes, signaling endpoints, config
db.py             SQLite connection helpers + schema bootstrap
schema.sql        Tables: admins, doctors, appointments, pricing, settings
auth.py           PBKDF2 password hashing, tokens, session decorators
pricing.py        Localized price table, country list, specialties
signaling.py      In-memory long-poll signaling broker
payments.py       Mock gateway + optional Razorpay order/verify
templates/        index.html (patient), portal.html (staff), 404/500
static/js/        common.js, patient.js, portal.js, call.js (WebRTC)
static/css/       styles.css design system + responsive call UI
tools/seed_demo.py  Demo admin/doctors/appointments seeder
tests/smoke_test.py End-to-end API test
```

## Security notes

- Passwords are hashed with PBKDF2-HMAC-SHA256 (390k iterations) and compared
  in constant time. Legacy `scrypt$…` hashes are still accepted if the Python
  build supports scrypt.
- Patient links carry a random token whose SHA-256 is stored in the database.
  Keep confirmation links private; anyone with the link can rejoin the call.
- Sessions are signed cookies. Set `COOKIE_SECURE=1` and serve over HTTPS in
  production.
- Responses include `X-Content-Type-Options: nosniff`, `X-Frame-Options:
  DENY`, a strict `Referrer-Policy` and a Content-Security-Policy.
- This is a demo application, not a medical device or a HIPAA/DPDP-compliant
  system. It has no audit trail, recordings, prescriptions or e-signatures.
  Add those, a privacy policy and clinician verification before real clinical
  use.

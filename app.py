import json
import os
import secrets
import string
import threading
import time
from datetime import datetime, timezone

from flask import (Flask, g, jsonify, render_template, request, session)

import auth
import db
import payments
import pricing
from signaling import Broker

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
broker = Broker()


class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.message = message
        self.status = status


# --------------------------------------------------------------------------
# small helpers
# --------------------------------------------------------------------------

def load_dotenv():
    path = os.path.join(BASE_DIR, ".env")
    if not os.path.exists(path):
        return
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key and key not in os.environ:
                os.environ[key] = value


def load_secret_key():
    env = os.environ.get("SECRET_KEY")
    if env:
        return env
    path = os.path.join(BASE_DIR, "data", "secret_key")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as fh:
            value = fh.read().strip()
            if value:
                return value
    value = secrets.token_urlsafe(48)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(value)
    os.chmod(path, 0o600)
    return value


def client_ip():
    forwarded = request.headers.get("CF-Connecting-IP") or request.headers.get("X-Forwarded-For")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.remote_addr or "unknown"


def json_body():
    if not request.is_json:
        raise ApiError("Expected a JSON request body", 415)
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise ApiError("Expected a JSON object")
    return data


def origin_blocked():
    origin = (request.headers.get("Origin") or "").rstrip("/")
    return bool(origin) and origin != request.host_url.rstrip("/")


def clean_text(value, field, minimum=1, maximum=200, required=True):
    value = (value or "").strip() if isinstance(value, str) else ""
    if not value:
        if required:
            raise ApiError("%s is required" % field)
        return ""
    if len(value) < minimum:
        raise ApiError("%s is too short" % field)
    if len(value) > maximum:
        raise ApiError("%s is too long" % field)
    return value


def valid_email(value):
    value = clean_text(value, "Email", maximum=200).lower()
    if "@" not in value or "." not in value.split("@")[-1] or " " in value:
        raise ApiError("Enter a valid email address")
    return value


# --------------------------------------------------------------------------
# serializers
# --------------------------------------------------------------------------

def doctor_public(row):
    if row is None:
        return None
    return {
        "id": row["id"],
        "name": row["name"],
        "specialty": row["specialty"],
        "qualifications": row["qualifications"],
        "bio": row["bio"],
        "languages": [x.strip() for x in (row["languages"] or "").split(",") if x.strip()],
        "experienceYears": row["experience_years"],
        "online": bool(row["online"]),
        "active": bool(row["active"]),
    }


def doctor_staff(row):
    out = doctor_public(row)
    out["email"] = row["email"]
    out["createdAt"] = row["created_at"]
    out["lastLoginAt"] = row["last_login_at"]
    return out


def doctor_row(doctor_id):
    return db.get_db().execute("SELECT * FROM doctors WHERE id=?", (doctor_id,)).fetchone()


def appointment_dict(row, doctor=None):
    doctor = doctor or doctor_row(row["doctor_id"])
    return {
        "id": row["public_id"],
        "internalId": row["id"],
        "status": row["status"],
        "patientName": row["patient_name"],
        "patientPhone": row["patient_phone"],
        "reason": row["reason"],
        "country": row["country"],
        "currency": row["currency"],
        "amount": round(row["amount_minor"] / 100.0, 2),
        "amountMinor": row["amount_minor"],
        "createdAt": row["created_at"],
        "paidAt": row["paid_at"],
        "startedAt": row["started_at"],
        "endedAt": row["ended_at"],
        "durationSeconds": row["duration_seconds"],
        "doctor": doctor_public(doctor),
    }


def find_appointment(public_id):
    row = db.get_db().execute(
        "SELECT * FROM appointments WHERE public_id=?", (public_id,)
    ).fetchone()
    if row is None:
        raise ApiError("Appointment not found", 404)
    return row


def authorize_room(appointment, token):
    if token and auth.safe_compare_hash(token, appointment["token_hash"]):
        return "patient"
    if session.get("doctor_id") == appointment["doctor_id"]:
        return "doctor"
    return None


def patient_token_ok(appointment, token):
    return auth.safe_compare_hash(token or "", appointment["token_hash"])


def resolve_country(explicit=None):
    explicit = (explicit or "").strip().upper()
    if explicit == "DEFAULT":
        return "DEFAULT"
    if len(explicit) == 2 and explicit.isalpha():
        return explicit
    tz = (request.args.get("tz") or "").strip()
    if not tz:
        try:
            tz = (request.get_json(silent=True) or {}).get("tz", "") if request.is_json else ""
        except Exception:
            tz = ""
    country = pricing.TZ_COUNTRY.get(tz)
    if country:
        return country
    header = (request.headers.get("CF-IPCountry") or "").upper()
    if len(header) == 2 and header.isalpha():
        return header
    return "DEFAULT"


def mark_paid(appointment, gateway, payment_id=None, order_id=None):
    conn = db.get_db()
    conn.execute(
        "UPDATE appointments SET status='paid', paid_at=?, gateway=?, "
        "gateway_payment_id=?, gateway_order_id=COALESCE(?, gateway_order_id) "
        "WHERE id=? AND status='pending'",
        (db.utcnow(), gateway, payment_id, order_id, appointment["id"]),
    )
    conn.commit()
    broker.publish(appointment["public_id"], "system", "system", {"state": "paid"})


def update_appointment_status(appointment, status, **fields):
    conn = db.get_db()
    sets = ["status=?"]
    values = [status]
    for key, value in fields.items():
        sets.append("%s=?" % key)
        values.append(value)
    values.append(appointment["id"])
    conn.execute("UPDATE appointments SET %s WHERE id=?" % ", ".join(sets), values)
    conn.commit()
    broker.publish(appointment["public_id"], "system", "system", {"state": status})


# --------------------------------------------------------------------------
# app factory
# --------------------------------------------------------------------------

def create_app():
    load_dotenv()
    app = Flask(__name__, static_folder="static", template_folder="templates")
    app.config.update(
        SECRET_KEY=load_secret_key(),
        DB_PATH=os.environ.get("DB_PATH") or os.path.join(BASE_DIR, "data", "sehat.db"),
        SESSION_COOKIE_HTTPONLY=True,
        SESSION_COOKIE_SAMESITE="Lax",
        SESSION_COOKIE_SECURE=os.environ.get("COOKIE_SECURE") == "1",
        MAX_CONTENT_LENGTH=1024 * 1024,
        JSON_SORT_KEYS=False,
    )
    db.init_db(app)
    app.teardown_appcontext(db.close_db)

    seed_admin_from_env(app)

    register_error_handlers(app)
    register_public_routes(app)
    register_doctor_routes(app)
    register_admin_routes(app)

    @app.after_request
    def security_headers(response):
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "same-origin")
        response.headers.setdefault(
            "Permissions-Policy", "camera=(self), microphone=(self), display-capture=(self)"
        )
        response.headers.setdefault(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
            "style-src 'self' 'unsafe-inline'; script-src 'self' https://checkout.razorpay.com; "
            "frame-src https://api.razorpay.com https://checkout.razorpay.com; "
            "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com; "
            "base-uri 'self'; form-action 'self'; object-src 'none'",
        )
        return response

    @app.get("/healthz")
    def healthz():
        return jsonify(ok=True)

    return app


def seed_admin_from_env(app):
    username = os.environ.get("ADMIN_USERNAME")
    password = os.environ.get("ADMIN_PASSWORD")
    if not username or not password:
        return
    with app.app_context():
        conn = db.get_db()
        count = conn.execute("SELECT COUNT(*) AS n FROM admins").fetchone()["n"]
        if count:
            return
        if auth.password_problem(password):
            app.logger.warning("ADMIN_PASSWORD is too short; ignoring env admin seed")
            return
        conn.execute(
            "INSERT INTO admins(username, password_hash, created_at) VALUES(?,?,?)",
            (username.strip().lower(), auth.hash_password(password), db.utcnow()),
        )
        conn.commit()


def register_error_handlers(app):
    @app.errorhandler(ApiError)
    def handle_api_error(exc):
        return jsonify(error=exc.message), exc.status

    @app.errorhandler(404)
    def handle_404(exc):
        if request.path.startswith("/api/"):
            return jsonify(error="Not found"), 404
        return render_template("404.html"), 404

    @app.errorhandler(413)
    def handle_413(exc):
        return jsonify(error="Request body is too large"), 413

    @app.errorhandler(500)
    def handle_500(exc):
        app.logger.exception("Unhandled error")
        if request.path.startswith("/api/"):
            return jsonify(error="Something went wrong on our side"), 500
        return render_template("500.html"), 500


# --------------------------------------------------------------------------
# public / patient routes
# --------------------------------------------------------------------------

def register_public_routes(app):

    @app.get("/")
    def home():
        cfg = {
            "name": db.get_setting("platform_name", "Sehat"),
            "tagline": db.get_setting("tagline", "Doctors online, in minutes."),
            "supportEmail": db.get_setting("support_email", ""),
        }
        return render_template("index.html", cfg=cfg)

    @app.get("/portal")
    def portal():
        return render_template("portal.html")

    @app.get("/api/config")
    def config():
        table = pricing.load_table()
        online = db.get_db().execute(
            "SELECT COUNT(*) AS n FROM doctors WHERE active=1 AND online=1"
        ).fetchone()["n"]
        return jsonify({
            "platform": {
                "name": db.get_setting("platform_name", "Sehat"),
                "tagline": db.get_setting("tagline", ""),
                "supportEmail": db.get_setting("support_email", ""),
                "consultMinutes": db.get_setting("consult_minutes", 15),
            },
            "payment": {
                "mode": payments.mode(),
                "razorpayKeyId": os.environ.get("RAZORPAY_KEY_ID") if payments.mode() == "razorpay" else None,
            },
            "pricing": table,
            "countries": [{"code": c, "name": n} for c, n in pricing.COUNTRIES],
            "specialties": pricing.SPECIALTIES,
            "doctorsOnline": online,
            "rtc": {
                "iceServers": rtc_ice_servers(),
            },
        })

    @app.get("/api/pricing")
    def get_price():
        country = resolve_country(request.args.get("country"))
        price = pricing.price_for(country)
        price["detectedCountry"] = country
        return jsonify(price)

    @app.get("/api/doctors")
    def doctors_list():
        rows = db.get_db().execute(
            "SELECT * FROM doctors WHERE active=1 ORDER BY online DESC, name ASC"
        ).fetchall()
        specialty = (request.args.get("specialty") or "").strip().lower()
        items = [doctor_public(r) for r in rows]
        if specialty:
            items = [d for d in items if d["specialty"].lower() == specialty]
        return jsonify(doctors=items)

    @app.post("/api/appointments")
    def create_appointment():
        data = json_body()
        try:
            doctor_id = int(data.get("doctorId"))
        except (TypeError, ValueError):
            raise ApiError("Choose a doctor")
        doctor = doctor_row(doctor_id)
        if doctor is None or not doctor["active"]:
            raise ApiError("That doctor is not available", 404)
        patient_name = clean_text(data.get("name"), "Your name", 2, 80)
        phone = clean_text(data.get("phone"), "Phone", maximum=30, required=False)
        reason = clean_text(data.get("reason"), "Reason for visit", maximum=1000, required=False)
        country = resolve_country(data.get("country"))
        price = pricing.price_for(country)
        token = secrets.token_urlsafe(32)
        public_id = secrets.token_urlsafe(12)
        conn = db.get_db()
        conn.execute(
            "INSERT INTO appointments(public_id, token_hash, doctor_id, patient_name, "
            "patient_phone, reason, country, currency, amount_minor, status, created_at) "
            "VALUES(?,?,?,?,?,?,?,?,?, 'pending', ?)",
            (public_id, auth.sha256_hex(token), doctor_id, patient_name, phone, reason,
             country, price["currency"], price["amount_minor"], db.utcnow()),
        )
        conn.commit()
        row = find_appointment(public_id)
        return jsonify({
            "appointment": appointment_dict(row, doctor),
            "token": token,
        }), 201

    @app.get("/api/appointments/<public_id>")
    def appointment_status(public_id):
        row = find_appointment(public_id)
        token = request.args.get("token")
        if not patient_token_ok(row, token):
            raise ApiError("This appointment link is not valid", 403)
        return jsonify(appointment=appointment_dict(row))

    @app.post("/api/appointments/<public_id>/pay")
    def pay_appointment(public_id):
        if origin_blocked():
            raise ApiError("Cross-site request blocked", 403)
        data = json_body()
        row = find_appointment(public_id)
        if not patient_token_ok(row, data.get("token")):
            raise ApiError("This appointment link is not valid", 403)
        if row["status"] != "pending":
            return jsonify(gateway="already-handled", status=row["status"])

        if payments.mode() == "razorpay":
            try:
                order = payments.create_order(row, receipt=public_id)
            except payments.PaymentError as exc:
                raise ApiError(str(exc), 502)
            conn = db.get_db()
            conn.execute(
                "UPDATE appointments SET gateway='razorpay', gateway_order_id=? WHERE id=?",
                (order["orderId"], row["id"]),
            )
            conn.commit()
            return jsonify(order)

        mark_paid(row, "mock")
        return jsonify(gateway="mock", status="paid")

    @app.post("/api/appointments/<public_id>/verify")
    def verify_payment(public_id):
        if origin_blocked():
            raise ApiError("Cross-site request blocked", 403)
        data = json_body()
        row = find_appointment(public_id)
        if not patient_token_ok(row, data.get("token")):
            raise ApiError("This appointment link is not valid", 403)
        if row["status"] != "pending":
            return jsonify(status=row["status"])
        order_id = data.get("razorpay_order_id")
        payment_id = data.get("razorpay_payment_id")
        signature = data.get("razorpay_signature")
        if row["gateway_order_id"] and order_id != row["gateway_order_id"]:
            raise ApiError("Payment order mismatch", 400)
        if not payments.verify_signature(order_id, payment_id, signature):
            raise ApiError("We could not verify that payment", 400)
        mark_paid(row, "razorpay", payment_id, order_id)
        return jsonify(status="paid")

    @app.post("/api/appointments/<public_id>/end")
    def end_appointment(public_id):
        if origin_blocked():
            raise ApiError("Cross-site request blocked", 403)
        data = json_body()
        row = find_appointment(public_id)
        if not patient_token_ok(row, data.get("token")):
            raise ApiError("This appointment link is not valid", 403)
        if row["status"] not in ("paid", "in_progress"):
            return jsonify(status=row["status"])
        now = datetime.now(timezone.utc)
        duration = None
        if row["started_at"]:
            try:
                started = datetime.fromisoformat(row["started_at"])
                duration = max(0, int((now - started).total_seconds()))
            except ValueError:
                pass
        update_appointment_status(
            row, "completed", ended_at=db.utcnow(), ended_by="patient",
            duration_seconds=duration,
        )
        broker.publish(public_id, "system", "bye", {"reason": "patient-left"})
        return jsonify(status="completed")

    @app.post("/api/appointments/<public_id>/cancel")
    def cancel_appointment(public_id):
        if origin_blocked():
            raise ApiError("Cross-site request blocked", 403)
        data = json_body()
        row = find_appointment(public_id)
        if not patient_token_ok(row, data.get("token")):
            raise ApiError("This appointment link is not valid", 403)
        if row["status"] in ("completed", "cancelled"):
            return jsonify(status=row["status"])
        update_appointment_status(row, "cancelled", ended_at=db.utcnow(), ended_by="patient")
        return jsonify(status="cancelled")

    # ---- WebRTC signaling ------------------------------------------------

    @app.get("/api/appointments/<public_id>/signal")
    def signal_poll(public_id):
        row = find_appointment(public_id)
        role = authorize_room(row, request.args.get("token"))
        if role is None:
            raise ApiError("Not allowed in this room", 403)
        if row["status"] not in ("paid", "in_progress", "completed"):
            raise ApiError("This consultation is not ready yet", 409)
        try:
            since = int(request.args.get("since", "0"))
        except ValueError:
            since = 0
        try:
            timeout = float(request.args.get("timeout", "25"))
        except ValueError:
            timeout = 25.0
        messages, cursor = broker.poll(public_id, role, since, timeout)
        if os.environ.get("SIGNAL_DEBUG"):
            print(
                "poll %s role=%s since=%s -> cursor=%s kinds=%s"
                % (public_id, role, since, cursor, [m["kind"] for m in messages]),
                flush=True,
            )
        return jsonify({
            "messages": messages,
            "cursor": cursor,
            "peers": broker.peers(public_id),
            "status": row["status"],
        })

    @app.post("/api/appointments/<public_id>/signal")
    def signal_publish(public_id):
        if origin_blocked():
            raise ApiError("Cross-site request blocked", 403)
        row = find_appointment(public_id)
        data = json_body()
        role = authorize_room(row, data.get("token"))
        if role is None:
            raise ApiError("Not allowed in this room", 403)
        if row["status"] not in ("paid", "in_progress"):
            raise ApiError("This consultation is not active", 409)
        kind = data.get("kind")
        payload = data.get("payload")
        if not isinstance(payload, dict):
            payload = {}
        if kind == "chat":
            text = (payload.get("text") or "").strip()
            if not text:
                raise ApiError("Message is empty")
            if len(text) > 2000:
                raise ApiError("Message is too long")
            payload = {"text": text, "at": int(time.time())}
        try:
            broker.publish(public_id, role, kind, payload)
        except ValueError:
            raise ApiError("Unknown signal type")
        if os.environ.get("SIGNAL_DEBUG"):
            print("publish %s role=%s kind=%s" % (public_id, role, kind), flush=True)
        return jsonify(ok=True)

    @app.get("/api/appointments/<public_id>/presence")
    def presence(public_id):
        row = find_appointment(public_id)
        role = authorize_room(row, request.args.get("token"))
        if role is None:
            raise ApiError("Not allowed in this room", 403)
        return jsonify(peers=broker.peers(public_id), status=row["status"])

    # ---- doctor login lives here (public surface) ------------------------

    @app.post("/api/doctor/login")
    def doctor_login():
        if origin_blocked():
            raise ApiError("Cross-site request blocked", 403)
        data = json_body()
        email = (data.get("email") or "").strip().lower()[:200]
        password = data.get("password") or ""
        if auth.rate_limited("doctor-login:%s" % client_ip(), limit=12, window=300):
            raise ApiError("Too many attempts. Try again in a few minutes.", 429)
        row = db.get_db().execute(
            "SELECT * FROM doctors WHERE email=?", (email,)
        ).fetchone()
        if row is None or not row["active"] or not auth.verify_password(password, row["password_hash"]):
            raise ApiError("Wrong email or password", 401)
        conn = db.get_db()
        conn.execute(
            "UPDATE doctors SET online=1, last_login_at=? WHERE id=?",
            (db.utcnow(), row["id"]),
        )
        conn.commit()
        session.clear()
        session["doctor_id"] = row["id"]
        return jsonify(doctor=doctor_staff(doctor_row(row["id"])))


# --------------------------------------------------------------------------
# doctor routes
# --------------------------------------------------------------------------

def register_doctor_routes(app):

    @app.post("/api/doctor/logout")
    @auth.doctor_required
    def doctor_logout():
        conn = db.get_db()
        conn.execute("UPDATE doctors SET online=0 WHERE id=?", (session["doctor_id"],))
        conn.commit()
        session.pop("doctor_id", None)
        return jsonify(ok=True)

    @app.get("/api/doctor/me")
    @auth.doctor_required
    def doctor_me():
        row = doctor_row(session["doctor_id"])
        if row is None:
            session.pop("doctor_id", None)
            raise ApiError("Session expired", 401)
        return jsonify(doctor=doctor_staff(row))

    @app.post("/api/doctor/status")
    @auth.doctor_required
    def doctor_status():
        data = json_body()
        online = 1 if data.get("online") else 0
        conn = db.get_db()
        conn.execute("UPDATE doctors SET online=? WHERE id=?", (online, session["doctor_id"]))
        conn.commit()
        return jsonify(online=bool(online))

    @app.post("/api/doctor/password")
    @auth.doctor_required
    def doctor_password():
        data = json_body()
        row = doctor_row(session["doctor_id"])
        if not auth.verify_password(data.get("currentPassword") or "", row["password_hash"]):
            raise ApiError("Current password is wrong", 403)
        problem = auth.password_problem(data.get("newPassword"))
        if problem:
            raise ApiError(problem)
        conn = db.get_db()
        conn.execute(
            "UPDATE doctors SET password_hash=? WHERE id=?",
            (auth.hash_password(data["newPassword"]), row["id"]),
        )
        conn.commit()
        return jsonify(ok=True)

    @app.get("/api/doctor/appointments")
    @auth.doctor_required
    def doctor_appointments():
        conn = db.get_db()
        rows = conn.execute(
            "SELECT * FROM appointments WHERE doctor_id=? ORDER BY id DESC LIMIT 200",
            (session["doctor_id"],),
        ).fetchall()
        queue = [appointment_dict(r) for r in rows if r["status"] in ("paid", "in_progress")]
        queue.reverse()  # oldest waiting first
        history = [appointment_dict(r) for r in rows
                   if r["status"] in ("completed", "cancelled", "pending")][:50]
        today = datetime.now(timezone.utc).date().isoformat()
        completed_today = conn.execute(
            "SELECT COUNT(*) AS n FROM appointments WHERE doctor_id=? AND status='completed' "
            "AND substr(ended_at,1,10)=?",
            (session["doctor_id"], today),
        ).fetchone()["n"]
        return jsonify(queue=queue, history=history, completedToday=completed_today)

    @app.post("/api/doctor/appointments/<int:appointment_id>/start")
    @auth.doctor_required
    def doctor_start(appointment_id):
        conn = db.get_db()
        row = conn.execute(
            "SELECT * FROM appointments WHERE id=? AND doctor_id=?",
            (appointment_id, session["doctor_id"]),
        ).fetchone()
        if row is None:
            raise ApiError("Appointment not found", 404)
        if row["status"] not in ("paid", "in_progress"):
            raise ApiError("This consultation cannot be started", 409)
        # Fresh signaling room for every start/rejoin, so stale offers or a
        # previous `bye` never leak into the new peer connection.
        broker.reset(row["public_id"])
        if row["status"] == "paid":
            conn.execute(
                "UPDATE appointments SET status='in_progress', started_at=? WHERE id=?",
                (db.utcnow(), row["id"]),
            )
            conn.execute("UPDATE doctors SET online=1 WHERE id=?", (session["doctor_id"],))
            conn.commit()
            broker.publish(row["public_id"], "system", "system", {"state": "in_progress"})
            row = conn.execute("SELECT * FROM appointments WHERE id=?", (row["id"],)).fetchone()
        return jsonify(appointment=appointment_dict(row))

    @app.post("/api/doctor/appointments/<int:appointment_id>/complete")
    @auth.doctor_required
    def doctor_complete(appointment_id):
        conn = db.get_db()
        row = conn.execute(
            "SELECT * FROM appointments WHERE id=? AND doctor_id=?",
            (appointment_id, session["doctor_id"]),
        ).fetchone()
        if row is None:
            raise ApiError("Appointment not found", 404)
        if row["status"] not in ("paid", "in_progress"):
            raise ApiError("This consultation is already closed", 409)
        now = datetime.now(timezone.utc)
        duration = None
        if row["started_at"]:
            try:
                started = datetime.fromisoformat(row["started_at"])
                duration = max(0, int((now - started).total_seconds()))
            except ValueError:
                pass
        conn.execute(
            "UPDATE appointments SET status='completed', ended_at=?, ended_by='doctor', "
            "duration_seconds=? WHERE id=?",
            (db.utcnow(), duration, row["id"]),
        )
        conn.commit()
        broker.publish(row["public_id"], "system", "bye", {"reason": "completed"})
        return jsonify(ok=True, durationSeconds=duration)


# --------------------------------------------------------------------------
# admin routes
# --------------------------------------------------------------------------

def register_admin_routes(app):

    @app.get("/api/admin/state")
    def admin_state():
        count = db.get_db().execute("SELECT COUNT(*) AS n FROM admins").fetchone()["n"]
        return jsonify(configured=count > 0)

    @app.post("/api/admin/setup")
    def admin_setup():
        if origin_blocked():
            raise ApiError("Cross-site request blocked", 403)
        if auth.rate_limited("admin-setup:%s" % client_ip(), limit=6, window=3600):
            raise ApiError("Too many attempts. Try again later.", 429)
        data = json_body()
        conn = db.get_db()
        count = conn.execute("SELECT COUNT(*) AS n FROM admins").fetchone()["n"]
        if count:
            raise ApiError("An admin account already exists", 409)
        username = clean_text(data.get("username"), "Username", 3, 40).lower()
        if not all(c.isalnum() or c in "._-" for c in username):
            raise ApiError("Username can use letters, numbers, dot, dash and underscore")
        problem = auth.password_problem(data.get("password"))
        if problem:
            raise ApiError(problem)
        if (data.get("password") or "") != (data.get("confirmPassword") or ""):
            raise ApiError("Passwords do not match")
        conn.execute(
            "INSERT INTO admins(username, password_hash, created_at) VALUES(?,?,?)",
            (username, auth.hash_password(data["password"]), db.utcnow()),
        )
        conn.commit()
        admin_id = conn.execute("SELECT id FROM admins WHERE username=?", (username,)).fetchone()["id"]
        session.clear()
        session["admin_id"] = admin_id
        return jsonify(ok=True, username=username), 201

    @app.post("/api/admin/login")
    def admin_login():
        if origin_blocked():
            raise ApiError("Cross-site request blocked", 403)
        if auth.rate_limited("admin-login:%s" % client_ip(), limit=10, window=300):
            raise ApiError("Too many attempts. Try again in a few minutes.", 429)
        data = json_body()
        username = (data.get("username") or "").strip().lower()[:60]
        row = db.get_db().execute(
            "SELECT * FROM admins WHERE username=?", (username,)
        ).fetchone()
        if row is None or not auth.verify_password(data.get("password") or "", row["password_hash"]):
            raise ApiError("Wrong username or password", 401)
        session.clear()
        session["admin_id"] = row["id"]
        return jsonify(ok=True, username=row["username"])

    @app.post("/api/admin/logout")
    def admin_logout():
        session.pop("admin_id", None)
        return jsonify(ok=True)

    @app.get("/api/admin/me")
    @auth.admin_required
    def admin_me():
        row = db.get_db().execute(
            "SELECT * FROM admins WHERE id=?", (session["admin_id"],)
        ).fetchone()
        if row is None:
            session.pop("admin_id", None)
            raise ApiError("Session expired", 401)
        return jsonify(username=row["username"])

    @app.get("/api/admin/overview")
    @auth.admin_required
    def admin_overview():
        conn = db.get_db()
        status_counts = {r["status"]: r["n"] for r in conn.execute(
            "SELECT status, COUNT(*) AS n FROM appointments GROUP BY status"
        ).fetchall()}
        doctor_counts = conn.execute(
            "SELECT COUNT(*) AS total, SUM(active) AS active FROM doctors"
        ).fetchone()
        revenue = [dict(r) for r in conn.execute(
            "SELECT currency, SUM(amount_minor) AS minor, COUNT(*) AS n FROM appointments "
            "WHERE paid_at IS NOT NULL AND status != 'cancelled' GROUP BY currency"
        ).fetchall()]
        today = datetime.now(timezone.utc).date().isoformat()
        today_count = conn.execute(
            "SELECT COUNT(*) AS n FROM appointments WHERE substr(created_at,1,10)=?",
            (today,),
        ).fetchone()["n"]
        recent = conn.execute(
            "SELECT * FROM appointments ORDER BY id DESC LIMIT 8"
        ).fetchall()
        return jsonify({
            "doctors": {
                "total": doctor_counts["total"] or 0,
                "active": doctor_counts["active"] or 0,
            },
            "appointments": {
                "total": sum(status_counts.values()),
                "today": today_count,
                "byStatus": status_counts,
            },
            "revenue": [
                {"currency": r["currency"], "amountMinor": r["minor"], "count": r["n"]}
                for r in revenue
            ],
            "recent": [appointment_dict(r) for r in recent],
        })

    @app.get("/api/admin/doctors")
    @auth.admin_required
    def admin_doctors():
        rows = db.get_db().execute("SELECT * FROM doctors ORDER BY id DESC").fetchall()
        return jsonify(doctors=[doctor_staff(r) for r in rows])

    @app.post("/api/admin/doctors")
    @auth.admin_required
    def admin_create_doctor():
        data = json_body()
        name = clean_text(data.get("name"), "Name", 2, 80)
        email = valid_email(data.get("email"))
        specialty = clean_text(data.get("specialty"), "Specialty", 2, 60)
        qualifications = clean_text(data.get("qualifications"), "Qualifications", maximum=120, required=False)
        bio = clean_text(data.get("bio"), "Bio", maximum=600, required=False)
        languages = clean_text(data.get("languages"), "Languages", maximum=120, required=False) or "English"
        try:
            experience = int(data.get("experienceYears") or 0)
        except (TypeError, ValueError):
            experience = 0
        if not 0 <= experience <= 70:
            raise ApiError("Years of experience must be between 0 and 70")
        password = data.get("password") or ""
        generated = False
        if not password:
            alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789"
            password = "".join(secrets.choice(alphabet) for _ in range(10))
            generated = True
        problem = auth.password_problem(password)
        if problem:
            raise ApiError(problem)
        conn = db.get_db()
        if conn.execute("SELECT 1 FROM doctors WHERE email=?", (email,)).fetchone():
            raise ApiError("A doctor with that email already exists", 409)
        cur = conn.execute(
            "INSERT INTO doctors(name, email, password_hash, specialty, qualifications, "
            "bio, languages, experience_years, active, created_at) VALUES(?,?,?,?,?,?,?,?,1,?)",
            (name, email, auth.hash_password(password), specialty, qualifications,
             bio, languages, experience, db.utcnow()),
        )
        conn.commit()
        row = doctor_row(cur.lastrowid)
        return jsonify(doctor=doctor_staff(row), tempPassword=password if generated else None), 201

    @app.patch("/api/admin/doctors/<int:doctor_id>")
    @auth.admin_required
    def admin_update_doctor(doctor_id):
        row = doctor_row(doctor_id)
        if row is None:
            raise ApiError("Doctor not found", 404)
        data = json_body()
        updates = {}
        if "name" in data:
            updates["name"] = clean_text(data.get("name"), "Name", 2, 80)
        if "email" in data:
            email = valid_email(data.get("email"))
            clash = db.get_db().execute(
                "SELECT 1 FROM doctors WHERE email=? AND id!=?", (email, doctor_id)
            ).fetchone()
            if clash:
                raise ApiError("Another doctor already uses that email", 409)
            updates["email"] = email
        if "specialty" in data:
            updates["specialty"] = clean_text(data.get("specialty"), "Specialty", 2, 60)
        if "qualifications" in data:
            updates["qualifications"] = clean_text(
                data.get("qualifications"), "Qualifications", maximum=120, required=False)
        if "bio" in data:
            updates["bio"] = clean_text(data.get("bio"), "Bio", maximum=600, required=False)
        if "languages" in data:
            updates["languages"] = clean_text(
                data.get("languages"), "Languages", maximum=120, required=False) or "English"
        if "experienceYears" in data:
            try:
                experience = int(data.get("experienceYears") or 0)
            except (TypeError, ValueError):
                raise ApiError("Years of experience must be a number")
            if not 0 <= experience <= 70:
                raise ApiError("Years of experience must be between 0 and 70")
            updates["experience_years"] = experience
        if "active" in data:
            updates["active"] = 1 if data.get("active") else 0
            if not updates["active"]:
                updates["online"] = 0
        if data.get("password"):
            problem = auth.password_problem(data["password"])
            if problem:
                raise ApiError(problem)
            updates["password_hash"] = auth.hash_password(data["password"])
        if updates:
            sets = ", ".join("%s=?" % k for k in updates)
            conn = db.get_db()
            conn.execute(
                "UPDATE doctors SET %s WHERE id=?" % sets,
                list(updates.values()) + [doctor_id],
            )
            conn.commit()
        return jsonify(doctor=doctor_staff(doctor_row(doctor_id)))

    @app.delete("/api/admin/doctors/<int:doctor_id>")
    @auth.admin_required
    def admin_delete_doctor(doctor_id):
        row = doctor_row(doctor_id)
        if row is None:
            raise ApiError("Doctor not found", 404)
        conn = db.get_db()
        used = conn.execute(
            "SELECT COUNT(*) AS n FROM appointments WHERE doctor_id=?", (doctor_id,)
        ).fetchone()["n"]
        if used:
            conn.execute("UPDATE doctors SET active=0, online=0 WHERE id=?", (doctor_id,))
            conn.commit()
            return jsonify(deactivated=True)
        conn.execute("DELETE FROM doctors WHERE id=?", (doctor_id,))
        conn.commit()
        return jsonify(deleted=True)

    @app.get("/api/admin/appointments")
    @auth.admin_required
    def admin_appointments():
        status = (request.args.get("status") or "").strip()
        params = []
        where = ""
        if status:
            where = "WHERE a.status=?"
            params.append(status)
        rows = db.get_db().execute(
            "SELECT a.*, d.name AS doctor_name, d.specialty AS doctor_specialty "
            "FROM appointments a JOIN doctors d ON d.id = a.doctor_id %s "
            "ORDER BY a.id DESC LIMIT 200" % where,
            params,
        ).fetchall()
        out = []
        for row in rows:
            item = appointment_dict(row)
            item["doctor"] = {"id": row["doctor_id"], "name": row["doctor_name"],
                              "specialty": row["doctor_specialty"]}
            out.append(item)
        return jsonify(appointments=out)

    @app.get("/api/admin/pricing")
    @auth.admin_required
    def admin_get_pricing():
        return jsonify(pricing=pricing.load_table(), countries=pricing.COUNTRIES)

    @app.put("/api/admin/pricing")
    @auth.admin_required
    def admin_put_pricing():
        data = json_body()
        try:
            table = pricing.normalize(data.get("pricing"))
        except ValueError as exc:
            raise ApiError(str(exc))
        db.set_setting("pricing", table)
        return jsonify(pricing=table)

    @app.put("/api/admin/settings")
    @auth.admin_required
    def admin_put_settings():
        data = json_body()
        updates = {}
        if "platformName" in data:
            updates["platform_name"] = clean_text(data.get("platformName"), "Platform name", 2, 40)
        if "tagline" in data:
            updates["tagline"] = clean_text(data.get("tagline"), "Tagline", 2, 120)
        if "supportEmail" in data:
            email = (data.get("supportEmail") or "").strip()
            if email and ("@" not in email or " " in email):
                raise ApiError("Enter a valid support email")
            updates["support_email"] = email[:200]
        if "consultMinutes" in data:
            try:
                minutes = int(data.get("consultMinutes"))
            except (TypeError, ValueError):
                raise ApiError("Consultation length must be a number")
            if not 5 <= minutes <= 90:
                raise ApiError("Consultation length must be 5-90 minutes")
            updates["consult_minutes"] = minutes
        if not updates:
            raise ApiError("Nothing to update")
        for key, value in updates.items():
            db.set_setting(key, value)
        return jsonify(ok=True)

    @app.post("/api/admin/password")
    @auth.admin_required
    def admin_password():
        data = json_body()
        row = db.get_db().execute(
            "SELECT * FROM admins WHERE id=?", (session["admin_id"],)
        ).fetchone()
        if not auth.verify_password(data.get("currentPassword") or "", row["password_hash"]):
            raise ApiError("Current password is wrong", 403)
        problem = auth.password_problem(data.get("newPassword"))
        if problem:
            raise ApiError(problem)
        if data.get("newPassword") != data.get("confirmPassword"):
            raise ApiError("Passwords do not match")
        conn = db.get_db()
        conn.execute(
            "UPDATE admins SET password_hash=? WHERE id=?",
            (auth.hash_password(data["newPassword"]), row["id"]),
        )
        conn.commit()
        return jsonify(ok=True)


def rtc_ice_servers():
    servers = [{"urls": ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"]}]
    turn_url = os.environ.get("TURN_URL")
    if turn_url:
        entry = {"urls": [u.strip() for u in turn_url.split(",") if u.strip()]}
        if os.environ.get("TURN_USERNAME"):
            entry["username"] = os.environ["TURN_USERNAME"]
            entry["credential"] = os.environ.get("TURN_PASSWORD", "")
        servers.append(entry)
    return servers


def background_sweeper():
    while True:
        time.sleep(1800)
        try:
            broker.sweep()
        except Exception:
            pass


if __name__ == "__main__":
    application = create_app()
    threading.Thread(target=background_sweeper, daemon=True).start()
    port = int(os.environ.get("PORT", "5000"))
    host = os.environ.get("HOST", "127.0.0.1")
    print("\n  Sehat running at http://%s:%d\n" % (host, port))
    application.run(host=host, port=port, threaded=True, debug=False, use_reloader=False)

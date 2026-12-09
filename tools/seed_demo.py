"""Seed a database with demo doctors and bookings.

    python3 tools/seed_demo.py

Uses the same DB_PATH the app uses (default: data/sehat.db). Safe to re-run:
it skips records that already exist. Intended for demos and screenshots —
do not run it against a database that holds real patient data.

Logins created:
  admin   owner / demo-pass-123
  doctors <email below> / doctor-pass-123
"""

import os
import secrets
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BASE)

from datetime import datetime, timedelta, timezone  # noqa: E402

import auth  # noqa: E402
import db  # noqa: E402
import pricing  # noqa: E402
from app import create_app  # noqa: E402

ADMIN = ("owner", "demo-pass-123")
DOCTOR_PASSWORD = "doctor-pass-123"

DOCTORS = [
    ("Aisha Rahman", "aisha@sehat.demo", "General physician", "MBBS, MD (Internal Medicine)", 12,
     "English, Hindi", "Warm, thorough family medicine. Special interest in fevers, infections and long-term conditions."),
    ("Rohan Mehta", "rohan@sehat.demo", "Dermatology", "MBBS, MD (Dermatology)", 8,
     "English, Hindi, Marathi", "Acne, eczema, hair loss and skin allergies. Practical routines that fit real life."),
    ("Sara Iqbal", "sara@sehat.demo", "Pediatrics", "MBBS, DCH", 10,
     "English, Urdu, Hindi", "Newborn care, feeding, growth and childhood infections. Calm advice for worried parents."),
    ("Daniel Osei", "daniel@sehat.demo", "Cardiology", "MBBS, DM (Cardiology)", 16,
     "English", "Blood pressure, cholesterol and heart rhythm concerns. Clear next steps, no jargon."),
    ("Mei Lin", "mei@sehat.demo", "Psychiatry", "MBBS, MD (Psychiatry)", 9,
     "English, Mandarin", "Anxiety, low mood, sleep and stress. Confidential, judgement-free support."),
    ("Priya Nair", "priya@sehat.demo", "Gynecology", "MBBS, MS (OB-GYN)", 11,
     "English, Malayalam, Hindi", "Periods, contraception, pregnancy questions and menopause care."),
]

PATIENTS = [
    ("Priya Sharma", "+91 98200 11223", "Fever and sore throat for three days", "IN", "INR", 7000, "paid", 3),
    ("James Carter", "+1 415 555 0132", "Persistent dry cough, worse at night", "US", "USD", 300, "in_progress", 8),
    ("Fatima Noor", "+971 50 555 0199", "Itchy rash on both arms", "AE", "AED", 1100, "completed", 26),
    ("Lucas Meyer", "+49 30 555 0177", "Trouble sleeping and low mood", "DE", "EUR", 300, "completed", 30),
    ("Ananya Rao", "+91 99000 44556", "Child has mild fever after vaccination", "IN", "INR", 7000, "cancelled", 50),
]


def iso(minutes_ago):
    stamp = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
    return stamp.replace(microsecond=0).isoformat()


def main():
    app = create_app()
    with app.app_context():
        conn = db.get_db()

        if not conn.execute("SELECT 1 FROM admins LIMIT 1").fetchone():
            username, password = ADMIN
            conn.execute(
                "INSERT INTO admins(username, password_hash, created_at) VALUES(?,?,?)",
                (username, auth.hash_password(password), db.utcnow()),
            )
            print("admin: %s / %s" % (username, password))
        else:
            print("admin already exists — left unchanged")

        doctor_ids = []
        for name, email, specialty, quals, years, langs, bio in DOCTORS:
            row = conn.execute("SELECT id FROM doctors WHERE email=?", (email,)).fetchone()
            if row:
                doctor_ids.append(row["id"])
                continue
            cur = conn.execute(
                "INSERT INTO doctors(name, email, password_hash, specialty, qualifications, "
                "bio, languages, experience_years, active, online, created_at, last_login_at) "
                "VALUES(?,?,?,?,?,?,?,?,1,?,?,?)",
                (name, email, auth.hash_password(DOCTOR_PASSWORD), specialty, quals, bio,
                 langs, years, 1 if email.startswith(("aisha", "rohan", "sara")) else 0,
                 db.utcnow(), iso(20)),
            )
            doctor_ids.append(cur.lastrowid)
            print("doctor: %s / %s" % (email, DOCTOR_PASSWORD))

        conn.commit()

        if conn.execute("SELECT 1 FROM appointments LIMIT 1").fetchone():
            print("appointments already exist — left unchanged")
            conn.commit()
            return

        from flask import current_app  # noqa: F401

        for index, (name, phone, reason, country, currency, minor, status, ago) in enumerate(PATIENTS):
            public_id = secrets.token_urlsafe(12)
            token = secrets.token_urlsafe(32)
            doctor_id = doctor_ids[index % len(doctor_ids)]
            created = iso(ago)
            paid = iso(max(0, ago - 1)) if status != "pending" else None
            started = iso(max(0, ago - 2)) if status in ("in_progress", "completed") else None
            ended = iso(max(0, ago - 5)) if status == "completed" else (
                iso(max(0, ago - 3)) if status == "cancelled" else None)
            conn.execute(
                "INSERT INTO appointments(public_id, token_hash, doctor_id, patient_name, "
                "patient_phone, reason, country, currency, amount_minor, status, gateway, "
                "created_at, paid_at, started_at, ended_at, ended_by, duration_seconds) "
                "VALUES(?,?,?,?,?,?,?,?,?,?, 'mock', ?,?,?,?,?,?)",
                (public_id, auth.sha256_hex(token), doctor_id, name, phone, reason, country,
                 currency, minor, status, created, paid, started, ended,
                 "doctor" if status == "completed" else None,
                 780 if status == "completed" else None),
            )
            print("appointment: %s (%s)" % (name, status))

        conn.commit()
        print("\nDemo data ready. Start the app with ./run.sh")


if __name__ == "__main__":
    main()

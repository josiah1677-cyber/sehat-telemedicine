"""End-to-end smoke test for the Sehat API.

Run with:  python3 tests/smoke_test.py
It uses a throwaway SQLite database so your real data is untouched.
"""

import json
import os
import sys
import tempfile

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, BASE)

TMP = tempfile.mkdtemp(prefix="sehat-smoke-")
os.environ["DB_PATH"] = os.path.join(TMP, "test.db")
os.environ.pop("PAYMENT_MODE", None)
os.environ.pop("RAZORPAY_KEY_ID", None)
os.environ.pop("RAZORPAY_KEY_SECRET", None)

import app as sehat  # noqa: E402

PASS = 0
FAIL = 0


def check(label, condition, detail=""):
    global PASS, FAIL
    if condition:
        PASS += 1
        print("  ok   %s" % label)
    else:
        FAIL += 1
        print("  FAIL %s %s" % (label, detail))


def body(response):
    try:
        return response.get_json()
    except Exception:
        return None


def main():
    flask_app = sehat.create_app()
    flask_app.config.update(TESTING=True)
    c = flask_app.test_client()

    print("public pages")
    r = c.get("/")
    check("home renders", r.status_code == 200 and b"Sehat" in r.data)
    r = c.get("/portal")
    check("portal renders", r.status_code == 200)
    r = c.get("/missing-page")
    check("404 page", r.status_code == 404 and b"moved on" in r.data)

    print("config + pricing")
    cfg = body(c.get("/api/config"))
    check("config has pricing", isinstance(cfg.get("pricing"), list) and cfg["pricing"])
    check("payment is mock", cfg["payment"]["mode"] == "mock")
    check("ice servers", bool(cfg["rtc"]["iceServers"]))

    inr = body(c.get("/api/pricing?country=IN"))
    check("India is INR 70", inr["currency"] == "INR" and inr["amount"] == 70)
    usd = body(c.get("/api/pricing?country=US"))
    check("US is USD 3 (not converted)", usd["currency"] == "USD" and usd["amount"] == 3)
    tz = body(c.get("/api/pricing?tz=Asia/Kolkata"))
    check("timezone fallback India", tz["country"] == "IN")
    dflt = body(c.get("/api/pricing?country=DEFAULT"))
    check("default pricing", dflt["currency"] == "USD" and dflt["amount"] == 3)

    print("admin setup + login")
    state = body(c.get("/api/admin/state"))
    check("fresh install unconfigured", state["configured"] is False)
    r = c.post("/api/admin/setup", json={
        "username": "owner", "password": "strongpass1", "confirmPassword": "strongpass1",
    })
    check("admin setup", r.status_code == 201, body(r))
    check("admin session", body(c.get("/api/admin/me"))["username"] == "owner")
    r = c.post("/api/admin/setup", json={
        "username": "other", "password": "strongpass2", "confirmPassword": "strongpass2",
    })
    check("second setup blocked", r.status_code == 409)

    print("admin adds a doctor")
    r = c.post("/api/admin/doctors", json={
        "name": "Aisha Rahman",
        "email": "aisha@example.com",
        "specialty": "General physician",
        "qualifications": "MBBS, MD",
        "experienceYears": 12,
        "languages": "English, Hindi",
        "bio": "Friendly family doctor.",
    })
    check("doctor created", r.status_code == 201, body(r))
    created = body(r)
    doctor = created["doctor"]
    temp_password = created["tempPassword"]
    check("temp password issued", isinstance(temp_password, str) and len(temp_password) == 10)
    check("doctor is listed publicly", body(c.get("/api/doctors"))["doctors"][0]["name"] == "Aisha Rahman")

    print("patient books + pays")
    r = c.post("/api/appointments", json={
        "doctorId": doctor["id"],
        "name": "Priya Sharma",
        "phone": "+91 90000 00000",
        "reason": "Fever for two days",
        "country": "US",
        "tz": "America/New_York",
    })
    check("appointment created", r.status_code == 201, body(r))
    booking = body(r)
    public_id = booking["appointment"]["id"]
    token = booking["token"]
    check("price locked in USD", booking["appointment"]["currency"] == "USD"
          and booking["appointment"]["amount"] == 3)
    check("pending before pay", booking["appointment"]["status"] == "pending")

    r = c.post("/api/appointments/%s/pay" % public_id, json={"token": token})
    check("mock payment", r.status_code == 200 and body(r)["status"] == "paid")
    check("status endpoint", body(c.get(
        "/api/appointments/%s?token=%s" % (public_id, token)))["appointment"]["status"] == "paid")
    bad = c.get("/api/appointments/%s?token=nope" % public_id)
    check("bad token rejected", bad.status_code == 403)

    print("doctor signs in")
    c2 = flask_app.test_client()
    r = c2.post("/api/doctor/login", json={"email": "aisha@example.com", "password": temp_password})
    check("doctor login", r.status_code == 200, body(r))
    me = body(c2.get("/api/doctor/me"))["doctor"]
    check("doctor online after login", me["online"] is True)

    doctor_queue = body(c2.get("/api/doctor/appointments"))
    check("appointment in queue", len(doctor_queue["queue"]) == 1)
    internal_id = doctor_queue["queue"][0]["internalId"]

    print("call lifecycle")
    r = c2.post("/api/doctor/appointments/%d/start" % internal_id)
    check("doctor starts call", r.status_code == 200 and body(r)["appointment"]["status"] == "in_progress")
    status = body(c.get("/api/appointments/%s?token=%s" % (public_id, token)))["appointment"]["status"]
    check("patient sees in_progress", status == "in_progress")

    print("signaling relay")
    r = c.post("/api/appointments/%s/signal" % public_id, json={
        "token": token, "kind": "offer", "payload": {"type": "offer", "sdp": "v=0 fake"},
    })
    check("patient posts offer", r.status_code == 200)
    polled = body(c2.get("/api/appointments/%s/signal?since=0&timeout=0.1" % public_id))
    offers = [m for m in polled["messages"] if m["kind"] == "offer"]
    check("doctor receives offer", len(offers) == 1 and offers[0]["payload"]["sdp"] == "v=0 fake")
    check("doctor role in peers", polled["peers"].get("doctor") is True)

    cursor = polled["cursor"]
    r = c2.post("/api/appointments/%s/signal" % public_id, json={
        "kind": "answer", "payload": {"type": "answer", "sdp": "v=0 answer"},
    })
    check("doctor posts answer", r.status_code == 200)
    polled = body(c.get("/api/appointments/%s/signal?since=%d&timeout=0.1&token=%s"
                        % (public_id, cursor, token)))
    answers = [m for m in polled["messages"] if m["kind"] == "answer"]
    check("patient receives answer", len(answers) == 1)

    r = c.post("/api/appointments/%s/signal" % public_id, json={
        "token": token, "kind": "chat", "payload": {"text": "Hello doctor"},
    })
    check("patient chat sent", r.status_code == 200)
    polled = body(c2.get("/api/appointments/%s/signal?since=0&timeout=0.1" % public_id))
    chats = [m for m in polled["messages"] if m["kind"] == "chat"]
    check("doctor gets chat", chats and chats[0]["payload"]["text"] == "Hello doctor")

    outsiders = flask_app.test_client()
    r = outsiders.get("/api/appointments/%s/signal?since=0&timeout=0.1" % public_id)
    check("anonymous cannot poll room", r.status_code == 403)

    print("complete + pricing admin")
    r = c2.post("/api/doctor/appointments/%d/complete" % internal_id)
    check("doctor completes", r.status_code == 200)
    check("status completed", body(c.get(
        "/api/appointments/%s?token=%s" % (public_id, token)))["appointment"]["status"] == "completed")
    check("duration recorded", body(c.get(
        "/api/appointments/%s?token=%s" % (public_id, token)))["appointment"]["durationSeconds"] is not None)

    overview = body(c.get("/api/admin/overview"))
    check("overview counts", overview["appointments"]["total"] == 1)
    check("revenue grouped", overview["revenue"] and overview["revenue"][0]["currency"] == "USD")

    table = body(c.get("/api/admin/pricing"))["pricing"]
    table = [row for row in table if row["country"] != "US"]
    table.append({"country": "US", "currency": "USD", "amount": 4})
    r = c.put("/api/admin/pricing", json={"pricing": table})
    check("pricing saved", r.status_code == 200)
    check("new US price applies", body(c.get("/api/pricing?country=US"))["amount"] == 4)
    bad = c.put("/api/admin/pricing", json={"pricing": [{"country": "USA", "currency": "USD", "amount": 1}]})
    check("invalid pricing rejected", bad.status_code == 400)

    print()
    print("%d passed, %d failed" % (PASS, FAIL))
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    finally:
        import shutil
        shutil.rmtree(TMP, ignore_errors=True)

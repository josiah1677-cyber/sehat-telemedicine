"""Payment abstraction.

Two modes:

* mock      — the default. A clearly-labelled demo checkout that marks the
              appointment paid. Nothing is charged. Perfect for trying the
              whole flow, demos and development.
* razorpay  — real card/UPI/netbanking payments for India (and the currencies
              Razorpay supports). Enable by setting RAZORPAY_KEY_ID and
              RAZORPAY_KEY_SECRET, and PAYMENT_MODE=razorpay.

The frontend opens Razorpay's standard checkout and posts the signed result
back to us. Nothing card-related ever touches this server.
"""

import base64
import hashlib
import hmac
import json
import os
import urllib.request
import urllib.error


def mode():
    if razorpay_configured() and os.environ.get("PAYMENT_MODE", "").lower() == "razorpay":
        return "razorpay"
    return "mock"


def razorpay_configured():
    return bool(os.environ.get("RAZORPAY_KEY_ID") and os.environ.get("RAZORPAY_KEY_SECRET"))


def _razorpay_request(path, payload=None):
    key_id = os.environ["RAZORPAY_KEY_ID"]
    key_secret = os.environ["RAZORPAY_KEY_SECRET"]
    auth = base64.b64encode(("%s:%s" % (key_id, key_secret)).encode()).decode()
    url = "https://api.razorpay.com/v1" + path
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    req.add_header("Authorization", "Basic " + auth)
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode(errors="replace")[:500]
        raise PaymentError("Payment provider rejected the request: %s" % detail)
    except Exception as exc:
        raise PaymentError("Could not reach the payment provider: %s" % exc)


class PaymentError(Exception):
    pass


def create_order(appointment, receipt):
    """Create a Razorpay order for an appointment (amount in minor units)."""
    order = _razorpay_request("/orders", {
        "amount": int(appointment["amount_minor"]),
        "currency": appointment["currency"],
        "receipt": receipt,
        "notes": {
            "appointment": appointment["public_id"],
            "doctor_id": str(appointment["doctor_id"]),
        },
        "payment_capture": 1,
    })
    return {
        "gateway": "razorpay",
        "keyId": os.environ["RAZORPAY_KEY_ID"],
        "orderId": order["id"],
        "amount": int(order["amount"]),
        "currency": order["currency"],
    }


def verify_signature(order_id, payment_id, signature):
    secret = os.environ.get("RAZORPAY_KEY_SECRET", "")
    if not secret or not order_id or not payment_id or not signature:
        return False
    expected = hmac.new(
        secret.encode(), ("%s|%s" % (order_id, payment_id)).encode(),
        hashlib.sha256,
    ).hexdigest()
    return hmac.compare_digest(expected, signature)

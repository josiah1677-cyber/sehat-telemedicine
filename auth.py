import base64
import hashlib
import hmac
import os
import threading
import time
from functools import wraps

from flask import g, jsonify, session

# PBKDF2-HMAC-SHA256 is used instead of scrypt because some Python builds
# (notably the macOS system Python linked against LibreSSL) ship without
# hashlib.scrypt. PBKDF2 is in the C stdlib everywhere and still solid.
PBKDF2_ITERATIONS = 310_000
PBKDF2_ALGO = "pbkdf2_sha256"

_attempts = {}
_attempts_lock = threading.Lock()


def _pbkdf2(password, salt, iterations, length=32):
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iterations, dklen=length)


def hash_password(password):
    salt = os.urandom(16)
    digest = _pbkdf2(password, salt, PBKDF2_ITERATIONS)
    return "{}${}${}${}".format(
        PBKDF2_ALGO, PBKDF2_ITERATIONS,
        base64.b64encode(salt).decode(), base64.b64encode(digest).decode(),
    )


def _verify_pbkdf2(password, parts):
    _, iterations, salt_b64, hash_b64 = parts
    expected = base64.b64decode(hash_b64)
    digest = _pbkdf2(password, base64.b64decode(salt_b64), int(iterations), len(expected))
    return hmac.compare_digest(digest, expected)


def _verify_scrypt(password, parts):
    # Legacy compatibility for hashes created on builds that support scrypt.
    if not hasattr(hashlib, "scrypt"):
        return False
    _, n, r, p, salt_b64, hash_b64 = parts
    expected = base64.b64decode(hash_b64)
    digest = hashlib.scrypt(
        password.encode("utf-8"), salt=base64.b64decode(salt_b64),
        n=int(n), r=int(r), p=int(p), dklen=len(expected),
    )
    return hmac.compare_digest(digest, expected)


def verify_password(password, stored):
    try:
        parts = (stored or "").split("$")
        algo = parts[0]
        if algo == PBKDF2_ALGO and len(parts) == 4:
            return _verify_pbkdf2(password, parts)
        if algo == "scrypt" and len(parts) == 6:
            return _verify_scrypt(password, parts)
        return False
    except Exception:
        return False


def rate_limited(key, limit=10, window=300):
    """Sliding-window limiter used on login + setup endpoints."""
    now = time.time()
    with _attempts_lock:
        hits = [t for t in _attempts.get(key, []) if now - t < window]
        blocked = len(hits) >= limit
        if not blocked:
            hits.append(now)
        _attempts[key] = hits
        if len(_attempts) > 5000:  # keep the map from growing forever
            for k in [k for k, v in _attempts.items() if not v]:
                _attempts.pop(k, None)
    return blocked


def _origin_ok():
    origin = (request_origin() or "").rstrip("/")
    return not origin or origin == request_host().rstrip("/")


def request_origin():
    from flask import request
    return request.headers.get("Origin")


def request_host():
    from flask import request
    try:
        return request.host_url
    except Exception:
        return ""


def admin_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not session.get("admin_id"):
            return jsonify(error="Admin login required"), 401
        if not _origin_ok():
            return jsonify(error="Cross-site request blocked"), 403
        return fn(*args, **kwargs)
    return wrapper


def doctor_required(fn):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not session.get("doctor_id"):
            return jsonify(error="Doctor login required"), 401
        if not _origin_ok():
            return jsonify(error="Cross-site request blocked"), 403
        return fn(*args, **kwargs)
    return wrapper


def password_problem(password):
    if not isinstance(password, str) or len(password) < 8:
        return "Password must be at least 8 characters"
    if len(password) > 200:
        return "Password is too long"
    return None


def sha256_hex(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def safe_compare_hash(token, stored_hash):
    return hmac.compare_digest(sha256_hex(token or ""), stored_hash or "")

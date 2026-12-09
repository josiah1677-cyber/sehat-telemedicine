"""Localized price points.

The Indian price (₹70) is the anchor. Every other market gets a hand-picked
local price point instead of a live currency conversion, so the price stays
round, fair and psychologically sensible in each country.
"""

DEFAULT_PRICING = [
    # country, currency, amount in major units
    {"country": "IN", "currency": "INR", "amount": 70},
    {"country": "US", "currency": "USD", "amount": 3},
    {"country": "CA", "currency": "CAD", "amount": 4},
    {"country": "GB", "currency": "GBP", "amount": 2.5},
    {"country": "AU", "currency": "AUD", "amount": 4.5},
    {"country": "NZ", "currency": "NZD", "amount": 5},
    {"country": "AE", "currency": "AED", "amount": 11},
    {"country": "SA", "currency": "SAR", "amount": 11},
    {"country": "QA", "currency": "QAR", "amount": 11},
    {"country": "KW", "currency": "KWD", "amount": 1},
    {"country": "OM", "currency": "OMR", "amount": 1.2},
    {"country": "SG", "currency": "SGD", "amount": 4},
    {"country": "MY", "currency": "MYR", "amount": 14},
    {"country": "JP", "currency": "JPY", "amount": 450},
    {"country": "KR", "currency": "KRW", "amount": 4000},
    {"country": "BR", "currency": "BRL", "amount": 16},
    {"country": "MX", "currency": "MXN", "amount": 55},
    {"country": "ZA", "currency": "ZAR", "amount": 55},
    {"country": "NG", "currency": "NGN", "amount": 4500},
    {"country": "KE", "currency": "KES", "amount": 400},
    {"country": "PK", "currency": "PKR", "amount": 850},
    {"country": "BD", "currency": "BDT", "amount": 350},
    {"country": "LK", "currency": "LKR", "amount": 900},
    {"country": "NP", "currency": "NPR", "amount": 115},
    {"country": "DE", "currency": "EUR", "amount": 3},
    {"country": "FR", "currency": "EUR", "amount": 3},
    {"country": "ES", "currency": "EUR", "amount": 3},
    {"country": "IT", "currency": "EUR", "amount": 3},
    {"country": "NL", "currency": "EUR", "amount": 3},
    {"country": "IE", "currency": "EUR", "amount": 3},
    {"country": "PT", "currency": "EUR", "amount": 3},
    {"country": "SE", "currency": "SEK", "amount": 30},
    {"country": "CH", "currency": "CHF", "amount": 3},
    {"country": "PL", "currency": "PLN", "amount": 12},
    {"country": "TR", "currency": "TRY", "amount": 100},
    {"country": "ID", "currency": "IDR", "amount": 45000},
    {"country": "PH", "currency": "PHP", "amount": 170},
    {"country": "TH", "currency": "THB", "amount": 100},
    {"country": "VN", "currency": "VND", "amount": 75000},
    {"country": "EG", "currency": "EGP", "amount": 150},
    {"country": "DEFAULT", "currency": "USD", "amount": 3},
]

# Friendly names for the region picker (the picker is optional — detection
# happens automatically, this just lets a patient correct it).
COUNTRIES = [
    ("IN", "India"), ("US", "United States"), ("CA", "Canada"),
    ("GB", "United Kingdom"), ("AU", "Australia"), ("NZ", "New Zealand"),
    ("AE", "United Arab Emirates"), ("SA", "Saudi Arabia"), ("QA", "Qatar"),
    ("KW", "Kuwait"), ("OM", "Oman"), ("SG", "Singapore"),
    ("MY", "Malaysia"), ("JP", "Japan"), ("KR", "South Korea"),
    ("BR", "Brazil"), ("MX", "Mexico"), ("ZA", "South Africa"),
    ("NG", "Nigeria"), ("KE", "Kenya"), ("PK", "Pakistan"),
    ("BD", "Bangladesh"), ("LK", "Sri Lanka"), ("NP", "Nepal"),
    ("DE", "Germany"), ("FR", "France"), ("ES", "Spain"),
    ("IT", "Italy"), ("NL", "Netherlands"), ("IE", "Ireland"),
    ("PT", "Portugal"), ("SE", "Sweden"), ("CH", "Switzerland"),
    ("PL", "Poland"), ("TR", "Turkey"), ("ID", "Indonesia"),
    ("PH", "Philippines"), ("TH", "Thailand"), ("VN", "Vietnam"),
    ("EG", "Egypt"),
]

SPECIALTIES = [
    "General physician",
    "Dermatology",
    "Pediatrics",
    "Gynecology",
    "Cardiology",
    "Psychiatry",
    "Orthopedics",
    "ENT",
    "Dentistry",
    "Nutrition",
]

# Timezone -> country fallback for browsers with a generic locale (en-US etc.)
TZ_COUNTRY = {
    "Asia/Kolkata": "IN", "Asia/Calcutta": "IN",
    "Asia/Karachi": "PK", "Asia/Dhaka": "BD", "Asia/Colombo": "LK",
    "Asia/Kathmandu": "NP", "Asia/Dubai": "AE", "Asia/Riyadh": "SA",
    "Asia/Qatar": "QA", "Asia/Kuwait": "KW", "Asia/Muscat": "OM",
    "Asia/Singapore": "SG", "Asia/Kuala_Lumpur": "MY", "Asia/Tokyo": "JP",
    "Asia/Seoul": "KR", "Asia/Jakarta": "ID", "Asia/Manila": "PH",
    "Asia/Bangkok": "TH", "Asia/Ho_Chi_Minh": "VN", "Asia/Istanbul": "TR",
    "America/New_York": "US", "America/Chicago": "US", "America/Denver": "US",
    "America/Los_Angeles": "US", "America/Phoenix": "US",
    "America/Toronto": "CA", "America/Vancouver": "CA", "America/Edmonton": "CA",
    "America/Sao_Paulo": "BR", "America/Mexico_City": "MX",
    "America/Johannesburg": "ZA", "Africa/Lagos": "NG", "Africa/Nairobi": "KE",
    "Africa/Cairo": "EG", "Europe/London": "GB", "Europe/Dublin": "IE",
    "Europe/Paris": "FR", "Europe/Berlin": "DE", "Europe/Madrid": "ES",
    "Europe/Rome": "IT", "Europe/Amsterdam": "NL", "Europe/Lisbon": "PT",
    "Europe/Stockholm": "SE", "Europe/Zurich": "CH", "Europe/Warsaw": "PL",
    "Australia/Sydney": "AU", "Australia/Melbourne": "AU",
    "Australia/Brisbane": "AU", "Australia/Perth": "AU",
    "Pacific/Auckland": "NZ",
}


def amount_minor(amount):
    """Store money as integer minor units (cents/paise-equivalent, x100)."""
    return int(round(float(amount) * 100))


def normalize(rows):
    """Validate + normalize a pricing table coming from the admin UI."""
    if not isinstance(rows, list):
        raise ValueError("Pricing must be a list")
    seen = set()
    out = []
    for row in rows:
        if not isinstance(row, dict):
            raise ValueError("Each price must be an object")
        country = str(row.get("country", "")).strip().upper()
        currency = str(row.get("currency", "")).strip().upper()
        if country != "DEFAULT" and (len(country) != 2 or not country.isalpha()):
            raise ValueError("Country code must be 2 letters: %r" % country)
        if len(currency) != 3 or not currency.isalpha():
            raise ValueError("Currency must be a 3-letter ISO code: %r" % currency)
        try:
            amount = float(row.get("amount"))
        except (TypeError, ValueError):
            raise ValueError("Amount must be a number for %s" % country)
        if not (0.5 <= amount <= 1000000):
            raise ValueError("Amount out of range for %s" % country)
        if country in seen:
            raise ValueError("Duplicate country: %s" % country)
        seen.add(country)
        out.append({"country": country, "currency": currency,
                    "amount": round(amount, 2)})
    if "DEFAULT" not in seen:
        out.append({"country": "DEFAULT", "currency": "USD", "amount": 3})
    return out


def load_table():
    from db import get_setting
    table = get_setting("pricing", DEFAULT_PRICING)
    try:
        return normalize(table)
    except ValueError:
        return DEFAULT_PRICING


def price_for(country):
    """Return {country, currency, amount, amount_minor} for a country code."""
    country = (country or "").strip().upper()
    table = load_table()
    by_country = {r["country"]: r for r in table}
    row = by_country.get(country) or by_country.get("DEFAULT") or DEFAULT_PRICING[-1]
    return {
        "country": country if country in by_country else "DEFAULT",
        "currency": row["currency"],
        "amount": row["amount"],
        "amount_minor": amount_minor(row["amount"]),
    }

"""In-memory signaling broker for WebRTC.

Media never touches the server: the browser-to-browser call is peer-to-peer.
The server only relays small JSON control messages (SDP offers/answers, ICE
candidates, chat, hang-up) between the two people in an appointment room.

Delivery uses HTTP long-polling so the app needs no WebSocket dependency and
works behind tunnels, proxies and hospital networks. A long-poll returns as
soon as a message for that role is published, so signaling feels instant.
"""

import collections
import threading
import time

MAX_MESSAGES = 300
ROOM_TTL = 60 * 60 * 6  # forget rooms after 6 hours


class Broker:
    def __init__(self):
        self._lock = threading.Condition()
        self._rooms = {}

    def _room(self, room_id):
        room = self._rooms.get(room_id)
        if room is None:
            room = {
                "seq": 0,
                "messages": collections.deque(maxlen=MAX_MESSAGES),
                "peers": {},
            }
            self._rooms[room_id] = room
        return room

    def publish(self, room_id, sender, kind, payload, target=None):
        if kind not in ("offer", "answer", "ice", "chat", "bye", "hello", "system", "ping"):
            raise ValueError("Unknown signal kind")
        with self._lock:
            room = self._room(room_id)
            room["seq"] += 1
            message = {
                "seq": room["seq"],
                "kind": kind,
                "from": sender,
                "to": target,
                "payload": payload,
                "ts": int(time.time()),
            }
            room["messages"].append(message)
            room["peers"][sender] = time.time()
            self._lock.notify_all()
            return message

    def poll(self, room_id, role, since, timeout=25.0):
        timeout = max(0.0, min(float(timeout), 25.0))
        deadline = time.time() + timeout
        with self._lock:
            while True:
                room = self._room(room_id)
                room["peers"][role] = time.time()
                # A room reset (new consultation or doctor rejoin) restarts
                # sequence numbers at zero. A poller that kept a cursor from
                # before the reset would otherwise wait forever, so treat any
                # cursor beyond the room's sequence as "start from the top".
                if since > room["seq"]:
                    since = 0
                messages = [
                    m for m in room["messages"]
                    if m["seq"] > since
                    and m["from"] != role
                    and (m["to"] is None or m["to"] == role)
                ]
                if messages:
                    return messages, room["seq"]
                remaining = deadline - time.time()
                if remaining <= 0:
                    return [], int(since)
                self._lock.wait(remaining)

    def peers(self, room_id, window=20):
        with self._lock:
            room = self._rooms.get(room_id)
            if not room:
                return {}
            now = time.time()
            return {
                role: (now - ts) < window
                for role, ts in room["peers"].items()
                if role in ("patient", "doctor")
            }

    def room_cursor(self, room_id):
        with self._lock:
            return self._rooms.get(room_id, {}).get("seq", 0)

    def cleanup(self, room_id):
        with self._lock:
            room = self._rooms.get(room_id)
            if room is not None and not any(room["peers"].values()):
                self._rooms.pop(room_id, None)

    def reset(self, room_id):
        """Forget every message in a room (used when a call starts/rejoins).

        Replaying offers, answers, chat or a `bye` from an earlier attempt
        makes a fresh peer connection think the call already ended, so a new
        session starts from an empty room. The sequence counter keeps moving
        forward so pollers holding an older cursor never miss a new message.
        """
        with self._lock:
            room = self._rooms.get(room_id)
            seq = room["seq"] if room else 0
            self._rooms[room_id] = {
                "seq": seq,
                "messages": collections.deque(maxlen=MAX_MESSAGES),
                "peers": {},
            }
            self._lock.notify_all()

    def sweep(self):
        cutoff = time.time() - ROOM_TTL
        with self._lock:
            for room_id in list(self._rooms):
                room = self._rooms[room_id]
                peers = room["peers"]
                last = max(peers.values()) if peers else 0
                if last < cutoff:
                    self._rooms.pop(room_id, None)

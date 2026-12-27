import base64
import json
import time

import boto3
import pytest

from conftest import ADMIN_CODE


def event(method, path, body=None, cookies=None, headers=None, origin=True):
    h = {"cloudfront-viewer-address": "203.0.113.9:4455", "cloudfront-viewer-country": "ES", "cloudfront-viewer-city": "Madrid",
         "cloudfront-is-mobile-viewer": "true", "user-agent": "test"}
    if origin:
        h["origin"] = "https://calendar-2027.toribios.molpecer.es"
    h.update(headers or {})
    return {"rawPath": path, "requestContext": {"http": {"method": method}}, "headers": h,
            "cookies": [f"{k}={v}" for k, v in (cookies or {}).items()],
            "body": json.dumps(body) if body is not None else "", "queryStringParameters": {}}


@pytest.fixture
def app(aws, monkeypatch):
    from api import app as api_app
    monkeypatch.setattr(api_app, "pow_ok", lambda token, now=None: token == "good")
    return api_app


def call(app, *a, **k):
    r = app.handler(event(*a, **k), None)
    return r["statusCode"], json.loads(r["body"]), r.get("cookies", [])


def test_health(app):
    assert call(app, "GET", "/api/health")[0] == 200


UP = {"size": 1234, "type": "image/jpeg"}


def test_photo_creates_code_and_cookie(app):
    status, body, cookies = call(app, "POST", "/api/posts", {"kind": "photo", "name": "Luis García", "text": "hola", "pow": "good", "upload": UP})
    assert status == 201
    assert body["code"].startswith("LUISGARCIA-") and len(body["code"]) == 15
    assert cookies and cookies[0].startswith("calendar2027_s=v.") and "HttpOnly" in cookies[0]
    from shared import store
    post = store.post_for_code(body["code"])
    assert post["status"] == "awaiting_upload" and post["visitor"]["city"] == "Madrid" and post["visitor"]["device"] == "mobile" and post["text"] == "hola"


def test_photo_returns_presigned_post(app):
    assert call(app, "POST", "/api/posts", {"kind": "photo", "pow": "good", "upload": UP})[1]["error"] == "empty_name"
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "  ", "pow": "good", "upload": UP})[1]["error"] == "empty_name"
    status, body, _ = call(app, "POST", "/api/posts", {"kind": "photo", "name": "María-José 2", "pow": "good", "upload": {"size": 1234, "type": "image/jpeg"}})
    assert status == 201
    assert body["code"].startswith("MARIAJOSE2-"), body["code"]
    status, body, _ = call(app, "POST", "/api/posts", {"kind": "photo", "name": "Bartholomew Jr", "pow": "good", "upload": UP})
    assert body["code"].startswith("BARTHOLOMEW-"), "name cut to 12 characters before the prefix"
    up = body["upload"]
    assert up["fields"]["key"] == f"raw/{body['id']}" and up["fields"]["Content-Type"] == "image/jpeg"
    policy = json.loads(base64.b64decode(up["fields"]["policy"]))
    assert ["content-length-range", 1, 1234] in policy["conditions"]


def test_validation(app):
    assert call(app, "POST", "/api/posts", {"kind": "note", "text": "x", "pow": "good", "upload": UP})[1]["error"] == "bad_fields"
    assert call(app, "POST", "/api/posts", {"kind": "doodle", "name": "Ana", "pow": "good"})[1]["error"] == "missing_upload"
    assert call(app, "POST", "/api/posts", {"kind": "nope", "name": "Ana", "pow": "good", "upload": UP})[1]["error"] == "bad_fields"
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "pow": "good", "upload": {"size": 99999999, "type": "image/jpeg"}})[0] == 413
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "pow": "good", "upload": {"size": 10, "type": "text/html"}})[1]["error"] == "bad_type"
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "text": "x", "pow": "bad", "upload": UP})[1]["error"] == "bot_check"
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "text": "x", "pow": "good", "upload": UP}, origin=False)[1]["error"] == "csrf"
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "text": "x", "pow": "good", "upload": UP}, origin=False, headers={"sec-fetch-site": "same-origin"})[0] == 201
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "text": "x", "pow": "good", "upload": UP}, headers={"origin": "https://evil.example"})[1]["error"] == "csrf"


def test_limits_per_net_and_global(app):
    body = {"kind": "photo", "name": "Ana", "text": "x", "pow": "good", "upload": UP}
    for _ in range(3):
        assert call(app, "POST", "/api/posts", body)[0] == 201
    assert call(app, "POST", "/api/posts", body)[1]["error"] == "limit_posts"
    for suffix in ("3:4:5:6", "aaaa::1", "bbbb::2"):
        assert call(app, "POST", "/api/posts", body, headers={"cloudfront-viewer-address": f"2001:db8:1:2:{suffix}:9000"})[0] == 201
    assert call(app, "POST", "/api/posts", body, headers={"cloudfront-viewer-address": "2001:db8:1:2:ffff::1:9000"})[1]["error"] == "limit_posts", "same /64"
    assert call(app, "POST", "/api/posts", body, headers={"cloudfront-viewer-address": "2001:db8:1:3::1:9000"})[0] == 201, "other /64"
    assert call(app, "POST", "/api/posts", body, headers={"cloudfront-viewer-address": "198.51.100.7:1"})[0] == 201
    assert call(app, "POST", "/api/posts", body, headers={"cloudfront-viewer-address": "198.51.100.8:1"})[1]["error"] == "full_today"


def test_ban_blocks(app):
    from shared import store
    store.ban("203.0.113.9", "toribios")
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "text": "x", "pow": "good", "upload": UP})[1]["error"] == "banned"


def test_unlock(app):
    _, body, _ = call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "text": "x", "pow": "good", "upload": UP})
    status, _, cookies = call(app, "POST", "/api/unlock", {"code": body["code"].lower().replace("-", " - ")})
    assert status == 200 and cookies[0].startswith(f"calendar2027_s=v.{body['code']}.")
    assert call(app, "POST", "/api/unlock", {"code": "ANA-ZZZZ"})[1]["error"] == "unknown_code"
    assert call(app, "POST", "/api/unlock", {"code": "nodash"})[1]["error"] == "bad_code"
    for _ in range(2):
        call(app, "POST", "/api/unlock", {"code": "ANA-ZZZZ"})
    assert call(app, "POST", "/api/unlock", {"code": body["code"]})[1]["error"] == "limit_unlocks"


def test_visitor_cookie_matches_edge_format(app):
    from shared import sessions, config
    import hashlib, hmac
    value, max_age = sessions.visitor_cookie("ANA-7K2P", now=1700000000)
    kind, subject, exp, sig = value.split(".")
    assert (kind, subject, exp) == ("v", "ANA-7K2P", str(config.VISITOR_COOKIE_EXPIRY))
    assert sig == hmac.new(b"edge-secret", f"v.ANA-7K2P.{exp}".encode(), hashlib.sha256).hexdigest()[:32]
    assert max_age == config.VISITOR_COOKIE_EXPIRY - 1700000000


def login(app):
    status, body, cookies = call(app, "POST", "/api/admin/login", {"name": "toribios", "code": ADMIN_CODE, "pow": "good"})
    assert status == 200 and body["name"] == "toribios"
    jar = {}
    for c in cookies:
        k, v = c.split(";")[0].split("=", 1)
        jar[k] = v
    assert jar["calendar2027_a"].startswith("a.TORIBIOS.") and jar["calendar2027_s"].startswith("p.TORIBIOS.")
    return jar


def test_admin_login_and_wall(app):
    assert call(app, "GET", "/api/wall/me")[0] == 401
    assert call(app, "POST", "/api/admin/login", {"name": "toribios", "code": "wrong", "pow": "good"})[1]["error"] == "wrong_code"
    assert call(app, "POST", "/api/admin/login", {"name": "molpeceres", "code": ADMIN_CODE, "pow": "good"})[1]["error"] == "wrong_code", "no code set for this admin"
    jar = login(app)
    assert call(app, "GET", "/api/wall/me", cookies=jar)[1]["name"] == "toribios"
    tampered = jar["calendar2027_a"][:-1] + ("0" if jar["calendar2027_a"][-1] != "0" else "1")
    assert call(app, "GET", "/api/wall/me", cookies={"calendar2027_a": tampered})[0] == 401
    assert call(app, "GET", "/api/wall/me", cookies={"calendar2027_a": jar["calendar2027_s"]})[0] == 401, "preview cookie is not admin"

    _, p1, _ = call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "text": "hola", "pow": "good", "upload": UP})
    _, p2, _ = call(app, "POST", "/api/posts", {"kind": "doodle", "name": "Bo", "text": "hey", "pow": "good", "upload": UP})
    from shared import store as st
    st.update_post(p2["id"], status="done", width=1600, height=1067, bytes=224090)  # numbers come back as Decimal
    status, body, _ = call(app, "GET", "/api/wall/posts", cookies=jar)
    assert status == 200 and [p["name"] for p in body["posts"]] == ["Bo", "Ana"]
    assert body["posts"][0]["width"] == 1600 and body["posts"][0]["thumb"].startswith("https://")
    assert body["posts"][0]["visitor"]["ip"] == "203.0.113.9"
    ev = event("GET", "/api/wall/posts", cookies=jar); ev["queryStringParameters"] = {"kind": "photo"}
    assert [p["name"] for p in json.loads(app.handler(ev, None)["body"])["posts"]] == ["Ana"]

    status, body, _ = call(app, "GET", f"/api/wall/posts/{p2['id']}", cookies=jar)
    assert status == 200 and body["post"]["name"] == "Bo" and body["post"]["full"].startswith("https://")
    assert call(app, "GET", "/api/wall/posts/01ARZ3NDEKTSV4RRFFQ69G5FAV", cookies=jar)[0] == 410
    assert call(app, "GET", f"/api/wall/posts/{p2['id']}")[0] == 401
    assert call(app, "DELETE", f"/api/wall/posts/{p1['id']}", cookies=jar)[0] == 200
    from shared import store
    post = store.get_post(p1["id"])
    assert post["status"] == "deleted" and post["actions"][0]["who"] == "toribios" and post["text"] == ""
    assert call(app, "POST", "/api/unlock", {"code": p1["code"]})[1]["error"] == "unknown_code", "deleted post's code no longer unlocks"

    status, body, _ = call(app, "POST", "/api/wall/bans", {"post": p2["id"]}, cookies=jar)
    assert status == 200 and body["net"] == "203.0.113.9"
    assert call(app, "GET", "/api/wall/bans", cookies=jar)[1]["bans"][0]["by"] == "toribios"
    assert call(app, "POST", "/api/wall/unban", {"net": "203.0.113.9"}, cookies=jar)[0] == 200
    assert call(app, "GET", "/api/wall/bans", cookies=jar)[1]["bans"] == []
    assert call(app, "DELETE", f"/api/wall/posts/{p2['id']}", cookies=jar, origin=False)[1]["error"] == "csrf"


def test_login_global_failure_cap(app):
    for _ in range(3):
        call(app, "POST", "/api/admin/login", {"name": "toribios", "code": "wrong", "pow": "good"})
    assert call(app, "POST", "/api/admin/login", {"name": "toribios", "code": ADMIN_CODE, "pow": "good"})[1]["error"] == "login_disabled"


def test_code_uniqueness(app, monkeypatch):
    from shared import store
    monkeypatch.setattr(store, "new_code", lambda name, length=4: "ANA-SAME" if length == 4 else "ANA-OTHER")
    seen = set()
    for i in range(2):
        post = {"pk": f"POST#{store.ulid()}", "sk": "POST", "created": store.now_iso(), "status": "done"}
        seen.add(store.create_post(post, "Ana"))
    assert seen == {"ANA-SAME", "ANA-OTHER"}


def test_unknown_route_is_400_not_404(app):
    assert call(app, "GET", "/api/whatever")[0] == 400


def test_proof_of_work_real(aws, monkeypatch):
    import hashlib
    from api import app as api_app
    ts = 1_800_000_000
    nonce = 0
    while int.from_bytes(hashlib.sha256(f"{ts}.{nonce}.calendar-2027.toribios.molpecer.es".encode()).digest()[:4], "big") >> (32 - api_app.POW_BITS):
        nonce += 1
    token = f"{ts}.{nonce}"
    assert api_app.pow_ok(token, now=ts + 10)
    assert not api_app.pow_ok(token, now=ts + 1), "too fast"
    assert not api_app.pow_ok(token, now=ts + 4000), "too old"
    assert not api_app.pow_ok(f"{ts}.{nonce + 1}", now=ts + 10), "wrong nonce"
    assert not api_app.pow_ok("junk", now=ts + 10)


def test_honeypot_fakes_success(app):
    status, body, cookies = call(app, "POST", "/api/posts", {"kind": "photo", "name": "Bot", "text": "buy", "pow": "good", "upload": UP, "website": "http://spam"})
    assert status == 201 and body["code"].startswith("BOT-") and cookies == [] and "upload" not in body
    from shared import store
    assert store.post_for_code(body["code"]) is None
    assert call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "text": "x", "pow": "good", "upload": UP}, headers={"user-agent": ""})[2] == []


def vote(app, favourites, net="203.0.113.9"):
    body = {"kind": "photo", "name": "Ana", "pow": "good", "upload": UP, "favourites": favourites}
    return call(app, "POST", "/api/posts", body, headers={"cloudfront-viewer-address": f"{net}:1"})


def make_post(n, status="done", **fields):
    from shared import store
    post_id = f"{n:026d}"
    store.create_post({"pk": f"POST#{post_id}", "sk": "POST", "id": post_id, "kind": "photo", "name": "Ana", "text": "",
                       "created": store.now_iso(), "status": status, "visitor": {}, "actions": [], **fields}, "Ana")
    return post_id


def votes(app, jar):
    status, body, _ = call(app, "GET", "/api/wall/votes", cookies=jar)
    assert status == 200
    return body["votes"]


def test_favourites_are_optional(app):
    from shared import store
    _, body, _ = call(app, "POST", "/api/posts", {"kind": "photo", "name": "Ana", "pow": "good", "upload": UP})
    assert store.get_post(body["id"])["favourites"] == []
    for nothing in (None, []):
        status, body, _ = vote(app, nothing)
        assert status == 201 and store.get_post(body["id"])["favourites"] == []


def test_favourites_up_to_three_in_calendar_order(app):
    from shared import store
    status, body, _ = vote(app, ["december", "may", "july"])
    assert status == 201 and store.get_post(body["id"])["favourites"] == ["may", "july", "december"]
    status, body, _ = vote(app, ["may", "may"])
    assert status == 201 and store.get_post(body["id"])["favourites"] == ["may"]


def test_bad_favourites_are_rejected_without_using_quota(app):
    from shared import store
    for bad in (["may", "june", "july", "august"], ["enero"], "may", {"may": True}, [3], [{}], [["may"]]):
        status, body, _ = vote(app, bad)
        assert (status, body["error"]) == (400, "bad_fields"), bad
    assert store.list_posts()[0] == []
    for _ in range(3):
        assert vote(app, ["may"])[0] == 201


def test_wall_shows_favourites(app):
    jar = login(app)
    old = make_post(1)
    new = make_post(2, favourites=["may", "july"])
    status, body, _ = call(app, "GET", "/api/wall/posts", cookies=jar)
    assert status == 200
    assert {p["id"]: p["favourites"] for p in body["posts"]} == {old: None, new: ["may", "july"]}
    assert call(app, "GET", f"/api/wall/posts/{new}", cookies=jar)[1]["post"]["favourites"] == ["may", "july"]


def test_votes_need_admin_and_count_only_arrived_posts(app):
    assert call(app, "GET", "/api/wall/votes")[0] == 401
    jar = login(app)
    assert votes(app, jar) == {}
    make_post(1, favourites=["may", "july"])
    make_post(2, favourites=["july"])
    make_post(3)
    for n, status in enumerate(("awaiting_upload", "processing", "failed"), start=4):
        make_post(n, status=status, favourites=["may"])
    assert votes(app, jar) == {"may": 1, "july": 2}


def test_deleted_posts_never_count(app):
    from shared import store
    jar = login(app)
    make_post(1, favourites=["may"])
    counted = make_post(2, favourites=["may", "july"])
    assert votes(app, jar) == {"may": 2, "july": 1}
    assert call(app, "DELETE", f"/api/wall/posts/{counted}", cookies=jar)[0] == 200
    assert votes(app, jar) == {"may": 1}
    assert store.get_post(counted)["favourites"] == []

    busy = make_post(3, status="processing", favourites=["july"])
    assert call(app, "DELETE", f"/api/wall/posts/{busy}", cookies=jar)[0] == 200
    store.update_post(busy, status="done")  # the processor finishes after the delete
    make_post(4, status="deleted", favourites=["july"])
    assert votes(app, jar) == {"may": 1}


def test_votes_count_past_one_wall_page(app):
    jar = login(app)
    for n in range(60):
        make_post(n, favourites=["may"])
    assert votes(app, jar) == {"may": 60}

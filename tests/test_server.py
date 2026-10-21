"""Tests for server.py -- chiefly what the proxy will fetch, and its disk cache.

The allow-list is the only thing standing between /api/proxy and an open relay:
the endpoint takes an arbitrary URL from the query string and fetches it with the
server's own network access, then keeps the body on disk.  Everything here runs
offline; the cases that would otherwise reach the network are all ones that must
be *rejected* before any fetch is attempted, and the redirect tests talk to a
server of their own on loopback.

    python tests/test_server.py          (or: python -m unittest discover tests)
"""

import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, HERE)

import server  # noqa: E402

TILE = server.TERRAIN_TILES + "12/1205/1539.png"
MODEL = server.GLTF_BASE + "/Fox/glTF-Binary/Fox.glb"
PATTERN = server.TT_PATTERNS + "knitted-netting.png"


class UrlAllowList(unittest.TestCase):
    def test_accepts_what_the_app_fetches(self):
        for url in (TILE, MODEL, PATTERN):
            self.assertTrue(server.url_allowed(url), url)

    def test_every_url_the_app_can_ask_for_is_allowed(self):
        # The model list and the pattern list are the only ways a URL reaches
        # the proxy, besides the terrain tiles -- so all of them must pass, or
        # the app breaks with no error but a 403 in the network panel.
        models = json.loads(server.build_model_index()[0])["models"]
        for m in models:
            self.assertTrue(server.url_allowed(m["url"]), m["url"])
        for name in server.TT_FEATURED:
            self.assertTrue(server.url_allowed(server.TT_PATTERNS + name), name)

    def test_the_terrain_prefix_is_the_one_the_page_uses(self):
        with open(os.path.join(HERE, "js", "depth", "terrain.js"), encoding="utf-8") as fh:
            js = re.search(r'const TILE_URL = "([^"]+)"', fh.read()).group(1)
        self.assertEqual(js + "/", server.TERRAIN_TILES)

    def test_rejects_anything_else_on_the_same_hosts(self):
        # A host admits far more than the app uses: every public bucket on
        # s3.amazonaws.com, every file on GitHub.
        for url in (
            "https://s3.amazonaws.com/someone-elses-bucket/x.html",
            "https://s3.amazonaws.com/elevation-tiles-prod/geotiff/1/2/3.tif",
            "https://raw.githubusercontent.com/attacker/repo/main/x.html",
            "https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/dev/Models/Fox.glb",
            "https://www.transparenttextures.com/",
            "https://www.transparenttextures.com/patterns.html",
        ):
            self.assertFalse(server.url_allowed(url), url)

    def test_rejects_other_hosts_and_lookalikes(self):
        for url in (
            "https://elevation-tiles-prod.s3.amazonaws.com/terrarium/1/2/3.png",
            "https://s3.amazonaws.com.evil.net/elevation-tiles-prod/terrarium/1/2/3.png",
            "https://S3.amazonaws.com/elevation-tiles-prod/terrarium/1/2/3.png",
            "https://s3.amazonaws.com:443/elevation-tiles-prod/terrarium/1/2/3.png",
            "https://x@s3.amazonaws.com/elevation-tiles-prod/terrarium/1/2/3.png",
            "http://s3.amazonaws.com/elevation-tiles-prod/terrarium/1/2/3.png",
            "http://127.0.0.1:8000/api/models",
            "http://169.254.169.254/latest/meta-data/",
            "",
        ):
            self.assertFalse(server.url_allowed(url), url)

    def test_rejects_every_way_of_spelling_one_file_twice(self):
        # Each of these is (or could be served as) an allowed file under a new
        # URL -- a new cache entry every time, which is how a stranger fills
        # the disk with one 30 MB file.
        for url in (
            TILE + "?n=1",
            TILE + "?",
            TILE + "#1",
            server.TERRAIN_TILES + "12/1205/%31539.png",
            server.TERRAIN_TILES + "12//1205/1539.png",
            server.TERRAIN_TILES + "12/./1205/1539.png",
            server.TT_PATTERNS + "x.png;v=1",
        ):
            self.assertFalse(server.url_allowed(url), url)

    def test_rejects_ways_out_of_the_prefix(self):
        for url in (
            server.GLTF_BASE + "/../../../attacker/repo/main/x.html",
            server.GLTF_BASE + "/%2e%2e/x.glb",
            server.GLTF_BASE + "/Fox%2f..%2fx.glb",
            server.GLTF_BASE + "/Fox\\..\\x.glb",
            server.GLTF_BASE + "/.hidden",
            server.GLTF_BASE + "/",
            server.GLTF_BASE + "Evil/x.glb",
        ):
            self.assertFalse(server.url_allowed(url), url)


class ProxyType(unittest.TestCase):
    def test_what_the_sources_send_passes(self):
        self.assertEqual(server.proxy_type("image/png"), "image/png")
        self.assertEqual(server.proxy_type("Image/PNG; charset=binary"), "image/png")
        self.assertEqual(server.proxy_type("application/octet-stream"), "application/octet-stream")

    def test_anything_a_browser_would_run_becomes_octet_stream(self):
        for ctype in ("text/html", "text/html; charset=utf-8", "image/svg+xml",
                      "application/xhtml+xml", "text/javascript", "application/pdf", "", None):
            self.assertEqual(server.proxy_type(ctype), "application/octet-stream", ctype)


class FakeResponse:
    """Just enough of an http.client.HTTPResponse for fetch_remote()."""

    def __init__(self, body, ctype="image/png", declared=None):
        self._body = body
        self.headers = {
            "Content-Type": ctype,
            "Content-Length": str(len(body) if declared is None else declared),
        }

    def read(self, n=-1):
        return self._body if n < 0 else self._body[:n]

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class DiskCache(unittest.TestCase):
    """
    The cache had no expiry at all, which made /api/patterns -- documented as a
    live scrape -- a one-shot that then persisted for the life of .cache/.
    """

    URL = "http://x/thing"

    def setUp(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        self._swap("CACHE_DIR", tmp)
        self._swap("_index", None)
        self.calls = []

    def _swap(self, name, value):
        old = getattr(server, name)
        self.addCleanup(setattr, server, name, old)
        setattr(server, name, value)

    def stub(self, body=b"hello", exc=None):
        """
        Replace the network with a counter, so "did it go back out?" is directly
        observable.  Installing a stub resets the counter, so each assertion is
        about the calls since the most recent stub() and nothing earlier.
        """
        self.calls = []

        def fake(url, allow=None):
            self.calls.append(url)
            if exc:
                raise exc
            return body, "text/plain"

        self._swap("fetch_remote", fake)

    def _backdate(self, url, seconds):
        path = server.cache_path(url)
        t = time.time() - seconds
        os.utime(path, (t, t))  # cheaper and more exact than sleeping

    def test_an_asset_is_fetched_once_and_then_served_from_disk(self):
        self.stub(b"one")
        self.assertEqual(server.fetch(self.URL)[0], b"one")

        self.stub(b"two")  # upstream changed; with no max_age we must not notice
        self.assertEqual(server.fetch(self.URL)[0], b"one")
        self.assertEqual(self.calls, [], "went back to the network for a cached asset")

    def test_an_asset_never_expires_however_old_it_gets(self):
        self.stub(b"one")
        server.fetch(self.URL)
        self._backdate(self.URL, 365 * 24 * 3600)

        self.stub(b"two")
        self.assertEqual(server.fetch(self.URL)[0], b"one")
        self.assertEqual(self.calls, [])

    def test_an_index_is_refreshed_once_stale_but_not_before(self):
        self.stub(b"old")
        server.fetch(self.URL, max_age=3600)

        self.stub(b"new")
        self.assertEqual(server.fetch(self.URL, max_age=3600)[0], b"old")
        self.assertEqual(self.calls, [], "refetched a copy that was still fresh")

        self._backdate(self.URL, 7200)
        self.assertEqual(server.fetch(self.URL, max_age=3600)[0], b"new")
        self.assertEqual(len(self.calls), 1)

    def test_a_failed_refresh_falls_back_to_the_stale_copy(self):
        # Better a week-old tile index than none: once the app has run online,
        # it keeps working offline.
        self.stub(b"cached")
        server.fetch(self.URL, max_age=1)
        self._backdate(self.URL, 7200)

        self.stub(exc=urllib.error.URLError("down"))
        self.assertEqual(server.fetch(self.URL, max_age=1)[0], b"cached")
        self.assertEqual(len(self.calls), 1, "should have at least tried")

    def test_a_first_fetch_that_fails_still_raises(self):
        # No stale copy to fall back to, so the caller has to hear about it --
        # this is what turns into the proxy's 502.
        self.stub(exc=urllib.error.URLError("down"))
        with self.assertRaises(urllib.error.URLError):
            server.fetch("http://x/never-seen")

    def test_a_failed_first_fetch_leaves_nothing_behind(self):
        self.stub(exc=urllib.error.URLError("down"))
        with self.assertRaises(urllib.error.URLError):
            server.fetch(self.URL)
        self.assertFalse(os.path.exists(server.cache_path(self.URL)))

    def test_an_entry_missing_its_type_is_fetched_again(self):
        self.stub(b"one")
        server.fetch(self.URL)
        os.remove(server.cache_path(self.URL) + ".type")  # half-evicted
        self.stub(b"two")
        self.assertEqual(server.fetch(self.URL)[0], b"two")

    def _vanish_on_read(self):
        """Make the next cache read find its entry gone, as an eviction that
        lands between the existence check and the read would."""
        def gone(path):
            raise FileNotFoundError(path)
        self._swap("_read_cache", gone)

    def test_a_hit_evicted_before_it_is_read_is_fetched_again(self):
        self.stub(b"one")
        server.fetch(self.URL)
        self._vanish_on_read()
        self.stub(b"two")
        self.assertEqual(server.fetch(self.URL)[0], b"two")

    def test_a_stale_copy_evicted_before_the_fallback_raises_the_network_error(self):
        self.stub(b"cached")
        server.fetch(self.URL, max_age=1)
        self._backdate(self.URL, 7200)
        self._vanish_on_read()
        self.stub(exc=urllib.error.URLError("down"))
        with self.assertRaises(urllib.error.URLError):
            server.fetch(self.URL, max_age=1)


class CacheCap(unittest.TestCase):
    """
    The cache stays under CACHE_MAX_BYTES of disk and CACHE_MAX_ENTRIES
    entries, and the least recently *used* entries go first.  Each 300-byte
    body here takes two 4 KiB blocks (body and `.type`), and the byte cap
    holds three and a half of those.
    """

    ENTRY = 2 * 4096

    def setUp(self):
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        for name, value in (("CACHE_DIR", tmp), ("_index", None),
                            ("CACHE_MAX_BYTES", 7 * 4096), ("CACHE_MAX_ENTRIES", 1000)):
            old = getattr(server, name)
            self.addCleanup(setattr, server, name, old)
            setattr(server, name, value)
        old = server.fetch_remote
        self.addCleanup(setattr, server, "fetch_remote", old)
        server.fetch_remote = lambda url, allow=None: (b"x" * 300, "image/png")
        self.clock = 1_000_000_000.0

    def put(self, name):
        """Fetch a 300-byte body, its last use a second after the previous one's."""
        server.fetch("http://x/" + name)
        self.use(name)

    def use(self, name):
        self.clock += 1
        server._index[server.cache_path("http://x/" + name)][0] = self.clock

    def present(self):
        return {n for n in "abcdefgh" if os.path.exists(server.cache_path("http://x/" + n))}

    def test_the_cache_stays_under_its_cap(self):
        for n in "abcdefgh":
            self.put(n)
            on_disk = sum(server._footprint(os.path.getsize(os.path.join(server.CACHE_DIR, f)))
                          for f in os.listdir(server.CACHE_DIR) if "." not in f)
            self.assertLessEqual(on_disk, server.CACHE_MAX_BYTES)

    def test_a_footprint_is_whole_blocks_plus_one_for_the_type(self):
        self.assertEqual(server._footprint(0), 4096)
        self.assertEqual(server._footprint(300), 2 * 4096)
        self.assertEqual(server._footprint(4096), 2 * 4096)
        self.assertEqual(server._footprint(4097), 3 * 4096)

    def test_the_entry_count_is_capped_too(self):
        server.CACHE_MAX_BYTES = 10 ** 9
        server.CACHE_MAX_ENTRIES = 3
        for n in "abcdefgh":
            self.put(n)
            self.assertLessEqual(len(self.present()), 3)
        self.assertIn("h", self.present())

    def test_the_least_recently_used_go_first(self):
        for n in "abc":
            self.put(n)             # three entries: under the cap
        self.use("a")               # a is now the most recently used
        self.put("d")               # four: over, so back to three
        self.assertEqual(self.present(), {"a", "c", "d"})

    def test_a_hit_counts_as_a_use(self):
        for n in "abc":
            self.put(n)
        server.fetch("http://x/a")  # served from disk, which must refresh a's recency
        self.put("d")
        self.assertIn("a", self.present())
        self.assertNotIn("b", self.present())

    def test_touch_moves_the_last_use_and_not_the_age(self):
        # The access time is what carries recency across a restart, and file
        # systems do not reliably keep it themselves -- drvfs, where the
        # deployed cache lives, included.
        self.put("a")
        path = server.cache_path("http://x/a")
        os.utime(path, (1000, 2000))
        with open(path, "rb") as fh:
            server._touch(fh)
        self.assertGreater(os.stat(path).st_atime, time.time() - 60)
        self.assertEqual(os.stat(path).st_mtime, 2000)

    def test_a_hit_records_a_use_on_disk(self):
        self.put("a")
        touched = []
        old = server._touch
        self.addCleanup(setattr, server, "_touch", old)
        server._touch = lambda fh: touched.append(fh.name)
        server.fetch("http://x/a")
        self.assertEqual(touched, [server.cache_path("http://x/a")])

    def test_recency_survives_a_restart(self):
        for n in "abc":
            self.put(n)
        server.fetch("http://x/a")  # a hit: a is the most recently used, on disk too
        server._index = None        # a fresh process: the index is rebuilt from disk
        self.put("d")
        self.assertIn("a", self.present())

    def test_an_entry_that_cannot_be_deleted_stays_counted(self):
        # On Windows a file open elsewhere cannot be deleted.  That must cost
        # neither the request that triggered the eviction nor the accounting.
        for n in "abc":
            self.put(n)
        stuck = server.cache_path("http://x/a")
        real_remove = os.remove

        def remove(p):
            if p == stuck:
                raise PermissionError(13, "in use", p)
            real_remove(p)

        os.remove = remove
        self.addCleanup(setattr, os, "remove", real_remove)
        self.put("d")               # tries a first, cannot, so takes b instead
        self.assertIn(stuck, server._index)
        self.assertEqual(server._index_bytes, sum(e[1] for e in server._index.values()))
        self.assertEqual(self.present(), {"a", "c", "d"})

    def test_a_hit_keeps_the_age_an_index_expires_by(self):
        # Recency lives in the access time because the modification time is
        # what max_age reads: a hit that bumped it would keep an index fresh
        # for as long as anyone kept asking for it.
        server.fetch("http://x/i", max_age=3600)
        path = server.cache_path("http://x/i")
        written = time.time() - 1800
        os.utime(path, (written, written))
        server.fetch("http://x/i", max_age=3600)  # a hit: 30 minutes old, still fresh
        self.assertAlmostEqual(os.stat(path).st_mtime, written, delta=1)
        self.assertGreater(os.stat(path).st_atime, written + 1000)

    def test_the_entry_just_written_is_never_the_one_evicted(self):
        server.CACHE_MAX_BYTES = 100  # smaller than one body
        self.put("a")
        self.assertIn("a", self.present())

    def test_an_existing_cache_over_the_cap_is_trimmed_on_the_next_write(self):
        for i, n in enumerate("abcdef"):
            path = server.cache_path("http://x/" + n)
            with open(path, "wb") as fh:
                fh.write(b"y" * 300)
            with open(path + ".type", "w", encoding="utf-8") as fh:
                fh.write("image/png")
            os.utime(path, (1000 + i, 1000 + i))
        self.put("g")
        self.assertEqual(self.present(), {"e", "f", "g"})
        self.assertFalse(os.path.exists(server.cache_path("http://x/a") + ".type"))

    def test_the_scan_sweeps_up_what_no_entry_accounts_for(self):
        # Never counted, so never evicted: an orphaned `.type`, and the
        # `.tmp<pid>` a crash mid-write leaves.  A fresh `.tmp` may be a write
        # under way in another process, and stays.
        orphan = os.path.join(server.CACHE_DIR, "0" * 40 + ".type")
        old_tmp = os.path.join(server.CACHE_DIR, "1" * 40 + ".tmp123")
        new_tmp = os.path.join(server.CACHE_DIR, "2" * 40 + ".tmp456")
        for p in (orphan, old_tmp, new_tmp):
            with open(p, "wb") as fh:
                fh.write(b"z")
        os.utime(old_tmp, (1000, 1000))
        self.put("a")  # the first write builds the index, scanning the directory
        self.assertFalse(os.path.exists(orphan))
        self.assertFalse(os.path.exists(old_tmp))
        self.assertTrue(os.path.exists(new_tmp))

    def test_a_bookkeeping_failure_does_not_fail_the_fetch(self):
        # The body is already fetched and written by then; the client gets it.
        def broken(path, size):
            raise OSError(5, "I/O error")
        old = server._cached
        self.addCleanup(setattr, server, "_cached", old)
        server._cached = broken
        self.assertEqual(server.fetch("http://x/z")[0], b"x" * 300)

    def test_an_entry_fetched_anew_during_its_eviction_is_kept(self):
        # Taken as a victim, then fetched again before its files went: it is
        # live again and must not be deleted under the new request.
        for n in "abc":
            self.put(n)
        a = server.cache_path("http://x/a")
        real_take = server._take_victims

        def take_then_refetch(spare):
            # Called with _cache_lock held; this is what a concurrent _cached()
            # for a does once the lock is free, before a's files are deleted.
            victims = real_take(spare)
            if any(v == a for v, _ in victims):
                server._index[a] = [time.time(), server._footprint(300)]
                server._index_bytes += server._footprint(300)
            return victims

        server._take_victims = take_then_refetch
        self.addCleanup(setattr, server, "_take_victims", real_take)
        self.put("d")
        self.assertIn("a", self.present())
        self.assertTrue(os.path.exists(a + ".type"))


class BodySizeCap(unittest.TestCase):
    """`resp.read()` with no limit pulls an arbitrarily large body into memory."""

    def install(self, resp):
        old = server._urlopen
        server._urlopen = lambda req, timeout, allow: resp
        self.addCleanup(setattr, server, "_urlopen", old)

    def test_a_body_at_the_cap_is_accepted(self):
        self.install(FakeResponse(b"x" * server.MAX_BYTES))
        body, _ = server.fetch_remote("http://x/big")
        self.assertEqual(len(body), server.MAX_BYTES)

    def test_a_body_over_the_cap_is_refused(self):
        self.install(FakeResponse(b"x" * (server.MAX_BYTES + 1)))
        with self.assertRaises(ValueError):
            server.fetch_remote("http://x/huge")

    def test_a_lying_content_length_does_not_get_past_the_cap(self):
        # Declared small, actually enormous -- the cap must key off bytes read,
        # not off a header the upstream controls.
        self.install(FakeResponse(b"x" * (server.MAX_BYTES + 1), declared=10))
        with self.assertRaises(ValueError):
            server.fetch_remote("http://x/liar")

    def test_an_oversized_declaration_is_refused_before_reading(self):
        self.install(FakeResponse(b"x", declared=server.MAX_BYTES + 1))
        with self.assertRaises(ValueError):
            server.fetch_remote("http://x/declared-huge")


class Redirects(unittest.TestCase):
    """A URL on the allow-list must not be able to hand the fetch on to one
    that is not: a redirect is followed only to a URL the same rule admits."""

    @classmethod
    def setUpClass(cls):
        class Hops(BaseHTTPRequestHandler):
            def do_GET(self):
                targets = {"/hop": "/elsewhere", "/ok-hop": "/ok-target"}
                if self.path in targets:
                    self.send_response(302)
                    self.send_header("Location", targets[self.path])
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                body = b"reached " + self.path.encode()
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Hops)
        cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
        threading.Thread(target=cls.httpd.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def test_a_redirect_off_the_allow_list_is_refused(self):
        allow = lambda u: not u.endswith("/elsewhere")  # noqa: E731
        with self.assertRaises(urllib.error.HTTPError) as cm:
            server.fetch_remote(self.base + "/hop", allow)
        self.assertEqual(cm.exception.code, 403)
        cm.exception.close()

    def test_a_redirect_the_rule_admits_is_followed(self):
        allow = lambda u: u.startswith(self.base + "/ok")  # noqa: E731
        body, _ = server.fetch_remote(self.base + "/ok-hop", allow)
        self.assertEqual(body, b"reached /ok-target")


class ProxyEndpoint(unittest.TestCase):
    """Drive the real handler over a loopback socket on an ephemeral port."""

    @classmethod
    def setUpClass(cls):
        cls.httpd = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        cls.base = "http://127.0.0.1:%d" % cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def get(self, path, headers=None):
        try:
            with urllib.request.urlopen(self.base + path, timeout=10) as r:
                if headers is not None:
                    headers.update({k.lower(): v for k, v in r.headers.items()})
                return r.status, r.read()
        except urllib.error.HTTPError as exc:
            with exc:  # else the unclosed handle shows up as a ResourceWarning
                if headers is not None:
                    headers.update({k.lower(): v for k, v in exc.headers.items()})
                return exc.code, exc.read()

    def proxy(self, url, headers=None):
        return self.get("/api/proxy?url=" + urllib.parse.quote(url, safe=""), headers)

    def test_missing_url_is_rejected(self):
        code, _ = self.get("/api/proxy")
        self.assertEqual(code, 400)

    def test_disallowed_host_is_refused(self):
        code, body = self.proxy("https://example.com/evil.png")
        self.assertEqual(code, 403)
        self.assertIn("not allowed", json.loads(body)["error"])

    def test_off_prefix_and_query_strings_are_refused_before_any_fetch(self):
        old = server.fetch_remote
        self.addCleanup(setattr, server, "fetch_remote", old)
        server.fetch_remote = lambda *a, **k: self.fail("fetched a URL it should have refused")
        for url in ("https://s3.amazonaws.com/someone-elses-bucket/x.html",
                    "https://raw.githubusercontent.com/attacker/repo/main/x.html",
                    TILE + "?n=1"):
            code, _ = self.proxy(url)
            self.assertEqual(code, 403, url)

    def test_a_proxied_body_cannot_run_as_a_page(self):
        # Were an allowed upstream ever to send HTML, it must not be served as
        # HTML: in this site's origin its script would run.
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        for name, value in (("CACHE_DIR", tmp), ("_index", None),
                            ("fetch_remote", lambda url, allow=None: (b"<script>", "text/html"))):
            old = getattr(server, name)
            self.addCleanup(setattr, server, name, old)
            setattr(server, name, value)
        headers = {}
        code, body = self.proxy(PATTERN, headers)
        self.assertEqual((code, body), (200, b"<script>"))
        self.assertEqual(headers["content-type"], "application/octet-stream")
        self.assertEqual(headers["x-content-type-options"], "nosniff")
        self.assertIn("sandbox", headers["content-security-policy"])
        self.assertIn("max-age=86400", headers["cache-control"])

    def test_a_proxy_error_is_not_cacheable(self):
        # A refusal or an upstream failure cached for a day would keep a tile
        # broken long after its cause had passed.
        headers = {}
        code, _ = self.proxy("https://example.com/x.png", headers)
        self.assertEqual(code, 403)
        self.assertEqual(headers["cache-control"], "no-cache")


    def test_localhost_is_refused(self):
        # An open relay onto loopback would expose anything else bound locally.
        code, _ = self.proxy("http://127.0.0.1:22/")
        self.assertEqual(code, 403)

    def test_non_http_schemes_are_refused(self):
        # file:// would turn the proxy into an arbitrary file read.  The URL
        # rule refuses them like anything else not under an allowed prefix.
        for url in ("file:///etc/passwd", "ftp://ftp.example.com/x", "gopher://x/"):
            code, _ = self.proxy(url)
            self.assertEqual(code, 403, url)

    def test_a_request_after_a_proxied_one_does_not_inherit_its_headers(self):
        # One handler serves a whole keep-alive connection: a HEAD for a static
        # file after a proxied GET must be no-cache like any other.
        import http.client
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        for name, value in (("CACHE_DIR", tmp), ("_index", None),
                            ("fetch_remote", lambda url, allow=None: (b"png", "image/png"))):
            old = getattr(server, name)
            self.addCleanup(setattr, server, name, old)
            setattr(server, name, value)
        conn = http.client.HTTPConnection("127.0.0.1", self.httpd.server_address[1], timeout=10)
        self.addCleanup(conn.close)
        conn.request("GET", "/api/proxy?url=" + urllib.parse.quote(PATTERN, safe=""))
        r = conn.getresponse()
        r.read()
        self.assertIn("max-age=86400", r.getheader("Cache-Control"))
        conn.request("HEAD", "/js/main.js")
        r = conn.getresponse()
        r.read()
        self.assertEqual(r.getheader("Cache-Control"), "no-cache")
        self.assertIsNone(r.getheader("Content-Security-Policy"))

    def test_credentials_in_the_url_cannot_smuggle_a_host(self):
        # http://allowed@evil.com/ has hostname evil.com, not the allowed part.
        code, _ = self.proxy("https://raw.githubusercontent.com@example.com/x.png")
        self.assertEqual(code, 403)

    def test_static_files_are_still_served(self):
        code, body = self.get("/index.html")
        self.assertEqual(code, 200)
        self.assertIn(b"Animated stereogram", body)

    def test_the_app_itself_is_served(self):
        for path in ("/", "/index.html", "/css/styles.css",
                     "/js/main.js", "/js/depth/procedural.js"):
            code, _ = self.get(path)
            self.assertEqual(code, 200, path)

    def test_the_rest_of_the_project_directory_is_not(self):
        # The server's own source, the docs, the test suite and the caches all
        # live beside index.html.  Serving the directory wholesale hands them
        # out, which only looks harmless while the bind is loopback -- and
        # deploy/nginx.conf exists precisely to stop it being loopback.
        for path in ("/server.py", "/asgi.py", "/design.md", "/known-issues.md",
                     "/package.json", "/tests/test_server.py",
                     "/tests/depth.test.mjs", "/.gitignore"):
            code, _ = self.get(path)
            self.assertEqual(code, 404, path)

    def test_traversal_out_of_the_allowed_directories_is_refused(self):
        for path in ("/js/../server.py", "/css/../../../../etc/passwd",
                     "/js/%2e%2e/server.py", "/%2e%2e%2fserver.py"):
            code, _ = self.get(path)
            self.assertNotEqual(code, 200, path)

    def test_a_path_is_decoded_exactly_once(self):
        # If anything decoded twice, "%252e%252e" would survive the first pass
        # as "%2e%2e" and arrive at the filesystem as "..".
        code, _ = self.get("/%252e%252e%252fserver.py")
        self.assertNotEqual(code, 200)


class PatternIndex(unittest.TestCase):
    def test_every_scraped_name_is_one_the_proxy_will_fetch(self):
        # The gallery page is scraped; a name the proxy then refused would show
        # up in the app only as a 403 in the network panel.
        html = ('<a href="/patterns/good-one.png"> <a href="patterns/.hidden.png">'
                '<a href="patterns/x%20y.png"> <a href="patterns/a_b.c.png">').encode()
        tmp = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, tmp, ignore_errors=True)
        for name, value in (("CACHE_DIR", tmp), ("_index", None),
                            ("fetch_remote", lambda url, allow=None: (html, "text/html"))):
            old = getattr(server, name)
            self.addCleanup(setattr, server, name, old)
            setattr(server, name, value)
        names = json.loads(server.build_pattern_index()[0])["all"]
        self.assertIn("good-one.png", names)
        self.assertIn("a_b.c.png", names)
        for n in names:
            self.assertTrue(server.url_allowed(server.TT_PATTERNS + n), n)


class Openers(unittest.TestCase):
    def test_one_opener_per_redirect_rule(self):
        # Building one re-reads the proxy settings; there are only two rules.
        self.assertIs(server._opener(server.url_allowed), server._opener(server.url_allowed))
        self.assertIsNot(server._opener(server.url_allowed), server._opener(server._on_tt_site))

class StaticAllowList(unittest.TestCase):
    """path_allowed() on its own, including inputs a client cannot easily send."""

    def test_the_app_is_allowed(self):
        for path in ("/", "", "/index.html", "/css/styles.css", "/js/main.js",
                     "/js/depth/gltf.js", "/js/./main.js"):
            self.assertTrue(server.path_allowed(path), path)

    def test_everything_else_is_not(self):
        for path in ("/server.py", "/asgi.py", "/README.md", "/tests/bench.mjs",
                     "/.cache/abc", "/.venv/pyvenv.cfg", "/.git/config",
                     "/deploy/nginx.conf", "/node_modules/x/package.json"):
            self.assertFalse(server.path_allowed(path), path)

    def test_dotdot_is_refused_wherever_it_appears(self):
        for path in ("/..", "/../server.py", "/js/../server.py",
                     "/css/../../etc/passwd", "/js/a/../../server.py"):
            self.assertFalse(server.path_allowed(path), path)

    def test_a_directory_name_is_not_a_prefix_match(self):
        # "jsx/" and "cssish/" must not ride in on "js" and "css".
        for path in ("/jsx/a.js", "/css2/a.css", "/js.bak/a.js"):
            self.assertFalse(server.path_allowed(path), path)


if __name__ == "__main__":
    unittest.main(verbosity=2)

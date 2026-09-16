"""Tests for server.py -- chiefly the proxy's host allow-list.

The allow-list is the only thing standing between /api/proxy and an open relay:
the endpoint takes an arbitrary URL from the query string and fetches it with the
server's own network access.  Everything here runs offline; the cases that would
otherwise reach the network are all ones that must be *rejected* before any fetch
is attempted.

    python tests/test_server.py          (or: python -m unittest discover tests)
"""

import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import server  # noqa: E402


class HostAllowList(unittest.TestCase):
    def test_accepts_the_hosts_we_actually_use(self):
        for host in (
            "s3.amazonaws.com",
            "elevation-tiles-prod.s3.amazonaws.com",
            "raw.githubusercontent.com",
            "www.transparenttextures.com",
            "transparenttextures.com",
        ):
            self.assertTrue(server.host_allowed(host), host)

    def test_matching_is_case_insensitive_and_ignores_the_port(self):
        self.assertTrue(server.host_allowed("S3.AmazonAWS.Com"))
        self.assertTrue(server.host_allowed("s3.amazonaws.com:8080"))

    def test_rejects_hosts_the_app_never_reads_pixels_from(self):
        # The allow-list used to carry a bare "amazonaws.com", which admits every
        # AWS service endpoint and not just the S3 bucket we read tiles from --
        # far wider than anything here needs.  jsDelivr and unpkg were listed too
        # but are never proxied: three.js is loaded from the importmap by the
        # browser directly, which works precisely because jsDelivr sends CORS.
        for host in (
            "ec2.amazonaws.com",
            "sqs.us-east-1.amazonaws.com",
            "amazonaws.com",
            "cdn.jsdelivr.net",
            "unpkg.com",
            "upload.wikimedia.org",
        ):
            self.assertFalse(server.host_allowed(host), host)

    def test_rejects_lookalikes(self):
        # Each of these contains an allowed host as a substring, which is exactly
        # the mistake a naive `in` check would make.
        for host in (
            "evilamazonaws.com",            # missing the dot separator
            "amazonaws.com.attacker.net",   # allowed name as a left-hand label
            "transparenttextures.com.evil", # ditto, with a trailing label
            "notraw.githubusercontent.com.bad",
            "raw.githubusercontent.com.evil.net",
            "localhost",
            "127.0.0.1",
            "169.254.169.254",              # cloud metadata endpoint
            "",
        ):
            self.assertFalse(server.host_allowed(host), host)

    def test_rejects_none(self):
        self.assertFalse(server.host_allowed(None))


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

        def fake(url):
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


class BodySizeCap(unittest.TestCase):
    """`resp.read()` with no limit pulls an arbitrarily large body into memory."""

    def install(self, resp):
        self._old = urllib.request.urlopen
        urllib.request.urlopen = lambda req, timeout=None: resp
        self.addCleanup(lambda: setattr(urllib.request, "urlopen", self._old))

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

    def get(self, path):
        try:
            with urllib.request.urlopen(self.base + path, timeout=10) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as exc:
            with exc:  # else the unclosed handle shows up as a ResourceWarning
                return exc.code, exc.read()

    def proxy(self, url):
        return self.get("/api/proxy?url=" + urllib.parse.quote(url, safe=""))

    def test_missing_url_is_rejected(self):
        code, _ = self.get("/api/proxy")
        self.assertEqual(code, 400)

    def test_disallowed_host_is_refused(self):
        code, body = self.proxy("https://example.com/evil.png")
        self.assertEqual(code, 403)
        self.assertIn("not allowed", json.loads(body)["error"])

    def test_localhost_is_refused(self):
        # An open relay onto loopback would expose anything else bound locally.
        code, _ = self.proxy("http://127.0.0.1:22/")
        self.assertEqual(code, 403)

    def test_non_http_schemes_are_refused(self):
        # file:// would turn the proxy into an arbitrary file read.
        for url in ("file:///etc/passwd", "ftp://ftp.example.com/x", "gopher://x/"):
            code, _ = self.proxy(url)
            self.assertEqual(code, 400, url)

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

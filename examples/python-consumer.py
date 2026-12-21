"""Run the local CLI without a shell, validating its exit and terminal event."""
import argparse
from collections import namedtuple
from contextlib import ExitStack
from datetime import datetime
from decimal import Decimal
from hashlib import sha256
from ipaddress import IPv4Address, IPv6Address
from itertools import permutations
import json
import math
import os
from pathlib import Path
import re
import select
import signal
import sqlite3
import stat
import subprocess
import sys
from threading import Timer
import time
from urllib.parse import parse_qsl, urlsplit


CLEANUP_SECONDS = 5
Attempt = namedtuple("Attempt", "request_id count backend outcome error", defaults=[None])


def parse_deadline(value, kind="cooldown"):
    # Compare UTC instants at the journal's millisecond precision. An expired
    # deadline still has to be present, including for Retry-After: 0.
    if not isinstance(value, str) or not UTC_TIME.fullmatch(value):
        raise RuntimeError(f"Invalid {kind} deadline")
    try:
        instant = datetime.fromisoformat(value[:-1])
    except ValueError:
        raise RuntimeError(f"Invalid {kind} deadline") from None
    instant = instant.replace(microsecond=instant.microsecond // 1000 * 1000)
    if instant <= datetime(1970, 1, 1):
        raise RuntimeError(f"Invalid {kind} deadline")
    return instant


MAX_SAFE_INTEGER = 2**53 - 1


def decode_json(text, *, configuration=False):
    def unique(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError("Duplicate JSON member")
        return fields

    def number(token):
        value = float(token)
        if not math.isfinite(value):
            raise ValueError("Non-finite JSON number")
        if configuration and value.is_integer() and abs(value) > MAX_SAFE_INTEGER:
            raise ValueError("JSON integer would lose precision")
        # Compare decimal values without expanding exponents. A rounded
        # payload must not pass just because its hash matches the rounding.
        if value == 0:
            exact = not re.search(r"[1-9]", token.lower().partition("e")[0])
        else:
            exact = Decimal(token) == Decimal(repr(value))
        if not exact:
            raise ValueError("JSON number would lose precision")
        return value

    def integer(token):
        # Keep counters as integers. Historical events can also contain
        # exactly round-tripping integers outside the configuration range.
        if len(token) > 22:
            return number(token)
        value = int(token)
        if abs(value) <= MAX_SAFE_INTEGER:
            return value
        checked = number(token)
        return value if abs(value) < 10**21 else checked

    return json.loads(text, object_pairs_hook=unique, parse_constant=number, parse_float=number, parse_int=integer)


def read_input(path):
    """Read configuration with the CLI's regular-file limit."""
    limit = 1024 * 1024
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit:
            raise ValueError()
        with os.fdopen(fd, "rb", closefd=False) as stream:
            raw = stream.read(limit + 1)
    finally:
        os.close(fd)
    if len(raw) > limit:
        raise ValueError()
    return decode_json(raw.decode("utf-8-sig"), configuration=True)


def batch_sources(path):
    batch = read_input(path)
    jobs = batch["jobs"]
    if not isinstance(jobs, list) or not 1 <= len(jobs) <= 16:
        raise ValueError()
    sources = {job["source"]["source_id"]: job["source"] for job in jobs}
    if len(sources) != len(jobs) or not all(isinstance(key, str) and key for key in sources):
        raise ValueError()
    limits = batch.get("limits", {})
    if not isinstance(limits, dict):
        raise ValueError()
    cap = limits.get("max_total_attempts", 300)
    if type(cap) not in (int, float) or not 1 <= cap <= 48000 or cap != int(cap):
        raise ValueError()
    return sources, int(cap)


class Once(argparse.Action):
    def __call__(self, parser, namespace, values, option_string=None):
        if getattr(namespace, self.dest) is not None:
            parser.error(f"Repeated option {option_string}")
        setattr(namespace, self.dest, values)


def digest(*parts):
    # Key tuples contain strings and safe integer positions. JSON.stringify
    # emits UTF-8 for scalar values and escapes isolated UTF-16 surrogates.
    text = json.dumps(parts, ensure_ascii=False, separators=(",", ":"))
    return sha256(text.encode("utf-8", "backslashreplace")).hexdigest()


def is_digest(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


# Keep the example usable with --cli outside the package. These are the
# v4 envelopes, not constraints on application-defined payload fields.
EVENT_FIELDS = frozenset("schema_version run_id seq timestamp type data".split())
START_FIELDS = frozenset(("config_hash source_id source_version adapter_version hash_algorithm "
                          "normalization_version versions lifecycle_state status").split())
ATTEMPT_FIELDS = frozenset(("request_id", "attempt_count", "backend"))
RESULT_FIELDS = ATTEMPT_FIELDS.union(("duration_ms", "browser_version", "outcome", "error", "not_before"))
ERROR_FIELDS = frozenset("code stage retryable attempt_count backend message retry_after_ms".split())
ERROR_CODES = frozenset(("CONFIG_INVALID CAPABILITY_UNAVAILABLE POLICY_DENIED AUTH_REQUIRED RATE_LIMITED BLOCKED "
                          "HUMAN_REQUIRED NETWORK_ERROR TLS_ERROR TIMEOUT REDIRECT_LIMIT CONTENT_TOO_LARGE CONTENT_INVALID "
                          "PARSE_ERROR BROWSER_CRASH BUDGET_EXCEEDED STORAGE_ERROR RESUME_INCOMPATIBLE PAUSED CANCELLED "
                          "HTTP_ERROR INTERNAL_ERROR").split())
BACKENDS = ("impit", "chromium", "camoufox")
FIXED_BACKEND = dict(http="impit", browser="chromium", stealth="camoufox")
FALLBACK_CODES = ("BLOCKED", "CONTENT_INVALID", "CAPABILITY_UNAVAILABLE")
RECORD_FIELDS = frozenset(("schema_version run_id record_key source_id source_record_id url "
                           "collected_at published_at content_hash payload").split())
SUMMARY_FIELDS = frozenset(("schema_version run_id lifecycle_state status coverage stop_reason counts discovery "
                            "errors resumable next_cursor elapsed_ms paused_ms seq not_before output finished_at").split())
UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}"
                  r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff")
UTC_TIME = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]+)?Z")


def is_uuid(value):
    return isinstance(value, str) and UUID.fullmatch(value) is not None


def is_identifier(value):
    return isinstance(value, str) and re.fullmatch("[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}", value) is not None


def matches_error(error, backend, count):
    if not isinstance(error, dict) or error.keys() != ERROR_FIELDS:
        return False
    delay = error["retry_after_ms"]
    return (isinstance(error["code"], str) and error["code"] in ERROR_CODES
            and isinstance(error["stage"], str) and isinstance(error["message"], str)
            and type(error["retryable"]) is bool and error["backend"] == backend
            and type(error["attempt_count"]) is int and error["attempt_count"] == count
            and (delay is None or (type(delay) in (int, float) and delay >= 0)))


def transient(error):
    return error["retryable"] and error["code"] in ("NETWORK_ERROR", "TIMEOUT", "HTTP_ERROR", "BROWSER_CRASH")


def is_timestamp(value):
    match = isinstance(value, str) and UTC_TIME.fullmatch(value)
    if not match:
        return False
    year, *parts = map(int, match.groups())
    try:
        # The SDK permits year 0000. Use an equivalent Gregorian leap
        # year for calendar validation without converting the instant.
        datetime(year or 2000, *parts)
    except ValueError:
        return False
    return True


def js_number(value):
    """Spell a finite JSON number as in the CLI, including small exponents."""
    if type(value) is int:
        return str(value)
    if value == 0:
        return "0"
    text = repr(value)
    if 1e-6 <= abs(value) < 1e21:
        if "e" in text:
            text = format(Decimal(text), "f")
        return text.removesuffix(".0")
    return text.replace("e-0", "e-")


def canonical_json(value):
    """Match src/contracts/hash.ts, whose object keys sort by UTF-16 code unit."""
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(canonical_json(k) + ":" + canonical_json(value[k]) for k in keys) + "}"
    if isinstance(value, list):
        return "[" + ",".join(map(canonical_json, value)) + "]"
    if type(value) in (int, float):
        return js_number(value)
    return json.dumps(value, ensure_ascii=False)


def json_digest(value):
    return sha256(canonical_json(value).encode("utf-8", "backslashreplace")).hexdigest()


def matches_id(value, identity):
    if type(value) in (int, float):
        return js_number(value) == identity
    return isinstance(value, str) and value == identity


# ECMAScript trim includes BOM and excludes several Python whitespace controls.
JS_OTHER_SPACES = r"\t\n\r\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
NONBLANK_ID = re.compile(r"[^ " + JS_OTHER_SPACES + "]")
JS_SPACE = re.compile(r"[ " + JS_OTHER_SPACES + "]")
INVALID_HTML_SPACE = re.compile(r"\A | \Z|  |[" + JS_OTHER_SPACES + "]")
INVALID_XML_CHAR = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")
FEED_QUERY_NAME = re.compile(
    r"token|password|passwd|secret|signature|api[-_]?key|authorization|credential", re.I | re.ASCII)


HEAD_MEMBERS = frozenset(("status", "content_type", "content_length", "last_modified"))
FeedFormats = namedtuple("FeedFormats", "rss atom")
FEED_FIELDS = {name: name for name in (
    "id", "link", "title", "summary", "content", "content_type", "content_url",
    "published", "updated", "authors", "categories")}
UNMAPPED = object()


def html_columns(rule):
    fields = rule["fields"]
    texts = {spec["selector"]: name for name, spec in fields.items() if spec.get("attribute", "text") == "text"}
    return {name: (spec.get("attribute", "text") == "text", texts.get(spec["selector"]), spec["selector"] == ":scope")
            for name, spec in fields.items()}


def check_html_fields(columns, payload, document):
    if payload.keys() != columns.keys():
        raise RuntimeError("Invalid record HTML fields")
    for name, (text, text_column, scope) in columns.items():
        value = payload[name]
        if value is not None and not isinstance(value, str):
            raise RuntimeError("Invalid record HTML value")
        if text:
            # Missing text denotes a missing node. An empty node yields "".
            if (value is None and scope) or (value is not None and INVALID_HTML_SPACE.search(value)):
                raise RuntimeError("Invalid record HTML text")
        elif value is not None and ((scope and document) or (text_column is not None and payload[text_column] is None)):
            raise RuntimeError("Invalid record HTML attribute")


def trimmed_text(value):
    return bool(value) and not JS_SPACE.match(value[0]) and not JS_SPACE.match(value[-1])


def stored_feed_link(value):
    """Check the serialized HTTP(S) form without resolving or rewriting the URL."""
    if len(value) > 8192 or re.search(r"[^\x21-\x7e]", value) or not value.startswith(("http://", "https://")):
        return False
    try:
        url = urlsplit(value)
        host = url.hostname
        if not host or re.search(r"[%<>\\^|]", host) or not url.path.startswith("/"):
            return False
        # Numeric final labels go through the writer's IPv4 parser. A stored
        # address already has four decimal octets or compressed IPv6 groups.
        if ":" in host:
            host = "[" + str(IPv6Address(host)) + "]"
        elif re.fullmatch(r"[0-9]+|0x[0-9a-f]*", host.removesuffix(".").split(".")[-1]):
            host = str(IPv4Address(host))
        port = url.port
    except ValueError:
        return False
    default = 443 if url.scheme == "https" else 80
    if url.netloc != host + ("" if port in (None, default) else ":" + str(port)):
        return False
    # URL serialization removes dot segments (including escaped dots).
    # Keep empty segments, encoded slashes and empty query/fragment markers.
    if re.search(r'["<>\\^`{}]', url.path) or re.search(r"""["'<>]""", url.query) or re.search(r'["<>`]', url.fragment):
        return False
    if any(re.fullmatch(r"(?:\.|%2[eE]){1,2}", part) for part in url.path.split("/")):
        return False
    return not any(FEED_QUERY_NAME.search(name) for name, _ in parse_qsl(url.query, keep_blank_values=True))


def check_feed_fields(fields, payload, automatic_id):
    """A projected null is stronger evidence than an unselected feed field."""
    if payload.keys() != fields.keys():
        raise RuntimeError("Invalid record feed fields")
    row = {}
    atom_category = False
    for name, field in fields.items():
        value = payload[name]
        if field in ("authors", "categories"):
            if not isinstance(value, list):
                raise RuntimeError("Invalid record feed list")
            for item in value:
                if not isinstance(item, str) or INVALID_XML_CHAR.search(item):
                    raise RuntimeError("Invalid record feed list")
                if not trimmed_text(item):
                    if field == "authors":
                        raise RuntimeError("Invalid record feed author")
                    atom_category = True  # Only Atom preserves empty or padded terms.
        else:
            if value is not None:
                if not isinstance(value, str) or INVALID_XML_CHAR.search(value):
                    raise RuntimeError("Invalid record feed text")
                if field in ("link", "content_url"):
                    if not stored_feed_link(value):
                        raise RuntimeError("Invalid record feed link")
                elif field not in ("id", "content_type") and not trimmed_text(value):
                    raise RuntimeError("Invalid record feed text")
            row[field] = value
    if automatic_id is not UNMAPPED:
        if "id" in row and row["id"] != automatic_id:
            raise RuntimeError("Invalid record feed identity")
        if "id" not in row and automatic_id is not None and INVALID_XML_CHAR.search(automatic_id):
            raise RuntimeError("Invalid record feed identity")
        row["id"] = automatic_id
    # A native ID strips XML whitespace only, even if it was not projected.
    native = row.get("id")
    if native is not None and (not NONBLANK_ID.search(native) or native.strip(" \t\r\n") != native):
        raise RuntimeError("Invalid record feed identity")
    if row.get("content") is not None and (row.get("content_url") is not None
                                            or row.get("content_type", UNMAPPED) is None):
        raise RuntimeError("Invalid record feed content")
    # The adapter accepts both formats. Do not assume one based on a URL.
    atom = row.get("id", UNMAPPED) is not None and row.get("updated", UNMAPPED) is not None
    rss = (not atom_category and row.get("updated") is None and row.get("content_url") is None
           and row.get("content_type", "html") == "html"
           and (row.get("id", UNMAPPED) is not None or row.get("link") is None)
           # RSS without a title must have a description and hence content.
           and (row.get("title", UNMAPPED) is not None or (
               row.get("summary", UNMAPPED) is not None and row.get("content", UNMAPPED) is not None))
           and (row.get("summary") is None or row.get("content", UNMAPPED) is not None))
    return FeedFormats(rss, atom)


def projection_checks(rule):
    """Bind each mapped field to its closest projected ancestor or alias."""
    fields = rule.get("fields", {})
    adapter = rule.get("adapter")
    if adapter == "json":
        paths = {name: tuple(path) for name, path in fields.items()}
    elif adapter == "feed":
        paths = {name: (key,) for name, key in fields.items()}
    elif adapter == "html":
        paths = {name: (spec["selector"], spec.get("attribute", "text")) for name, spec in fields.items()}
    else:
        return []
    mapped, checks = {}, []
    for name, path in sorted(paths.items(), key=lambda entry: len(entry[1])):
        for n in range(len(path), -1, -1):
            if path[:n] in mapped:
                checks.append((name, mapped[path[:n]], path[n:]))
                break
        mapped[path] = name
    return checks


def matches_projection(parent, suffix, value):
    for index, key in enumerate(suffix):
        if isinstance(parent, dict):
            parent = parent.get(key)
        elif isinstance(parent, list):
            if key == "length" and index == len(suffix) - 1:
                # Historical array lengths and the current missing-member value.
                return value is None or (type(value) in (int, float) and value == len(parent))
            if not re.fullmatch(r"0|[1-9][0-9]*", key):
                return value is None
            position = int(key)
            parent = parent[position] if position < len(parent) else None
        else:
            parent = None
    # Python's ordinary equality considers True and 1 equal, even in arrays.
    return canonical_json(parent) == canonical_json(value)


def head_status(fields, payload):
    """Reconcile aliases and whole-object projections of one HEAD response."""
    if payload.keys() != fields.keys():
        raise RuntimeError("Invalid record HEAD fields")
    seen = {}
    for name, path in fields.items():
        value = payload[name]
        if not path:
            if not isinstance(value, dict) or value.keys() != HEAD_MEMBERS:
                raise RuntimeError("Invalid record HEAD metadata")
            members = value.items()
        elif len(path) == 1 and path[0] in HEAD_MEMBERS:
            members = [(path[0], value)]
        else:
            # The SDK returns null for absent members and paths below scalars.
            if value is not None:
                raise RuntimeError("Invalid record HEAD path")
            continue
        for key, item in members:
            if key == "status":
                if type(item) is not int or not 200 <= item < 300:
                    raise RuntimeError("Invalid record HEAD status")
            elif item is not None and not isinstance(item, str):
                raise RuntimeError("Invalid record HEAD header")
            if key in seen and seen[key] != item:
                raise RuntimeError("Invalid record HEAD aliases")
            seen[key] = item
    return seen.get("status")


class Observed:
    """Track per-source counts without buffering payloads or the event stream."""

    # Match sourceSchema, independently of the batch's shared allowance.
    default_limits = dict(max_pages=100, max_attempts_per_request=3, max_records_per_page=1000,
                          max_total_attempts=300, run_timeout_ms=900000)
    maximum_limits = dict(max_pages=1000, max_attempts_per_request=10, max_records_per_page=10000,
                          max_total_attempts=3000, run_timeout_ms=3600000)
    non_warning_codes = ("STORAGE_ERROR", "CANCELLED", "PAUSED")
    caps = {"pagination_rejected": "pagination_target_rejected", "pagination_loops": "pagination_loop",
            "queue_limited": "max_queued_urls", "depth_limited": "max_depth", "link_limited": "max_links_per_page"}

    def __init__(self, full, source=None, batch=False):
        self.full = full
        spec = (source or {}).get("http_request", {})
        self.source_id = (source or {}).get("source_id")
        self.source_version = source.get("source_version", "1") if source is not None else None
        self.method = spec.get("method", "GET") if source is not None else None
        self.post_key = None
        if self.method == "POST":
            # One canonical endpoint, no redirect or discovery. This also
            # binds a recovered row delivered before any visible attempt.
            self.endpoint = spec["endpoint"]
            self.post_key = digest(self.source_id, "POST", self.endpoint, json_digest(spec["json"]))
        rule = (source or {}).get("extraction", {})
        self.required = rule.get("required_fields", [])
        self.id_field = rule.get("id_field")
        self.projections = projection_checks(rule) if self.method != "HEAD" else []
        self.html_fields = html_columns(rule) if rule.get("adapter") == "html" else None
        self.html_document = self.html_fields is not None and not rule.get("item_selector")
        self.html_requires_row = self.html_fields is not None and (self.html_document or not rule.get("empty_selector"))
        self.json_fields = rule.get("fields") if rule.get("adapter") == "json" and self.method != "HEAD" else None
        self.positional_only = not self.id_field and rule.get("adapter") in ("html", "json")
        self.feed_fields = rule.get("fields", FEED_FIELDS) if rule.get("adapter") == "feed" else None
        if self.method == "HEAD":
            self.head_fields = rule["fields"]
            self.projects_status = any(path in ([], ["status"]) for path in self.head_fields.values())
            self.fresh_status = None
            self.head_statuses = {}
        # Only resume by ID can omit the frozen policy. Do not assume
        # defaults for a source that might have configured higher limits.
        self.limits = {**self.default_limits, **source.get("limits", {})} if source is not None else {}
        # A ceiling can rule out an event, but cannot prove which lower
        # limit actually stopped a source whose config is unavailable.
        self.bounds = self.limits or self.maximum_limits
        rows = self.bounds["max_records_per_page"]
        if type(rows) not in (int, float) or not 1 <= rows <= self.maximum_limits["max_records_per_page"] or rows != int(rows):
            raise RuntimeError("Invalid max_records_per_page")
        self.max_rows = 1 if self.html_document else int(rows)
        self.retry_enabled = self.limits.get("retry_transient_errors", False) if source is not None else None
        # The order is frozen for the whole run. On ID-only resume keep
        # the possible non-repeating orders (15 at most) across pages.
        if source is None:
            self.orders = [order for n in range(1, len(BACKENDS) + 1) for order in permutations(BACKENDS, n)]
        elif source.get("mode", "http") == "auto":
            self.orders = [tuple(source.get("allowed_backends", BACKENDS))]
        else:
            self.orders = [(FIXED_BACKEND[source.get("mode", "http")],)]
        self.batch = batch
        self.timed_out = False
        self.elapsed = 0
        self.counts = dict(records=0, attempts=0, succeeded_pages=0, failed_pages=0)
        self.attempt = None
        self.cooldown = None
        self.pages = set()
        self.errors = {}
        self.warning = None
        self.early_resume = not full
        self.discovery = dict.fromkeys(("enqueued", "duplicates", "excluded_scope", "invalid_urls", *self.caps), 0)
        self.recovering = not full
        self.fresh = {}
        self.max_page_rows = 0
        self.reported_rows = 0
        self.identified = {}
        self.atom_ids = {}
        self.can_be_rss = self.can_be_atom = True
        self.positional = {}
        self.response_url = None

    def next_backend(self, order):
        """Match attemptBackend for retries visible in this invocation."""
        prior = self.attempt
        if prior.error["code"] in FALLBACK_CODES:
            index = order.index(prior.backend) + 1
            return order[index] if index < len(order) else None
        if self.retry_enabled and transient(prior.error):
            return prior.backend
        return None

    def check_backend(self, backend, n):
        if self.attempt:
            self.orders = [order for order in self.orders if self.next_backend(order) == backend]
        else:
            # The first visible attempt or recovered page may follow n-1
            # hidden attempts. Each can advance by at most one position.
            self.orders = [order for order in self.orders if backend in order[:max(1, n)]]
        if not self.orders:
            raise RuntimeError("Invalid attempt backend or retry")

    def check_failed_page(self, page):
        error = page["error"]
        invalid = error["code"] in ("CONTENT_INVALID", "PARSE_ERROR", "BLOCKED", "HUMAN_REQUIRED")
        if (page["validation"] != ("invalid" if invalid else "not_run")
                or any(page["discovery"].values())):
            raise RuntimeError("Invalid failed page")
        # A recovered page may have no visible attempt. A live deadline
        # can supersede the attempt before the page is committed.
        if not self.attempt or (error["code"] == "BUDGET_EXCEEDED" and error["stage"] == "runtime"):
            return
        limited = error["code"] == "BUDGET_EXCEEDED" and error["stage"] == "strategy"
        if limited:
            if (self.full and self.limits and page["attempt_count"] < self.limits["max_attempts_per_request"]
                    and self.counts["attempts"] < self.limits["max_total_attempts"]):
                raise RuntimeError("Invalid failed page strategy limit")
        elif error != self.attempt.error:
            raise RuntimeError("Invalid failed page cause")
        # A strategy limit only replaces an error eligible for another
        # attempt. A permanent failure must retain its own cause.
        self.orders = [order for order in self.orders if (self.next_backend(order) is not None) == limited]
        if not self.orders:
            raise RuntimeError("Invalid failed page retry decision")

    def check_keys(self, page):
        """Match fresh keys in order, allowing gaps for previously seen rows."""
        url, count = page["final_url"], page["record_count"]
        request = page["request_id"]

        # GET shares IDs across URLs. HEAD binds to the final URL. POST
        # cannot redirect, so its request ID already includes the body hash.
        scope = self.source_id
        if request == digest(scope, "HEAD", page["url"]):
            scope = digest(scope, "HEAD", url)
        elif request != digest(scope, "GET", page["url"]):
            scope = request
        if self.full:
            keys = self.identified.setdefault(scope, set())
            atom_keys = self.atom_ids.setdefault(scope, set()) if self.feed_fields is not None else None
            slots = self.positional.setdefault(url, bytearray())
            slots.extend(bytes(max(0, count - len(slots))))
        start = ids = required = 0
        for key, (positional, feed, pending_id) in self.fresh.items():
            if not positional:
                if pending_id is not None and key != digest(scope, "id", pending_id):
                    raise RuntimeError("Invalid record identity")
                ids += 1
                if not self.full:
                    continue
                # Reuse depends on the projected values of this row alone.
                if (feed is None or feed.rss) and len(keys) < self.max_rows:
                    keys.add(key)
                if feed is not None and feed.atom and len(atom_keys) < self.max_rows:
                    atom_keys.add(key)
                continue
            # Visible rows must fit in order even when earlier deliveries
            # are unknown. Each intervening ID occupies one position.
            for index in range(start + ids, count):
                if key == digest(scope, "url-position", url, index):
                    if self.full:
                        required += max(ids, slots.count(0, start, index))
                        slots[index] = 1
                    start, ids = index + 1, 0
                    break
            else:
                raise RuntimeError("Invalid successful page")
        if start + ids > count:
            raise RuntimeError("Invalid successful page")
        # A resumed suffix cannot prove which gaps were deduplicated.
        if not self.full:
            return
        possible = required + max(ids, slots.count(0, start, count)) <= len(keys)
        if atom_keys is not None:
            # Atom cannot use earlier positional entries to fill a gap.
            possible = (self.can_be_rss and possible) or (self.can_be_atom and count <= len(atom_keys))
        if not possible:
            raise RuntimeError("Invalid successful page")

    def observe(self, kind, data):
        if kind not in ("run_paused", "run_finished"):
            self.early_resume = False
        if self.warning and kind not in ("run_paused", "run_finished"):
            raise RuntimeError("Unexpected event after run warning")
        if self.cooldown is not None and kind not in ("warning", "run_paused", "run_finished"):
            raise RuntimeError("Unexpected event after rate limit")
        if kind == "warning":
            code = data["code"]
            if (not isinstance(code, str) or not code or code in self.errors
                    or code in self.non_warning_codes or data["backend"] is not None
                    or type(data["attempt_count"]) is not int or data["attempt_count"] != 0):
                raise RuntimeError("Invalid run warning")
            self.warning = (code, data["stage"])
            self.errors[code] = 1
        if kind == "run_started":
            if (data.keys() - {"source_adapter"} != START_FIELDS
                    or not is_identifier(data["source_version"]) or not is_identifier(data["adapter_version"])
                    or (self.source_version is not None and data["source_version"] != self.source_version)
                    or not is_digest(data["config_hash"]) or data["hash_algorithm"] != "sha256"
                    or data["normalization_version"] != "sorted-json-v1"
                    or not isinstance(data["versions"], dict) or not all(isinstance(v, str) for v in data["versions"].values())
                    or data["lifecycle_state"] != "running" or data["status"] is not None):
                raise RuntimeError("Invalid run start")
            self.source_id = data["source_id"]
        if kind == "run_resumed":
            if (data.keys() != {"config_hash", "epoch", "previous_state", "elapsed_ms"}
                    or not is_digest(data["config_hash"]) or not is_uuid(data["epoch"])
                    or data["previous_state"] not in ("running", "paused")):
                raise RuntimeError("Invalid recovery boundary")
            self.elapsed = data["elapsed_ms"]
            if type(self.elapsed) is not int or self.elapsed < 0:
                raise RuntimeError("Invalid cumulative time")
        if kind == "record_committed":
            key = data.get("record_key")
            identity = data.get("source_record_id")
            if (data.keys() != RECORD_FIELDS or data["schema_version"] != "4" or not isinstance(data["payload"], dict)
                    or not is_timestamp(data["collected_at"]) or data["published_at"] is not None
                    or not is_digest(key) or (identity is not None and (
                        self.positional_only or not isinstance(identity, str) or not NONBLANK_ID.search(identity)))
                    or (self.id_field and (identity is None or not matches_id(data["payload"].get(self.id_field), identity)))
                    or key in self.fresh or len(self.fresh) >= self.max_rows
                    or not isinstance(data["url"], str) or not data["url"]
                    or (not self.recovering and (not self.attempt or self.attempt.outcome != "valid"))
                    or (self.fresh and self.response_url != data["url"])):
                raise RuntimeError("Invalid record")
            payload = data["payload"]
            for field in self.required:
                value = payload.get(field)
                if value is None or (isinstance(value, str) and not NONBLANK_ID.search(value)):
                    raise RuntimeError("Invalid record required field")
            if self.html_fields is not None:
                check_html_fields(self.html_fields, payload, self.html_document)
            feed = None
            if self.feed_fields is not None:
                feed = check_feed_fields(self.feed_fields, payload, UNMAPPED if self.id_field else identity)
                self.can_be_rss &= feed.rss
                self.can_be_atom &= feed.atom
                if not self.can_be_rss and not self.can_be_atom:
                    raise RuntimeError("Invalid record feed page format")
            if self.json_fields is not None:
                if payload.keys() != self.json_fields.keys() or any(
                        not path and not isinstance(payload[name], (dict, list)) for name, path in self.json_fields.items()):
                    raise RuntimeError("Invalid record JSON fields")
            for name, parent, suffix in self.projections:
                if name not in payload or parent not in payload or not matches_projection(payload[parent], suffix, payload[name]):
                    raise RuntimeError("Invalid record field projection")
            if self.method == "HEAD":
                if self.fresh:
                    raise RuntimeError("Invalid record count for HEAD")
                self.fresh_status = head_status(self.head_fields, payload)
            if data.get("content_hash") != json_digest(payload):
                raise RuntimeError("Invalid record content hash")
            if self.post_key and data["url"] != self.endpoint:
                raise RuntimeError("Invalid record POST endpoint")
            # With only a run ID, the first row can precede any attempt.
            # Resolve its key scope when the page request ID arrives.
            if self.source_id is None:
                self.source_id = data["source_id"]
            if identity is not None and self.method:
                scope = data["source_id"]
                if self.method == "HEAD":
                    scope = digest(scope, "HEAD", data["url"])
                elif self.post_key:
                    scope = self.post_key
                if key != digest(scope, "id", identity):
                    raise RuntimeError("Invalid record identity")
            self.response_url = data["url"]
            self.fresh[key] = (identity is None, feed, identity if self.method is None else None)
            self.counts["records"] += 1
        if kind not in ("attempt_started", "attempt_result", "page_result"):
            return
        if ((kind == "attempt_started" and data.keys() != ATTEMPT_FIELDS)
                or (kind == "attempt_result" and data.keys() != RESULT_FIELDS)
                or data.get("backend") not in BACKENDS):
            raise RuntimeError("Invalid attempt metadata")
        request, n = data["request_id"], data["attempt_count"]
        if self.post_key and request != self.post_key:
            raise RuntimeError("Invalid request for configured POST")
        if kind == "page_result" and self.method:
            url = data.get("url")
            if (not isinstance(url, str) or not url
                    or (self.post_key and (url != self.endpoint or data.get("final_url") not in (None, self.endpoint)))
                    or (not self.post_key and request != digest(self.source_id, self.method, url))):
                raise RuntimeError("Invalid page request identity")
        if (not is_digest(request) or request in self.pages or type(n) is not int
                or n < 0 or n > self.bounds["max_attempts_per_request"]):
            raise RuntimeError("Invalid or already completed request")
        # Each source is serial. Other sources in a batch have their own
        # Observed instance and can make progress independently.
        prior = self.attempt
        if prior and prior.request_id != request:
            raise RuntimeError("Interleaved page attempts")
        # Check before forwarding any rows from the next attempt. On resume
        # the first observed attempt number includes earlier starts for that
        # request. An already committed page can also arrive without a start.
        if kind == "attempt_started" or (kind == "page_result" and not prior):
            attempts = self.counts["attempts"] + (1 if prior else n)
            if attempts > self.bounds["max_total_attempts"] or len(self.pages) >= self.bounds["max_pages"]:
                raise RuntimeError("Invalid or already completed request: source budget exceeded")
            self.counts["attempts"] = attempts
        if kind == "attempt_started":
            # A resume at the deadline may deliver committed output, but
            # cannot start an attempt. The source is optional on resume.
            if self.elapsed >= self.bounds["run_timeout_ms"]:
                raise RuntimeError("Attempt after run deadline")
            if (self.fresh or n < 1 or (prior and (n != prior.count + 1 or prior.outcome != "failed"))
                    or (self.full and not prior and n != 1)):
                raise RuntimeError("Invalid attempt sequence")
            self.check_backend(data["backend"], n)
            self.recovering = False
            self.attempt = Attempt(request, n, data["backend"], None)
            return
        if kind == "attempt_result":
            outcome, error = data["outcome"], data["error"]
            if (prior != Attempt(request, n, data["backend"], None) or outcome not in ("valid", "failed")
                    or type(data["duration_ms"]) is not int or not 0 <= data["duration_ms"] <= MAX_SAFE_INTEGER
                    or (data["browser_version"] is not None and not isinstance(data["browser_version"], str))
                    or (outcome == "valid") != (error is None)
                    or (error is None and data["not_before"] is not None)
                    or (error is not None and not matches_error(error, data["backend"], n))):
                raise RuntimeError("Invalid attempt result")
            if error and error["code"] == "RATE_LIMITED":
                self.cooldown = parse_deadline(data["not_before"])
            elif error:
                if transient(error) and self.retry_enabled is None:
                    self.retry_enabled = data["not_before"] is not None
                if not transient(error) or not self.retry_enabled:
                    if data["not_before"] is not None:
                        raise RuntimeError("Unexpected retry deadline")
                else:
                    parse_deadline(data["not_before"], "retry")
            self.attempt = prior._replace(outcome=outcome, error=error)
        else:
            # Recovery can acknowledge a page committed before this stream.
            success = data["page_status"] == "success"
            count, error = data["record_count"], data["error"]
            # Older v4 writers reported a denial before admission as a
            # zero-attempt budget failure. It cannot be an HTTP outcome.
            denied = (n == 0 and data["page_status"] == "failed" and isinstance(error, dict)
                      and error.get("code") == "BUDGET_EXCEEDED"
                      and error.get("stage") in ("batch", "strategy", "runtime"))
            if (data["page_status"] not in ("success", "failed", "cancelled")
                    or type(count) is not int or not len(self.fresh) <= count <= self.max_rows
                    or (prior and (n != prior.count or data["backend"] != prior.backend))
                    or (self.full and not prior and not denied)):
                raise RuntimeError("Invalid page result")
            if not prior:
                self.check_backend(data["backend"], n)
            if success:
                status, url = data["http_status"], data["final_url"]
                if self.html_requires_row and not count:
                    raise RuntimeError("Invalid HTML page record count")
                if (not n or error is not None or type(status) is not int or not 200 <= status < 300
                        or data["validation"] != ("valid" if count else "valid_empty")
                        or not isinstance(url, str) or not url or (self.fresh and self.response_url != url)
                        or (not self.recovering and (not prior or prior.outcome != "valid"))):
                    raise RuntimeError("Invalid successful page")
                if self.method == "HEAD":
                    if count != 1:
                        raise RuntimeError("Invalid page record count for HEAD")
                    if self.projects_status:
                        # A deduplicated row must come from an earlier page
                        # at this final URL. A resumed suffix can omit it.
                        seen = self.head_statuses.setdefault(url, set())
                        if ((self.fresh and status != self.fresh_status)
                                or (not self.fresh and self.full and status not in seen)):
                            raise RuntimeError("Invalid page HEAD status")
                        seen.add(status)
                        self.fresh_status = None
                if self.full or self.fresh:
                    self.check_keys(data)
            elif (count or (prior and prior.outcome != "failed")
                  or not matches_error(error, data["backend"], n)):
                raise RuntimeError("Invalid failed page")
            else:
                self.check_failed_page(data)
                code = error["code"]
                self.errors[code] = self.errors.get(code, 0) + 1
            for key in self.discovery:
                value = data["discovery"][key]
                if type(value) is not int or value < 0:
                    raise RuntimeError("Invalid discovery count")
                self.discovery[key] += value
            # Pages may share deduplicated records. Each page has unique keys.
            self.max_page_rows = max(self.max_page_rows, count)
            self.reported_rows += count
            self.recovering = False
            self.attempt = self.response_url = None
            self.fresh.clear()
            self.can_be_rss = self.can_be_atom = True
            self.pages.add(request)
            self.counts["succeeded_pages" if success else "failed_pages"] += 1
        # A live timeout can suppress the same-code run warning. A page
        # replayed without a new attempt may carry an older epoch's error.
        if prior and error and error["code"] == "BUDGET_EXCEEDED" and error["stage"] == "runtime":
            self.timed_out = True

    def check(self, summary):
        if (summary.keys() != SUMMARY_FIELDS or summary["next_cursor"] is not None
                or (summary["finished_at"] is not None and not is_timestamp(summary["finished_at"]))
                or summary["output"] != {name: f"runs/{summary['run_id']}/{name}.jsonl" for name in ("records", "events")}):
            raise RuntimeError("Invalid terminal metadata")
        until = parse_deadline(summary["not_before"]) if summary.get("not_before") is not None else None
        if self.cooldown is not None and (until is None or until < self.cooldown
                                          or summary["status"] not in (None, "cancelled")):
            raise RuntimeError("Inconsistent rate limit")
        if (type(summary["elapsed_ms"]) is not int or summary["elapsed_ms"] < self.elapsed
                or type(summary["paused_ms"]) is not int or summary["paused_ms"] < 0):
            raise RuntimeError("Invalid cumulative time")
        counts = summary["counts"]
        fields = (*self.counts, "requested_pages", "unique_pages", "pending_pages", "network_requests")
        if (not isinstance(counts, dict) or counts.keys() != set(fields)
                or any(type(counts[k]) is not int or counts[k] < 0 for k in fields)
                or self.fresh or self.max_page_rows > counts["records"]
                or counts["unique_pages"] != counts["succeeded_pages"] + counts["failed_pages"] + counts["pending_pages"]
                or any(counts[k] < v or (self.full and counts[k] != v) for k, v in self.counts.items())):
            raise RuntimeError("Event counts and terminal result disagree")
        # A resumed stream may omit old pages or replay only a suffix of
        # their records. Deduplication can only reduce the cumulative count.
        unseen_pages = counts["succeeded_pages"] - self.counts["succeeded_pages"]
        if counts["records"] > self.reported_rows + unseen_pages * self.max_rows:
            raise RuntimeError("Event counts and terminal result disagree")
        # The first visible ordinal already includes earlier starts of
        # that request. Only unobserved requests can add more attempts.
        # An active attempt may be counted before its page is delivered.
        active = int(self.attempt is not None)
        hidden = min(counts["unique_pages"], self.bounds["max_pages"]) - len(self.pages) - active
        extra_attempts = counts["attempts"] - self.counts["attempts"]
        if not max(0, unseen_pages - active) <= extra_attempts <= hidden * self.bounds["max_attempts_per_request"]:
            raise RuntimeError("Event counts and terminal result disagree")
        status, coverage = summary["status"], summary["coverage"]
        totals = summary["discovery"]
        if (not isinstance(totals, dict) or totals.keys() != self.discovery.keys()
                or any(type(totals[k]) is not int or totals[k] < v or (self.full and totals[k] != v)
                       for k, v in self.discovery.items())):
            raise RuntimeError("Inconsistent discovery totals")
        # Duplicate seed URLs collapse before discovery. A resumed stream
        # need not carry the original request, but these bounds still hold.
        if not 1 <= counts["unique_pages"] - totals["enqueued"] <= counts["requested_pages"]:
            raise RuntimeError("Inconsistent seed count")
        discovery = next((value for k, value in self.caps.items() if totals[k]), None)
        reason, errors = summary["stop_reason"], summary["errors"]
        # A resumed suffix can omit previous page errors and the warning
        # committed before an interrupted pause. Never count failed attempts
        # that were retried successfully as failed pages.
        if (not isinstance(errors, dict) or any(type(v) is not int or v < 1 for v in errors.values())
                or (self.full and errors != self.errors)
                or any(errors.get(k, 0) < v for k, v in self.errors.items())
                or (self.warning and errors.get(self.warning[0]) != 1)):
            raise RuntimeError("Inconsistent error counts")
        # Each failed page contributes exactly one error. A cooldown-only
        # reply can include one warning from before this invocation. Once
        # run_resumed is emitted, any run warning must be visible here.
        extra = sum(errors.values()) - counts["failed_pages"]
        hidden_warning = self.early_resume and extra == 1 and any(
            code and code not in self.non_warning_codes and n == 1 for code, n in errors.items())
        if extra != int(self.warning is not None) and not hidden_warning:
            raise RuntimeError("Inconsistent error counts")
        all_done = counts["succeeded_pages"] > 0 and not (counts["failed_pages"] or counts["pending_pages"] or errors)
        # Early resume after the last page can still be cooling down.
        complete = status == "success" or (status is None and reason == "rate_limited" and all_done and not discovery)
        if (summary["schema_version"] != "4" or coverage not in ("complete", "capped", "unknown")
                or (status is None) != (summary["finished_at"] is None)
                or complete != (coverage == "complete")
                or (status == "success" and not all_done)
                or (status == "partial" and not counts["succeeded_pages"])
                or (status == "failed" and counts["succeeded_pages"])):
            raise RuntimeError("Inconsistent terminal result")
        # A shared limit can stop a batch before a source reaches its cap.
        pages = self.limits.get("max_pages")
        attempts = self.limits.get("max_total_attempts")
        deadline = self.limits.get("run_timeout_ms")
        pending = counts["pending_pages"] > 0
        timeout = self.timed_out or self.warning == ("BUDGET_EXCEEDED", "runtime")
        if (counts["unique_pages"] - counts["pending_pages"] > self.bounds["max_pages"]
                or counts["attempts"] > self.bounds["max_total_attempts"]
                or summary["elapsed_ms"] > self.bounds["run_timeout_ms"]
                or (deadline is not None and (timeout or reason == "run_timeout") and summary["elapsed_ms"] != deadline)):
            raise RuntimeError("Inconsistent terminal result")
        budget = bool(errors.get("BUDGET_EXCEEDED"))
        page_cap = pages is not None and counts["unique_pages"] > pages
        pages_possible = page_cap or (pages is None and counts["unique_pages"] > 1 and pending)
        attempt_cap = attempts is not None and counts["attempts"] == attempts and pending
        if ((discovery or budget or page_cap) and coverage != "capped") or (
                coverage == "capped" and not (discovery or budget or pages_possible)
                and status in (None, "cancelled")):
            raise RuntimeError("Inconsistent coverage")
        if status is None:
            valid = reason == "caller_paused" or (reason == "rate_limited" and summary.get("not_before"))
        elif status == "cancelled":
            valid = reason == "caller_cancelled"
        elif status == "success":
            valid = reason == "queue_exhausted"
        elif page_cap:
            valid = reason == "max_pages"
        elif reason == "max_pages":
            valid = coverage == "capped" and pages_possible
        elif timeout:
            valid = reason == "run_timeout" and budget
        elif self.warning == ("BUDGET_EXCEEDED", "batch") and pending:
            valid = reason == "max_total_attempts"
        elif reason == "run_timeout":
            valid = coverage == "capped" and budget
        elif attempt_cap or reason == "max_total_attempts":
            valid = (reason == "max_total_attempts" and coverage == "capped" and pending
                     and (attempt_cap or attempts is None or (self.batch and budget)))
        elif discovery or budget:
            valid = reason == (discovery or "page_budget")
        elif self.warning:
            valid = coverage == "unknown" and reason == self.warning[0]
        else:
            valid = coverage == "unknown" and (counts["failed_pages"] > 0 if reason == "page_failures" else reason in errors)
        if not valid:
            raise RuntimeError("Inconsistent stop reason")


def write_record(record, stopping):
    # ASCII escapes also preserve lone UTF-16 surrogates from JSON.
    line = json.dumps(record)
    if os.name != "posix":
        print(line, flush=True)
        return
    # A blocking print may be restarted after a signal and never return.
    # Keep inherited descriptor flags intact. Limit each write to the size
    # guaranteed to fit in a pipe after select reports it writable.
    fd = sys.stdout.fileno()
    remaining = memoryview((line + "\n").encode("ascii"))
    deadline = None
    while remaining:
        if deadline is None and stopping():
            deadline = time.monotonic() + 1
        wait = 0.1
        if deadline is not None:
            wait = min(wait, deadline - time.monotonic())
            if wait <= 0:
                raise BrokenPipeError()
        if not select.select([], [fd], [], wait)[1]:
            continue
        written = os.write(fd, remaining[:select.PIPE_BUF])
        if not written:
            raise BrokenPipeError()
        remaining = remaining[written:]


def main():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    for name in ("source", "credentials", "jobs", "request", "run-id", "data-dir", "browser-manifest", "adapters", "cli"):
        parser.add_argument("--" + name, required=name == "data-dir", action=Once)
    args = parser.parse_args()
    if args.cli is None:
        args.cli = str(Path(__file__).resolve().parents[1] / "dist" / "cli" / "index.js")
    if any(value is not None and not value.strip() for value in vars(args).values()):
        parser.error("Options cannot be empty")
    source_id = None
    sources = {None: None}
    remaining = None
    if args.source:
        try:
            sources[None] = read_input(args.source)
            source_id = sources[None]["source_id"]
            if not isinstance(source_id, str) or not source_id:
                raise ValueError()
        except (OSError, ValueError, TypeError, KeyError, RecursionError):
            parser.error("Expected a bounded source file with a source_id")
    if args.jobs:
        if args.source or args.run_id or args.request:
            parser.error("--jobs cannot be combined with single-source options")
        try:
            sources, remaining = batch_sources(args.jobs)
        except (OSError, ValueError, TypeError, KeyError, RecursionError):
            parser.error("Expected a bounded batch file with distinct sources")
        command = ["node", args.cli, "batch", "--jobs", args.jobs, "--data-dir", args.data_dir]
    elif args.run_id:
        if args.request:
            parser.error("--request cannot replace the frozen request during resume")
        command = ["node", args.cli, "resume", "--run-id", args.run_id, "--data-dir", args.data_dir]
        if args.source:
            command += ["--source", args.source]
    else:
        if not args.source:
            parser.error("--source is required unless --run-id resumes a run")
        command = ["node", args.cli, "collect", "--source", args.source,
                   "--data-dir", args.data_dir]
        if args.request:
            command += ["--request", args.request]
    if args.credentials:
        command += ["--credentials", args.credentials]
    if args.adapters:
        command += ["--adapters", args.adapters]
    if args.browser_manifest:
        command += ["--browser-manifest", args.browser_manifest]
    cli_error = False
    streams = {}
    summaries = {}
    observed = {}
    types = {"run_started", "run_resumed", "attempt_started", "attempt_result",
             "record_committed", "page_result", "warning", "run_paused", "run_finished"}
    process = stop = output_error = None

    def forward(signum, _frame):
        nonlocal stop
        if stop != signal.SIGTERM:
            stop = signum
            if process is not None:
                process.send_signal(signum)

    with ExitStack() as owner:
        # Match the per-run UNIQUE(record_key, content_hash) constraint. A
        # private temporary database can spill to disk for large batches.
        # Store only the stream index and two fixed-width hashes, never rows.
        versions = sqlite3.connect("")
        owner.callback(versions.close)
        versions.execute("CREATE TABLE seen (stream INTEGER, pair BLOB, PRIMARY KEY(stream, pair)) WITHOUT ROWID")
        source_index = {key: index for index, key in enumerate(sources)}
        # Forward the original intent and keep reading until the CLI reports
        # the durable decision. In particular, Ctrl+C must not become SIGTERM.
        if os.name == "posix":
            for sig in (signal.SIGINT, signal.SIGTERM):
                previous = signal.signal(sig, forward)
                owner.callback(signal.signal, sig, previous)
        process = owner.enter_context(subprocess.Popen(command, stdout=subprocess.PIPE, text=True, encoding="utf-8"))
        try:
            if stop is not None:
                process.send_signal(stop)
            for line in process.stdout:
                # The CLI catch handler writes one final error. It can follow
                # partial results, even a finished peer in a batch.
                if cli_error:
                    raise RuntimeError("Unexpected output after CLI error")
                event = decode_json(line)
                if not isinstance(event, dict):
                    raise RuntimeError("Invalid event envelope")
                if event.get("type") == "error":
                    if (event.keys() != {"schema_version", "type", "run_id", "seq", "error"}
                            or event["schema_version"] != "4" or event["run_id"] is not None or event["seq"] is not None
                            or not isinstance(event["error"], dict) or not isinstance(event["error"].get("code"), str)):
                        raise RuntimeError("Invalid CLI error envelope")
                    cli_error = True
                    continue
                key = None
                if args.jobs:
                    if event.keys() != {"source_id", "event"} or not is_identifier(event["source_id"]):
                        raise RuntimeError("Invalid source envelope")
                    key = event["source_id"]
                    event = event["event"]
                    if key not in sources:
                        raise RuntimeError("Invalid source envelope")
                if (not isinstance(event, dict) or event.keys() != EVENT_FIELDS or not isinstance(event["data"], dict)
                        or not is_uuid(event["run_id"]) or not is_timestamp(event["timestamp"])):
                    raise RuntimeError("Invalid event envelope")
                run_id, seq = streams.get(key, (args.run_id or event["run_id"], None if args.run_id else 0))
                if (event.get("schema_version") != "4" or type(event.get("seq")) is not int
                        or event["seq"] < 1 or (seq is not None and event["seq"] != seq + 1)):
                    raise RuntimeError("Invalid event version or sequence")
                kind = event["type"]
                if kind not in types or (kind in ("run_started", "run_resumed") and key in streams):
                    raise RuntimeError("Unknown event or repeated start")
                if (event["seq"] == 1) != (kind == "run_started"):
                    raise RuntimeError("Unexpected first source event")
                # A cooldown can immediately pause again or be cancelled. A
                # resumed stream delivering records must begin a new epoch.
                if args.run_id and key not in streams and kind not in ("run_started", "run_resumed"):
                    if (kind not in ("run_paused", "run_finished") or not event["data"].get("not_before")
                            or (kind == "run_finished" and event["data"]["status"] != "cancelled")):
                        raise RuntimeError("Missing recovery boundary")
                if kind in ("run_started", "record_committed"):
                    identity = event["data"].get("source_id")
                    if not is_identifier(identity):
                        raise RuntimeError("Invalid source identity")
                    if not args.jobs and source_id is None:
                        source_id = identity
                    if identity != (key if args.jobs else source_id):
                        raise RuntimeError("Mismatched source identity")
                if (not isinstance(run_id, str) or not run_id or event["run_id"] != run_id or key in summaries
                        or (key not in streams and any(previous[0] == run_id for previous in streams.values()))):
                    raise RuntimeError("Mixed runs or events after terminal summary")
                if key not in streams:
                    observed[key] = Observed(kind == "run_started", sources[key], bool(args.jobs))
                streams[key] = (run_id, event["seq"])
                observed[key].observe(kind, event["data"])
                if remaining is not None and kind == "attempt_started":
                    if not remaining:
                        raise RuntimeError("Batch attempt limit exceeded")
                    remaining -= 1
                if kind == "record_committed":
                    if event["data"]["run_id"] != run_id:
                        raise RuntimeError("Mismatched record envelope")
                    record = event["data"]
                    pair = bytes.fromhex(record["record_key"] + record["content_hash"])
                    try:
                        versions.execute("INSERT INTO seen VALUES (?, ?)", (source_index[key], pair))
                    except sqlite3.IntegrityError:
                        raise RuntimeError("Invalid record: version already delivered in this stream") from None
                    if output_error is None:
                        try:
                            write_record(record, lambda: stop is not None)
                        except OSError as error:
                            output_error = 130 if isinstance(error, (BrokenPipeError, ConnectionResetError)) else 4
                            # Drain the remaining CLI events without publishing
                            # more rows or changing an earlier pause to cancel.
                            if stop is None:
                                process.terminate()
                            # A CLI that ignores the stop may keep stdout open.
                            watchdog = Timer(CLEANUP_SECONDS, process.kill)
                            owner.callback(watchdog.cancel)
                            watchdog.start()
                elif event["type"] in ("run_finished", "run_paused"):
                    summary = event["data"]
                    states = {"success": "completed", "partial": "completed", "failed": "failed",
                              "cancelled": "cancelled", None: "paused"}
                    paused = event["type"] == "run_paused"
                    observed[key].check(summary)
                    if (summary["run_id"] != run_id or type(summary["seq"]) is not int or summary["seq"] != event["seq"]
                            or summary["lifecycle_state"] != states[summary["status"]]
                            or paused != (summary["status"] is None) or summary["resumable"] is not paused):
                        raise RuntimeError("Terminal summary and event disagree")
                    summaries[key] = summary
            code = process.wait()
        except BaseException:
            process.terminate()
            try:
                process.wait(timeout=CLEANUP_SECONDS)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            raise
    if output_error is not None:
        print("Record output failed. Inspect local state.", file=sys.stderr)
        return output_error
    if cli_error or summaries.keys() != sources.keys():
        print("Collector did not deliver a complete terminal summary; inspect local state.", file=sys.stderr)
        if stop is not None and code in (-signal.SIGINT, -signal.SIGTERM):
            return 130
        return code if code else 4
    # A peer's committed start may arrive after another source's warning.
    # Only the complete batch can establish that the shared limit was reached.
    if remaining:
        for key, summary in summaries.items():
            state = observed[key]
            if (state.warning == ("BUDGET_EXCEEDED", "batch") or
                    (summary["stop_reason"] == "max_total_attempts" and
                     state.counts["attempts"] != state.limits["max_total_attempts"])):
                raise RuntimeError("Batch attempt limit not reached")
    exits = {"success": 0, "partial": 3, "failed": 4, "cancelled": 130, None: 5}
    codes = {exits[summary["status"]] for summary in summaries.values()}
    expected = next(value for value in [130, 4, 5, 3, 0] if value in codes)
    if code != expected:
        raise RuntimeError("Exit code and terminal result disagree")
    print(json.dumps(summaries if args.jobs else summaries[None]), file=sys.stderr)
    return code


if __name__ == "__main__":
    sys.exit(main())

# TLS rejection fixture

`fixture-key.pem` is a deliberately public, generated test-only key. It authenticates
no real service. The self-signed certificate is never installed as a trusted root.
The integration test requires Impit to reject it. Do not use either file in a service.

`trusted-fixture.mjs` generates a fresh two-day CA/leaf pair for real HTTPS
redirect policy tests. Requires Linux `openssl` and NSS `certutil`. Trust is
limited to the test process: a temporary XDG NSS database for Chromium,
SSL_CERT_FILE for Impit and a test-only Camoufox session certificate. No system
or user trust store is changed, and TLS verification remains enabled. Temporary
keys are removed on normal close; they are never committed or used by production.

# TLS rejection fixture

`fixture-key.pem` is a deliberately public, generated test-only key. It authenticates
no real service. The self-signed certificate is never installed as a trusted root.
The integration test requires Impit to reject it. Do not use either file in a service.

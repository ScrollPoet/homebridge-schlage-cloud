"""Python helper for homebridge-schlage-cloud.

The helper is a thin adapter around pyschlage. It turns pyschlage objects and
exceptions into the plain, redacted data described in docs/protocol.md. All
policy (polling, backoff, freshness, the command state machine, HomeKit
mapping) lives in the Node plugin.

Modules in this package must not import pyschlage, requests, boto3 or
pycognito at module level. The backend that does import them is loaded
separately, so the pure-logic modules stay testable without them.
"""

__version__ = "0.1.0"

PROTOCOL_VERSION = 1
